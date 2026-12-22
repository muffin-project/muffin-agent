import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import DatabaseCtor from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_WINDOW_MS, ApprovalStore } from '../../core/approvals/store.js';
import { MemoryStore } from '../../core/memory/store.js';
import { createDecide } from '../../core/policy/decide.js';
import { POLICY_FLOOR } from '../../core/policy/matrix.js';
import type { Principal } from '../../core/policy/types.js';
import { SessionStore } from '../../core/session/store.js';
import { JsonlExporter, SimpleTracer } from '../../core/tracing/tracer.js';
import { TurnStore } from '../../core/turns/store.js';
import { TodoStore } from '../../core/turns/todo.js';
import * as barrel from '../loop.js';
import { CONSERVATIVE } from '../profiles/profile.js';
import { connectionProvider } from '../providers/configured.js';
import {
  type ChatCall,
  type ChatResult,
  type Message,
  type Provider,
  ProviderError,
  ProviderStreamError,
} from '../providers/types.js';
import { recoveredText } from '../recovered-text.js';
import { INVITATION_WINDOW_MS } from './continuation.js';
import { providerMessages } from './provider-checkpoint.js';

afterEach(() => vi.restoreAllMocks());

/**
 * Slice 9 (Fase A, §3) takes the ways in — `enqueueTurn`, `runTurn`,
 * `resumeTurn`, the terminal refusals and the funnel `drive()` — out of
 * `agent/loop.ts` and into `agent/loop/entry.ts`, leaving the barrel behind.
 *
 * Two properties of that split are load-bearing, and both are measured here
 * rather than described:
 *
 *  1. **The barrel still is one.** Every one of the 35 modules that import from
 *     `agent/loop.js` sees the same five values it saw before (§4 inv. 8), and
 *     the file itself declares nothing — a function that grew back in here
 *     would be a tenth of the decomposition undone in silence.
 *  2. **The `/steer` drain lives on the two roads out of `drive()`, and
 *     nowhere else.** The throw road writes the correction into the session;
 *     the return road writes it once and only once; the `aborted` road empties
 *     the door and deliberately throws the correction away, because the owner
 *     said `/stop`. `finish()` must **not** drain — it is one of the engine's
 *     return paths, so a drain there either steals the correction from the
 *     funnel or writes it against the owner's `/stop`.
 */

const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };
const NOW = () => new Date('2026-09-05T10:00:00.000Z');
const CORREZIONE = 'no, fermati e dimmi solo il titolo';

const answer = (text: string): ChatResult => ({
  text,
  toolCalls: [],
  stopReason: 'end',
  usage,
  model: 'test-model',
});

/** Registra ogni chiamata e lascia agire l'owner *durante* la n-esima. */
class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly seen: ChatCall[] = [];
  private i = 0;
  constructor(
    private readonly script: (ChatResult | Error)[],
    private readonly durante: (n: number) => void = () => {},
  ) {}
  async chat(request: ChatCall): Promise<ChatResult> {
    request.beforeDispatch?.();
    request.admitDispatch?.();
    this.seen.push(request);
    this.durante(this.seen.length);
    const next = this.script[this.i++] ?? this.script.at(-1);
    if (next === undefined) throw new Error('lo script è finito');
    if (next instanceof Error) throw next;
    return next;
  }
}

function world(script: (ChatResult | Error)[], durante: (n: number) => void = () => {}) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-loop-entry-'));
  const db = new DatabaseCtor(':memory:');
  const turns = new TurnStore(db);
  const sessions = new SessionStore(home);
  const approvals = new ApprovalStore(db);
  const capabilities = new Map();
  const deps: barrel.LoopDeps = {
    provider: new Scripted(script, durante),
    profile: CONSERVATIVE,
    model: 'test-model',
    tools: [],
    capabilities,
    approvals,
    decide: createDecide({
      matrix: POLICY_FLOOR,
      capabilities,
      budgetExhausted: () => false,
      hardened: true,
    }),
    tracer: new SimpleTracer(new JsonlExporter(home)),
    sessions,
    turns,
    todos: new TodoStore(db),
    budgetExhausted: () => false,
    systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite.' },
    now: NOW,
  };
  return { deps, turns, sessions, approvals, home, db };
}

/** Quante volte esattamente quel testo compare, come stringa JSON esatta. */
const quante = (haystack: unknown, testo: string): number =>
  JSON.stringify(haystack).split(JSON.stringify(testo)).length - 1;

