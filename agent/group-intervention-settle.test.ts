import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { GroupInterventionStore } from '../core/surface/group-intervention.js';
import type { Room } from '../core/surface/room.js';
import type { TurnRecord } from '../core/turns/store.js';
import { drainPendingMoves, settleGroupText } from './group-intervention-settle.js';
import type { LoopDeps } from './loop/types.js';
import { makeGroupFeedbackTool } from './tools/group-feedback.js';

const ROOM: Room = {
  id: 'telegram:-100123',
  surface: 'telegram',
  place: 'group',
  tenant: 'group:telegram:-100123',
  sessionKey: 'telegram:-100123',
  audience: {
    kind: 'group',
    tenantId: 'group:telegram:-100123',
    ownerPresent: false,
    membersKnown: false,
  },
  modality: 'text',
  sensitivityCeiling: 'public',
  replyBudget: { softChars: 600, hardChars: 1200, maxMessages: 1, maxOutputTokens: 768 },
};

function record(over: Partial<TurnRecord> = {}): TurnRecord {
  return {
    id: 'turn-1',
    principal: {
      kind: 'member',
      connector: 'telegram',
      tenantId: 'group:telegram:-100123',
      externalId: '7001',
    },
    tenant: 'group:telegram:-100123',
    surface: 'telegram',
    sessionId: 'telegram:-100123',
    inputText: '@bot come sta?',
    providerLease: { model: 'm', checkpoint: null },
    taint: 2,
    counters: { room: ROOM } as TurnRecord['counters'],
    replyTo: {
      chatId: -100123,
      messageId: 9,
      channel: 'telegram:-100123',
      groupAddress: 'mention',
    },
    jobId: null,
    status: 'done',
    wakeAt: null,
    waitFor: null,
    claimedBy: null,
    claimedAt: null,
    claimToken: null,
    outcome: 'answered',
    delivery: 'pending',
    leaseIndex: 0,
    continuableReason: null,
    lifetime: {} as TurnRecord['lifetime'],
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
    ...over,
  };
}

function deps(
  store: GroupInterventionStore,
  send?: LoopDeps['sendOwnerPrivateMove'],
  now?: () => Date,
): LoopDeps {
  return {
    groupIntervention: store,
    sendOwnerPrivateMove: send,
    workMessageOwner: () => ({ userId: 4242, chatId: 4242 }),
    ...(now === undefined ? {} : { now }),
  } as LoopDeps;
}

