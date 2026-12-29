import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { Embedder } from '../../core/memory/embed.js';
import { MemoryStore } from '../../core/memory/store.js';
import { VectorIndex } from '../../core/memory/vectors.js';
import { createDecide } from '../../core/policy/decide.js';
import { POLICY_FLOOR } from '../../core/policy/matrix.js';
import { SessionStore } from '../../core/session/store.js';
import { identify } from '../../core/surface/types.js';
import { JsonlExporter, SimpleTracer } from '../../core/tracing/tracer.js';
import { TurnStore } from '../../core/turns/store.js';
import { TodoStore } from '../../core/turns/todo.js';
import { type LoopDeps, runTurn } from '../loop.js';
import { CONSERVATIVE } from '../profiles/profile.js';
import type { ChatCall, ChatResult, Provider } from '../providers/types.js';

/**
 * #1308 wiring falsification on the real turn path: canaries seeded in
 * compiled state, a pinned fact, the owner system prompt and main
 * history must be present in main AND side transcripts, and absent
 * from group / group-topic / direct-unverified / routine-to-others
 * provider transcripts. Removing the room gate (or mapping a group
 * room to owner-private, or collapsing the side session to `owner`)
 * turns these red. Asserted on the provider transcript, never only on
 * the model's output.
 */

const NOW = () => new Date('2026-12-29T10:00:00.000Z');
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const OWNER = '4242';

class FakeEmbedder implements Embedder {
  readonly id = 'fake:v1';
  readonly dimensions = 4;
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map(() => Float32Array.from([1, 0, 0, 0]));
  }
}

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly seen: ChatCall[] = [];
  private i = 0;
  constructor(private readonly script: string[]) {}
  async chat(request: ChatCall): Promise<ChatResult> {
    this.seen.push({ ...request, messages: [...request.messages] });
    const text = this.script[this.i++] ?? 'ok';
    return { text, toolCalls: [], stopReason: 'end', usage, model: 'test-model' };
  }
}

