import assert from 'node:assert/strict';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { isUpdateRequestId } from '../../../core/maintenance/update-requests.js';

export type FixtureUpdateOrigin = Readonly<{ ownerId: string; eventId: string }>;

type CandidateRow = {
  id: string;
  surface: string;
  owner_id: string;
  direct_address: string | null;
  event_id: string;
  channel: string;
  state: string;
  launch_attempts: number;
  repair_attempts: number;
  restart_requested: number;
};

/** Install a dispatch hold on the empty, disposable journal before accepting the test DM. */
export function holdFixtureWorkerLaunch(db: Database.Database): void {
  db.transaction(() => {
    assert.equal(db.prepare('SELECT count(*) FROM update_requests').pluck().get(), 0);
    // Abort a reservation while held. Returning zero changes would make the
    // production dispatcher mark the still-queued request as failed.
    db.exec(`
      CREATE TABLE fixture_1195_worker (slot INTEGER PRIMARY KEY CHECK (slot = 1), id TEXT NOT NULL);
      CREATE TRIGGER fixture_1195_launch BEFORE UPDATE OF launch_attempts, repair_attempts ON update_requests
      WHEN (NEW.launch_attempts > OLD.launch_attempts OR NEW.repair_attempts > OLD.repair_attempts)
        AND NOT EXISTS (SELECT 1 FROM fixture_1195_worker WHERE id = OLD.id)
      BEGIN
        SELECT RAISE(ABORT, 'Fixture worker launch held');
      END;
    `);
  }).immediate();
}

export function queuedFixtureRequest(db: Database.Database, expected: FixtureUpdateOrigin) {
  const rows = db
    .prepare(`
    SELECT id, surface, owner_id, direct_address, event_id, channel, state,
           launch_attempts, repair_attempts, restart_requested FROM update_requests LIMIT 2
  `)
    .all() as CandidateRow[];
  if (rows.length === 0) return null;
  assert.equal(rows.length, 1, 'More than one fixture receipt');
  const row = rows[0];
  assert.ok(row && isUpdateRequestId(row.id), 'Invalid fixture request ID');
  assert.equal(row.surface, 'telegram');
  assert.equal(row.owner_id, expected.ownerId);
  assert.equal(row.direct_address, expected.ownerId);
  assert.equal(row.event_id, expected.eventId);
  assert.equal(row.channel, 'dev');
  assert.equal(row.state, 'queued');
  assert.equal(row.launch_attempts, 0);
  assert.equal(row.repair_attempts, 0);
  assert.equal(row.restart_requested, 0);
  return row.id;
}

/** Arm only the receipt still held after installing its exact test unit drop-in. */
export async function configureFixtureWorker(
  db: Database.Database,
  expected: FixtureUpdateOrigin,
  unitDir: string,
  install: (unit: string, directory: string) => Promise<void>,
) {
  const id = queuedFixtureRequest(db, expected);
  assert.ok(id, 'No held fixture worker receipt');
  const unit = `muffin-update-${id}.service`;
  await install(unit, join(unitDir, `${unit}.d`));
  db.transaction(() => {
    assert.equal(queuedFixtureRequest(db, expected), id);
    db.prepare('INSERT INTO fixture_1195_worker (slot, id) VALUES (1, ?)').run(id);
  }).immediate();
  return id;
}
