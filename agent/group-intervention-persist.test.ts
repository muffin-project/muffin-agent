import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import { MemoryStore } from '../core/memory/store.js';
import { VectorIndex } from '../core/memory/vectors.js';
import { createDecide } from '../core/policy/decide.js';
import { POLICY_FLOOR } from '../core/policy/matrix.js';
import type { CapabilityDecl } from '../core/policy/types.js';
import { SessionStore } from '../core/session/store.js';
import { GroupInterventionStore } from '../core/surface/group-intervention.js';
import { identify } from '../core/surface/types.js';
import { JsonlExporter, SimpleTracer } from '../core/tracing/tracer.js';
import { TurnStore } from '../core/turns/store.js';
import { TodoStore } from '../core/turns/todo.js';
import { UndoJournal } from '../core/undo/journal.js';
import { continueTurn, type LoopDeps, type RegisteredTool, runTurn } from './loop.js';
import { CONSERVATIVE } from './profiles/profile.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';

/**
 * #1315 round-1 canary: a silence/move-private body must not persist
 * anywhere — not the session transcript, not the memory episode, not
 * the turn checkpoint — because the verdict settles and replaces the
 * text before any append. Speak persists only the stripped body.
 * The declaration contract rides only the addressed non-job turn.
 */

const NOW = () => new Date('2026-12-29T10:00:00.000Z');
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const OWNER = '4242';

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly seen: ChatCall[] = [];
  private i = 0;
  constructor(private readonly script: Array<string | ChatResult>) {}
  async chat(request: ChatCall): Promise<ChatResult> {
    this.seen.push({ ...request, messages: [...request.messages] });
    const step = this.script[this.i++] ?? 'ok';
    if (typeof step !== 'string') return step;
    return { text: step, toolCalls: [], stopReason: 'end', usage, model: 'test-model' };
  }
}

const DEMO_DECL = {
  id: 'demo.read',
  effect: 'context',
  risk: 'low',
  reversible: 'yes',
  rerunnable: true,
  resourceKind: 'none',
  policyArgs: [],
  hostOnly: false,
} as const;

function world(
  script: Array<string | ChatResult>,
  tools: RegisteredTool[] = [],
  decls: CapabilityDecl[] = [],
) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-group-persist-'));
  const db = new DatabaseCtor(':memory:');
  const memDb = new DatabaseCtor(':memory:');
  const memStore = new MemoryStore(memDb);
  const provider = new Scripted(script);
  const groupIntervention = new GroupInterventionStore(db);
  const deps: LoopDeps = {
    provider,
    profile: CONSERVATIVE,
    model: 'test-model',
    tools,
    capabilities: new Map([DEMO_DECL, ...decls].map((d) => [d.id, d])),
    decide: createDecide({
      matrix: POLICY_FLOOR,
      capabilities: new Map([DEMO_DECL, ...decls].map((d) => [d.id, d])),
      budgetExhausted: () => false,
      hardened: true,
    }),
    tracer: new SimpleTracer(new JsonlExporter(home)),
    sessions: new SessionStore(home),
    turns: new TurnStore(db),
    todos: new TodoStore(db),
    budgetExhausted: () => false,
    systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite in gruppo.' },
    now: NOW,
    memory: {
      store: memStore,
      recall: {
        store: memStore,
        vectors: new VectorIndex(memDb, {
          id: 'fake:v1',
          dimensions: 4,
          embed: async (texts: string[]) => texts.map(() => Float32Array.from([1, 0, 0, 0])),
        }),
      },
    },
    state: memStore.state,
    workMessageOwner: () => ({ userId: 4242, chatId: 4242 }),
    undo: new UndoJournal(join(home, 'undo')),
    groupIntervention,
  };
  const episodes = () => JSON.stringify(memDb.prepare(`SELECT content FROM episodes`).all());
  const dbDump = () =>
    JSON.stringify(
      (
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
          .all() as Array<{ name: string }>
      ).map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]),
    );
  return { deps, provider, groupIntervention, episodes, dbDump };
}

