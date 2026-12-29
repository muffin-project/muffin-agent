import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ensurePrivateDir } from '../config/private-fs.js';
import {
  type Consent,
  type InstallProposal,
  type Manifest,
  platformSupported,
  proposalFor,
} from './manifest.js';
import {
  appendReceipt,
  capabilityPaths,
  type InstalledPlugin,
  readState,
  writeState,
} from './store.js';

const execFileAsync = promisify(execFile);

/**
 * The installer: the only code that turns a consented proposal into files.
 *
 * Order is the safety story, and every step can refuse:
 *   1. catalog lookup, blocked/platform refusal — before any write;
 *   2. consent must name this exact proposal hash — before any write, so
 *      "no consent" means the home is byte-for-byte untouched;
 *   3. download into a staging directory inside the plugin's own folder,
 *      streaming through sha256 with the declared size as a hard cap;
 *   4. checksum + size must match the pin, smoke must pass on staging;
 *   5. atomic rename into the version directory, then atomic state flip.
 * A failure at any step removes staging and leaves the previous version —
 * and the previous state — exactly as they were. The old version directory
 * is kept after an update, so rollback is a state flip, not a re-download.
 *
 * Network: https only, and every redirect hop must land on a host the
 * manifest declared. There is no shell anywhere in this file: the smoke
 * `run` kind execs one installed artifact with fixed manifest arguments.
 */

export type FetchArtifact = (
  url: string,
  allowedHosts: readonly string[],
) => Promise<AsyncIterable<Uint8Array>>;

export type InstallerDeps = {
  fetchArtifact?: FetchArtifact;
  now?: () => Date;
  platform?: { os: string; arch: string };
  /** Test seam for the smoke `run` kind. Default: execFile, no shell. */
  runSmoke?: (bin: string, args: string[], cwd: string) => Promise<void>;
};

export type InstallResult =
  | { ok: true; action: 'installed' | 'updated' | 'already'; proposal: InstallProposal }
  | { ok: false; code: InstallFailureCode; plain: string; proposal?: InstallProposal };

export type InstallFailureCode =
  | 'unknown-plugin'
  | 'blocked'
  | 'platform-unsupported'
  | 'consent-required'
  | 'consent-mismatch'
  | 'state-corrupt'
  | 'download-failed'
  | 'checksum-mismatch'
  | 'size-mismatch'
  | 'smoke-failed'
  | 'unsafe-path';

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 5;

/** Default fetcher: https, manual redirects re-checked against the declared hosts. */
export const httpsFetchArtifact: FetchArtifact = async (url, allowedHosts) => {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(current);
    if (parsed.protocol !== 'https:')
      throw new Error(`refusing non-https download: ${parsed.protocol}`);
    if (parsed.username !== '' || parsed.password !== '')
      throw new Error('refusing download URL with credentials');
    if (!allowedHosts.includes(parsed.hostname))
      throw new Error(`refusing download from undeclared host: ${parsed.hostname}`);
    const response = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) throw new Error(`redirect without location (HTTP ${response.status})`);
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok || response.body === null)
      throw new Error(`download failed: HTTP ${response.status}`);
    return response.body as AsyncIterable<Uint8Array>;
  }
  throw new Error('too many redirects');
};

function fail(code: InstallFailureCode, plain: string, proposal?: InstallProposal): InstallResult {
  return { ok: false, code, plain, ...(proposal === undefined ? {} : { proposal }) };
}

/** Every existing component from `root` down to `dir` must be a real directory, never a symlink. */
function noSymlinkComponents(root: string, dir: string): boolean {
  const rel = resolve(dir).slice(resolve(root).length);
  let current = resolve(root);
  for (const segment of rel.split(sep).filter((s) => s !== '')) {
    current = join(current, segment);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return true; // does not exist yet; ensurePrivateDir will create it under a verified parent
    }
  }
  return true;
}