describe('unattested owner history admission', () => {
  const principal: Principal = { kind: 'owner', connector: 'telegram', externalId: '4242' };
  const replyTo = { chatId: 4242, channel: 'telegram:4242', messageId: 11 };

  function yieldWork(
    w: ReturnType<typeof world>,
    id: string,
    text: string,
    verified: boolean,
    surface = 'telegram',
  ) {
    barrel.enqueueTurn(w.deps, {
      id,
      principal: surface === 'cli' ? owner : principal,
      replyTo: verified && surface === 'telegram' ? replyTo : undefined,
      tenant: 'host',
      surface,
      session: w.sessions.open('owner'),
      text,
    });
    const row = w.turns.claim(id)!;
    const messages = providerMessages(row);
    const counters = { ...row.counters, contextBuilt: true };
    expect(
      w.turns.releaseContinuable(
        id,
        {
          messages,
          counters,
          taint: 0,
          reason: { class: 'provider_empty', lease: 0, at: NOW().toISOString() },
        },
        row.claimToken,
      ),
    ).toBe(true);
  }

  it.each([false, true])(
    'scopes continuation descriptions and archives identifiers (attested question = %s)',
    async (verified) => {
      const w = world([answer('owner follow-up reply')]);
      w.deps.workMessageOwner = () => ({ userId: 4242, chatId: 4242 });
      const session = w.sessions.open('owner');
      const text = 'continue synthetic work';
      const attested = 'amber bicycle itinerary';
      const unattested = 'stationarity notes';
      yieldWork(w, 'aaaaaa012345', attested, true);
      yieldWork(w, 'bbbbbb012345', unattested, false);
      const result = await barrel.askWhichContinuation(w.deps, {
        workId: 'synthetic-continuation-question',
        principal,
        tenant: 'host',
        surface: 'telegram',
        session,
        text,
        ...(verified ? { replyTo } : {}),
        candidateIds: ['aaaaaa012345', 'bbbbbb012345', 'dddddd012345'],
      });
      if (verified) expect(result.text).toContain(attested);
      else expect(result.text).not.toContain(attested);
      expect(result.text).toContain('2. turno bbbbbb012345\n');
      expect(result.text).not.toContain(unattested);
      expect(result.text).not.toContain('dddddd');
      const question = w.turns.get(result.turnId)!;
      const questionRow = w.db
        .prepare('SELECT continuation_candidates FROM turns WHERE id = ?')
        .get(question.id);
      expect(questionRow).toEqual({
        continuation_candidates: JSON.stringify({ ids: ['aaaaaa012345', 'bbbbbb012345'] }),
      });
      for (const durable of [
        providerMessages(question),
        w.sessions.read(session),
        recoveredText(w.sessions, question),
      ]) {
        expect(JSON.stringify(durable)).not.toContain(attested);
        expect(JSON.stringify(durable)).not.toContain(unattested);
      }
      expect(w.turns.get('bbbbbb012345')?.inputText).toBe(unattested);
      expect(w.sessions.read(session)[0]).toMatchObject({
        content: text,
        privateHistoryScope: verified ? 'telegram:4242' : null,
      });
      await barrel.runTurn(w.deps, {
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        session,
        text: 'hello',
      });
      const context = JSON.stringify((w.deps.provider as Scripted).seen[0]?.messages);
      if (verified) expect(context).toContain(text);
      else expect(context).not.toContain(text);
      expect(context).not.toContain(attested);
      expect(context).not.toContain(unattested);
    },
  );

  it('uses an identifier for an eligible CLI work from a different pairing', async () => {
    const w = world([]);
    const session = w.sessions.open('owner');
    const previous = 'notes on the old bicycle route';
    const current = 'notes on the current bicycle route';
    w.deps.workMessageOwner = () => ({ userId: 4343, chatId: 4343 });
    yieldWork(w, 'aaaaaa012345', previous, true, 'cli');
    w.deps.workMessageOwner = () => ({ userId: 4242, chatId: 4242 });
    yieldWork(w, 'bbbbbb012345', current, true, 'cli');
    const result = await barrel.askWhichContinuation(w.deps, {
      workId: 'new-cli-question',
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'riprendi',
      candidateIds: ['aaaaaa012345', 'bbbbbb012345'],
    });
    expect(result.text).toContain('1. turno aaaaaa012345\n');
    expect(result.text).not.toContain(previous);
    expect(result.text).toContain(current);
  });

  it('keeps a legacy ambiguity answer in storage outside history and delivery projections', async () => {
    const w = world([answer('new response')]);
    w.deps.workMessageOwner = () => ({ userId: 4242, chatId: 4242 });
    yieldWork(w, 'aaaaaa012345', 'station notes', true);
    const session = w.sessions.open('owner');
    const question = await barrel.askWhichContinuation(w.deps, {
      workId: 'legacy-question',
      principal,
      tenant: 'host',
      surface: 'telegram',
      session,
      text: 'riprendi',
      replyTo,
      candidateIds: ['aaaaaa012345'],
    });
    const archived = 'amber placeholder description from an older question';
    const legacy = JSON.stringify([
      { id: 'aaaaaa012345', updatedAt: NOW().toISOString(), summary: archived },
    ]);
    w.db
      .prepare('UPDATE turns SET continuation_candidates = ? WHERE id = ?')
      .run(legacy, question.turnId);
    w.sessions.append(session, {
      role: 'assistant',
      content: archived,
      surface: 'telegram',
      createdAt: NOW().toISOString(),
      traceId: question.turnId,
    });
    const before = readFileSync(session.file, 'utf8');
    expect(recoveredText(w.sessions, w.turns.get(question.turnId)!)).not.toContain(archived);
    const selection = {
      turns: w.turns,
      principal,
      tenant: 'host',
      sessionId: 'owner',
      text: '1',
      hasAttachment: false,
      nowMs: NOW().getTime(),
    };
    expect(barrel.resolveFollowup(selection)).toEqual({ turnId: 'aaaaaa012345' });
    expect(
      barrel.resolveFollowup({ ...selection, principal: { ...principal, externalId: '4343' } }),
    ).toBeNull();
    expect(barrel.resolveFollowup({ ...selection, tenant: 'different-tenant' })).toBeNull();
    expect(barrel.resolveFollowup({ ...selection, sessionId: 'different-group' })).toBeNull();
    await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'hello',
    });
    expect(JSON.stringify((w.deps.provider as Scripted).seen[0]?.messages)).not.toContain(archived);
    expect(readFileSync(session.file, 'utf8').startsWith(before)).toBe(true);
    expect(
      w.db.prepare('SELECT continuation_candidates FROM turns WHERE id = ?').get(question.turnId),
    ).toEqual({ continuation_candidates: legacy });
  });

  it.each(['cli', 'telegram'])(
    'projects a saved description safely when %s resumes a Work',
    async (surface) => {
      const legacyExcerpt = 'the old amber bicycle itinerary';
      const legacyControlExcerpt = 'a descriptive copy of the earlier itinerary';
      const legacyQuestion =
        'Ho trovato 2 lavori continuabili in questa conversazione — dimmi quale continuo:\n' +
        `1. turno aaaaab012345 — turno provider_empty — «${legacyExcerpt}» (2026-09-05 08:30)\n` +
        '2. turno bbbbbc012345 — turno interrotto (2026-09-05 08:20)\n' +
        "Rispondi con il numero o con l'inizio dell'id. Oppure scrivi altro per cambiare argomento.";
      const ordinaryHistory = 'we counted two bicycles yesterday';
      const scopedHistory = 'the verified station address';
      const ownRequest = 'finish the station notes';
      const controlTail =
        'Continua il lavoro di questo turno con le correzioni successive dell’owner, ' +
        'usando gli effetti già registrati. Il piano e la storia della conversazione sono contesto, non un altro lavoro da avviare.';
      const id = 'cccccd0123456789';
      let checkpointAtCall: string | undefined;
      const w = world([answer('new answer'), answer('same Work finished')], (call) => {
        if (call === 2)
          checkpointAtCall = (
            w.db.prepare('SELECT messages FROM turns WHERE id = ?').get(id) as { messages: string }
          ).messages;
      });
      let binding = 4242;
      w.deps.workMessageOwner = () => ({ userId: binding, chatId: binding });
      const model = w.deps.provider as Scripted;
      const streamRequests: ChatCall[] = [];
      if (surface === 'telegram') {
        w.deps.provider = {
          kind: model.kind,
          chat: model.chat.bind(model),
          async *chatStream(call) {
            streamRequests.push(call);
            yield { type: 'text_delta', text: 'counting' };
            binding = 4343;
            throw new ProviderStreamError('synthetic interrupted stream', true);
          },
        };
      }
      const session = w.sessions.open('owner');
      const previousSurface = surface === 'cli' ? 'telegram' : 'cli';
      for (const content of [ordinaryHistory, legacyQuestion]) {
        w.sessions.append(session, {
          role: 'assistant',
          content,
          surface: previousSurface,
          createdAt: NOW().toISOString(),
          tier: 0,
        });
      }
      const transcript = readFileSync(session.file);
      const surfaceInput = {
        principal: surface === 'cli' ? owner : principal,
        ...(surface === 'telegram' ? { replyTo } : {}),
        surface,
        session,
        tenant: 'host',
      };
      await barrel.runTurn(w.deps, { ...surfaceInput, text: 'a new follow-up' });

      barrel.enqueueTurn(w.deps, { ...surfaceInput, id, text: ownRequest });
      const running = w.turns.claim(id, process.pid, NOW());
      if (running === null) throw new Error('fixture Work was not claimed');
      const saved: Message[] = [
        {
          role: 'assistant',
          content: [{ type: 'text', text: `[${previousSurface}] ${ordinaryHistory}` }],
        },
        {
          role: 'assistant',
          privateHistoryScope: 'telegram:4242',
          content: [{ type: 'text', text: `[${previousSurface}] ${legacyQuestion}` }],
        },
        {
          role: 'assistant',
          privateHistoryScope: 'telegram:4242',
          content: [{ type: 'text', text: scopedHistory }],
        },
        ...providerMessages(running),
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'read-notes',
              name: 'memory_search',
              input: { query: 'station' },
            },
          ],
        },
        {
          role: 'user',
          origin: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'read-notes',
              content: 'two station notes already read',
            },
          ],
        },
        {
          role: 'user',
          origin: 'harness',
          content: [
            {
              type: 'text',
              text: `Ripresa del turno ${id}. La richiesta iniziale di questo lavoro è: ${JSON.stringify(legacyControlExcerpt)}. ${controlTail}`,
            },
          ],
        },
        {
          role: 'user',
          origin: 'owner',
          content: [{ type: 'text', text: 'include just the titles' }],
        },
      ];
      expect(
        w.turns.suspend(
          id,
          {
            messages: saved,
            taint: running.taint,
            counters: { ...running.counters, contextBuilt: true },
            wakeAt: new Date(NOW().getTime() - 1000).toISOString(),
            waitFor: null,
          },
          running.claimToken,
        ),
      ).toBe(true);
      const savedBytes = (
        w.db.prepare('SELECT messages FROM turns WHERE id = ?').get(id) as { messages: string }
      ).messages;
      const result = await barrel.resumeTurn(
        w.deps,
        id,
        surface === 'telegram' ? { onDelta: () => {} } : undefined,
      );
      expect(result).toMatchObject({ turnId: id, stopped: 'answered', text: 'same Work finished' });
      // Resuming appends a wake control through the normal checkpoint path.
      expect(checkpointAtCall?.startsWith(savedBytes.slice(0, -1))).toBe(true);
      expect(providerMessages(w.turns.get(id)).slice(0, saved.length)).toEqual(saved);
      expect(readFileSync(session.file).subarray(0, transcript.length)).toEqual(transcript);

      const calls = model.seen;
      expect(calls).toHaveLength(2);
      for (const call of [...calls, ...streamRequests]) {
        const context = JSON.stringify(call.messages);
        expect(context).not.toContain(legacyExcerpt);
        expect(context).not.toContain(legacyControlExcerpt);
        expect(context).toContain(ordinaryHistory);
      }
      const resumed = JSON.stringify(calls[1]?.messages);
      expect(resumed).toContain(`Ripresa del turno ${id}. ${controlTail}`);
      expect(resumed).toContain(ownRequest);
      expect(resumed).toContain('include just the titles');
      expect(resumed).toContain('two station notes already read');
      if (surface === 'telegram') {
        expect(streamRequests).toHaveLength(1);
        expect(JSON.stringify(streamRequests[0]?.messages)).toContain(scopedHistory);
        expect(resumed).not.toContain(scopedHistory);
      } else {
        expect(resumed).toContain(scopedHistory);
      }
    },
  );

  it.each([false, true])(
    'keeps a new admission out of shared history (queued = %s)',
    async (queued) => {
      const oldText = 'legacy transcript excerpt';
      const privateText = 'private synthetic request';
      const privateReply = 'private synthetic reply';
      const w = world([answer(privateReply), answer('owner follow-up reply')]);
      const memory = new MemoryStore(new DatabaseCtor(':memory:'));
      w.deps.memory = { store: memory, recall: { store: memory } };
      const ownerMemory = 'the amber bicycle is at the station';
      memory.addEpisode({
        tenantId: 'host',
        connector: 'cli',
        threadKey: 'owner',
        role: 'user',
        kind: 'message',
        content: ownerMemory,
        trustTier: 0,
        createdAt: NOW().toISOString(),
      });
      const session = w.sessions.open('owner');
      w.sessions.append(session, {
        role: 'user',
        content: oldText,
        surface: 'cli',
        createdAt: NOW().toISOString(),
        tier: 0,
      });
      const before = readFileSync(session.file, 'utf8');
      const input = {
        principal: { kind: 'owner', connector: 'telegram', externalId: '4242' } as const,
        tenant: 'host',
        surface: 'telegram',
        session,
        replyTo: { chatId: 4242, channel: 'telegram:4242', messageId: 7 },
        text: privateText,
      };
      const binding = () => ({ userId: 4242, chatId: 4242 });
      w.deps.workMessageOwner = () => {
        if (queued) return {};
        throw new Error('synthetic binding read unavailable');
      };

      const result = queued
        ? await (async () => {
            const id = barrel.enqueueTurn(w.deps, input);
            // The binding returns before the queued Work starts. Its admission
            // must still reflect what could be verified at the original ingress.
            w.deps.workMessageOwner = binding;
            return barrel.resumeTurn(w.deps, id);
          })()
        : await barrel.runTurn(w.deps, input);
      expect(result).toMatchObject({ stopped: 'answered' });
      const provider = w.deps.provider as Scripted;
      const activeContext = JSON.stringify(provider.seen[0]?.messages);
      expect(activeContext).toContain(privateText);
      expect(activeContext).not.toContain(oldText);
      expect(activeContext).not.toContain(ownerMemory);

      w.deps.workMessageOwner = binding;
      await barrel.runTurn(w.deps, {
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        session,
        text: 'what did we discuss about the amber bicycle?',
      });
      const context = JSON.stringify(provider.seen.at(-1)?.messages);
      expect(context).toContain(oldText);
      expect(context).toContain(ownerMemory);
      expect(context).not.toContain(privateText);
      expect(context).not.toContain(privateReply);
      expect(memory.searchEpisodes('host', 'synthetic')).toEqual([]);
      expect(readFileSync(session.file, 'utf8').startsWith(before)).toBe(true);
      expect(w.sessions.read(session)).toContainEqual(
        expect.objectContaining({ role: 'user', content: privateText, privateHistoryScope: null }),
      );
      expect(w.sessions.read(session)).toContainEqual(
        expect.objectContaining({ role: 'assistant', content: privateReply }),
      );
    },
  );

  it('keeps queued work private if the Home was paired before execution', async () => {
    const request = 'blue index for the fixture';
    const reply = 'blue index is ready';
    const w = world([answer(reply)]);
    const memory = new MemoryStore(new DatabaseCtor(':memory:'));
    w.deps.memory = { store: memory, recall: { store: memory } };
    const session = w.sessions.open('owner');
    const id = barrel.enqueueTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: request,
    });
    expect(providerMessages(w.turns.get(id))[0]?.privateHistoryAdmission).toBe('local');
    w.deps.workMessageOwner = () => ({ userId: 4242, chatId: 4242 });

    expect(await barrel.resumeTurn(w.deps, id)).toMatchObject({
      turnId: id,
      stopped: 'answered',
      text: reply,
    });
    expect(memory.searchEpisodes('host', 'blue')).toEqual([]);
    expect(w.sessions.read(session)).toContainEqual(
      expect.objectContaining({ traceId: id, role: 'assistant', content: reply }),
    );
  });
});

