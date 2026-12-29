import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../config/private-fs.js';
import { AUTHORITIES, SafeRelativePath } from './manifest.js';

/**
 * Installed-capability state, inside the Muffin home and nowhere else:
 *
 *   <home>/capabilities/state.json       what is installed, enabled, consented
 *   <home>/capabilities/receipts.jsonl   append-only, content-free receipts
 *   <home>/capabilities/plugins/<id>/<version>-<hash8>/…   the files
 *
 * State writes are atomic (tmp + rename in the same directory): a crash
 * leaves the old state or the new one, never half of each. A corrupt state
 * file is reported, never overwritten — silently resetting it would orphan
 * installed files and erase what the owner consented to.
 *
 * Symlink discipline: the home itself is the owner's chosen boundary (it
 * may legitimately sit behind a system link), but everything Muffin owns
 * below it — `capabilities/`, `plugins/`, each plugin and version
 * directory, `state.json`, `receipts.jsonl` — must be a real directory or
 * regular file, never a link. A pre-planted link at any of those
 * components would otherwise divert reads, writes, receipts and recursive
 * deletes outside the home. Checks are component-by-component `lstat`
 * from the home down, plus `O_NOFOLLOW` on the file opens themselves, so
 * the leaf cannot be swapped for a link between check and use. (A swap of
 * an intermediate directory mid-operation by a same-user actor remains a
 * best-effort TOCTOU, as in `private-fs.ts`; the leaf and every
 * pre-planted component are closed.)
 */

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** True when `path` exists and is a real directory, never a symlink. */
export function isRealDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Every existing component from `<home>/capabilities` down to `dir`
 * (inclusive) is a real directory. A missing suffix is fine — it cannot
 * hide a link yet — but an existing symlink or non-directory anywhere on
 * the chain refuses, regardless of who owns the link: `ensurePrivateDir`'s
 * foreign-owned trust boundary is for ancestors above the home, and must
 * not become a hole inside the tree Muffin owns.
 */
export function capabilityChainSafe(home: string, dir: string): boolean {
  const root = resolve(join(home, 'capabilities'));
  const target = resolve(dir);
  if (target !== root && !target.startsWith(`${root}${sep}`)) return false;
  let current = root;
  const segments = target
    .slice(root.length)
    .split(sep)
    .filter((s) => s !== '');
  for (const segment of [null, ...segments]) {
    if (segment !== null) current = join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch {
      return true; // missing from here down; creation happens under the verified prefix
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  return true;
}

/** True when `path` is absent, or present as a regular file (never a symlink/other). */
function absentOrRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return true;
  }
}

/**
 * Preflight before any mutation: the store root chain is real, and the
 * state/receipts leaves are absent or regular files. Callers check this
 * before writing state or receipts so an unsafe leaf refuses the whole
 * action instead of half-applying it (state flipped, receipt diverted).
 */
export function storeWritable(home: string): boolean {
  const paths = capabilityPaths(home);
  return (
    capabilityChainSafe(home, paths.root) &&
    absentOrRegularFile(paths.state) &&
    absentOrRegularFile(paths.receipts)
  );
}

