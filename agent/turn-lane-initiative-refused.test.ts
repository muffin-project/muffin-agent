import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { InitiativeStore } from '../core/scheduler/initiative.js';
import type { LoopDeps } from './loop.js';
import { makeLaneRunner } from './turn-lane.js';

/**
 * #1329 refused resume: a preparation the lane cannot resume is
 * recorded silence in the diary and the refusal detail is never
 * delivered to the owner — unsolicited diagnostics are what the
 * initiative gate exists to prevent.
 */
describe('refused resume of an initiative preparation', () => {
  it('continuable prepare: no detail delivered, diary silence recorded', async () => {
    const db = new DatabaseCtor(':memory:');
    const initiative = new InitiativeStore(db, () => new Date('2026-06-15T19:00:00Z'));
    initiative.claim({
      kind: 'evening',
      localDate: '2026-06-15',
      verdict: 'prepare',
      reason: 'concrete_signal',
      signalIds: ['commitment:s:1:2026-06-16T07:00:00.000Z'],
      jobId: 'job-1',
      source: 'quiet_hours',
    });
    const record = {
      id: 'turn-1',
      jobId: 'job-1',
      status: 'continuable',
      outcome: null,
      replyTo: { channel: 'telegram', chatId: 1 },
      surface: 'telegram',
      principal: { kind: 'owner' },
      counters: {},
      continuableReason: { class: 'budget' },
      projectSelection: undefined,
      ownerQuestionFinal: false,
    };
    const delivered = vi.fn();
    const deps = {
      profile: {},
      initiative,
      jobs: { get: () => ({ channel: 'telegram' }) },
      turns: { get: () => record, delivered },
    } as unknown as LoopDeps;
    const deliver = vi.fn(async () => {});
    const run = makeLaneRunner(deps, deliver as never);
    const outcome = await run('turn-1');
    expect(outcome).toHaveProperty('refused');
    expect(deliver).not.toHaveBeenCalled();
    expect(initiative.get('evening', '2026-06-15')).toMatchObject({
      verdict: 'silence',
      reason: 'error',
    });
    expect(delivered).toHaveBeenCalledWith('turn-1', null);
    db.close();
  });

  /**
   * `claimed` is not a refusal this process owns: another process
   * holds the turn and its final settles the diary and the delivery.
   * The loser must neither deliver the claimed detail (a duplicate
   * diagnostic next to the winner's real final) nor mark the row's
   * delivery — `delivered(turnId, null)` closes a still-pending
   * delivery as "no separate reply", so the winner's share would be
   * reconciled away undelivered while the diary says share.
   */
  async function claimedLane(role: 'prepare' | 'brief' | null) {
    const db = new DatabaseCtor(':memory:');
    const initiative = new InitiativeStore(db, () => new Date('2026-06-15T19:00:00Z'));
    if (role !== null) {
      initiative.claim({
        kind: 'evening',
        localDate: '2026-06-15',
        verdict: role === 'prepare' ? 'prepare' : 'share',
        reason: role === 'prepare' ? 'concrete_signal' : 'armed_routine',
        signalIds: ['commitment:s:1:2026-06-16T07:00:00.000Z'],
        jobId: 'job-1',
        role,
        source: 'quiet_hours',
      });
    }
    const record = {
      id: 'turn-1',
      jobId: role === null ? null : 'job-1',
      status: 'waiting',
      outcome: null,
      delivery: 'pending',
      replyTo: { channel: 'telegram', chatId: 1 },
      surface: 'telegram',
      principal: { kind: 'owner' },
      counters: { contextBuilt: true },
      providerLease: { model: 'm' },
      waitFor: null,
      wakeAt: null,
      continuableReason: null,
      projectSelection: undefined,
      ownerQuestionFinal: false,
    };
    const delivered = vi.fn();
    const deps = {
      profile: {},
      model: 'm',
      initiative,
      jobs: { get: () => ({ channel: 'telegram' }) },
      turns: { get: () => record, claim: () => null, delivered },
    } as unknown as LoopDeps;
    const deliver = vi.fn(async () => {});
    const outcome = await makeLaneRunner(deps, deliver as never)('turn-1');
    return { db, initiative, outcome, deliver, delivered };
  }

  it('claimed prepare: loser delivers nothing, marks nothing, diary stays open', async () => {
    const { db, initiative, outcome, deliver, delivered } = await claimedLane('prepare');
    expect(outcome).toHaveProperty('refused');
    expect(deliver).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    expect(initiative.get('evening', '2026-06-15')).toMatchObject({ verdict: 'prepare' });
    db.close();
  });

  it('claimed brief: loser delivers no claimed detail, marks nothing', async () => {
    const { db, outcome, deliver, delivered } = await claimedLane('brief');
    expect(outcome).toHaveProperty('refused');
    expect(deliver).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    db.close();
  });

  it('claimed owner turn: loser delivers no claimed detail, marks nothing', async () => {
    const { db, outcome, deliver, delivered } = await claimedLane(null);
    expect(outcome).toHaveProperty('refused');
    expect(deliver).not.toHaveBeenCalled();
    expect(delivered).not.toHaveBeenCalled();
    db.close();
  });
});