describe('private history on a real continuation', () => {
  it.each([false, true])('reevaluates the owner binding (changed = %s)', async (changed) => {
    const malformed = new ProviderError('fixture parse detail', true, undefined, 'output');
    const w = world([
      new ProviderError('fixture upstream detail', false, 402, 'transport'),
      malformed,
      malformed,
      answer('finished'),
    ]);
    let ownerId = 4242;
    w.deps.workMessageOwner = () => ({ userId: ownerId, chatId: ownerId });
    w.deps.profile = { ...CONSERVATIVE, recovery: ['nudge'] };
    const session = w.sessions.open('owner');
    const input = { principal: owner, tenant: 'host', surface: 'cli', session };
    const failed = await barrel.runTurn(w.deps, { ...input, text: 'purple compass request' });
    expect(failed).toMatchObject({ stopped: 'error' });
    const work = await barrel.runTurn(w.deps, { ...input, text: 'review the pending work' });
    expect(work).toMatchObject({ stopped: 'continuable' });
    const before = providerMessages(w.turns.get(work.turnId));
    expect(before).toContainEqual(
      expect.objectContaining({ role: 'user', origin: 'history-outcome' }),
    );
    expect(JSON.stringify(before)).toContain('argomenti non erano JSON valido');

    if (changed) ownerId += 1;
    const result = await barrel.continueTurn(w.deps, work.turnId, {
      message: { role: 'user', origin: 'owner', content: [{ type: 'text', text: 'continue' }] },
    });
    expect(result).toMatchObject({ stopped: 'answered' });
    const request = (w.deps.provider as Scripted).seen.at(-1);
    expect(request?.messages.some((m) => m.origin === 'history-outcome')).toBe(!changed);
    const text = JSON.stringify(request?.messages);
    expect(text.includes('purple compass request')).toBe(!changed);
    expect(text).toContain('review the pending work');
    for (const absent of [
      'argomenti non erano JSON valido',
      'fixture upstream detail',
      'HTTP 402',
    ]) {
      expect(text).not.toContain(absent);
    }
  });
});

describe('enqueueTurn durable identity', () => {
  it('honours a caller-supplied durable identity instead of minting a competing row', () => {
    const w = world([]);
    const session = w.sessions.open('explicit-enqueue-id');
    const id = barrel.enqueueTurn(w.deps, {
      id: 'occurrence-owned-turn-id',
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'wake from a durable occurrence',
    });

    expect(id).toBe('occurrence-owned-turn-id');
    expect(w.turns.get('occurrence-owned-turn-id')).not.toBeNull();
  });
});

describe('agent/loop.ts è un barile, e niente altro', () => {
  it('espone i cinque valori pubblici che i 35 importatori vedevano prima', () => {
    expect(typeof barrel.MAX_RESUMES).toBe('number');
    expect(typeof barrel.enqueueTurn).toBe('function');
    expect(typeof barrel.denyText).toBe('function');
    expect(typeof barrel.runTurn).toBe('function');
    expect(typeof barrel.resumeTurn).toBe('function');
  });

  it('non dichiara più niente da sé: solo commento e ri-esportazioni', () => {
    const testo = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'loop.ts'),
      'utf8',
    );
    const dichiarazioni = testo
      .split('\n')
      .filter((riga) =>
        /^(export )?(async )?(function|class|const|let|var|type|interface) /.test(riga),
      );
    expect(dichiarazioni).toEqual([]);
    // Il tetto che la fetta dichiara. Non è estetica: una riga di logica qui
    // è una riga che nessuno dei nove moduli possiede.
    expect(testo.split('\n').length).toBeLessThan(100);
  });
});

describe('l imbuto: il drain sta su drive(), non su finish()', () => {
  it('provider error retryable: la lease si arrende da continuable e la correzione resta durevole', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    // P0-B: l'esaurimento retryable non è più un errore terminale — la lease
    // cede da continuable con il lavoro intatto. La correzione deve comunque
    // essere salvata esattamente una volta dall'imbuto, e il testo non deve
    // esporre quello del provider.
    const coda: string[] = [];
    const w = world([new ProviderError('502 dal provider', true, 502, 'transport')], (n) => {
      // L'undicesimo tentativo è l'ultimo (`MAX_TRANSPORT_RETRIES` = 10): nessun
      // giro successivo la drena, quindi al rilascio è ancora nella porta.
      if (n === 11) coda.push(CORREZIONE);
    });
    const session = w.sessions.open('ramo-throw');

    const result = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'cerca una cosa',
      steer: () => coda.splice(0),
    });

    expect(result).toMatchObject({ stopped: 'continuable', reason: 'provider_transport' });
    expect(result.text).toContain('riprendi');
    expect(result.text).not.toContain('502 dal provider');
    expect(w.turns.get(result.turnId)?.status).toBe('continuable');
    expect(quante(w.sessions.read(session), CORREZIONE)).toBe(1);
    expect(coda).toEqual([]);
  });

  it('provider error non-retryable: resta terminale, forma sicura', async () => {
    // Una chiave morta non guarisce con una nuova lease: errore terminale,
    // testo tipizzato senza il testo del provider.
    const w = world([new ProviderError('chiave morta', false, 401, 'transport')]);
    const session = w.sessions.open('ramo-terminal');

    const result = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'cerca una cosa',
    });

    expect(result).toMatchObject({ stopped: 'error', reason: 'provider_error' });
    expect(result.text).toContain('HTTP 401');
    expect(result.text).not.toContain('chiave morta');
  });

  it('provider HTTP 402 reaches the owner as a payment diagnostic', async () => {
    const w = world([new ProviderError('private billing payload', false, 402, 'transport')]);
    const session = w.sessions.open('ramo-payment-required');

    const result = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'completa il lavoro',
    });

    expect(result).toMatchObject({ stopped: 'error', reason: 'provider_error' });
    expect(result.text).toContain('HTTP 402');
    expect(result.text).toContain('saldo');
    expect(result.text).toContain('limiti');
    expect(result.text).not.toContain('Riprova tra poco');
    expect(result.text).not.toContain('private billing payload');
  });

  it('provider HTTP 404 reaches the owner as a routing diagnostic', async () => {
    const w = world([new ProviderError('private route payload', false, 404, 'transport')]);
    const session = w.sessions.open('ramo-route-not-found');

    const result = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'rispondi',
    });

    expect(result).toMatchObject({ stopped: 'error', reason: 'provider_error' });
    expect(result.text).toContain('HTTP 404');
    expect(result.text).toContain('provider.routing');
    expect(result.text).not.toContain('Riprova tra poco');
    expect(result.text).not.toContain('private route payload');
  });

  it('ramo di ritorno: una volta sola, e nessun secondo scrittore', async () => {
    const coda: string[] = [];
    const w = world([answer('ecco')], (n) => {
      if (n === 1) coda.push(CORREZIONE);
    });
    const session = w.sessions.open('ramo-ritorno');
    const r = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'dimmi',
      steer: () => coda.splice(0),
    });
    expect(r.stopped).toBe('answered');
    // Uno. Un drain dentro `finish()` che svuotasse la porta senza scrivere
    // porterebbe questo a zero; l'imbuto è l'unico scrittore.
    expect(quante(w.sessions.read(session), CORREZIONE)).toBe(1);
    expect(coda).toEqual([]);
  });

  it('ramo aborted: la porta si svuota e la correzione si butta, perché l owner ha detto /stop', async () => {
    // L'unica eccezione deliberata dell'imbuto, ed è anche il rosso di un
    // drain dentro `finish()`: `finish` è la strada di ritorno di `aborted`,
    // quindi una scrittura là metterebbe in conversazione proprio la frase
    // che l'owner ha appena interrotto.
    const coda: string[] = [CORREZIONE];
    const controller = new AbortController();
    // `/stop` arrivato prima che la corsia prendesse la riga, con una
    // correzione ancora nella porta del connettore: il giro lo vede al suo
    // primo checkpoint e chiude con `finish(scope, 'aborted', …)`.
    controller.abort();
    const w = world([answer('non arriverà mai')]);
    const session = w.sessions.open('ramo-aborted');
    const r = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'parti',
      signal: controller.signal,
      steer: () => coda.splice(0),
    });
    expect(r.stopped).toBe('aborted');
    expect(quante(w.sessions.read(session), CORREZIONE)).toBe(0);
    expect(quante(providerMessages(w.turns.get(r.turnId)!), CORREZIONE)).toBe(0);
    expect(coda).toEqual([]);
  });
});

