import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { secretDir } from '../config/config.js';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../config/private-fs.js';
import { redactText } from '../tracing/redact.js';
import {
  type ArtifactComparison,
  compareBoundWorkArtifact,
  MAX_ARTIFACT_TAIL_BYTES,
} from './compare-work-artifact.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const receipt = z.strictObject({
  workspace: digest,
  path: z.string().min(1).max(1024),
  sha256: digest,
  bytes: z.number().int().nonnegative(),
});

export const ARTIFACTS_UNAVAILABLE = 'Work artifact receipts are unavailable in this origin.';
const MAX_RECEIPT_BYTES = 8192;

function workspaceIdentity(root: string) {
  const stat = statSync(root, { bigint: true });
  if (!stat.isDirectory()) return null;
  const dev = stat.dev.toString();
  const ino = stat.ino.toString();
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([root, dev, ino]))
    .digest('hex');
  return { dev, ino, fingerprint };
}

export function workArtifactWorkspace(dir: string): string | null {
  try {
    return workspaceIdentity(realpathSync(dir))?.fingerprint ?? null;
  } catch {
    return null;
  }
}

/** The terminal command can only operate on an exact, completed local owner Work. */
export function privateArtifactWorkspace(
  db: Database.Database,
  turnId: string,
  sessionId: string,
): string | null {
  return boundWorkspace(db, turnId, sessionId, 'done');
}

function boundWorkspace(
  db: Database.Database,
  turnId: string,
  sessionId: string,
  status: 'running' | 'done',
) {
  const found = db
    .prepare(
      `SELECT artifact_workspace AS workspace FROM turns t
     WHERE t.id = ? AND t.session_id = ? AND t.tenant = 'host' AND t.surface = 'cli'
       AND t.status = ? AND t.job_id IS NULL AND t.project_selection IS NULL
       AND json_extract(t.principal, '$.kind') = 'owner'
       AND json_extract(t.principal, '$.connector') = 'cli'
       AND json_extract(t.principal, '$.externalId') = 'local'
       AND NOT EXISTS (
         SELECT 1 FROM turn_tool_calls c WHERE c.turn_id = t.id AND c.undone_at IS NOT NULL
       )`,
    )
    .get(turnId, sessionId, status) as { workspace: string | null } | undefined;
  const parsed = digest.safeParse(found?.workspace);
  return parsed.success ? parsed.data : null;
}

function receiptFile(home: string, turnId: string, kind: 'file' | 'mcp' = 'file'): string {
  const key = createHash('sha256').update(turnId).digest('hex');
  // The existing Home secrets directory is excluded from fs and shell reads.
  return join(
    secretDir('home', home),
    'terminal-work-artifact-receipts',
    kind === 'file' ? key : `mcp-${key}`,
  );
}

function hashOpenFile(fd: number, bytes: number): string {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(64 * 1024);
  let remaining = bytes;
  while (remaining > 0) {
    const read = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
    if (read === 0) throw new Error(ARTIFACTS_UNAVAILABLE);
    remaining -= read;
    hash.update(buffer.subarray(0, read));
  }
  return hash.digest('hex');
}

/** Inspect the regular file the owner explicitly selected for recording. */
function hashFile(full: string): { sha256: string; bytes: number } {
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size > BigInt(Number.MAX_SAFE_INTEGER) ||
      realpathSync(full) !== full
    )
      throw new Error(ARTIFACTS_UNAVAILABLE);
    const bytes = Number(before.size);
    const sha256 = hashOpenFile(fd, bytes);
    const after = fstatSync(fd, { bigint: true });
    const current = lstatSync(full, { bigint: true });
    if (
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      realpathSync(full) !== full
    )
      throw new Error(ARTIFACTS_UNAVAILABLE);
    return { sha256, bytes };
  } finally {
    closeSync(fd);
  }
}

/** Called only with the receipt's path after terminal Work and workspace authorization. */
export function compareTerminalWorkArtifact(
  target: { root: string; path: string; workspace: string },
  saved: { sha256: string; bytes: number },
  tailBytes?: number,
): ArtifactComparison {
  try {
    const { root, path, workspace } = target;
    const identity = workspaceIdentity(root);
    if (identity === null || identity.fingerprint !== workspace) return { status: 'unavailable' };
    return compareBoundWorkArtifact(
      {
        root,
        path,
        dev: identity.dev,
        ino: identity.ino,
        bytes: saved.bytes,
        sha256: saved.sha256,
      },
      tailBytes,
    );
  } catch {
    return { status: 'unavailable' };
  }
}

