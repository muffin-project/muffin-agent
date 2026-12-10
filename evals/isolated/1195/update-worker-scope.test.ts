import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  type UpdateOrigin,
  UpdateRequestStore,
} from '../../../core/maintenance/update-requests.js';
import { configureFixtureWorker, holdFixtureWorkerLaunch } from './update-worker-scope.js';

const expected = { ownerId: '999', eventId: '42:999:10' };

function origin(eventId = expected.eventId): UpdateOrigin {
  return {
    surface: 'telegram',
    principal: { kind: 'owner', connector: 'telegram', externalId: expected.ownerId },
    eventId,
    directAddress: expected.ownerId,
    authored: true,
  };
}

function fixture(held = true) {
  const root = mkdtempSync(join(tmpdir(), 'muffin-1195-worker-scope-'));
  const journal = join(root, 'requests.sqlite');
  const db = new Database(journal);
  const gateway = new Database(journal);
  const store = new UpdateRequestStore(gateway);
  const units = join(root, 'units');
  mkdirSync(units);
  onTestFinished(() => {
    gateway.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  if (held) holdFixtureWorkerLaunch(db);
  return { db, store, units };
}

function submit(store: UpdateRequestStore, event?: string) {
  const result = store.submit(origin(event), 'dev');
  if (result.kind === 'denied') throw new Error('Fixture admission denied');
  return result.receipt.id;
}

describe('exact update fixture worker drop-in', () => {
  it('withholds launch until only the admitted unit is configured and leaves a second worker intact', async () => {
    const held = fixture();
    const other = fixture(false);
    const second = submit(other.store);
    const neighborUnit = join(held.units, `muffin-update-${second}.service.d`);
    const neighborFile = join(neighborUnit, 'neighbor.conf');
    mkdirSync(neighborUnit);
    writeFileSync(neighborFile, '[Service]\n# unrelated fixture\n');
    const untouched = readFileSync(neighborFile);

    const first = submit(held.store);
    expect(() => held.store.reserveLaunch(first)).toThrow(/Fixture worker launch held/);
    expect(held.store.byId(first)?.state).toBe('queued');
    const install = vi.fn(async (_unit: string, directory: string) => {
      mkdirSync(directory);
      writeFileSync(join(directory, '1195-fixture.conf'), '[Service]\n');
      expect(() => held.store.reserveLaunch(first)).toThrow(/Fixture worker launch held/);
    });
    await expect(configureFixtureWorker(held.db, expected, held.units, install)).resolves.toBe(
      first,
    );
    const firstUnit = `muffin-update-${first}.service`;
    expect(install).toHaveBeenCalledExactlyOnceWith(firstUnit, join(held.units, `${firstUnit}.d`));
    expect(readdirSync(neighborUnit)).toEqual(['neighbor.conf']);
    expect(readFileSync(neighborFile)).toEqual(untouched);
    expect(other.store.byId(second)?.state).toBe('queued');
    expect(other.store.reserveLaunch(second)).toBe(true);
    expect(held.store.reserveLaunch(first)).toBe(true);
    held.store.fail(first);
    const later = submit(held.store, '42:999:12');
    expect(() => held.store.reserveLaunch(later)).toThrow(/Fixture worker launch held/);
    expect(() =>
      held.db.prepare('UPDATE update_requests SET repair_attempts = 1 WHERE id = ?').run(later),
    ).toThrow(/Fixture worker launch held/);
  });

  it('does not configure an unmatched or ambiguous journal', async () => {
    const { db, store, units } = fixture();
    const first = submit(store, '42:999:11');
    const install = vi.fn(async () => {});
    await expect(configureFixtureWorker(db, expected, units, install)).rejects.toThrow();
    submit(store);
    await expect(configureFixtureWorker(db, expected, units, install)).rejects.toThrow(
      /More than one fixture receipt/,
    );
    expect(install).not.toHaveBeenCalled();
    expect(() => store.reserveLaunch(first)).toThrow(/Fixture worker launch held/);
  });

  it('keeps launch held if the receipt set changes during unit setup', async () => {
    const { db, store, units } = fixture();
    const first = submit(store);
    await expect(
      configureFixtureWorker(db, expected, units, async () => {
        submit(store, '42:999:11');
      }),
    ).rejects.toThrow(/More than one fixture receipt/);
    expect(() => store.reserveLaunch(first)).toThrow(/Fixture worker launch held/);
    expect(store.byId(first)?.state).toBe('queued');
  });
});