async function downloadArtifact(
  fetchArtifact: FetchArtifact,
  manifest: Manifest,
  artifact: Manifest['artifacts'][number],
  destination: string,
): Promise<{ ok: true } | { ok: false; code: InstallFailureCode }> {
  let stream: AsyncIterable<Uint8Array>;
  try {
    stream = await fetchArtifact(artifact.url, manifest.permissions.networkHosts);
  } catch {
    return { ok: false, code: 'download-failed' };
  }
  const hash = createHash('sha256');
  let received = 0;
  // Synchronous fd writes: the staging directory is removed on failure, and
  // an async stream still opening into it would race that removal.
  let fd: number;
  try {
    fd = openSync(destination, 'wx', artifact.executable ? 0o700 : 0o600);
  } catch {
    return { ok: false, code: 'download-failed' };
  }
  try {
    for await (const chunk of stream) {
      received += chunk.byteLength;
      // The declared size is a hard cap, checked while streaming: a hostile
      // or broken server cannot fill the disk past what the owner approved.
      if (received > artifact.bytes) return { ok: false, code: 'size-mismatch' };
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) offset += writeSync(fd, chunk, offset);
    }
  } catch {
    return { ok: false, code: 'download-failed' };
  } finally {
    closeSync(fd);
  }
  if (received !== artifact.bytes) return { ok: false, code: 'size-mismatch' };
  if (hash.digest('hex') !== artifact.sha256) return { ok: false, code: 'checksum-mismatch' };
  if (artifact.executable) chmodSync(destination, 0o700);
  return { ok: true };
}

export function verifyInstalledFiles(
  home: string,
  id: string,
  installed: InstalledPlugin,
): { ok: true } | { ok: false; detail: string } {
  const dir = capabilityPaths(home).versionDir(id, installed.version, installed.proposalHash);
  for (const artifact of installed.artifacts) {
    const file = join(dir, artifact.path);
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, detail: artifact.path };
      const bytes = readFileSync(file);
      if (bytes.byteLength !== artifact.bytes) return { ok: false, detail: artifact.path };
      if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256)
        return { ok: false, detail: artifact.path };
    } catch {
      return { ok: false, detail: artifact.path };
    }
  }
  return { ok: true };
}

async function runSmoke(manifest: Manifest, dir: string, deps: InstallerDeps): Promise<boolean> {
  for (const artifact of manifest.artifacts) {
    const file = join(dir, artifact.path);
    try {
      const bytes = readFileSync(file);
      if (bytes.byteLength !== artifact.bytes) return false;
      if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) return false;
    } catch {
      return false;
    }
  }
  if (manifest.smoke.kind === 'files') return true;
  const bin = join(dir, manifest.smoke.path);
  const run =
    deps.runSmoke ??
    (async (b: string, args: string[], cwd: string) => {
      await execFileAsync(b, args, {
        cwd,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        env: { PATH: '/usr/bin:/bin' },
      });
    });
  try {
    await run(bin, [...manifest.smoke.args], dir);
    return true;
  } catch {
    return false;
  }
}