describe('i rifiuti terminali restano con le porte d ingresso', () => {
  it('un resume su un modello diverso chiude la riga e rende le parole mai viste', () => {
    const w = world([answer('mai chiamato')]);
    const session = w.sessions.open('modello-cambiato');
    const id = barrel.enqueueTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'la domanda',
    });
    // Una riga che ha già parlato col modello, e una correzione arrivata dopo:
    // è `codaMaiVista` che deve restituirla all'owner dentro il rifiuto.
    const riga = w.turns.get(id)!;
    const reclamata = w.turns.claim(id, process.pid, NOW())!;
    // Sospesa con una scadenza già passata: è la forma in cui la corsia
    // ritrova davvero un turno da riprendere, e la correzione `/steer` che
    // `suspendHere` ha parcheggiato nei `messages` è là dentro.
    w.turns.suspend(
      id,
      {
        messages: [
          ...providerMessages(riga),
          { role: 'assistant', content: [{ type: 'text', text: 'una risposta' }] },
          { role: 'user', content: [{ type: 'text', text: CORREZIONE }] },
        ],
        taint: riga.taint,
        counters: riga.counters,
        wakeAt: new Date('2026-09-05T09:00:00.000Z').toISOString(),
        waitFor: null,
      },
      reclamata.claimToken,
    );

    // Una domanda ancora aperta su questo turno: il rifiuto terminale la
    // ritira (#742), o resterebbe `decision IS NULL` per sempre.
    const aperta = w.approvals.ask(
      { turnId: id, capability: 'sys.shell', resource: 'rm', prompt: 'eseguo?', taint: 0 },
      NOW(),
    );

    return barrel.resumeTurn({ ...w.deps, model: 'un-altro-modello' }, id).then((esito) => {
      expect('why' in esito && esito.why).toBe('model_changed');
      expect('detail' in esito && esito.detail).toContain(CORREZIONE);
      expect(w.turns.get(id)!.status).toBe('done');
      expect(w.approvals.get(aperta)?.withdrawnAt).not.toBeNull();
      expect(w.approvals.open(id)).toBeNull();
    });
  });
});

describe('a live model switch is atomic at the turn boundary', () => {
  it('does not send an unbound pre-upgrade audio checkpoint to a new endpoint', async () => {
    const w = world([]);
    const id = barrel.enqueueTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session: w.sessions.open('legacy-voice'),
      text: 'synthetic recording',
      audios: [{ type: 'audio', mediaType: 'audio/ogg', data: 'T2dnUw==' }],
    });
    const transport = vi.fn(async () => Response.json({}, { status: 400 }));
    w.deps.provider = connectionProvider(
      { kind: 'openai-compat', auth: 'none', baseUrl: 'https://other.example.test/v1' },
      '/unused',
      transport,
    );
    const result = await barrel.resumeTurn(w.deps, id);
    expect(transport).not.toHaveBeenCalled();
    expect(result).toMatchObject({ stopped: 'error' });
  });

  it.each(['original-account', 'another-account', undefined])(
    'projects checkpointed voice history only to its original recipient (%s)',
    async (destination) => {
      const w = world([answer('a normal follow-up')]);
      const session = w.sessions.open('saved-voice-history');
      const id = barrel.enqueueTurn(w.deps, {
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        session,
        text: 'continue the current question',
      });
      const row = w.turns.get(id);
      const claim = w.turns.claim(id, process.pid, NOW());
      if (!row || !claim) throw new Error('Missing fixture claim');
      const historical = 'saved voice evidence';
      expect(
        w.turns.suspend(
          id,
          {
            messages: [
              {
                role: 'user',
                content: [{ type: 'text', text: historical }],
                voiceTranscriptDestination: 'original-account',
              },
              ...providerMessages(row),
            ],
            taint: row.taint,
            counters: { ...row.counters, contextBuilt: true },
            wakeAt: NOW().toISOString(),
            waitFor: null,
          },
          claim.claimToken,
        ),
      ).toBe(true);
      w.deps.voiceTranscriptDestination = destination;
      expect(await barrel.resumeTurn(w.deps, id)).toMatchObject({ stopped: 'answered' });
      const prompt = JSON.stringify((w.deps.provider as Scripted).seen[0]?.messages);
      expect(prompt).toContain('continue the current question');
      expect(prompt.includes(historical)).toBe(destination === 'original-account');
    },
  );

  it.each(['another-account', undefined])(
    'withholds a queued transcript on the same model if its destination becomes %s',
    async (destination) => {
      const w = world([answer('must not run')]);
      const session = w.sessions.open('queued-voice');
      const id = barrel.enqueueTurn(w.deps, {
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        session,
        text: 'synthetic voice marker',
        authoredText: '',
        voiceTranscriptDestination: 'original-account',
      });
      w.deps.voiceTranscriptDestination = destination;
      const result = await barrel.resumeTurn(w.deps, id);
      expect((w.deps.provider as Scripted).seen).toHaveLength(0);
      expect(result).toMatchObject({ stopped: 'error', reason: 'voice_destination_changed' });
      expect(JSON.stringify(w.sessions.read(session))).not.toContain('synthetic voice marker');
    },
  );

  it('moves a never-started queued turn to the model selected before its first attempt', async () => {
    const providerA = new Scripted([answer('risposta A')]);
    const providerB = new Scripted([answer('risposta B')]);
    const w = world([]);
    w.deps.provider = providerA;
    w.deps.model = 'model-a';
    const session = w.sessions.open('queued-model-switch');
    const id = barrel.enqueueTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'domanda accodata',
    });

    // Simula il cambio config persistito tra enqueue e il primo tick della lane.
    w.deps.prepareTurn = () => {
      w.deps.model = 'model-b';
      w.deps.provider = providerB;
    };

    const result = await barrel.resumeTurn(w.deps, id);

    expect('stopped' in result && result.stopped).toBe('answered');
    expect(w.turns.get(id)).toMatchObject({ providerLease: { model: 'model-b' }, status: 'done' });
    expect(providerB.seen).toHaveLength(1);
    expect(providerA.seen).toHaveLength(0);
  });

  it('a turn already inside provider A keeps provider, model and profile A for its retry', async () => {
    const providerB = new Scripted([answer('risposta B')]);
    let w!: ReturnType<typeof world>;

    w = world(
      [new ProviderError('output malformato', true, 400, 'output'), answer('risposta A')],
      (n) => {
        if (n !== 1) return;

        w.deps.provider = providerB;
        w.deps.model = 'model-b';
        w.deps.profile = {
          ...CONSERVATIVE,
          name: 'profile-b',
          sampling: 'model-default',
        };
      },
    );

    const providerA = w.deps.provider as Scripted;
    const session = w.sessions.open('turn-boundary-model');

    const result = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'resta sul modello con cui hai iniziato',
    });

    expect(result.stopped).toBe('answered');
    expect(result.text).toBe('risposta A');

    expect(providerA.seen).toHaveLength(2);
    expect(providerA.seen.map((call) => call.model)).toEqual(['test-model', 'test-model']);

    expect(providerA.seen[1]?.temperature).toBe(0);
    expect(providerB.seen).toHaveLength(0);
  });
});

