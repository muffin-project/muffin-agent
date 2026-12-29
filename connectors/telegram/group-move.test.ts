import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { drainPendingMoves } from '../../agent/group-intervention-settle.js';
import type { LoopDeps } from '../../agent/loop/types.js';
import { GroupInterventionStore } from '../../core/surface/group-intervention.js';
import type { Room } from '../../core/surface/room.js';
import type { TurnRecord } from '../../core/turns/store.js';
import { TelegramError } from './api.js';
import { TelegramConnector } from './connector.js';
import { TelegramDeliveryStore } from './delivery.js';

/**
 * #1315 move-private DM at the connector seam: the journal's owner
 * snapshot is re-verified before the first attempt — a pairing that
 * changed since the verdict refuses terminally and sends nothing —
 * and 429 / deterministic refusal stay distinct from possibly_sent.
 */

const GROUP_CHAT = -100123;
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

function turn(): TurnRecord {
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
    inputText: '@bot x?',
    providerLease: { model: 'm', checkpoint: null },
    taint: 2,
    counters: { room: ROOM } as TurnRecord['counters'],
    replyTo: { chatId: GROUP_CHAT, messageId: 9, channel: 'telegram:-100123' },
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
  };
}

const KEY = 'a'.repeat(64);

function harness(owner: number, script: Array<'ok' | number>) {
  const db = new DatabaseCtor(':memory:');
  const sent: Array<{ chatId: number; text: string }> = [];
  let i = 0;
  const deps = {
    loop: {
      turns: { get: (id: string) => (id === 'turn-1' ? turn() : null) },
      workMessageOwner: () => ({ userId: owner, chatId: owner }),
      decide: () => ({ effect: 'allow' }),
    },
    delivery: new TelegramDeliveryStore(db),
    api: {
      sendMessage: async (chatId: number, text: string) => {
        const step = script[i++] ?? 'ok';
        if (step !== 'ok')
          throw new TelegramError(step, `errore ${step}`, step === 429 ? 45 : undefined);
        sent.push({ chatId, text });
        return { message_id: sent.length };
      },
    },
    config: { token: 't', ownerUserId: owner, ownerChatId: owner },
    now: () => new Date('2026-12-29T10:00:00.000Z'),
  };
  const connector = new TelegramConnector(deps as never);
  return { connector, sent, delivery: deps.delivery };
}

