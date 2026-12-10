import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { deliverUpdateResults } from './update-notify.js';
import { UpdateRequestStore } from './update-requests.js';

it('retains the exact private origin and never replays an uncertain completion', async () => {
  const db = new Database(':memory:');
  try {
    const store = new UpdateRequestStore(db);
    const req = store.submit(
      {
        surface: 'discord',
        principal: { kind: 'owner', connector: 'discord', externalId: '4' },
        eventId: '33',
        directAddress: '50',
        authored: true,
      },
      'dev',
    );
    if (req.kind !== 'queued') throw new Error('test request was not queued');
    for (let n = 0; n < 3; n++) expect(store.reserveLaunch(req.receipt.id)).toBe(true);
    expect(store.reserveLaunch(req.receipt.id)).toBe(false);
    expect(store.fail(req.receipt.id)).toBe(true);
    const local = vi.fn(async () => ({ delivered: true as const }));
    await deliverUpdateResults(store, true, local);
    expect(local).not.toHaveBeenCalled();
    const send = vi
      .fn()
      .mockResolvedValueOnce({ delivered: false, status: 'deferred', why: 'starting' })
      .mockResolvedValueOnce({
        delivered: false,
        status: 'possibly_sent',
        why: 'connection ended',
      });
    await deliverUpdateResults(store, false, send);
    await deliverUpdateResults(store, false, send);
    await deliverUpdateResults(store, false, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(
      { surface: 'discord', ownerId: '4', eventId: '33', directAddress: '50' },
      'Non sono riuscito a completare l’aggiornamento.',
    );
  } finally {
    db.close();
  }
});