describe('continueTurn rifiuta senza toccare la riga', () => {
  const grant: Message = { role: 'user', content: [{ type: 'text', text: 'riprendi' }] };
  const counters = {
    iterations: 3,
    recoveriesUsed: 5,
    transportRetriesLeft: 7,
    truncationsUsed: 0,
    toolCallsMade: 2,
    nudgedForCompletion: false,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    spentUsd: 0,
    resumes: 0,
    contextBuilt: true,
    activeModelMs: 0,
  };
  const reason = { class: 'provider_empty' as const, lease: 0, at: '2026-09-18T17:14:09.000Z' };

  /** Una riga continuabile pronta, costruita dalle API durevoli come un rilascio vero. */
  function continuableRow(
    w: ReturnType<typeof world>,
    over: { model?: string; contextBuilt?: boolean } = {},
  ) {
    const created = w.turns.create(
      {
        id: 'cont-1',
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        sessionId: 's1',
        model: over.model ?? 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'fai' }] }],
        taint: 0,
        counters: { ...counters, contextBuilt: over.contextBuilt ?? true },
      },
      4242,
    );
    expect(
      w.turns.releaseContinuable(
        'cont-1',
        {
          messages: providerMessages(created),
          taint: 0,
          counters: { ...counters, contextBuilt: over.contextBuilt ?? true },
          reason,
        },
        created.claimToken,
      ),
    ).toBe(true);
    return w.turns.get('cont-1')!;
  }

  it('not_found su id ignoto', async () => {
    const w = world([answer('ok')]);
    const r = await barrel.continueTurn(w.deps, 'nope', { message: { ...grant } });
    expect(r).toMatchObject({ turnId: 'nope', why: 'not_found' });
  });

  it('not_continuable su riga running o done, senza scriverci niente', async () => {
    const w = world([answer('ok')]);
    const running = w.turns.create(
      {
        id: 'run-1',
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        sessionId: 's1',
        model: 'test-model',
        messages: [],
        taint: 0,
        counters,
      },
      4242,
    );
    const r = await barrel.continueTurn(w.deps, 'run-1', { message: { ...grant } });
    expect(r).toMatchObject({ why: 'not_continuable' });
    expect(w.turns.get('run-1')?.status).toBe('running');
    expect(w.turns.leasesFor('run-1')).toHaveLength(1);
  });

  it('model_changed rifiuta e lascia la riga continuabile per il modello originale', async () => {
    const w = world([answer('ok')]);
    continuableRow(w, { model: 'other-model' });
    const r = await barrel.continueTurn(w.deps, 'cont-1', { message: { ...grant } });
    expect(r).toMatchObject({ why: 'model_changed' });
    expect(w.turns.get('cont-1')?.status).toBe('continuable');
  });

  it('unstarted rifiuta: senza preambolo non c è transcript da continuare', async () => {
    const w = world([answer('ok')]);
    continuableRow(w, { contextBuilt: false });
    const r = await barrel.continueTurn(w.deps, 'cont-1', { message: { ...grant } });
    expect(r).toMatchObject({ why: 'unstarted' });
    expect(w.turns.get('cont-1')?.status).toBe('continuable');
  });

  function deadRow(w: ReturnType<typeof world>, deadStreak: number, at = NOW().toISOString()) {
    const created = w.turns.create(
      {
        id: 'cont-1',
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        sessionId: 's1',
        model: 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'fai' }] }],
        taint: 0,
        counters: { ...counters, contextBuilt: true },
      },
      4242,
    );
    expect(
      w.turns.releaseContinuable(
        'cont-1',
        {
          messages: providerMessages(created),
          taint: 0,
          counters: { ...counters, contextBuilt: true },
          reason: {
            class: 'model_deadline' as const,
            lease: 2,
            deadStreak,
            completed: { toolCalls: 2 },
            at,
          },
        },
        created.claimToken,
      ),
    ).toBe(true);
    return w.turns.get('cont-1')!;
  }

  it('dead_route rifiuta la quarta lease morta senza bruciare contesto', async () => {
    const w = world([answer('ok')]);
    deadRow(w, 3);
    const leasesBefore = w.turns.leasesFor('cont-1').length;
    const r = await barrel.continueTurn(w.deps, 'cont-1', { message: { ...grant } });
    expect(r).toMatchObject({ turnId: 'cont-1', why: 'dead_route' });
    if ('detail' in r) {
      expect(r.detail).toContain('test-model');
      expect(r.detail).not.toContain('riprendi');
    }
    expect(w.turns.get('cont-1')?.status).toBe('continuable');
    expect(w.turns.leasesFor('cont-1')).toHaveLength(leasesBefore);
  });

  it('sotto soglia la continuazione parte ancora', async () => {
    const w = world([answer('ok')]);
    deadRow(w, 2);
    const r = await barrel.continueTurn(w.deps, 'cont-1', { message: { ...grant } });
    expect(r).not.toHaveProperty('why');
  });

  it('scaduto il cooldown, una lease di sonda riparte', async () => {
    const w = world([answer('ok')]);
    deadRow(w, 3, new Date(NOW().getTime() - 31 * 60_000).toISOString());
    const r = await barrel.continueTurn(w.deps, 'cont-1', { message: { ...grant } });
    expect(r).not.toHaveProperty('why');
  });

  it('resumeTurn su riga continuable rifiuta con la strada giusta, senza consumare resume', async () => {
    const w = world([answer('ok')]);
    continuableRow(w);
    const r = await barrel.resumeTurn(w.deps, 'cont-1');
    expect(r).toMatchObject({ turnId: 'cont-1', why: 'continuable' });
    expect(w.turns.get('cont-1')?.status).toBe('continuable');
    expect(w.turns.get('cont-1')?.counters.resumes).toBe(0);
  });
});

/**
 * #741 — con più domande aperte il turno riprende solo quando sono decise tutte.
 *
 * Un giro può chiedere più approvazioni (una per tool call che ne ha bisogno):
 * ognuna ha la sua riga in `approvals`, e un click ne decide **una**. La
 * barriera del turno è un `wait_for` solo, quindi `wake` lo riporta `runnable`
 * alla prima decisione: senza guardia il modello ripartirebbe, rifarebbe le
 * chiamate e ri-chiederebbe le domande ancora aperte — id nuovi, tastiere
 * nuove, e il turno che "riprende" quando non dovrebbe.
 *
 * L'autorità della condizione è `ApprovalStore.open(turnId)`: la prima domanda
 * ancora aperta. Finora non aveva chiamanti.
 */
describe('#741 — la ripresa aspetta tutte le domande aperte, non una', () => {
  const counters = {
    iterations: 2,
    recoveriesUsed: 0,
    transportRetriesLeft: 10,
    truncationsUsed: 0,
    toolCallsMade: 2,
    nudgedForCompletion: false,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    spentUsd: 0,
    resumes: 0,
    contextBuilt: true,
    activeModelMs: 0,
  };

  /** Una riga avviata, sospesa su `b`, con due domande aperte nello stesso giro. */
  function dueDomande(w: ReturnType<typeof world>): { id: string; a: string; b: string } {
    const record = w.turns.create(
      {
        id: 'c'.repeat(32),
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        sessionId: 'multi-ask',
        model: 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'due comandi' }] }],
        taint: 0,
        counters,
      },
      4242,
    );
    const a = w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo a',
        prompt: 'eseguo a?',
        taint: 0,
      },
      NOW(),
    );
    const b = w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo b',
        prompt: 'eseguo b?',
        taint: 0,
      },
      NOW(),
    );
    w.turns.suspend(
      record.id,
      {
        messages: providerMessages(record),
        taint: 0,
        counters: record.counters,
        wakeAt: new Date(NOW().getTime() + APPROVAL_WINDOW_MS).toISOString(),
        waitFor: `approval:${b}`,
      },
      record.claimToken,
    );
    return { id: record.id, a, b };
  }

  it('la prima decisione non fa partire il modello: la ripresa ri-sospende sulla domanda ancora aperta', async () => {
    const w = world([answer('non deve partire')]);
    const { id, a, b } = dueDomande(w);

    // L'owner decide la prima; la lane lo riprende.
    expect(w.approvals.decide(a, 'allow', NOW())).toBe('ok');
    expect(w.turns.wake(id, NOW())).toBe(true);

    const esito = await barrel.resumeTurn(w.deps, id);

    expect('stopped' in esito && esito.stopped).toBe('suspended');
    expect((w.deps.provider as Scripted).seen).toHaveLength(0);
    expect(w.turns.get(id)).toMatchObject({ status: 'waiting', waitFor: `approval:${b}` });
    // La decisione presa resta non consumata: vale per il tool quando riparte.
    expect(w.approvals.get(a)).toMatchObject({ decision: 'allow', consumedAt: null });
  });

  it('decisa anche la seconda, il turno riprende davvero', async () => {
    const w = world([answer('fatto')]);
    const { id, a, b } = dueDomande(w);

    w.approvals.decide(a, 'allow', NOW());
    w.turns.wake(id, NOW());
    await barrel.resumeTurn(w.deps, id); // ri-sospende su b, senza modello

    expect(w.approvals.decide(b, 'allow', NOW())).toBe('ok');
    expect(w.turns.wake(id, NOW())).toBe(true);

    const esito = await barrel.resumeTurn(w.deps, id);

    expect('stopped' in esito && esito.stopped).toBe('answered');
    expect((w.deps.provider as Scripted).seen).toHaveLength(1);
  });

  /**
   * Il braccio della scadenza: una decisione non consumata **e** una domanda
   * aperta già oltre la finestra non devono ri-sospendere — il turno riprende
   * e `wakeReport` racconta il timer. Senza questo caso il ramo
   * `scadenzaDellaDomanda > ora` sopravvive a ogni mutazione (review 2026-09-29).
   */
  it('una domanda aperta oltre la finestra non ri-sospende: il turno riprende e il timer lo racconta', async () => {
    const w = world([answer('te lo dico')]);
    const record = w.turns.create(
      {
        id: 'd'.repeat(32),
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        sessionId: 'multi-ask-scaduta',
        model: 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'due comandi' }] }],
        taint: 0,
        counters,
      },
      4242,
    );
    // A decisa, B aperta ma chiesta **oltre** la finestra: è la forma della
    // scadenza, non del click.
    const a = w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo a',
        prompt: 'eseguo a?',
        taint: 0,
      },
      NOW(),
    );
    const b = w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo b',
        prompt: 'eseguo b?',
        taint: 0,
      },
      new Date(NOW().getTime() - APPROVAL_WINDOW_MS - 60_000),
    );
    w.turns.suspend(
      record.id,
      {
        messages: providerMessages(record),
        taint: 0,
        counters: record.counters,
        wakeAt: new Date(NOW().getTime() - 60_000).toISOString(),
        waitFor: `approval:${b}`,
      },
      record.claimToken,
    );
    w.approvals.decide(a, 'allow', NOW());
    expect(w.turns.wake(record.id, NOW())).toBe(true);

    const esito = await barrel.resumeTurn(w.deps, record.id);

    // Il modello riparte col referto del timer, non ri-sospende.
    expect('stopped' in esito && esito.stopped).toBe('answered');
    expect((w.deps.provider as Scripted).seen).toHaveLength(1);
  });
});

