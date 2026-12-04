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

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const receipt = z.strictObject({
  workspace: digest,
  path: z.string().min(1).max(1024),
  sha256: digest,
  bytes: z.number().int().nonnegative(),
});

export const ARTIFACTS_UNAVAILABLE = 'Work artifact receipts are unavailable in this origin.';
const MAX_RECEIPT_BYTES = 8192;

export function workArtifactWorkspace(dir: string): string | null {
  try {
    const root = realpathSync(dir);
    const stat = statSync(root, { bigint: true });
    if (!stat.isDirectory()) return null;
    return createHash('sha256')
      .update(JSON.stringify([root, stat.dev.toString(), stat.ino.toString()]))
      .digest('hex');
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
  const found = db
    .prepare(
      `SELECT artifact_workspace AS workspace FROM turns t
     WHERE t.id = ? AND t.session_id = ? AND t.tenant = 'host' AND t.surface = 'cli'
       AND t.status = 'done' AND t.job_id IS NULL AND t.project_selection IS NULL
       AND json_extract(t.principal, '$.kind') = 'owner'
       AND json_extract(t.principal, '$.connector') = 'cli'
       AND json_extract(t.principal, '$.externalId') = 'local'
       AND NOT EXISTS (
         SELECT 1 FROM turn_tool_calls c WHERE c.turn_id = t.id AND c.undone_at IS NOT NULL
       )`,
    )
    .get(turnId, sessionId) as { workspace: string | null } | undefined;
  const parsed = digest.safeParse(found?.workspace);
  return parsed.success ? parsed.data : null;
}

function receiptFile(home: string, turnId: string): string {
  const key = createHash('sha256').update(turnId).digest('hex');
  // The existing Home secrets directory is excluded from fs and shell reads.
  return join(secretDir('home', home), 'terminal-work-artifact-receipts', key);
}

/** Read only the file the owner selected, with bounded memory and a stable file snapshot. */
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
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let bytes = 0;
    while (BigInt(bytes) < before.size) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      bytes += read;
      hash.update(buffer.subarray(0, read));
    }
    const after = fstatSync(fd, { bigint: true });
    const current = lstatSync(full, { bigint: true });
    if (
      BigInt(bytes) !== before.size ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      realpathSync(full) !== full
    )
      throw new Error(ARTIFACTS_UNAVAILABLE);
    return { sha256: hash.digest('hex'), bytes };
  } finally {
    closeSync(fd);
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
  try {
    const file = receiptFile(home, turnId);
    if (
      !lstatSync(secretDir('home', home)).isDirectory() ||
      !lstatSync(dirname(file)).isDirectory()
    )
      return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) return null;
      const content = readFileSync(fd, 'utf8');
      if (redactText(content) !== content) return null;
      const decoded = receipt.safeParse(JSON.parse(content));
      return decoded.success && decoded.data.workspace === workspace ? decoded.data : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