function world(script: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-room-'));
  const db = new DatabaseCtor(':memory:');
  const memDb = new DatabaseCtor(':memory:');
  const memStore = new MemoryStore(memDb);
  const provider = new Scripted(script);
  const deps: LoopDeps = {
    provider,
    profile: CONSERVATIVE,
    model: 'test-model',
    tools: [],
    capabilities: new Map(),
    decide: createDecide({
      matrix: POLICY_FLOOR,
      capabilities: new Map(),
      budgetExhausted: () => false,
      hardened: true,
    }),
    tracer: new SimpleTracer(new JsonlExporter(home)),
    sessions: new SessionStore(home),
    turns: new TurnStore(db),
    todos: new TodoStore(db),
    budgetExhausted: () => false,
    systemPrompts: {
      owner: 'Sei Muffin. CANARY-owner-overlay',
      group: 'Sei Muffin, ospite in gruppo.',
    },
    now: NOW,
    memory: {
      store: memStore,
      recall: { store: memStore, vectors: new VectorIndex(memDb, new FakeEmbedder()) },
    },
    state: memStore.state,
    workMessageOwner: () => ({ userId: 4242, chatId: 4242 }),
  };
  // Seed host state canaries + a pinned fact.
  const episodeId = memStore.addEpisode({
    tenantId: 'host',
    connector: 'telegram',
    threadKey: 'owner',
    role: 'user',
    kind: 'message',
    content: 'fixture',
    trustTier: 0,
    createdAt: NOW().toISOString(),
  });
  const dims = [
    ['activity', 'working'],
    ['inner_state', 'tired'],
    ['place', 'CANARY-place-label'],
    ['company', 'CANARY-company-label'],
    ['commitments', 'CANARY-commitments-label'],
  ] as const;
  for (const [dimension, label] of dims) {
    memStore.state.assertState(
      {
        tenantId: 'host',
        subject: 'owner',
        dimension,
        value: { label, detail: `CANARY-${dimension}-detail` },
        sourceKind: 'said',
        sourceEpisodeIds: [episodeId],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW(),
    );
  }
  const subjectId = memStore.upsertEntity('host', 'owner', 'person', NOW().toISOString());
  memStore.addFact({
    tenantId: 'host',
    subjectId,
    predicate: 'secret_note',
    objectValue: 'CANARY-pinned-fact',
    recordedAt: NOW().toISOString(),
    episodeId,
    trustTier: 0,
    confidence: 1,
    pinned: true,
    extractionV: 1,
  });
  return { deps, provider, memStore };
}

const transcript = (call: ChatCall | undefined): string =>
  JSON.stringify({ system: call?.system, messages: call?.messages, tools: call?.tools });

describe('room leakage on the turn path', () => {
  it('main+side carry state/pinned/overlay; histories stay separate; /new is per-room', async () => {
    const w = world(['risposta main', 'risposta side', 'risposta main 2']);
    const main = identify(
      { connector: 'telegram', authorId: OWNER, conversationId: OWNER, direct: true },
      OWNER,
    );
    const side = identify(
      {
        connector: 'telegram',
        authorId: OWNER,
        conversationId: OWNER,
        direct: true,
        threadId: '77',
      },
      OWNER,
    );
    await runTurn(w.deps, {
      principal: main.principal,
      tenant: main.tenant,
      room: main.room,
      surface: 'telegram',
      session: w.deps.sessions.open(main.sessionKey),
      text: 'CANARY-main-history ciao',
      replyTo: { chatId: 4242, channel: 'telegram:4242', messageId: 1 },
    });
    const mainText = transcript(w.provider.seen[0]);
    expect(mainText).toContain('CANARY-inner_state-detail');
    expect(mainText).toContain('CANARY-pinned-fact');
    expect(mainText).toContain('CANARY-owner-overlay');
    expect(mainText).toContain('900 caratteri');

    const sideResult = await runTurn(w.deps, {
      principal: side.principal,
      tenant: side.tenant,
      room: side.room,
      surface: 'telegram',
      session: w.deps.sessions.open(side.sessionKey),
      text: 'CANARY-side-history ciao',
      replyTo: { chatId: 4242, channel: 'telegram:4242#77', messageId: 2, threadId: 77 },
    });
    const sideText = transcript(w.provider.seen[1]);
    // Same entity: state + pinned present in the side room.
    expect(sideText).toContain('CANARY-inner_state-detail');
    expect(sideText).toContain('CANARY-pinned-fact');
    expect(sideText).toContain('side chat privata');
    expect(sideText).toContain('1800 caratteri');
    // Separate thread: main history does not cross into the side.
    expect(sideText).not.toContain('CANARY-main-history');
    // Snapshot + measurement on the record.
    const sideRecord = w.deps.turns.get(sideResult.turnId)!;
    expect(sideRecord.counters.room?.audience.kind).toBe('owner-private');
    expect(sideRecord.counters.room?.threadId).toBe('77');
    expect(sideRecord.counters.replyMeasure).toMatchObject({ audience: 'owner-private' });

    await runTurn(w.deps, {
      principal: main.principal,
      tenant: main.tenant,
      room: main.room,
      surface: 'telegram',
      session: w.deps.sessions.open(main.sessionKey),
      text: 'ancora io',
      replyTo: { chatId: 4242, channel: 'telegram:4242', messageId: 3 },
    });
    expect(transcript(w.provider.seen[2])).not.toContain('CANARY-side-history');

    // /new in the side archives only the side session.
    w.deps.sessions.newConversation(w.deps.sessions.open(side.sessionKey));
    expect(w.deps.sessions.read(w.deps.sessions.open(side.sessionKey))).toEqual([]);
    expect(JSON.stringify(w.deps.sessions.read(w.deps.sessions.open(main.sessionKey)))).toContain(
      'CANARY-main-history',
    );
  });

  it('group, group topic, direct-unverified and routine-to-others get no canary', async () => {
    const w = world(['g1', 'g2', 'd1', 'r1', 'w1', 'r2']);
    const group = identify(
      { connector: 'telegram', authorId: '9', conversationId: '-100', direct: false },
      OWNER,
    );
    const topic = identify(
      {
        connector: 'telegram',
        authorId: OWNER,
        conversationId: '-100',
        direct: false,
        threadId: '5',
      },
      OWNER,
    );
    const direct = identify(
      { connector: 'telegram', authorId: '999', conversationId: '999', direct: true },
      OWNER,
    );
    for (const [identity, replyTo] of [
      [group, { chatId: -100, channel: 'telegram:-100', messageId: 1 }],
      [topic, { chatId: -100, channel: 'telegram:-100#5', messageId: 2, threadId: 5 }],
      [direct, { chatId: 999, channel: 'telegram:999', messageId: 3 }],
    ] as const) {
      await runTurn(w.deps, {
        principal: identity.principal,
        tenant: identity.tenant,
        room: identity.room,
        surface: 'telegram',
        session: w.deps.sessions.open(identity.sessionKey),
        text: 'ciao a tutti',
        replyTo,
      });
    }
    // Routine on host delivered to a group: unknown audience.
    await runTurn(w.deps, {
      principal: { kind: 'system', source: 'scheduler' },
      tenant: 'host',
      surface: 'telegram:-100',
      session: w.deps.sessions.open('job-routine-others'),
      text: 'promemoria per il gruppo',
      jobId: 'job-1',
      promptMode: 'minimal',
      replyTo: { channel: 'telegram:-100' },
    });
    // EI wake on host whose answer lands in a group: system principal
    // and host tenant must not widen it to owner-private.
    await runTurn(w.deps, {
      principal: { kind: 'system', source: 'automation' },
      tenant: 'host',
      surface: 'telegram',
      session: w.deps.sessions.open('wake-group'),
      text: 'evento scattato',
      replyTo: { chatId: -100, channel: 'telegram:-100', messageId: 9 },
    });
    for (const call of w.provider.seen.slice(0, 5)) {
      const text = transcript(call);
      expect(text).not.toContain('CANARY');
      expect(text).toContain('600 caratteri');
    }
    expect(w.provider.seen[0]?.maxOutputTokens).toBe(768);

    // Routine to the owner's proven side: state present again.
    await runTurn(w.deps, {
      principal: { kind: 'system', source: 'scheduler' },
      tenant: 'host',
      surface: 'telegram:4242#77',
      session: w.deps.sessions.open('job-routine-side'),
      text: 'promemoria side',
      jobId: 'job-2',
      promptMode: 'minimal',
      replyTo: { channel: 'telegram:4242#77' },
    });
    expect(transcript(w.provider.seen[5])).toContain('CANARY-inner_state-detail');
  });

  it('shared activity enters that group only; revoke removes it; wall is measured not cut', async () => {
    const wall = 'x'.repeat(2000);
    const w = world(['g-shared', 'g-revoked', wall]);
    const group = identify(
      { connector: 'telegram', authorId: '9', conversationId: '-100', direct: false },
      OWNER,
    );
    const turn = () =>
      runTurn(w.deps, {
        principal: group.principal,
        tenant: group.tenant,
        room: group.room,
        surface: 'telegram',
        session: w.deps.sessions.open(group.sessionKey),
        text: 'che fa l’owner?',
        replyTo: { chatId: -100, channel: 'telegram:-100', messageId: 1 },
      });
    w.memStore.state.grantShare(
      {
        subject: 'owner',
        dimension: 'activity',
        targetTenantId: 'group:telegram:-100',
        grantedBy: 'owner',
      },
      NOW(),
    );
    await turn();
    const shared = transcript(w.provider.seen[0]);
    expect(shared).toContain('CANARY-activity-detail');
    expect(shared).not.toContain('CANARY-inner_state');
    expect(shared).not.toContain('CANARY-pinned-fact');

    w.memStore.state.revokeShare(
      { subject: 'owner', dimension: 'activity', targetTenantId: 'group:telegram:-100' },
      NOW(),
    );
    await turn();
    expect(transcript(w.provider.seen[1])).not.toContain('CANARY');

    const wallResult = await turn();
    expect(wallResult.text).toHaveLength(2000); // never silently truncated
    const record = w.deps.turns.get(wallResult.turnId)!;
    expect(record.counters.replyMeasure).toMatchObject({
      audience: 'group',
      chars: 2000,
      overSoft: true,
      overHard: true,
    });
  });
});
