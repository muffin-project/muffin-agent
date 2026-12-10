import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { UpdateRequestStore } from './update-requests.js';
import {
  executeUpdateRequest,
  type ManagedUpdateWorker,
  settleUpdateRequest,
} from './update-worker.js';

const previous = 'b'.repeat(40);
const target = 'a'.repeat(40);

function request(db: Database.Database, eventId = '20') {
  const store = new UpdateRequestStore(db);
  const admitted = store.submit(
    {
      surface: 'discord',
      principal: { kind: 'owner', connector: 'discord', externalId: '5' },
      eventId,
      directAddress: '50',
      authored: true,
    },
    'dev',
  );
  if (admitted.kind !== 'queued') throw new Error('test request was not queued');
  return { store, receipt: admitted.receipt };
}

describe('managed update worker', () => {
  it('reserves one exact candidate before the external effect and settles only after verified restart', async () => {
    const db = new Database(':memory:');
    try {
      const { store, receipt } = request(db);
      let activated = false;
      let ready = false;
      const install: ManagedUpdateWorker['install'] = vi.fn((channel, guard) => {
        expect(channel).toBe('dev');
        guard({ previousSha: previous, targetSha: target });
        expect(store.byId(receipt.id)).toMatchObject({ state: 'running', targetSha: target });
        activated = true;
        return { code: 0, installedSha: target };
      });
      const restart = vi.fn(async () => {
        expect(store.byId(receipt.id)).toMatchObject({ state: 'pending_restart' });
        ready = true;
        return target;
      });
      const worker: ManagedUpdateWorker = {
        ownerIsCurrent: () => true,
        observeInstallation: async () => ({
          activeLauncherSha: activated ? target : previous,
          runningReadySha: ready ? target : previous,
          metadata: activated ? 'target' : 'previous',
        }),
        install,
        restart,
      };
      await Promise.all([
        executeUpdateRequest(store, receipt.id, worker),
        executeUpdateRequest(store, receipt.id, worker),
      ]);
      expect(install).toHaveBeenCalledOnce();
      expect(restart).toHaveBeenCalledWith(target);
      expect(store.byId(receipt.id)?.state).toBe('succeeded');
    } finally {
      db.close();
    }
  });

  it('checks private ownership again before activating a candidate', async () => {
    const db = new Database(':memory:');
    try {
      const { store, receipt } = request(db);
      const switched = vi.fn();
      await executeUpdateRequest(store, receipt.id, {
        ownerIsCurrent: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false),
        observeInstallation: async () => ({
          activeLauncherSha: previous,
          runningReadySha: previous,
          metadata: 'previous',
        }),
        install: (_channel, guard) => {
          guard({ previousSha: previous, targetSha: target });
          switched();
          return { code: 0, installedSha: target };
        },
        restart: vi.fn(async () => null),
      });
      expect(switched).not.toHaveBeenCalled();
      expect(store.byId(receipt.id)).toMatchObject({ state: 'failed', targetSha: null });
    } finally {
      db.close();
    }
  });

  it('leaves the request pending if the gateway came back running the other build', async () => {
    const db = new Database(':memory:');
    try {
      const { store, receipt } = request(db);
      let activated = false;
      await executeUpdateRequest(store, receipt.id, {
        ownerIsCurrent: () => true,
        observeInstallation: async () => ({
          activeLauncherSha: activated ? target : previous,
          runningReadySha: previous,
          metadata: activated ? 'target' : 'previous',
        }),
        install: (_channel, guard) => {
          guard({ previousSha: previous, targetSha: target });
          activated = true;
          return { code: 0, installedSha: target };
        },
        restart: async () => previous,
      });
      expect(store.byId(receipt.id)?.state).toBe('pending_restart');
    } finally {
      db.close();
    }
  });

  it('can recover a pending supervised restart once without restaging the release', async () => {
    const db = new Database(':memory:');
    try {
      const { store, receipt } = request(db);
      expect(store.claim(receipt.id)).toBe(true);
      expect(store.planActivation(receipt.id, previous, target)).toBe(true);
      const restart = vi.fn(async () => null);
      const worker = {
        ownerIsCurrent: () => true,
        observeInstallation: async () => ({
          activeLauncherSha: target,
          runningReadySha: previous,
          metadata: 'target' as const,
        }),
        restart,
      };
      await settleUpdateRequest(store, receipt.id, worker, true);
      await settleUpdateRequest(store, receipt.id, worker, true);
      expect(restart).toHaveBeenCalledOnce();
      expect(store.byId(receipt.id)?.state).toBe('pending_restart');
    } finally {
      db.close();
    }
  });
});