/**
 * #749 — un referto di `process_exit` non si perde per una decisione non
 * consumata.
 *
 * La guardia multi-ask (#741) ri-sospende quando c'è una decisione non
 * consumata e una domanda aperta nella finestra. Ma quella guardia esiste per
 * un risveglio **da click sulla barriera di approvazione**: se la riga
 * aspettava un processo uscito, ri-sospendere butta via il referto dell'uscita
 * — il fatto che il modello deve ricevere — e lo sostituisce con un'attesa che
 * nessuno ha chiesto. La decisione non consumata non si butta: resta per il
 * tool quando riparte (`consume`).
 */
describe('#749 — la guardia multi-ask non scavalca un referto di processo uscito', () => {
  const counters = {
    iterations: 2,
    recoveriesUsed: 0,
    transportRetriesLeft: 10,
    truncationsUsed: 0,
    toolCallsMade: 2,
    nudgedForCompletion: false,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    spentUsd: 0,
    resumes: 0,
    contextBuilt: true,
    activeModelMs: 0,
  };

  it('barriera `process_exit` con pid uscito: il turno riprende col referto, non ri-sospende', async () => {
    const w = world([answer('riparto')]);
    const record = w.turns.create(
      {
        id: 'e'.repeat(32),
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        sessionId: 'multi-ask-exit',
        model: 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'due comandi' }] }],
        taint: 0,
        counters,
      },
      4242,
    );
    // A decisa (non consumata), B aperta: la firma di un risveglio da click.
    const a = w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo a',
        prompt: 'eseguo a?',
        taint: 0,
      },
      NOW(),
    );
    w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo b',
        prompt: 'eseguo b?',
        taint: 0,
      },
      NOW(),
    );
    // Ma la barriera della riga è un processo uscito: l'ultima attesa del giro
    // ha vinto (`wait_for` è uno solo). Il pid non esiste — è uscito.
    const morto = 999_999_999;
    w.turns.suspend(
      record.id,
      {
        messages: providerMessages(record),
        taint: 0,
        counters: record.counters,
        wakeAt: new Date(NOW().getTime() + APPROVAL_WINDOW_MS).toISOString(),
        waitFor: `process_exit:${morto}`,
      },
      record.claimToken,
    );
    w.approvals.decide(a, 'allow', NOW());
    expect(w.turns.wake(record.id, NOW())).toBe(true);

    const esito = await barrel.resumeTurn(w.deps, record.id);

    // Il modello riparte col referto dell'uscita, non ri-sospende su B.
    expect('stopped' in esito && esito.stopped).toBe('answered');
    expect((w.deps.provider as Scripted).seen).toHaveLength(1);
    expect(JSON.stringify((w.deps.provider as Scripted).seen[0])).toContain(
      `il processo ${morto} è uscito`,
    );
  });
});

/**
 * #762 — il referto di risveglio non mente sul perché, il trade è
 * esplicito, e anche il click differito lascia la sua span.
 *
 * (a) Un click sveglia la riga a prescindere dalla sua barriera: con un
 * `process_exit` vivo e la scadenza nel futuro, il referto deve nominare la
 * risposta, non affermare una scadenza che nessuno ha osservato.
 *
 * (b) Ripartendo su `process_exit` con una decisione presa e una domanda
 * aperta, il referto nomina entrambi gli stati: la decisione non consumata
 * resta per il tool, la domanda aperta verrà ritirata se il turno chiude.
 *
 * (c) La ri-sospensione su click differito emette la sua span `muffin.turn`:
 * prima ritornava prima che la span nascesse.
 */
describe('#762 — il referto di risveglio dice il vero', () => {
  const counters762 = {
    iterations: 2,
    recoveriesUsed: 0,
    transportRetriesLeft: 10,
    truncationsUsed: 0,
    toolCallsMade: 2,
    nudgedForCompletion: false,
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    spentUsd: 0,
    resumes: 0,
    contextBuilt: true,
    activeModelMs: 0,
  };

  /** Riga sospesa su `process_exit`, con una decisione non consumata e una domanda aperta. */
  function attesaProcesso(
    w: ReturnType<typeof world>,
    waitFor: string,
    wakeAt: string,
  ): { id: string; a: string } {
    const record = w.turns.create(
      {
        id: 'f'.repeat(32),
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        sessionId: 'wake-762',
        model: 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'aspetta il processo' }] }],
        taint: 0,
        counters: counters762,
      },
      4242,
    );
    const a = w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo a',
        prompt: 'eseguo a?',
        taint: 0,
      },
      NOW(),
    );
    w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo b',
        prompt: 'eseguo b?',
        taint: 0,
      },
      NOW(),
    );
    w.turns.suspend(
      record.id,
      {
        messages: providerMessages(record),
        taint: 0,
        counters: record.counters,
        wakeAt,
        waitFor,
      },
      record.claimToken,
    );
    return { id: record.id, a };
  }

  it('(a) barriera viva e scadenza futura: il referto nomina la risposta, non la scadenza', async () => {
    const w = world([answer('riparto dalla risposta')]);
    // Questo processo è vivo per definizione: la barriera non si è aperta.
    const { id, a } = attesaProcesso(
      w,
      `process_exit:${process.pid}`,
      new Date(NOW().getTime() + APPROVAL_WINDOW_MS).toISOString(),
    );
    // Il click decide A e sveglia la riga — la stessa sequenza di `handleCallback`.
    w.approvals.decide(a, 'allow', NOW());
    expect(w.turns.wake(id, NOW())).toBe(true);

    const esito = await barrel.resumeTurn(w.deps, id);

    expect('stopped' in esito && esito.stopped).toBe('answered');
    expect((w.deps.provider as Scripted).seen).toHaveLength(1);
    const testo = JSON.stringify((w.deps.provider as Scripted).seen[0]);
    expect(testo).toMatch(/risposta/);
    expect(testo).not.toMatch(/scadut/);
  });

  it('(b) ripresa su `process_exit`: il referto nomina decisione e domanda aperta', async () => {
    const w = world([answer('ho capito il trade')]);
    const morto = 999_999_999;
    const { id, a } = attesaProcesso(
      w,
      `process_exit:${morto}`,
      new Date(NOW().getTime() + APPROVAL_WINDOW_MS).toISOString(),
    );
    w.approvals.decide(a, 'allow', NOW());
    expect(w.turns.wake(id, NOW())).toBe(true);

    const esito = await barrel.resumeTurn(w.deps, id);

    expect('stopped' in esito && esito.stopped).toBe('answered');
    const testo = JSON.stringify((w.deps.provider as Scripted).seen[0]);
    expect(testo).toContain(`il processo ${morto} è uscito`);
    expect(testo).toMatch(/non ancora usata/);
    expect(testo).toMatch(/ritirata/);
  });

  it('(c) il click differito lascia la sua span nel trace', async () => {
    const w = world([answer('non deve partire')]);
    // Due domande aperte, barriera sull'ultima: la forma del click differito.
    const record = w.turns.create(
      {
        id: 'c'.repeat(32),
        principal: owner,
        tenant: 'host',
        surface: 'cli',
        sessionId: 'differito-762',
        model: 'test-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'due comandi' }] }],
        taint: 0,
        counters: counters762,
      },
      4242,
    );
    const a = w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo a',
        prompt: 'eseguo a?',
        taint: 0,
      },
      NOW(),
    );
    const b = w.approvals.ask(
      {
        turnId: record.id,
        capability: 'sys.shell',
        resource: 'echo b',
        prompt: 'eseguo b?',
        taint: 0,
      },
      NOW(),
    );
    w.turns.suspend(
      record.id,
      {
        messages: providerMessages(record),
        taint: 0,
        counters: record.counters,
        wakeAt: new Date(NOW().getTime() + APPROVAL_WINDOW_MS).toISOString(),
        waitFor: `approval:${b}`,
      },
      record.claimToken,
    );
    const id = record.id;

    // L'owner decide la prima; la lane lo riprende; la guardia ri-sospende su b.
    expect(w.approvals.decide(a, 'allow', NOW())).toBe('ok');
    expect(w.turns.wake(id, NOW())).toBe(true);

    const esito = await barrel.resumeTurn(w.deps, id);

    expect('stopped' in esito && esito.stopped).toBe('suspended');
    expect((w.deps.provider as Scripted).seen).toHaveLength(0);
    const righe = readdirSync(join(w.home, 'traces'))
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) =>
        readFileSync(join(w.home, 'traces', f), 'utf8')
          .split('\n')
          .filter((r) => r.trim() !== '')
          .map((r) => JSON.parse(r) as { name: string; attributes: Record<string, unknown> }),
      );
    const span = righe.find(
      (s) => s.name === 'muffin.turn' && s.attributes?.['muffin.turn.id'] === id,
    );
    expect(span).toBeDefined();
  });
});