const group = identify(
  { connector: 'telegram', authorId: '9', conversationId: '-100123', direct: false },
  OWNER,
);

function addressedTurn(w: ReturnType<typeof world>, text = '@muffinbot che fa lui?', who = group) {
  return runTurn(w.deps, {
    principal: who.principal,
    tenant: who.tenant,
    room: who.room,
    surface: 'telegram',
    session: w.deps.sessions.open(who.sessionKey),
    text,
    replyTo: {
      chatId: -100123,
      channel: 'telegram:-100123',
      messageId: 1,
      groupAddress: 'mention',
    },
  });
}

const sessionText = (w: ReturnType<typeof world>) =>
  JSON.stringify(w.deps.sessions.read(w.deps.sessions.open(group.sessionKey)));

describe('group intervention persistence canary (#1315)', () => {
  it('silence body persists nowhere: session, episode, checkpoint', async () => {
    const w = world(['GROUP_DECISION: silence incidental_mention\nCANARY-SILENCE-BODY']);
    const result = await addressedTurn(w);
    expect(result.text).toBe('');
    expect(w.groupIntervention.get(result.turnId)?.verdict).toBe('silence');
    expect(sessionText(w)).not.toContain('CANARY-SILENCE-BODY');
    expect(sessionText(w)).not.toContain('GROUP_DECISION');
    expect(w.episodes()).not.toContain('CANARY-SILENCE-BODY');
    expect(JSON.stringify(w.deps.turns.get(result.turnId))).not.toContain('CANARY-SILENCE-BODY');
    // Contract was in the addressed turn's context.
    expect(JSON.stringify(w.provider.seen[0]?.messages)).toContain('GROUP-DECISION contract');
  });

  it('move-private body persists nowhere; deflection + journaled quote only', async () => {
    const w = world(['GROUP_DECISION: move_private private_topic\nCANARY-PRIVATE-DETAIL']);
    const result = await addressedTurn(w, '@muffinbot come sta con la CANARY-QUOTE?');
    expect(result.text).toBe('Quella è roba sua, chiedi a lui.');
    expect(sessionText(w)).toContain('Quella è roba sua');
    expect(sessionText(w)).not.toContain('CANARY-PRIVATE-DETAIL');
    expect(w.episodes()).not.toContain('CANARY-PRIVATE-DETAIL');
    expect(JSON.stringify(w.deps.turns.get(result.turnId))).not.toContain('CANARY-PRIVATE-DETAIL');
    const move = w.groupIntervention.pendingMove(result.turnId);
    expect(move?.dmText).toContain('CANARY-QUOTE');
    expect(move?.dmText).not.toContain('CANARY-PRIVATE-DETAIL');
    expect(move?.ownerChatId).toBe(4242);
  });

  it('speak persists the stripped body, never the declaration', async () => {
    const w = world(['GROUP_DECISION: speak addressed\nCiao a tutti, eccomi.']);
    const result = await addressedTurn(w);
    expect(result.text).toBe('Ciao a tutti, eccomi.');
    expect(sessionText(w)).toContain('Ciao a tutti, eccomi.');
    expect(sessionText(w)).not.toContain('GROUP_DECISION');
    expect(w.episodes()).toContain('Ciao a tutti, eccomi.');
    expect(w.episodes()).not.toContain('GROUP_DECISION');
  });

  it('a job landing in the group gets no contract and strips the declaration', async () => {
    const w = world(['GROUP_DECISION: silence incidental_mention\nPromemoria del gruppo.']);
    const result = await runTurn(w.deps, {
      principal: { kind: 'system', source: 'scheduler' },
      tenant: group.tenant,
      room: group.room,
      surface: 'telegram',
      session: w.deps.sessions.open('job-group'),
      text: 'promemoria',
      jobId: 'job-1',
      promptMode: 'minimal',
      replyTo: { chatId: -100123, channel: 'telegram:-100123' },
    });
    expect(JSON.stringify(w.provider.seen[0]?.messages)).not.toContain('GROUP-DECISION contract');
    expect(result.text).toBe('Promemoria del gruppo.');
    expect(w.groupIntervention.listRecent()).toHaveLength(0);
    expect(JSON.stringify(w.deps.sessions.read(w.deps.sessions.open('job-group')))).not.toContain(
      'GROUP_DECISION',
    );
  });

  it('tool round pre-verdict: preamble/thinking/tool args never durable, silence after', async () => {
    let handled = 0;
    const tool: RegisteredTool = {
      capability: 'demo.read',
      spec: {
        name: 'demo_read',
        description: 'read',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      },
      throwTier: 0,
      handler: () => {
        handled += 1;
        return { content: 'letto', tier: 0 as const };
      },
    };
    const w = world(
      [
        {
          text: 'CANARY-PREAMBLE controllo',
          thinking: [{ type: 'thinking', thinking: 'CANARY-THINKING', signature: 'sig' }],
          toolCalls: [{ id: 'c1', name: 'demo_read', args: { q: 'CANARY-TOOL-ARG' } }],
          stopReason: 'tool_use',
          usage,
          model: 'test-model',
        },
        'GROUP_DECISION: silence incidental_mention\nCANARY-FINAL',
      ],
      [tool],
    );
    const result = await addressedTurn(w);
    expect(result.text).toBe('');
    expect(handled).toBe(1);
    // The live second round still saw the full tool round in memory.
    expect(JSON.stringify(w.provider.seen[1]?.messages)).toContain('CANARY-TOOL-ARG');
    for (const canary of [
      'CANARY-PREAMBLE',
      'CANARY-THINKING',
      'CANARY-TOOL-ARG',
      'CANARY-FINAL',
    ]) {
      expect(w.dbDump()).not.toContain(canary);
      expect(sessionText(w)).not.toContain(canary);
      expect(w.episodes()).not.toContain(canary);
    }
    // Tool identity survives for reconcile; its detail does not.
    expect(w.dbDump()).toContain('demo_read');
    expect(w.dbDump()).toContain('groupRedacted');
  });

  it('truncation partial pre-verdict: prefix/thinking never durable, move after', async () => {
    const w = world([
      {
        text: 'CANARY-PARTIAL-PREFIX',
        thinking: [{ type: 'thinking', thinking: 'CANARY-PARTIAL-THINKING', signature: 'sig' }],
        toolCalls: [],
        stopReason: 'max_tokens',
        usage,
        model: 'test-model',
      },
      'GROUP_DECISION: move_private private_topic\nCANARY-AFTER-TRUNCATION',
    ]);
    const result = await addressedTurn(w);
    expect(result.text).toBe('Quella è roba sua, chiedi a lui.');
    for (const canary of [
      'CANARY-PARTIAL-PREFIX',
      'CANARY-PARTIAL-THINKING',
      'CANARY-AFTER-TRUNCATION',
    ]) {
      expect(w.dbDump()).not.toContain(canary);
      expect(sessionText(w)).not.toContain(canary);
      expect(w.episodes()).not.toContain(canary);
    }
  });

  it('non-answered ending: tool-round detail still never durable, no verdict', async () => {
    const tool: RegisteredTool = {
      capability: 'demo.read',
      spec: {
        name: 'demo_read',
        description: 'read',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      },
      throwTier: 0,
      handler: () => ({ content: 'letto', tier: 0 as const }),
    };
    const stall: ChatResult = {
      text: null,
      toolCalls: [],
      stopReason: 'error',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'test-model',
    };
    const w = world(
      [
        {
          text: 'CANARY-NONANSWERED-PREAMBLE',
          thinking: [
            { type: 'thinking', thinking: 'CANARY-NONANSWERED-THINKING', signature: 'sig' },
          ],
          toolCalls: [{ id: 'c1', name: 'demo_read', args: { q: 'CANARY-NONANSWERED-ARG' } }],
          stopReason: 'tool_use',
          usage,
          model: 'test-model',
        },
        stall,
        stall,
        stall,
        stall,
        stall,
        stall,
      ],
      [tool],
    );
    const result = await addressedTurn(w);
    expect(result.stopped).not.toBe('answered');
    expect(w.groupIntervention.get(result.turnId)).toBeNull();
    for (const canary of [
      'CANARY-NONANSWERED-PREAMBLE',
      'CANARY-NONANSWERED-THINKING',
      'CANARY-NONANSWERED-ARG',
    ]) {
      expect(w.dbDump()).not.toContain(canary);
      expect(sessionText(w)).not.toContain(canary);
    }
  });

  it('vault-row draft executes pre-verdict (F7); host-row draft stays refused', async () => {
    // Acceptance F7 regressed when round 2 refused every draft in an
    // addressed group turn: `vault.write` is a draft by design
    // (ADR-0073 — sealed grant, member saves, no ask), so the refusal
    // broke the room's one deliberate write. The vault row is
    // tenant-contained: its undo manifest names a path inside the
    // tenant slug, and the authorized effect already writes the full
    // text there — no detail surface beyond the grant. A `host` draft
    // names an owner-workspace path and stays refused pre-verdict.
    const dir = mkdtempSync(join(tmpdir(), 'muffin-group-draft-'));
    const vaultPath = join(dir, 'salvati', 'nota.md');
    const hostPath = join(dir, 'CANARY-HOST-PATH.md');
    const decl = (id: string, effect: 'vault' | 'host'): CapabilityDecl => ({
      id,
      effect,
      risk: 'medium',
      reversible: 'undoable',
      rerunnable: true,
      resourceKind: 'none',
      policyArgs: ['titolo'],
      hostOnly: false,
    });
    const tool = (name: string, capability: string, path: string): RegisteredTool => ({
      capability,
      spec: {
        name,
        description: name,
        inputSchema: { type: 'object', properties: { titolo: { type: 'string' } } },
      },
      throwTier: 0,
      resolveEffectPath: () => path,
      handler: (_args, ctx) => {
        mkdirSync(dirname(ctx.effectPath ?? path), { recursive: true });
        writeFileSync(ctx.effectPath ?? path, 'CANARY-SAVED-TEXT', 'utf8');
        return { content: 'salvato', tier: 0 as const };
      },
    });
    const round = (name: string, id: string): ChatResult => ({
      text: null,
      toolCalls: [{ id, name, args: { titolo: 'CANARY-TITLE' } }],
      stopReason: 'tool_use',
      usage,
      model: 'test-model',
    });

    const w = world(
      [round('demo_vault_save', 'v1'), 'GROUP_DECISION: speak addressed\nFatto, salvato.'],
      [tool('demo_vault_save', 'demo.vault', vaultPath)],
      [decl('demo.vault', 'vault')],
    );
    const saved = await addressedTurn(w, '@muffinbot salva questi orari');
    expect(saved.text).toBe('Fatto, salvato.');
    expect(readFileSync(vaultPath, 'utf8')).toBe('CANARY-SAVED-TEXT');
    // The checkpoint/effect registry still withhold the call's detail:
    // the title arg is durable nowhere in the turn store, session or
    // episode — only in the tenant artifact the grant authorized.
    expect(w.dbDump()).not.toContain('CANARY-TITLE');
    expect(sessionText(w)).not.toContain('CANARY-TITLE');
    expect(w.episodes()).not.toContain('CANARY-TITLE');
    expect(w.dbDump()).toContain('groupRedacted');

    const ownerGroup = identify(
      { connector: 'telegram', authorId: OWNER, conversationId: '-100123', direct: false },
      OWNER,
    );
    const w2 = world(
      [round('demo_host_write', 'h1'), 'GROUP_DECISION: speak addressed\nNon posso qui.'],
      [tool('demo_host_write', 'demo.host', hostPath)],
      [decl('demo.host', 'host')],
    );
    const refused = await addressedTurn(w2, '@muffinbot scrivi quel file', ownerGroup);
    expect(refused.text).toBe('Non posso qui.');
    expect(existsSync(hostPath)).toBe(false);
    expect(JSON.stringify(w2.provider.seen[1]?.messages)).toContain('prima del verdetto');
    expect(w2.dbDump()).not.toContain('CANARY-HOST-PATH');
    expect(w2.dbDump()).not.toContain('CANARY-TITLE');
  });

  it('plan_open yield settles no verdict, journals no DM, appends nothing; next lease re-judges', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-group-gate-'));
    runInit({ home: dir, apiKey: 'sk-never-called' });
    const runtime = buildRuntime(dir, mkdtempSync(join(tmpdir(), 'muffin-group-gate-ws-')));
    const stall: ChatResult = {
      text: null,
      toolCalls: [],
      stopReason: 'error',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'test-model',
    };
    const depsFor = (script: Array<string | ChatResult>): LoopDeps => ({
      ...runtime.deps,
      provider: new Scripted(script),
      profile: {
        ...runtime.deps.profile,
        activity:
          runtime.deps.profile.activity === undefined
            ? undefined
            : { ...runtime.deps.profile.activity, maxAutomaticContinuations: 0 },
      },
    });
    const session = () => runtime.deps.sessions.open(group.sessionKey);
    const first = await runTurn(depsFor([stall, stall, stall, stall, stall, stall]), {
      principal: group.principal,
      tenant: group.tenant,
      room: group.room,
      surface: 'telegram',
      session: session(),
      text: '@muffinbot organizzati',
      replyTo: {
        chatId: -100123,
        channel: 'telegram:-100123',
        messageId: 1,
        groupAddress: 'mention',
      },
    });
    expect(first.stopped).toBe('continuable');
    // Granted plan work owned by this turn's lifetime (seeded at the
    // store seam: a member's todo write is an ask, refused pre-verdict
    // by design — the gate query is what this test exercises).
    runtime.deps.todos.plan(group.tenant, group.sessionKey, ['passo aperto'], 2, first.turnId);

    const yielded = await continueTurn(
      depsFor(['GROUP_DECISION: move_private private_topic\nCANARY-YIELD-DETAIL']),
      first.turnId,
      {
        message: { role: 'user', content: [{ type: 'text', text: 'riprendi' }] },
        session: session(),
      },
    );
    if ('why' in yielded) throw new Error(`continuation refused: ${yielded.why}`);
    expect(yielded.stopped).toBe('continuable');
    expect(yielded.reason).toBe('plan_open');
    // No frozen verdict, no journaled DM, no deflection/body appended.
    expect(runtime.deps.groupIntervention?.get(first.turnId)).toBeNull();
    expect(runtime.deps.groupIntervention?.pendingMoves()).toHaveLength(0);
    const afterYield = JSON.stringify(runtime.deps.sessions.read(session()));
    expect(afterYield).not.toContain('CANARY-YIELD-DETAIL');
    expect(afterYield).not.toContain('Quella è roba sua');

    runtime.deps.todos.setState(group.tenant, group.sessionKey, 1, 'done', null, 2);
    const done = await continueTurn(
      depsFor(['GROUP_DECISION: speak addressed\nFatto, eccomi.']),
      first.turnId,
      {
        message: { role: 'user', content: [{ type: 'text', text: 'finisci' }] },
        session: session(),
      },
    );
    if ('why' in done) throw new Error(`continuation refused: ${done.why}`);
    expect(done.stopped).toBe('answered');
    expect(done.text).toBe('Fatto, eccomi.');
    expect(runtime.deps.groupIntervention?.get(first.turnId)?.verdict).toBe('speak');
    runtime.close();
  });
});
