import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ensurePrivateDir } from '../config/private-fs.js';
import {
  type Consent,
  effectiveAuthority,
  type InstallProposal,
  installBlock,
  type Manifest,
  proposalFor,
} from './manifest.js';
import {
  appendReceipt,
  capabilityChainSafe,
  capabilityPaths,
  type InstalledPlugin,
  isRealDirectory,
  readFileNoFollow,
  readState,
  storeWritable,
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
 * `run` kind execs one installed artifact with fixed manifest arguments,
 * and only when `exec-local-binary` was declared — hence shown in the
 * consented proposal. Every filesystem component below the home that
 * this file reads, writes or deletes must be a real directory/file, never
 * a pre-planted symlink (see `store.ts`): a link at `capabilities/`,
 * `plugins/`, the plugin or version directory, an artifact's parent, or
 * the state/receipts leaves refuses or is unlinked itself, never followed.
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
  | 'authority-undeclared'
  | 'manifest-invalid'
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

/**
 * Every intermediate directory of `artifactPath` inside `baseDir` is a real
 * directory. A symlinked intermediate (e.g. `data -> /elsewhere`) must not
 * let an artifact file outside the plugin tree pass as installed.
 */
function artifactParentsSafe(baseDir: string, artifactPath: string): boolean {
  const segments = artifactPath.split('/').slice(0, -1);
  let current = baseDir;
  for (const segment of segments) {
    current = join(current, segment);
    if (!isRealDirectory(current)) return false;
  }
  return true;
}

/**
 * Delete a path inside the plugin tree without ever following a link:
 * a symlink (or other non-directory) is unlinked itself, its target is
 * untouched; a real directory is removed recursively — Node's recursive
 * rm unlinks symlinked entries inside instead of descending into them.
 * The caller must already have verified the parent chain is real.
 */
function removeTreeNoFollow(path: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) unlinkSync(path);
  else rmSync(path, { recursive: true, force: true });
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
  // The whole chain — capabilities/, plugins/, <id>/, the version dir
  // itself — must be real directories. Correct bytes behind a symlinked
  // component are bytes outside the home, not an installed plugin.
  if (!capabilityChainSafe(home, dir) || !isRealDirectory(dir))
    return { ok: false, detail: 'version-dir' };
  for (const artifact of installed.artifacts) {
    const file = join(dir, artifact.path);
    try {
      if (!artifactParentsSafe(dir, artifact.path)) return { ok: false, detail: artifact.path };
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, detail: artifact.path };
      const bytes = readFileNoFollow(file);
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
      if (!artifactParentsSafe(dir, artifact.path)) return false;
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) return false;
      const bytes = readFileNoFollow(file);
      if (bytes.byteLength !== artifact.bytes) return false;
      if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256) return false;
    } catch {
      return false;
    }
  }
  if (manifest.smoke.kind === 'files') return true;
  // Last line of defence, independent of manifest parsing: downloaded code
  // runs only when exec-local-binary was declared (and therefore shown in
  // the proposal the owner consented to).
  if (!manifest.permissions.authority.includes('exec-local-binary')) return false;
  const bin = join(dir, manifest.smoke.path);
  try {
    if (!artifactParentsSafe(dir, manifest.smoke.path)) return false;
    const stat = lstatSync(bin);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
  } catch {
    return false;
  }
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
  // Blocked / wrong platform / undeclared exec authority: refuse before
  // any write, with the same predicate doctor classifies by.
  const block = installBlock(manifest, deps.platform);
  if (block !== null)
    return fail(
      block.code,
      block.plain,
      block.code === 'authority-undeclared' ? proposalFor(manifest) : undefined,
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
    // "Already" only when the recorded consent actually covers the
    // effective authority; a state entry that never consented to running
    // this code falls through to the consent gate like a fresh install.
    if (integrity.ok && proposal.expandedAuthority.length === 0)
      return { ok: true, action: 'already', proposal };
    // Same proposal, broken files or uncovered authority: fall through and
    // reinstall over it, with consent — repairing is still a download.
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
    try {
      appendReceipt(home, { ...receiptBase, result: 'failed', code });
    } catch {
      // The receipt leaf itself is unsafe: refusing truthfully matters
      // more than recording the refusal through a diverted path.
    }
    return fail(code, plain, proposal);
  };

  // Store leaves and the full component chain (capabilities/ and plugins/
  // included, not just the plugin dir) must be real before any download:
  // a symlinked component would divert staging, state or receipts outside.
  if (!storeWritable(home))
    return fail(
      'unsafe-path',
      'La cartella delle capacità non è sicura: non installo niente.',
      proposal,
    );
  if (!capabilityChainSafe(home, pluginDir) || !ensurePrivateDir(pluginDir))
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
      if (!ensurePrivateDir(dirname(destination)) || !artifactParentsSafe(staging, artifact.path))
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

    // lstat, not existsSync: a pre-planted (even broken) symlink at the
    // version dir is present and must be handled, never followed or
    // silently renamed over. verifyInstalledFiles already refuses any
    // symlinked chain, so a planted link lands in the repair branch:
    // unlink the link itself, leave its target untouched, move staging in.
    let versionPresent = true;
    try {
      lstatSync(versionDir);
    } catch {
      versionPresent = false;
    }
    if (versionPresent) {
      // Same version+hash already on disk (reinstall/repair): keep the
      // verified staging copy only if the existing one is broken.
      const existing: InstalledPlugin = {
        version: manifest.version,
        proposalHash: proposal.proposalHash,
        enabled: installed?.enabled ?? true,
        installedAt: now().toISOString(),
        consentedAuthority: effectiveAuthority(manifest),
        artifacts: manifest.artifacts.map((a) => ({
          path: a.path,
          sha256: a.sha256,
          bytes: a.bytes,
        })),
      };
      if (verifyInstalledFiles(home, id, existing).ok) {
        removeTreeNoFollow(staging);
      } else {
        removeTreeNoFollow(versionDir);
        renameSync(staging, versionDir);
      }
    } else {
      renameSync(staging, versionDir);
    }
  } finally {
    removeTreeNoFollow(staging);
  }

  const next: InstalledPlugin = {
    version: manifest.version,
    proposalHash: proposal.proposalHash,
    enabled: installed?.enabled ?? true,
    installedAt: now().toISOString(),
    consentedAuthority: effectiveAuthority(manifest),
    artifacts: manifest.artifacts.map((a) => ({ path: a.path, sha256: a.sha256, bytes: a.bytes })),
  };
  writeState(home, { ...read.state, plugins: { ...read.state.plugins, [id]: next } });
  appendReceipt(home, { ...receiptBase, result: 'ok' });
  return { ok: true, action: installed === undefined ? 'installed' : 'updated', proposal };
}