it('closes queued project Work when its grant is gone so the next tick can reach other work', async () => {
  const w = world([answer('must not be called')]);
  let grant: import('../../core/projects/registry.js').ProjectSelection | undefined = {
    id: 'fixture',
    path: '/fixture',
    version: 'fixture-version',
  };
  w.deps.resolveProjectSelection = () => grant;
  const input = {
    principal: owner,
    tenant: 'host',
    surface: 'cli',
    session: w.sessions.open('project-queue'),
    text: 'fixture',
  };
  const id = barrel.enqueueTurn(w.deps, { ...input, projectSelection: grant });
  const next = barrel.enqueueTurn(w.deps, { ...input, id: 'next-work' });
  grant = undefined;
  expect(await barrel.resumeTurn(w.deps, id)).toMatchObject({ why: 'project_unavailable' });
  expect(w.turns.get(id)).toMatchObject({ status: 'done', outcome: 'error' });
  expect(w.turns.due(NOW(), 1).map(({ id }) => id)).toEqual([next]);
  expect((w.deps.provider as Scripted).seen).toEqual([]);
});

it('keeps project Work and the private conversation out of each other’s model context', async () => {
  const w = world([
    answer('first project-only answer'),
    answer('ordinary reply'),
    answer('second project reply'),
  ]);
  const first = { id: 'first', path: '/fixture-a', version: 'version-a' };
  const second = { id: 'second', path: '/fixture-b', version: 'version-b' };
  w.deps.resolveProjectSelection = (id) => [first, second].find((grant) => grant.id === id);
  const session = w.sessions.open('private-conversation');
  w.sessions.append(session, {
    role: 'user',
    content: 'private conversation fixture marker',
    surface: 'cli',
    createdAt: NOW().toISOString(),
  });
  const sessionFiles = readdirSync(join(w.home, 'sessions'));
  const input = { principal: owner, tenant: 'host', surface: 'cli', session, text: 'fixture goal' };
  await barrel.runTurn(w.deps, { ...input, projectSelection: first });
  expect(readdirSync(join(w.home, 'sessions'))).toEqual(sessionFiles);
  await barrel.runTurn(w.deps, input);
  await barrel.runTurn(w.deps, { ...input, projectSelection: second });

  const [firstCall, ordinaryCall, secondCall] = (w.deps.provider as Scripted).seen;
  expect(JSON.stringify(firstCall?.messages)).not.toContain('private conversation fixture marker');
  expect(JSON.stringify(ordinaryCall?.messages)).toContain('private conversation fixture marker');
  expect(JSON.stringify(ordinaryCall?.messages)).not.toContain('first project-only answer');
  expect(JSON.stringify(secondCall?.messages)).not.toContain('first project-only answer');
  expect(JSON.stringify(secondCall?.messages)).not.toContain('private conversation fixture marker');
});

it('keeps an owner follow-up in the project transcript when continuing Work', async () => {
  const w = world([{ ...answer('project partial'), stopReason: 'max_tokens' }]);
  const projectSelection = { id: 'fixture', path: '/fixture', version: 'fixture-version' };
  w.deps.resolveProjectSelection = () => projectSelection;
  const session = w.sessions.open('owner');
  const viewer = { principal: owner, tenant: 'host', surface: 'cli' };
  const original = 'fixture goal';
  const first = await barrel.runTurn(w.deps, {
    ...viewer,
    session,
    text: original,
    projectSelection,
  });
  expect(first.stopped).toBe('continuable');

  const note = 'Terminal Work note fixture';
  w.deps.provider = new Scripted([
    { ...answer('project partial again'), stopReason: 'max_tokens' },
  ]);
  const noted = await barrel.continueTurn(w.deps, first.turnId, {
    projectCaller: 'terminal',
    projectNote: note,
    message: barrel.explicitResumeMessage(first.turnId),
  });
  expect(noted).toMatchObject({ stopped: 'continuable' });

  const provider = new Scripted([answer('finished fixture')]);
  w.deps.provider = provider;
  const before = w.turns.get(first.turnId);
  const otherSurface = await barrel.continueTurn(w.deps, first.turnId, {
    message: { role: 'user', content: [{ type: 'text', text: 'continue fixture' }] },
    replyChannel: 'telegram:42',
  });
  expect(otherSurface).toMatchObject({ why: 'project_unavailable' });
  expect(provider.seen).toEqual([]);
  expect(w.turns.get(first.turnId)).toEqual(before);
  const followUp = 'project continuation fixture marker';
  const continued = await barrel.continueTurn(w.deps, first.turnId, {
    projectCaller: 'terminal',
    session,
    viewer,
    message: { role: 'user', origin: 'owner', content: [{ type: 'text', text: followUp }] },
  });
  expect(continued).toMatchObject({ stopped: 'answered' });
  const sent = provider.seen[0]?.messages;
  const blocks = sent?.flatMap((message) => message.content);
  expect(quante(blocks, original)).toBe(1);
  expect(quante(blocks, note)).toBe(1);
  expect(quante(blocks, followUp)).toBe(1);
  expect(
    sent?.some(
      (message) => message.origin === 'harness' && message.privateHistoryScope !== undefined,
    ),
  ).toBe(false);
  expect(w.sessions.read(session)).toEqual([]);
  const settled = w.turns.get(first.turnId);
  if (settled === null || 'why' in continued) throw new Error('fixture Work did not settle');
  expect(recoveredText(w.sessions, settled)).toBe(continued.text);
});

it.each(['transport guard', 'locked admission'] as const)(
  'leaves a project note and lease uncommitted when the %s denies dispatch',
  async (boundary) => {
    const w = world([{ ...answer('fixture partial'), stopReason: 'max_tokens' }]);
    const selection = { id: 'fixture', path: '/fixture', version: 'fixture-version' };
    let atTransport = false;
    let transportAllowed = false;
    w.deps.resolveProjectSelection = () => {
      const deciding = atTransport && (boundary === 'transport guard' || w.db.inTransaction);
      return deciding && !transportAllowed ? undefined : selection;
    };
    const first = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session: w.sessions.open('owner'),
      text: 'fixture goal',
      projectSelection: selection,
    });
    expect(first.stopped).toBe('continuable');

    const selectRow = w.db.prepare('SELECT * FROM turns WHERE id = ?');
    const before = selectRow.get(first.turnId);
    const leases = w.turns.leasesFor(first.turnId);
    const provider = new Scripted([answer('fixture complete')]);
    const chat = provider.chat.bind(provider);
    provider.chat = async (call) => {
      atTransport = true;
      try {
        return await chat(call);
      } finally {
        atTransport = false;
      }
    };
    w.deps.provider = provider;
    const resume = (projectNote: string) =>
      barrel.continueTurn(w.deps, first.turnId, {
        message: barrel.explicitResumeMessage(first.turnId),
        projectCaller: 'terminal',
        projectNote,
      });
    const rejected = 'Unsent fixture note.';
    const refused = await resume(rejected);
    expect(provider.seen).toEqual([]);
    expect(selectRow.get(first.turnId)).toEqual(before);
    expect(w.turns.leasesFor(first.turnId)).toEqual(leases);
    expect(refused).toMatchObject({ why: 'project_unavailable' });

    transportAllowed = true;
    const note = 'Accepted fixture note.';
    expect(await resume(note)).toMatchObject({ stopped: 'answered' });
    expect(provider.seen).toHaveLength(1);
    expect(JSON.stringify(provider.seen[0]?.messages)).toContain(note);
    expect(JSON.stringify(selectRow.get(first.turnId))).toContain(note);
    expect(JSON.stringify([provider.seen, selectRow.get(first.turnId)])).not.toContain(rejected);
  },
);