export async function installCapability(
  home: string,
  catalog: readonly Manifest[],
  id: string,
  consent: Consent | null,
  deps: InstallerDeps = {},
): Promise<InstallResult> {
  const manifest = catalog.find((m) => m.id === id);
  if (manifest === undefined)
    return fail('unknown-plugin', `Non conosco nessuna capacità chiamata «${id}».`);
  if (manifest.status === 'blocked')
    return fail('blocked', manifest.blockedReason ?? 'Questa capacità non è ancora installabile.');
  if (!platformSupported(manifest, deps.platform))
    return fail(
      'platform-unsupported',
      `${manifest.title} non è disponibile per questo computer (${deps.platform?.os ?? process.platform}/${deps.platform?.arch ?? process.arch}).`,
    );

  const read = readState(home);
  if (!read.ok)
    return fail(
      'state-corrupt',
      'Il registro delle capacità è illeggibile: non tocco niente finché non lo guardiamo insieme.',
    );
  const installed = read.state.plugins[id];
  const proposal = proposalFor(manifest, {
    consentedAuthority: installed?.consentedAuthority ?? [],
    updating: installed !== undefined,
  });

  if (installed !== undefined && installed.proposalHash === proposal.proposalHash) {
    const integrity = verifyInstalledFiles(home, id, installed);
    if (integrity.ok) return { ok: true, action: 'already', proposal };
    // Same proposal, broken files: fall through and reinstall over it,
    // with consent — repairing is still a download.
  }

  // Consent gate: before this line nothing was written, after it the owner
  // has approved this exact proposal. No consent, no trace.
  if (consent === null)
    return fail(
      'consent-required',
      'Mi serve il tuo sì prima di scaricare qualsiasi cosa.',
      proposal,
    );
  if (!consent.granted || consent.proposalHash !== proposal.proposalHash)
    return fail(
      'consent-mismatch',
      'Il sì che ho riguarda una proposta diversa da questa: te la rimostro e decidi tu.',
      proposal,
    );

  const paths = capabilityPaths(home);
  const pluginDir = paths.pluginDir(id);
  const versionDir = paths.versionDir(id, manifest.version, proposal.proposalHash);
  const now = deps.now ?? (() => new Date());
  const receiptBase = {
    at: now().toISOString(),
    action: installed === undefined ? ('install' as const) : ('update' as const),
    pluginId: id,
    version: manifest.version,
    proposalHash: proposal.proposalHash,
    hosts: proposal.hosts,
  };
  const refuse = (code: InstallFailureCode, plain: string): InstallResult => {
    appendReceipt(home, { ...receiptBase, result: 'failed', code });
    return fail(code, plain, proposal);
  };

  if (!noSymlinkComponents(paths.root, pluginDir) || !ensurePrivateDir(pluginDir))
    return refuse('unsafe-path', 'La cartella delle capacità non è sicura: non installo niente.');

  const staging = join(pluginDir, `.staging-${randomUUID()}`);
  try {
    if (!ensurePrivateDir(staging))
      return refuse('unsafe-path', 'Non riesco a preparare l’installazione in sicurezza.');
    const fetchArtifact = deps.fetchArtifact ?? httpsFetchArtifact;
    for (const artifact of manifest.artifacts) {
      const destination = join(staging, artifact.path);
      if (!resolve(destination).startsWith(`${resolve(staging)}${sep}`))
        return refuse(
          'unsafe-path',
          'Un file della capacità punta fuori dalla sua cartella: rifiuto.',
        );
      if (!ensurePrivateDir(dirname(destination)))
        return refuse('unsafe-path', 'Non riesco a preparare l’installazione in sicurezza.');
      const downloaded = await downloadArtifact(fetchArtifact, manifest, artifact, destination);
      if (!downloaded.ok) {
        const plain =
          downloaded.code === 'checksum-mismatch'
            ? 'Quello che ho scaricato non corrisponde a quello promesso: ho buttato via tutto, non ho installato niente.'
            : downloaded.code === 'size-mismatch'
              ? 'Il download non aveva la dimensione promessa: ho buttato via tutto, non ho installato niente.'
              : 'Il download non è riuscito: non ho installato niente, riproviamo quando vuoi.';
        return refuse(downloaded.code, plain);
      }
    }
    if (!(await runSmoke(manifest, staging, deps)))
      return refuse(
        'smoke-failed',
        'Ho scaricato tutto ma la prova non è passata: non attivo niente e resto com’ero.',
      );

    if (existsSync(versionDir)) {
      // Same version+hash already on disk (reinstall/repair): keep the
      // verified staging copy only if the existing one is broken.
      const existing: InstalledPlugin = {
        version: manifest.version,
        proposalHash: proposal.proposalHash,
        enabled: installed?.enabled ?? true,
        installedAt: now().toISOString(),
        consentedAuthority: [...manifest.permissions.authority],
        artifacts: manifest.artifacts.map((a) => ({
          path: a.path,
          sha256: a.sha256,
          bytes: a.bytes,
        })),
      };
      if (verifyInstalledFiles(home, id, existing).ok) {
        rmSync(staging, { recursive: true, force: true });
      } else {
        rmSync(versionDir, { recursive: true, force: true });
        renameSync(staging, versionDir);
      }
    } else {
      renameSync(staging, versionDir);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  const next: InstalledPlugin = {
    version: manifest.version,
    proposalHash: proposal.proposalHash,
    enabled: installed?.enabled ?? true,
    installedAt: now().toISOString(),
    consentedAuthority: [...manifest.permissions.authority],
    artifacts: manifest.artifacts.map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes })),
  };
  writeState(home, { ...read.state, plugins: { ...read.state.plugins, [id]: next } });
  appendReceipt(home, { ...receiptBase, result: 'ok' });
  return { ok: true, action: installed === undefined ? 'installed' : 'updated', proposal };
}