/** Only the local terminal command calls this after authorizing its Work and file. */
export function recordTerminalWorkArtifact(
  home: string,
  turnId: string,
  target: { full: string; path: string; workspace: string },
): void {
  const value = receipt.parse({
    workspace: target.workspace,
    path: target.path,
    ...hashFile(target.full),
  });
  const content = JSON.stringify(value);
  if (redactText(content) !== content) throw new Error(ARTIFACTS_UNAVAILABLE);
  const file = receiptFile(home, turnId);
  if (!ensurePrivateDir(dirname(file))) throw new Error(ARTIFACTS_UNAVAILABLE);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: PRIVATE_FILE_MODE });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Called by the local terminal command after the same Work and workspace checks. */
export function readTerminalWorkArtifact(home: string, turnId: string, workspace: string) {
  const decoded = receipt.safeParse(
    readReceipt(home, receiptFile(home, turnId), MAX_RECEIPT_BYTES),
  );
  return decoded.success && decoded.data.workspace === workspace ? decoded.data : null;
}

function readReceipt(home: string, file: string, limit: number): unknown {
  try {
    if (
      !lstatSync(secretDir('home', home)).isDirectory() ||
      !lstatSync(dirname(file)).isDirectory()
    )
      return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return null;
      const content = readFileSync(fd, 'utf8');
      if (redactText(content) !== content) return null;
      return JSON.parse(content);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

// Separate from the replaceable workspace file receipt. One write per Work,
// only for an unambiguous MCP call, with the original tier and source.
const MAX_MCP_BYTES = 32 * 1024;
const mcpReceipt = receipt.omit({ path: true }).extend({
  origin: digest,
  source: z.string(),
  tier: z.literal(3),
  text: z.string(),
});

function mcpOrigin(
  db: Database.Database,
  turnId: string,
  sessionId: string,
  workspace: string,
  activeSource?: string,
) {
  const calls = db
    .prepare(`SELECT call_id AS id, capability AS source, ended_at, is_error, tier
 FROM turn_tool_calls WHERE turn_id = ? AND capability GLOB 'mcp.*' LIMIT 2`)
    .all(turnId) as {
    id: string;
    source: string;
    ended_at: string | null;
    is_error: number | null;
    tier: number | null;
  }[];
  const call = calls[0];
  if (calls.length !== 1 || !call) return null;
  if (
    activeSource !== undefined
      ? call.ended_at !== null || call.source !== activeSource
      : call.ended_at === null || call.is_error !== 0 || call.tier !== 3
  )
    return null;
  const origin = createHash('sha256')
    .update(JSON.stringify([turnId, sessionId, workspace, call.id, call.source]))
    .digest('hex');
  return { origin, source: call.source };
}

export function recordPrivateMcpText(
  db: Database.Database,
  home: string,
  root: string,
  ctx: { turnId: string; sessionId: string },
  source: string,
  text: string,
): void {
  if (text.length > MAX_MCP_BYTES || Buffer.byteLength(text) > MAX_MCP_BYTES) return;
  const { turnId, sessionId } = ctx;
  const workspace = boundWorkspace(db, turnId, sessionId, 'running');
  if (!workspace || workArtifactWorkspace(root) !== workspace) return;
  const origin = mcpOrigin(db, turnId, sessionId, workspace, source);
  if (!origin || Buffer.from(text).toString() !== text || redactText(text) !== text) return;
  const value = mcpReceipt.parse({
    workspace,
    ...origin,
    tier: 3,
    bytes: Buffer.byteLength(text),
    sha256: createHash('sha256').update(text).digest('hex'),
    text,
  });
  const content = JSON.stringify(value);
  if (redactText(content) !== content) return;
  const file = receiptFile(home, turnId, 'mcp');
  if (!ensurePrivateDir(dirname(file))) return;
  writeFileSync(file, content, { flag: 'wx', mode: PRIVATE_FILE_MODE });
}

export function privateMcpTail(
  db: Database.Database,
  home: string,
  turnId: string,
  sessionId: string,
  roots: string[],
  bytes: number,
): Buffer | null {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_ARTIFACT_TAIL_BYTES) return null;
  const workspace = privateArtifactWorkspace(db, turnId, sessionId);
  if (!workspace || !roots.some((root) => workArtifactWorkspace(root) === workspace)) return null;
  const origin = mcpOrigin(db, turnId, sessionId, workspace);
  if (!origin) return null;
  // JSON can escape one byte as six characters.
  const decoded = mcpReceipt.safeParse(
    readReceipt(home, receiptFile(home, turnId, 'mcp'), 6 * MAX_MCP_BYTES + MAX_RECEIPT_BYTES),
  );
  if (!decoded.success) return null;
  const saved = decoded.data;
  if (
    saved.workspace !== workspace ||
    saved.origin !== origin.origin ||
    saved.source !== origin.source ||
    saved.bytes > MAX_MCP_BYTES ||
    redactText(saved.text) !== saved.text
  )
    return null;
  const body = Buffer.from(saved.text);
  if (
    body.length !== saved.bytes ||
    createHash('sha256').update(body).digest('hex') !== saved.sha256
  )
    return null;
  return body.subarray(-bytes);
}