export type ToggleResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'unknown-plugin'
        | 'not-in-catalog'
        | 'not-installed'
        | 'state-corrupt'
        | 'blocked'
        | 'platform-unsupported'
        | 'authority-undeclared'
        | 'manifest-invalid'
        | 'consent-required'
        | 'broken-files'
        | 'unsafe-path';
      plain: string;
    };

function toggle(
  home: string,
  catalog: readonly Manifest[],
  id: string,
  action: 'enable' | 'disable' | 'remove',
  deps: InstallerDeps,
): ToggleResult {
  const now = deps.now ?? (() => new Date());
  const manifest = catalog.find((m) => m.id === id);
  const read = readState(home);
  if (!read.ok)
    return {
      ok: false,
      code: 'state-corrupt',
      plain:
        'Il registro delle capacità è illeggibile: non tocco niente finché non lo guardiamo insieme.',
    };
  const installed = read.state.plugins[id];
  if (installed === undefined) {
    if (manifest === undefined)
      return {
        ok: false,
        code: 'unknown-plugin',
        plain: `Non conosco nessuna capacità chiamata «${id}».`,
      };
    return { ok: false, code: 'not-installed', plain: `${manifest.title} non è installata.` };
  }
  // Installed but no longer in the catalog: state alone is enough to turn
  // it off or remove it (both only reduce authority, and the state key's
  // validated shape is what makes the plugin-dir join below safe), but
  // never to turn it on — there is no current declaration to consent to.
  // Doctor/list classify it needs-owner; this is the remedy they name.
  if (manifest === undefined && action === 'enable')
    return {
      ok: false,
      code: 'not-in-catalog',
      plain: `«${id}» è installata ma non è più nel catalogo: non la accendo. Puoi spegnerla o rimuoverla.`,
    };

  // Turning something on is held to the same bar as installing it: a
  // manifest that became blocked, does not support this platform, or
  // under-declares its exec authority must not be enabled — doctor
  // classifies by this same predicate and will not propose it. Turning
  // off and removing stay always allowed: they only reduce authority.
  if (action === 'enable' && manifest !== undefined) {
    const block = installBlock(manifest, deps.platform);
    if (block !== null) return { ok: false, code: block.code, plain: block.plain };
    const proposal = proposalFor(manifest, { consentedAuthority: installed.consentedAuthority });
    // Expanded authority the owner never consented to refuses enable
    // outright, whether it arrived as an update proposal or the consent
    // on record never covered the installed one: the way in is the
    // consent proposal (install --yes), never a bare enable.
    if (proposal.expandedAuthority.length > 0)
      return {
        ok: false,
        code: 'consent-required',
        plain: `Prima di accendere ${manifest.title.toLowerCase()} mi serve il tuo sì ai suoi permessi: te li mostro e decidi tu.`,
      };
    if (!verifyInstalledFiles(home, id, installed).ok)
      return {
        ok: false,
        code: 'broken-files',
        plain: `${manifest.title} è installata ma un file non torna: posso riscaricarla e rimetterla a posto, con il tuo sì.`,
      };
  }

  // No mutation at all when the store leaves are unsafe: state and
  // receipts move together or not at all.
  if (!storeWritable(home))
    return {
      ok: false,
      code: 'unsafe-path',
      plain: 'La cartella delle capacità non è sicura: non tocco niente.',
    };

  const plugins = { ...read.state.plugins };
  if (action === 'remove') {
    const paths = capabilityPaths(home);
    const dir = paths.pluginDir(id);
    // Every component from capabilities/ down to the plugin dir must be a
    // real directory before anything is deleted: with `plugins/` itself a
    // symlink, a lexical inside-the-root check would still recursively
    // delete outside the home. Refuse, leave state and target untouched.
    if (!capabilityChainSafe(home, dir))
      return {
        ok: false,
        code: 'unsafe-path',
        plain: 'La cartella della capacità non è sicura: non rimuovo niente.',
      };
    if (isRealDirectory(dir)) removeTreeNoFollow(dir);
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
  return toggle(home, catalog, id, 'enable', deps);
}

export function disableCapability(
  home: string,
  catalog: readonly Manifest[],
  id: string,
  deps: InstallerDeps = {},
): ToggleResult {
  return toggle(home, catalog, id, 'disable', deps);
}

export function removeCapability(
  home: string,
  catalog: readonly Manifest[],
  id: string,
  deps: InstallerDeps = {},
): ToggleResult {
  return toggle(home, catalog, id, 'remove', deps);
}