export type ToggleResult =
  | { ok: true }
  | { ok: false; code: 'unknown-plugin' | 'not-installed' | 'state-corrupt'; plain: string };

function toggle(
  home: string,
  catalog: readonly Manifest[],
  id: string,
  action: 'enable' | 'disable' | 'remove',
  now: () => Date,
): ToggleResult {
  const manifest = catalog.find((m) => m.id === id);
  if (manifest === undefined)
    return {
      ok: false,
      code: 'unknown-plugin',
      plain: `Non conosco nessuna capacità chiamata «${id}».`,
    };
  const read = readState(home);
  if (!read.ok)
    return {
      ok: false,
      code: 'state-corrupt',
      plain:
        'Il registro delle capacità è illeggibile: non tocco niente finché non lo guardiamo insieme.',
    };
  const installed = read.state.plugins[id];
  if (installed === undefined)
    return { ok: false, code: 'not-installed', plain: `${manifest.title} non è installata.` };

  const plugins = { ...read.state.plugins };
  if (action === 'remove') {
    const paths = capabilityPaths(home);
    const dir = paths.pluginDir(id);
    // The id came from the catalog and the dir is built by us; still, never
    // recursively delete through a symlink or outside the plugins root.
    if (resolve(dir).startsWith(`${resolve(paths.plugins)}${sep}`) && existsSync(dir)) {
      if (lstatSync(dir).isSymbolicLink())
        return {
          ok: false,
          code: 'state-corrupt',
          plain: 'La cartella della capacità non è sicura: non rimuovo niente.',
        };
      rmSync(dir, { recursive: true, force: true });
    }
    delete plugins[id];
  } else {
    plugins[id] = { ...installed, enabled: action === 'enable' };
  }
  writeState(home, { ...read.state, plugins });
  appendReceipt(home, {
    at: now().toISOString(),
    action,
    pluginId: id,
    version: installed.version,
    proposalHash: installed.proposalHash,
    result: 'ok',
  });
  return { ok: true };
}

export function enableCapability(
  home: string,
  catalog: readonly Manifest[],
  id: string,
  deps: InstallerDeps = {},
): ToggleResult {
  return toggle(home, catalog, id, 'enable', deps.now ?? (() => new Date()));
}

export function disableCapability(
  home: string,
  catalog: readonly Manifest[],
  id: string,
  deps: InstallerDeps = {},
): ToggleResult {
  return toggle(home, catalog, id, 'disable', deps.now ?? (() => new Date()));
}

export function removeCapability(
  home: string,
  catalog: readonly Manifest[],
  id: string,
  deps: InstallerDeps = {},
): ToggleResult {
  return toggle(home, catalog, id, 'remove', deps.now ?? (() => new Date()));
}