describe('sendOwnerPrivateMove (#1315)', () => {
  it('pairing changed before the first attempt: terminal refusal, nothing sent', async () => {
    // Journal snapshot was owner 1111; the paired owner is now 2222.
    const h = harness(2222, ['ok']);
    const outcome = await h.connector.sendOwnerPrivateMove('turn-1', KEY, 'dm', 1111);
    expect(outcome).toBe('refused');
    expect(h.sent).toHaveLength(0);
    expect(h.delivery.parts(`group-private:${KEY}`, 0)).toHaveLength(0);
  });

  it('no snapshot (legacy journal): refused, nothing sent', async () => {
    const h = harness(4242, ['ok']);
    expect(await h.connector.sendOwnerPrivateMove('turn-1', KEY, 'dm', null)).toBe('refused');
    expect(h.sent).toHaveLength(0);
  });

  it('matching snapshot sends to the snapshotted owner chat', async () => {
    const h = harness(4242, ['ok']);
    expect(await h.connector.sendOwnerPrivateMove('turn-1', KEY, 'dm', 4242)).toBe('sent');
    expect(h.sent).toEqual([{ chatId: 4242, text: 'dm' }]);
  });

  it('429 is deferred with its retry-after (provably unsent) and the retry sends', async () => {
    const h = harness(4242, [429, 'ok']);
    expect(await h.connector.sendOwnerPrivateMove('turn-1', KEY, 'dm', 4242)).toEqual({
      status: 'deferred',
      retryAfterSeconds: 45,
    });
    expect(h.sent).toHaveLength(0);
    expect(await h.connector.sendOwnerPrivateMove('turn-1', KEY, 'dm', 4242)).toBe('sent');
    expect(h.sent).toHaveLength(1);
  });

  it('deterministic 403 is failed, distinct from possibly_sent', async () => {
    const h = harness(4242, [403]);
    expect(await h.connector.sendOwnerPrivateMove('turn-1', KEY, 'dm', 4242)).toBe('failed');
    expect(h.sent).toHaveLength(0);
  });

  it('wake timer fires at the persisted next-attempt deadline', () => {
    vi.useFakeTimers();
    try {
      const h = harness(4242, ['ok']);
      const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
      store.settle({
        turnId: 'turn-1',
        roomId: ROOM.id,
        tenantId: ROOM.tenant,
        addressKind: 'mention',
        text: 'GROUP_DECISION: move_private private_topic',
        quote: '@bot x?',
        ownerChatId: 4242,
      });
      store.markMove('turn-1', 'pending', { nextAttemptAt: '2026-12-29T10:00:05.000Z' });
      const connector = h.connector as unknown as {
        deps: { loop: Record<string, unknown> };
        armMoveWake: () => void;
        scheduleDrain: () => void;
      };
      connector.deps.loop['groupIntervention'] = store;
      connector.deps.loop['sendOwnerPrivateMove'] = h.connector.sendOwnerPrivateMove;
      const drain = vi.fn();
      connector.scheduleDrain = drain;
      connector.armMoveWake();
      vi.advanceTimersByTime(4_999);
      expect(drain).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(drain).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  function wireWake(
    h: ReturnType<typeof harness>,
    store: GroupInterventionStore,
  ): { armMoveWake: () => void; drain: ReturnType<typeof vi.fn> } {
    const connector = h.connector as unknown as {
      deps: { loop: Record<string, unknown> };
      armMoveWake: () => void;
      scheduleDrain: () => void;
    };
    connector.deps.loop['groupIntervention'] = store;
    connector.deps.loop['sendOwnerPrivateMove'] = h.connector.sendOwnerPrivateMove;
    const drain = vi.fn();
    connector.scheduleDrain = drain;
    return { armMoveWake: () => connector.armMoveWake(), drain };
  }

  function settleMove(store: GroupInterventionStore, turnId: string): void {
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

  it('backlog past the drain cap is due: wake schedules the next pass immediately', async () => {
    const h = harness(4242, ['ok']);
    const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
    for (const turnId of ['a', 'b', 'c']) settleMove(store, turnId);
    // A capped pass sends two; the third stays pending and due.
    const drained = await drainPendingMoves(
      {
        groupIntervention: store,
        sendOwnerPrivateMove: async () => 'sent',
        now: () => new Date('2026-12-29T10:00:00.000Z'),
      } as unknown as LoopDeps,
      2,
    );
    expect(drained).toEqual({ attempted: 2, remaining: 1, nextAttemptAt: null });
    const { armMoveWake, drain } = wireWake(h, store);
    armMoveWake();
    // Immediate, no timer and no update needed.
    expect(drain).toHaveBeenCalledTimes(1);
    // The same due head with no attempt recorded does not re-schedule:
    // a drain that cannot move it must not spin against the journal.
    armMoveWake();
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it('deferral settled on the turn lane wakes at its deadline via the lane door', async () => {
    vi.useFakeTimers();
    try {
      const h = harness(4242, ['ok']);
      const store = new GroupInterventionStore(new DatabaseCtor(':memory:'));
      settleMove(store, 'turn-1');
      // The lane's settle attempt deferred (429): future next attempt,
      // and no connector settle callback ever ran for this turn.
      store.markMove('turn-1', 'pending', { nextAttemptAt: '2026-12-29T10:00:05.000Z' });
      const { drain } = wireWake(h, store);
      // The lane delivers the deflection through deliverTo.
      await h.connector.deliverTo('turn-1', { chatId: GROUP_CHAT }, 'Quella è roba sua.');
      expect(drain).not.toHaveBeenCalled();
      vi.advanceTimersByTime(4_999);
      expect(drain).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(drain).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
