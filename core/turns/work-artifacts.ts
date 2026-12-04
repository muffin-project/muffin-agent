import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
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

export type WorkArtifactReceipt = z.infer<typeof receipt>;
export const ARTIFACTS_UNAVAILABLE = 'Work artifact receipts are unavailable in this origin.';
const WORK_ARTIFACT_LIST_LIMIT = 20;
const MAX_RECEIPT_BYTES = 8192;

function receiptFile(home: string, turnId: string, callId: string): string {
  const key = createHash('sha256')
    .update(JSON.stringify([turnId, callId]))
    .digest('hex');
  // The existing Home secret directory is denied to both fs tools and contained
  // processes. Ordinary turn and effect readers never open these sidecars.
  return join(secretDir('home', home), 'work-artifact-receipts', key);
}

export function writeWorkArtifact(
  home: string,
  turnId: string,
  callId: string,
  value: WorkArtifactReceipt,
): void {
  const content = JSON.stringify(receipt.parse(value));
  if (redactText(content) !== content) throw new Error(ARTIFACTS_UNAVAILABLE);
  const file = receiptFile(home, turnId, callId);
  if (!ensurePrivateDir(dirname(file))) throw new Error(ARTIFACTS_UNAVAILABLE);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: PRIVATE_FILE_MODE });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readReceipt(home: string, file: string): WorkArtifactReceipt | null {
  try {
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
      return decoded.success ? decoded.data : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Called by the local owner command. Only completed, successful, live effects can name a receipt. */
export function readPrivateTerminalWorkArtifacts(
  db: Database.Database,
  home: string,
  turnId: string,
  sessionId: string,
): WorkArtifactReceipt[] {
  const rows = db
    .prepare(
      `SELECT c.call_id AS callId FROM turn_tool_calls c JOIN turns t ON t.id = c.turn_id
       WHERE t.id = ? AND t.session_id = ? AND t.tenant = 'host' AND t.surface = 'cli'
         AND t.job_id IS NULL AND t.project_selection IS NULL
         AND json_extract(t.principal, '$.kind') = 'owner'
         AND json_extract(t.principal, '$.connector') = 'cli'
         AND json_extract(t.principal, '$.externalId') = 'local'
         AND c.tool = 'fs_write' AND c.capability = 'fs.write' AND c.resource IS NULL
         AND c.ended_at IS NOT NULL AND c.is_error = 0 AND c.undone_at IS NULL
       ORDER BY c.ended_at DESC, c.rowid DESC LIMIT ?`,
    )
    .all(turnId, sessionId, WORK_ARTIFACT_LIST_LIMIT) as { callId: string }[];

  return rows.flatMap(({ callId }) => {
    const result = readReceipt(home, receiptFile(home, turnId, callId));
    return result === null ? [] : [result];
  });
}
