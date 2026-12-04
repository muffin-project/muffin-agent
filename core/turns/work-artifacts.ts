import type Database from 'better-sqlite3';
import { z } from 'zod';

const PREFIX = 'Work artifact receipt v1 ';
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const receipt = z.strictObject({
  workspace: digest,
  path: z.string().min(1).max(1024),
  sha256: digest,
  bytes: z.number().int().nonnegative(),
});

export type WorkArtifactReceipt = z.infer<typeof receipt>;
const WORK_ARTIFACT_LIST_LIMIT = 20;

export function encodeWorkArtifact(value: WorkArtifactReceipt): string {
  return PREFIX + JSON.stringify(value);
}

/**
 * Explicit receipts are successful fs_write results in the existing effect journal.
 * Ordinary writes, other tools, failures, uncertain calls and undone calls cannot
 * produce this projection. The version marker precedes any model-supplied fields.
 */
export function readWorkArtifacts(db: Database.Database, turnId: string): WorkArtifactReceipt[] {
  const rows = db
    .prepare(
      `SELECT content FROM turn_tool_calls
       WHERE turn_id = ? AND tool = 'fs_write' AND capability = 'fs.write'
         AND ended_at IS NOT NULL AND is_error = 0 AND undone_at IS NULL
         AND instr(content, ?) = 1
       ORDER BY ended_at DESC, rowid DESC LIMIT ?`,
    )
    .all(turnId, PREFIX, WORK_ARTIFACT_LIST_LIMIT) as { content: string }[];

  return rows.flatMap(({ content }) => {
    try {
      // The loop can append a checkpoint diagnostic after the tool result.
      const line = content.split('\n', 1)[0] ?? '';
      const parsed = receipt.safeParse(JSON.parse(line.slice(PREFIX.length)));
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
}