describe('settleGroupText (#1315 wiring)', () => {
  it('move-private attempts the fixed DM once; replay does not resend', async () => {
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    const sent: Array<{ turnId: string; id: string; text: string; owner: number | null }> = [];
    const d = deps(store, async (turnId, id, text, owner) => {
      sent.push({ turnId, id, text, owner });
      return 'sent';
    });
    const text = 'GROUP_DECISION: move_private private_topic\nCANARY-DETAIL';
    const group = await settleGroupText(d, record(), text, 'answered', '@bot CANARY-QUOTE?');
    expect(group).not.toContain('CANARY');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain('CANARY-QUOTE');
    expect(sent[0]?.text).not.toContain('CANARY-DETAIL');
    // The journal's owner snapshot reaches the port for re-verification.
    expect(sent[0]?.owner).toBe(4242);
    expect(store.get('turn-1')?.dmStatus).toBe('sent');
    const again = await settleGroupText(d, record(), text, 'answered', '@bot CANARY-QUOTE?');
    expect(again).toBe(group);
    expect(sent).toHaveLength(1);
  });

  it('refused destination is terminal in the ledger, group still only deflects', async () => {
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    const d = deps(store, async () => 'refused');
    const group = await settleGroupText(
      d,
      record(),
      'GROUP_DECISION: move_private private_topic',
      'answered',
    );
    expect(group).toBe('Quella è roba sua, chiedi a lui.');
    expect(store.get('turn-1')?.dmStatus).toBe('refused');
    expect(store.pendingMoves()).toHaveLength(0);
  });

  it('429 retry-after persists: no flood inside the window, drain sends at deadline', async () => {
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    const t0 = new Date('2026-12-29T10:00:00.000Z');
    let clock = t0;
    let attempts = 0;
    const d = deps(
      store,
      async () => {
        attempts += 1;
        return attempts === 1
          ? { status: 'deferred' as const, retryAfterSeconds: 60 }
          : ('sent' as const);
      },
      () => clock,
    );
    await settleGroupText(d, record(), 'GROUP_DECISION: move_private private_topic', 'answered');
    expect(attempts).toBe(1);
    // Persisted next attempt = retry-after + 1s guard.
    expect(store.pendingMove('turn-1')?.nextAttemptAt).toBe('2026-12-29T10:01:01.000Z');
    expect(store.pendingMoves(20, t0)).toHaveLength(0);
    // Drain passes and settle replays inside the window attempt nothing.
    expect(await drainPendingMoves(d)).toEqual({
      attempted: 0,
      remaining: 1,
      nextAttemptAt: '2026-12-29T10:01:01.000Z',
    });
    await settleGroupText(d, record(), 'GROUP_DECISION: move_private private_topic', 'answered');
    expect(attempts).toBe(1);
    // At the deadline the drain sends exactly once.
    clock = new Date('2026-12-29T10:01:01.000Z');
    expect(await drainPendingMoves(d)).toEqual({
      attempted: 1,
      remaining: 0,
      nextAttemptAt: null,
    });
    expect(attempts).toBe(2);
    expect(store.get('turn-1')?.dmStatus).toBe('sent');
  });

  it('next attempt runs from send finish: a slow 429 does not eat the window', async () => {
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    let clock = new Date('2026-12-29T10:00:00.000Z');
    const d = deps(
      store,
      async () => {
        // The send itself takes 90s before Telegram answers 429.
        clock = new Date(clock.getTime() + 90_000);
        return { status: 'deferred' as const, retryAfterSeconds: 60 };
      },
      () => clock,
    );
    await settleGroupText(d, record(), 'GROUP_DECISION: move_private private_topic', 'answered');
    // Finish (10:01:30) + retry-after 60s + 1s guard — not start-based
    // 10:01:01, which would already be past and retry inside the window.
    expect(store.pendingMove('turn-1')?.nextAttemptAt).toBe('2026-12-29T10:02:31.000Z');
    expect(store.pendingMoves(20, clock)).toHaveLength(0);
  });

  it('drain picks each move with a fresh now: a window opening mid-pass is due', async () => {
    let clock = new Date('2026-12-29T10:00:00.000Z');
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'), () => clock);
    for (const turnId of ['a', 'b']) {
      store.settle({
        turnId,
        roomId: ROOM.id,
        tenantId: ROOM.tenant,
        addressKind: 'mention',
        text: 'GROUP_DECISION: move_private private_topic',
        quote: '@bot x?',
        ownerChatId: 4242,
      });
    }
    // b is inside its retry window when the pass starts.
    store.markMove('b', 'pending', { nextAttemptAt: '2026-12-29T10:00:30.000Z' });
    const sent: string[] = [];
    const d = deps(
      store,
      async (turnId) => {
        sent.push(turnId);
        if (turnId === 'a') {
          // a's send is slow: the clock passes b's deadline, then a
          // defers — its next attempt anchors to this finish instant.
          clock = new Date('2026-12-29T10:01:30.000Z');
          return { status: 'deferred' as const, retryAfterSeconds: 60 };
        }
        return 'sent' as const;
      },
      () => clock,
    );
    expect(await drainPendingMoves(d)).toEqual({
      attempted: 2,
      remaining: 1,
      nextAttemptAt: '2026-12-29T10:02:31.000Z',
    });
    expect(sent).toEqual(['a', 'b']);
    expect(store.get('b')?.dmStatus).toBe('sent');
  });

  it('non-answered endings strip machinery but record no verdict', async () => {
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    const out = await settleGroupText(
      deps(store),
      record(),
      'GROUP_DECISION: silence incidental_mention\nErrore diagnostico',
      'error',
    );
    expect(out).toBe('Errore diagnostico');
    expect(store.get('turn-1')).toBeNull();
  });

  it('job turns are not judged, but the declaration still strips', async () => {
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    const out = await settleGroupText(
      deps(store),
      record({ jobId: 'job-1' }),
      'GROUP_DECISION: silence incidental_mention\nroutine',
      'answered',
    );
    expect(out).toBe('routine');
    expect(store.listRecent()).toHaveLength(0);
  });

  it('deterministic refusal is failed, distinct from possibly_sent, terminal', async () => {
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    const d = deps(store, async () => 'failed');
    await settleGroupText(d, record(), 'GROUP_DECISION: move_private private_topic', 'answered');
    expect(store.get('turn-1')?.dmStatus).toBe('failed');
    expect(store.pendingMoves()).toHaveLength(0);
    const drained = await drainPendingMoves(d);
    expect(drained).toEqual({ attempted: 0, remaining: 0, nextAttemptAt: null });
  });

  it('drain cap is declared: attempted and remaining are recounted', async () => {
    let clock = new Date('2026-12-29T10:00:00.000Z');
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'), () => clock);
    const d = deps(
      store,
      async () => 'deferred',
      () => clock,
    );
    for (const id of ['a', 'b', 'c']) {
      await settleGroupText(
        d,
        record({ id }),
        'GROUP_DECISION: move_private private_topic',
        'answered',
      );
    }
    // 429-style deferrals stay pending behind their backoff; once due,
    // a capped pass says what is left and when the next retry is.
    clock = new Date(clock.getTime() + 60_000);
    expect(await drainPendingMoves(d, 2)).toEqual({
      attempted: 2,
      remaining: 3,
      nextAttemptAt: expect.any(String),
    });
    // The backlog past the cap is still DUE — the wake's immediate
    // schedule is what drains it, not the next update.
    expect(store.pendingMoves(20, clock)).toHaveLength(1);
  });
});

describe('group_feedback tool (#1315 4c)', () => {
  it('owner-private only; group room and member are refused', async () => {
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    store.settle({
      turnId: 't1',
      roomId: ROOM.id,
      tenantId: ROOM.tenant,
      addressKind: 'mention',
      text: 'GROUP_DECISION: speak addressed\nCiao a tutti, eccomi qui',
      quote: '@bot ciao',
    });
    const tool = makeGroupFeedbackTool(store);
    const ctx = (over: Record<string, unknown>) =>
      ({
        principal: { kind: 'owner', connector: 'telegram', externalId: '999' },
        tenant: 'host',
        room: { audience: { kind: 'owner-private' } },
        taint: () => 0,
        intrinsicTaint: () => 0,
        ...over,
      }) as never;
    const inGroup = await tool.handler({ verdict: 'too_much' }, ctx({ room: ROOM }));
    expect(inGroup.isError).toBe(true);
    const ok = await tool.handler({ verdict: 'too_much' }, ctx({}));
    expect(ok.isError).toBeUndefined();
    expect(store.get('t1')?.ownerVerdict).toBe('too_much');
  });
});
