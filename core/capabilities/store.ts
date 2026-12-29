import {
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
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
 */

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
  const file = capabilityPaths(home).state;
  if (!existsSync(file)) return { ok: true, state: structuredClone(EMPTY_STATE) };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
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
  if (!ensurePrivateDir(paths.root)) throw new Error(`cannot establish ${paths.root} privately`);
  const tmp = `${paths.state}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: PRIVATE_FILE_MODE });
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
  if (!ensurePrivateDir(paths.root)) throw new Error(`cannot establish ${paths.root} privately`);
  appendFileSync(paths.receipts, `${JSON.stringify(receipt)}\n`, { mode: PRIVATE_FILE_MODE });
}

export function readReceipts(home: string): Receipt[] {
  const file = capabilityPaths(home).receipts;
  if (!existsSync(file)) return [];
  const receipts: Receipt[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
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