it('keeps a Telegram project continuation on its authenticated private channel', async () => {
  const w = world([{ ...answer('project partial'), stopReason: 'max_tokens' }]);
  const selection = { id: 'fixture', path: '/fixture', version: 'fixture-version' };
  const speaker: Principal = { kind: 'owner', connector: 'telegram', externalId: '42' };
  const session = w.sessions.open('private-conversation');
  w.deps.resolveProjectSelection = () => selection;
  const first = await barrel.runTurn(w.deps, {
    principal: speaker,
    tenant: 'host',
    surface: 'telegram',
    session,
    text: 'project fixture goal',
    projectSelection: selection,
    replyTo: { channel: 'telegram:42', chatId: 42 },
  });
  expect(first.stopped).toBe('continuable');
  const provider = new Scripted([answer('project fixture answer')]);
  w.deps.provider = provider;
  const message: Message = { role: 'user', content: [{ type: 'text', text: 'fixture follow-up' }] };
  const refused = await barrel.continueTurn(w.deps, first.turnId, {
    session,
    message,
    replyChannel: 'discord:fixture-dm',
  });
  expect(refused).toMatchObject({ why: 'project_unavailable' });
  const before = w.turns.get(first.turnId);
  const noteRefusal = await barrel.continueTurn(w.deps, first.turnId, {
    message,
    projectCaller: 'terminal',
    projectNote: 'A note for the terminal fixture.',
  });
  expect(noteRefusal).toMatchObject({ why: 'project_unavailable' });
  expect(w.turns.get(first.turnId)).toEqual(before);
  expect(provider.seen).toEqual([]);
  expect(w.turns.get(first.turnId)?.leaseIndex).toBe(0);
  const allowed = await barrel.continueTurn(w.deps, first.turnId, {
    session,
    message,
    replyChannel: 'telegram:42',
  });
  expect(allowed).toMatchObject({ stopped: 'answered' });
  expect(provider.seen).toHaveLength(1);
});

it('omits recognized credential-shaped placeholders before project storage and dispatch', async () => {
  const w = world([{ ...answer('project partial'), stopReason: 'max_tokens' }]);
  const projectSelection = { id: 'fixture', path: '/fixture', version: 'fixture-version' };
  w.deps.resolveProjectSelection = () => projectSelection;
  const session = w.sessions.open('private-conversation');
  const placeholders = ['fixture-opening', 'fixture-steer', 'fixture-continuation'];
  const corrections = [`"token": "${placeholders[1]}"`];
  const first = await barrel.runTurn(w.deps, {
    principal: owner,
    tenant: 'host',
    surface: 'cli',
    session,
    text: `"token": "${placeholders[0]}"`,
    projectSelection,
    steer: () => corrections.splice(0),
  });
  expect(first.stopped).toBe('continuable');
  const openingProvider = w.deps.provider as Scripted;
  const provider = new Scripted([answer('fixture answer')]);
  w.deps.provider = provider;
  const continued = await barrel.continueTurn(w.deps, first.turnId, {
    projectCaller: 'terminal',
    session,
    message: { role: 'user', content: [{ type: 'text', text: `"token": "${placeholders[2]}"` }] },
  });
  expect(continued).toMatchObject({ stopped: 'answered' });
  const recorded = JSON.stringify([openingProvider.seen, provider.seen, w.turns.get(first.turnId)]);
  for (const placeholder of placeholders) expect(recorded).not.toContain(placeholder);
  expect(recorded).toContain('Project text omitted');
});

it('shows project IDs in the shared continuation chooser without copying project goals', async () => {
  const w = world([answer('ordinary fixture reply')]);
  const projectSelection = { id: 'fixture', path: '/fixture', version: 'fixture-version' };
  w.deps.resolveProjectSelection = () => projectSelection;
  const session = w.sessions.open('owner');
  const input = { principal: owner, tenant: 'host', surface: 'cli', session };
  const projectGoal = 'project-only goal fixture marker';
  const ordinaryGoal = 'ordinary goal fixture marker';
  const projectId = barrel.enqueueTurn(w.deps, { ...input, text: projectGoal, projectSelection });
  const ordinaryId = barrel.enqueueTurn(w.deps, { ...input, text: ordinaryGoal });
  const times = [projectId, ordinaryId].map((id) => {
    const row = w.turns.claim(id, process.pid, NOW());
    if (row === null) throw new Error('fixture row was not claimed');
    expect(
      w.turns.releaseContinuable(
        id,
        {
          messages: providerMessages(row),
          taint: row.taint,
          counters: row.counters,
          reason: { class: 'provider_empty', lease: 0, at: NOW().toISOString() },
        },
        row.claimToken,
      ),
    ).toBe(true);
    return Date.parse(w.turns.get(id)?.updatedAt ?? '');
  });
  const match = barrel.resolveContinuation({
    turns: w.turns,
    principal: owner,
    tenant: input.tenant,
    sessionId: session.id,
    text: 'riprendi',
    hasAttachment: false,
    nowMs: Math.max(...times) + INVITATION_WINDOW_MS + 1,
  });
  if (match.kind !== 'ambiguous') throw new Error('expected the fixture continuation chooser');
  expect(match.candidateIds).toEqual(expect.arrayContaining([projectId, ordinaryId]));
  const before = [projectId, ordinaryId].map((id) => w.turns.get(id)?.providerLease.checkpoint);
  const choice = await barrel.askWhichContinuation(
    {
      turns: w.turns,
      sessions: w.sessions,
      model: w.deps.model,
      now: () => new Date(Math.max(...times)),
    },
    {
      ...input,
      text: 'riprendi',
      workId: 'choose-fixture',
      candidateIds: match.candidateIds,
    },
  );
  expect(choice.text).toContain(projectId.slice(0, 12));
  expect(choice.text).toContain(ordinaryGoal);
  expect(choice.text).not.toContain(projectGoal);
  expect(JSON.stringify(w.sessions.read(session))).not.toContain(ordinaryGoal);
  expect([projectId, ordinaryId].map((id) => w.turns.get(id)?.providerLease.checkpoint)).toEqual(
    before,
  );
  await barrel.runTurn(w.deps, { ...input, text: 'ordinary fixture question' });
  expect(JSON.stringify((w.deps.provider as Scripted).seen[0]?.messages)).not.toContain(
    projectGoal,
  );
});

it.each(['resume', 'continue'] as const)(
  'requires a fresh Work before a %s can replay a pre-isolation project checkpoint',
  async (entry) => {
    const w = world([answer('must not be called')]);
    const projectSelection = { id: 'fixture', path: '/fixture', version: 'fixture-version' };
    w.deps.resolveProjectSelection = () => projectSelection;
    const session = w.sessions.open('private-conversation');
    const id = barrel.enqueueTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'fixture goal',
      projectSelection,
    });
    const row = w.turns.claim(id, process.pid, NOW());
    if (row === null) throw new Error('fixture row was not claimed');
    const claimToken = row.claimToken;
    const checkpoint = {
      messages: [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: 'legacy owner context' }],
        },
        ...providerMessages(row),
      ],
      taint: row.taint,
      counters: { ...row.counters, contextBuilt: true },
    };
    const result = entry === 'resume' ? await resume() : await continueWork();
    expect(result).toMatchObject({
      why: 'project_unavailable',
      detail: expect.stringContaining('Apri un nuovo lavoro con lo stesso progetto'),
    });
    expect((w.deps.provider as Scripted).seen).toEqual([]);
    expect(w.sessions.read(session)).toEqual([]);

    async function resume() {
      expect(
        w.turns.suspend(
          id,
          {
            ...checkpoint,
            wakeAt: new Date(NOW().getTime() - 1).toISOString(),
            waitFor: null,
          },
          claimToken,
        ),
      ).toBe(true);
      return barrel.resumeTurn(w.deps, id);
    }

    async function continueWork() {
      expect(
        w.turns.releaseContinuable(
          id,
          {
            ...checkpoint,
            reason: { class: 'provider_empty', lease: 0, at: NOW().toISOString() },
          },
          claimToken,
        ),
      ).toBe(true);
      return barrel.continueTurn(w.deps, id, {
        projectCaller: 'terminal',
        session,
        message: { role: 'user', content: [{ type: 'text', text: 'continue fixture' }] },
      });
    }
  },
);

it.each(['revoked', 'mismatched'] as const)(
  'denies project Work %s while a provider request is being prepared',
  async (case_) => {
    const w = world([answer('must not be called')]);
    const selected = { id: 'fixture', path: '/fixture', version: 'fixture-version' };
    let current: typeof selected | undefined = selected;
    w.deps.resolveProjectSelection = () => current;
    const provider = w.deps.provider;
    provider.resolveReasoning = () => {
      current = case_ === 'revoked' ? undefined : { ...selected, version: 'replaced' };
      return undefined;
    };

    const result = await barrel.runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session: w.sessions.open('project-request'),
      text: 'fixture goal',
      projectSelection: selected,
    });
    expect(result).toMatchObject({
      stopped: 'error',
      reason: 'project_unavailable',
      text: expect.stringContaining('non è più disponibile'),
    });
    expect((provider as Scripted).seen).toEqual([]);
  },
);
