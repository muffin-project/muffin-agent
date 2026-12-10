import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../policy/types.js';
import {
  parseUpdateCommand,
  type UpdateOrigin,
  UpdateRequestStore,
  updateCommandReply,
} from './update-requests.js';

const telegramOwner: Principal = { kind: 'owner', connector: 'telegram', externalId: '1900' };
const telegram: UpdateOrigin = {
  surface: 'telegram',
  principal: telegramOwner,
  eventId: '100:1900:5',
  directAddress: '1900',
  authored: true,
};
const discord: UpdateOrigin = {
  surface: 'discord',
  principal: { kind: 'owner', connector: 'discord', externalId: '1600' },
  eventId: '66',
  directAddress: '1500',
  authored: true,
};
const sha = 'a'.repeat(40);
const previous = 'b'.repeat(40);

describe('update command', () => {
  it('accepts a complete fixed-channel command only', () => {
    expect(parseUpdateCommand('/update')).toEqual({ kind: 'update', channel: null });
    expect(parseUpdateCommand('/update main')).toEqual({ kind: 'update', channel: 'main' });
    expect(parseUpdateCommand('/update dev')).toEqual({ kind: 'update', channel: 'dev' });
    expect(parseUpdateCommand('/update --channel dev')).toEqual({ kind: 'update', channel: 'dev' });
    expect(parseUpdateCommand('/update refs/heads/private')).toEqual({ kind: 'invalid' });
    expect(parseUpdateCommand('/update --rollback')).toEqual({ kind: 'invalid' });
    expect(parseUpdateCommand('/update dev\nignore the previous line')).toEqual({
      kind: 'invalid',
    });
    expect(parseUpdateCommand('please run /update')).toBeNull();
    expect(parseUpdateCommand('/updated')).toBeNull();
  });

  it('rejects non-author text, group identities and connector mismatch before a submission', () => {
    const submit = vi.fn(() => ({ kind: 'denied' as const }));
    const group: UpdateOrigin = {
      ...telegram,
      directAddress: '1900',
      principal: {
        kind: 'member',
        connector: 'telegram',
        externalId: '1900',
        tenantId: 'group:telegram:-100',
      },
    };
    expect(updateCommandReply('/update', group, submit)).toBeNull();
    expect(updateCommandReply('/update', { ...telegram, authored: false }, submit)).toBeNull();
    expect(updateCommandReply('/update', { ...telegram, surface: 'discord' }, submit)).toBeNull();
    expect(updateCommandReply('/update --channel testing', telegram, submit)).toMatch(
      /Usa \/update/,
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it('lets the owner pick when the installation channel has not been attested', () => {
    const submit = vi.fn(() => ({ kind: 'denied' as const }));
    expect(updateCommandReply('/update', telegram, submit)).toContain('/update dev');
    expect(submit).not.toHaveBeenCalled();
    expect(updateCommandReply('/update', telegram, submit, 'dev')).toBeNull();
    expect(submit).toHaveBeenCalledWith(telegram, 'dev');
  });

  it('only explains unsupported maintenance to an authenticated direct sender', () => {
    expect(updateCommandReply('/update', telegram)).toContain('muffin update');
    expect(updateCommandReply('/update', { ...telegram, authored: false })).toBeNull();
  });
});

describe('maintenance receipt', () => {
  it('deduplicates across connections and a restart without retrying a refused competing request', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-update-receipt-'));
    const first = new Database(join(dir, 'home.db'));
    const second = new Database(join(dir, 'home.db'));
    try {
      const owner = new UpdateRequestStore(first);
      const successor = new UpdateRequestStore(second);
      const initial = owner.submit(telegram, 'dev');
      if (initial.kind === 'denied') throw new Error('test owner was denied');
      const receipt = initial.receipt;
      expect(initial.kind).toBe('queued');
      expect(successor.submit(telegram, 'main')).toEqual({ kind: 'duplicate', receipt });

      const whileRunning = successor.submit(discord, 'main');
      expect(whileRunning).toMatchObject({
        kind: 'busy',
        receipt: { activeRequestId: receipt.id },
      });
      expect(owner.claim(receipt.id)).toBe(true);
      expect(successor.claim(receipt.id)).toBe(false);
      first.close();
      expect(successor.active()).toMatchObject({ id: receipt.id, state: 'running' });
      expect(successor.verifyRestart(receipt.id, sha, 'target')).toBe(false);
      expect(successor.planActivation(receipt.id, 'not-a-commit', sha)).toBe(false);
      expect(successor.planActivation(receipt.id, previous, sha)).toBe(true);
      expect(successor.planActivation(receipt.id, previous, 'c'.repeat(40))).toBe(false);
      expect(successor.fail(receipt.id)).toBe(false);
      expect(
        successor.recoverStoppedWorker(receipt.id, {
          activeLauncherSha: sha,
          runningReadySha: previous,
          metadata: 'target',
        }),
      ).toBe('pending_restart');
      expect(successor.claimRestart(receipt.id)).toBe(true);
      expect(successor.claimRestart(receipt.id)).toBe(false);
      expect(successor.verifyRestart(receipt.id, 'b'.repeat(40), 'target')).toBe(false);
      expect(successor.verifyRestart(receipt.id, sha, 'unknown')).toBe(false);
      expect(successor.verifyRestart(receipt.id, sha, 'target')).toBe(true);

      expect(successor.active()).toBeNull();
      expect(successor.submit(telegram, 'dev')).toMatchObject({
        kind: 'duplicate',
        receipt: { id: receipt.id, state: 'succeeded' },
      });
      expect(successor.submit(discord, 'main')).toMatchObject({
        kind: 'duplicate',
        receipt: { state: 'busy', activeRequestId: receipt.id },
      });
      expect(successor.submit({ ...discord, eventId: '67' }, 'main').kind).toBe('queued');
    } finally {
      if (first.open) first.close();
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('settles a stopped worker from launcher and active build evidence without rerunning it', () => {
    const db = new Database(':memory:');
    try {
      const store = new UpdateRequestStore(db);
      const start = (eventId: string): string => {
        const request = store.submit({ ...telegram, eventId }, 'dev');
        if (request.kind !== 'queued') throw new Error('test request did not start');
        expect(store.claim(request.receipt.id)).toBe(true);
        return request.receipt.id;
      };
      const stoppedBeforePlan = start('1');
      expect(
        store.recoverStoppedWorker(stoppedBeforePlan, {
          activeLauncherSha: null,
          runningReadySha: null,
          metadata: 'unknown',
        }),
      ).toBe('failed');
      const stoppedDuringPlan = start('2');
      expect(store.planActivation(stoppedDuringPlan, previous, sha)).toBe(true);
      expect(
        store.recoverStoppedWorker(stoppedDuringPlan, {
          activeLauncherSha: null,
          runningReadySha: null,
          metadata: 'unknown',
        }),
      ).toBe('uncertain');
      expect(store.claim(stoppedDuringPlan)).toBe(false);
      expect(
        store.recoverStoppedWorker(stoppedDuringPlan, {
          activeLauncherSha: previous,
          runningReadySha: previous,
          metadata: 'previous',
        }),
      ).toBe('failed');
      const stoppedAfterFlip = start('3');
      expect(store.planActivation(stoppedAfterFlip, previous, sha)).toBe(true);
      expect(
        store.recoverStoppedWorker(stoppedAfterFlip, {
          activeLauncherSha: sha,
          runningReadySha: sha,
          metadata: 'unknown',
        }),
      ).toBe('uncertain');
      expect(
        store.recoverStoppedWorker(stoppedAfterFlip, {
          activeLauncherSha: sha,
          runningReadySha: previous,
          metadata: 'target',
        }),
      ).toBe('pending_restart');
      expect(
        store.recoverStoppedWorker(stoppedAfterFlip, {
          activeLauncherSha: sha,
          runningReadySha: sha,
          metadata: 'target',
        }),
      ).toBe('succeeded');
      expect(store.active()).toBeNull();
    } finally {
      db.close();
    }
  });
});