/** Read a regular file without following a symlink leaf. Throws on a link/non-file. */
export function readFileNoFollow(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`not a regular file: ${path}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function capabilityPaths(home: string) {
  const root = join(home, 'capabilities');
  return {
    root,
    state: join(root, 'state.json'),
    receipts: join(root, 'receipts.jsonl'),
    plugins: join(root, 'plugins'),
    pluginDir: (id: string) => join(root, 'plugins', id),
    versionDir: (id: string, version: string, proposalHash: string) =>
      join(root, 'plugins', id, `${version}-${proposalHash.slice(0, 8)}`),
  };
}

export const InstalledPluginSchema = z
  .object({
    // Same safe shape as the manifest: state is hand-editable, and version
    // and artifact paths become filesystem paths in doctor/installer.
    version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/),
    proposalHash: z.string().regex(/^[0-9a-f]{64}$/),
    enabled: z.boolean(),
    installedAt: z.string().min(1),
    /** Authority the owner consented to for this exact proposal. */
    consentedAuthority: z.array(z.enum(AUTHORITIES)),
    artifacts: z.array(
      z
        .object({
          path: SafeRelativePath,
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
          bytes: z.number().int().positive(),
        })
        .strict(),
    ),
  })
  .strict();
export type InstalledPlugin = z.infer<typeof InstalledPluginSchema>;

export const CapabilityStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    plugins: z.record(z.string().regex(/^[a-z][a-z0-9-]{1,63}$/), InstalledPluginSchema),
  })
  .strict();
export type CapabilityState = z.infer<typeof CapabilityStateSchema>;

export const EMPTY_STATE: CapabilityState = { schemaVersion: 1, plugins: {} };

export type ReadState =
  | { ok: true; state: CapabilityState }
  | { ok: false; code: 'state-corrupt'; detail: string };

export function readState(home: string): ReadState {
  const paths = capabilityPaths(home);
  // A symlinked root or state leaf means the registry lives outside the
  // home: that is corrupt, never a state to trust or follow.
  if (!capabilityChainSafe(home, paths.root) || !absentOrRegularFile(paths.state))
    return { ok: false, code: 'state-corrupt', detail: 'capability state path is not safe' };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileNoFollow(paths.state).toString('utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { ok: true, state: structuredClone(EMPTY_STATE) };
    return {
      ok: false,
      code: 'state-corrupt',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const parsed = CapabilityStateSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'state-corrupt',
      detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    };
  }
  return { ok: true, state: parsed.data };
}

export function writeState(home: string, state: CapabilityState): void {
  const paths = capabilityPaths(home);
  if (!capabilityChainSafe(home, paths.root) || !ensurePrivateDir(paths.root))
    throw new Error(`cannot establish ${paths.root} privately`);
  // Unpredictable tmp name, created exclusively with O_NOFOLLOW: a
  // pre-planted symlink at a guessed tmp path is never followed, and a
  // collision fails instead of writing through someone else's file.
  const tmp = `${paths.state}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    );
    try {
      writeSync(fd, `${JSON.stringify(state, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, paths.state);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * One receipt per action that touched the home. Content-free by
 * construction: ids, versions, hashes, hosts and outcome codes — never
 * file contents, never owner text, never full URLs (a URL can carry a
 * token; a hostname cannot).
 */
export type Receipt = {
  at: string;
  action: 'install' | 'update' | 'enable' | 'disable' | 'remove';
  pluginId: string;
  version?: string;
  proposalHash?: string;
  hosts?: string[];
  result: 'ok' | 'failed';
  /** Machine code on failure, e.g. `checksum-mismatch`. Never free text from the network. */
  code?: string;
};

export function appendReceipt(home: string, receipt: Receipt): void {
  const paths = capabilityPaths(home);
  if (!capabilityChainSafe(home, paths.root) || !ensurePrivateDir(paths.root))
    throw new Error(`cannot establish ${paths.root} privately`);
  // O_NOFOLLOW: a pre-planted receipts symlink refuses instead of
  // diverting the receipt log outside the home.
  const fd = openSync(
    paths.receipts,
    constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | O_NOFOLLOW,
    PRIVATE_FILE_MODE,
  );
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`not a regular file: ${paths.receipts}`);
    writeSync(fd, `${JSON.stringify(receipt)}\n`);
  } finally {
    closeSync(fd);
  }
}

export function readReceipts(home: string): Receipt[] {
  const paths = capabilityPaths(home);
  if (!capabilityChainSafe(home, paths.root) || !absentOrRegularFile(paths.receipts))
    throw new Error('capability receipts path is not safe');
  let text: string;
  try {
    text = readFileNoFollow(paths.receipts).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const receipts: Receipt[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      receipts.push(JSON.parse(line) as Receipt);
    } catch {
      // A torn last line (crash mid-append) must not hide every receipt
      // before it. Receipts are evidence, not state: skip the torn line.
    }
  }
  return receipts;
}
