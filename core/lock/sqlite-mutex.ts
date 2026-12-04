import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { ensurePrivateDir, tightenPrivateDb } from '../config/private-fs.js';

/**
 * Acquire a writer lock on one stable file without blocking the JS thread.
 * The transaction stores no data. Closing the connection or killing the
 * process releases its lock. Never unlink the database to recover it.
 */
export async function acquireSqliteMutex(
  file: string,
  busyMessage: string,
  waitMs = 30_000,
): Promise<() => void> {
  const db = openSqliteMutex(file, 0);
  try {
    const deadline = performance.now() + waitMs;
    for (;;) {
      try {
        db.exec('BEGIN IMMEDIATE');
        return () => db.close();
      } catch (error) {
        if (!isBusy(error)) throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(busyMessage);
        await delay(Math.min(25, remaining));
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Use the same transaction for synchronous filesystem operations in owner commands. */
export function acquireSqliteMutexSync(
  file: string,
  busyMessage: string,
  waitMs: number,
): () => void {
  const db = openSqliteMutex(file, waitMs);
  try {
    db.exec('BEGIN IMMEDIATE');
    return () => db.close();
  } catch (error) {
    db.close();
    if (isBusy(error)) throw new Error(busyMessage, { cause: error });
    throw error;
  }
}

function openSqliteMutex(file: string, timeout: number): Database.Database {
  const dir = dirname(file);
  if (!ensurePrivateDir(dir))
    throw new Error(`la directory ${dir} non è privata (symlink sulla catena)`);
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing !== undefined && !existing.isFile())
    throw new Error('il lock non è un file regolare');
  const db = new Database(file, { timeout });
  tightenPrivateDb(file);
  return db;
}

function isBusy(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return code?.startsWith('SQLITE_BUSY') === true || code?.startsWith('SQLITE_LOCKED') === true;
}
