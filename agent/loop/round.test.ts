import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createDecide } from '../../core/policy/decide.js';
import { replyCapability } from '../../core/policy/doors.js';
import { POLICY_FLOOR } from '../../core/policy/matrix.js';
import type {
  CapabilityDecl,
  CapabilityId,
  Decision,
  DecisionRequest,
  Principal,
} from '../../core/policy/types.js';
import { SessionStore } from '../../core/session/store.js';
import { JsonlExporter, SimpleTracer } from '../../core/tracing/tracer.js';
import type { AttributeValue, SpanHandle } from '../../core/tracing/types.js';
import { TurnStore } from '../../core/turns/store.js';
import { TodoStore } from '../../core/turns/todo.js';
import { SessionToolMenu } from '../capability-exposure.js';
import { CONSERVATIVE, type Profile } from '../profiles/profile.js';
import { OpenAIChatGPTProvider } from '../providers/openai-chatgpt.js';
import { OpenAICompatProvider } from '../providers/openai-compat.js';
import {
  type ChatCall,
  type ChatResult,
  type Message,
  type Provider,
  ProviderError,
  ProviderStreamError,
  type StreamEvent,
} from '../providers/types.js';
import { searchCapability, searchSpec } from '../tools/search.js';
import { ExecutionBudget } from './execution-budget.js';
import { makeSnapshot } from './permissions.js';
import { type RoundScope, recover, runRounds, tryAutoRenewLease } from './round.js';
import { TurnRun } from './run-state.js';
import {
  assertNever,
  type LoopDeps,
  MAX_TRANSPORT_RETRIES,
  type RegisteredTool,
  type ToolContext,
  type TurnDelta,
  type TurnEvent,
  type TurnInput,
} from './types.js';

/**
 * Twin test for the `agent/loop/round.ts` extraction (Fase A, fetta 8): the
 * paid path — the reply door, the model call, the stream and its single
 * fallback, the transport-retry budget, the completion gate and the tool-call
 * batch under the per-turn cap — moved out of `guidaIlTurno`'s closure into a
 * module that receives a `RoundScope`.
 *
 * Three properties are measured, and they are the three the design names for
 * this slice (§4 inv. 7 and §3 row 8):
 *
 *  - **The reply door is asked before the model call.** Not "a door is asked":
 *    the *order* is the property, because a round's text streams out of the
 *    model call as it is generated, so a decision taken afterwards would be
 *    taken about bytes already on the owner's screen. Measured as a single
 *    ordered log of both events, so moving the `door(...)` call one line below
 *    `requestChatResult()` is red here regardless of what the policy answers.
 *  - **One fallback, never a second stream.** A broken stream falls back to a
 *    single plain `chat()` for this attempt; a *second* `chatStream` inside one
 *    attempt is the mutation, and it is caught by counting calls per method
 *    rather than by counting calls in total.
 *  - **The cap counts calls, not iterations**, and a refused call still gets a
 *    `tool_result` — a hole in the batch is a protocol error every provider
 *    rejects. The refusal text is asserted verbatim (§4 inv. 9).
 *
 * The bench is a real `TurnStore` row claimed the way `drive` claims one: every
 * exit from `runRounds` goes through a fenced write, so a fake store would let
 * a turn "end" without ending anything.
 */

const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };

function recordingSpan(traceId: string): SpanHandle & { attrs: Record<string, AttributeValue> } {
  const attrs: Record<string, AttributeValue> = {};
  return {
    traceId,
    spanId: '0'.repeat(16),
    attrs,
    setAttributes(next) {
      Object.assign(attrs, next);
    },
    end() {
      /* the bench reads attributes, not lifetimes */
    },
  };
}

function freshCounters() {
  return {
    iterations: 0,
    recoveriesUsed: 0,
    transportRetriesLeft: MAX_TRANSPORT_RETRIES,
    truncationsUsed: 0,
    toolCallsMade: 0,
    nudgedForCompletion: false,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    spentUsd: 0,
    resumes: 0,
    contextBuilt: true,
  };
}

const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

function reply(text: string): ChatResult {
  return { text, toolCalls: [], stopReason: 'end', usage, model: 'test' };
}

function calls(...names: string[]): ChatResult {
  return {
    text: null,
    toolCalls: names.map((name, i) => ({ id: `c${i}`, name, args: {} })),
    stopReason: 'tool_use',
    usage,
    model: 'test',
  };
}

/** A tool that always succeeds, declared so the kernel floor lets it through. */
function okTool(name: string): { tool: RegisteredTool; decl: CapabilityDecl } {
  const decl: CapabilityDecl = {
    ...searchCapability,
    id: `sys.${name}` as CapabilityId,
    hostOnly: false,
  };
  return {
    decl,
    tool: {
      capability: decl.id,
      spec: { ...searchSpec, name },
      handler: () => ({ content: 'fatto', tier: 0 }),
      throwTier: 0,
    },
  };
}

/**
 * A provider whose two doors are counted **separately**.
 *
 * `chat` and `chatStream` scripts are consumed independently: a fallback is
 * "one stream attempt, then one plain call", and a mutation that streams twice
 * shows up as a second `chatStream` entry, never as a longer total.
 */
function scriptedProvider(script: {
  stream?: (StreamEvent | Error)[][];
  chat?: (Error | ChatResult)[];
  log?: string[];
}): Provider & { streamCalls: ChatCall[]; chatCalls: ChatCall[] } {
  const streamQueue = [...(script.stream ?? [])];
  const chatQueue = [...(script.chat ?? [])];
  const streamCalls: ChatCall[] = [];
  const chatCalls: ChatCall[] = [];
  const provider = {
    name: 'scripted',
    streamCalls,
    chatCalls,
    async chat(call: ChatCall): Promise<ChatResult> {
      chatCalls.push(call);
      script.log?.push('chat');
      const next = chatQueue.shift();
      if (next === undefined) throw new Error('script esaurito: chat');
      if (next instanceof Error) throw next;
      return next;
    },
    async *chatStream(call: ChatCall): AsyncIterable<StreamEvent> {
      streamCalls.push(call);
      script.log?.push('chatStream');
      const next = streamQueue.shift();
      if (next === undefined) throw new Error('script esaurito: chatStream');
      // Un `Error` in coda si lancia **dopo** gli eventi che lo precedono: uno
      // stream che muore a metà ha già mostrato qualcosa, ed è l'unico caso in
      // cui il confine `superseded` ha un testo da chiudere.
      for (const event of next) {
        if (event instanceof Error) throw event;
        yield event;
      }
    },
  };
  return provider as unknown as Provider & { streamCalls: ChatCall[]; chatCalls: ChatCall[] };
}

function harness(options: {
  provider: Provider;
  model?: string;
  profile?: Profile;
  tools?: RegisteredTool[];
  decls?: CapabilityDecl[];
  denyReply?: boolean;
  onDelta?: (delta: TurnDelta) => void;
  onProgress?: (event: TurnEvent) => void;
  log?: string[];
  messages?: Message[];
  execution?: ExecutionBudget;
  surface?: TurnInput['surface'];
  promptMode?: TurnInput['promptMode'];
  jobId?: string;
  sendInterimMessage?: LoopDeps['sendInterimMessage'];
  now?: () => Date;
}) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-round-'));
  const decls = options.decls ?? [];
  const tools = options.tools ?? [];
  const db = new DatabaseCtor(':memory:');
  const turns = new TurnStore(db);
  const profile = options.profile ?? CONSERVATIVE;
  const deps: LoopDeps = {
    provider: options.provider,
    profile,
    model: options.model ?? 'test',
    tools,
    capabilities: new Map(decls.map((d) => [d.id, d])),
    decide: createDecide({
      matrix: POLICY_FLOOR,
      capabilities: new Map(decls.map((d) => [d.id, d])),
      budgetExhausted: () => false,
      hardened: true,
    }),
    tracer: new SimpleTracer(new JsonlExporter(home)),
    sessions: new SessionStore(home),
    turns,
    todos: new TodoStore(new DatabaseCtor(':memory:')),
    budgetExhausted: () => false,
    systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite in un gruppo.' },
    ...(options.sendInterimMessage ? { sendInterimMessage: options.sendInterimMessage } : {}),
  };

  const id = 'b'.repeat(32);
  turns.enqueue({
    id,
    principal: owner,
    tenant: 'host',
    surface: options.surface ?? 'cli',
    sessionId: 's1',
    model: options.model ?? 'test',
    messages: options.messages ?? [{ role: 'user', content: [{ type: 'text', text: 'ciao' }] }],
    taint: 0,
    counters: freshCounters(),
  });
  const record = turns.claim(id);
  if (record === null) throw new Error('claim fallita');

  const span = recordingSpan(id);
  const run = new TurnRun(record, { resumed: false, wokenFromWait: false });
  const snapshot = makeSnapshot(deps.decide, owner, 'host', 0);
  const input: TurnInput = {
    principal: owner,
    tenant: 'host',
    surface: options.surface ?? 'cli',
    session: { id: 's1', file: join(home, 's1.jsonl') },
    text: 'ciao',
    ...(options.onDelta ? { onDelta: options.onDelta } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(options.promptMode ? { promptMode: options.promptMode } : {}),
    ...(options.jobId ? { jobId: options.jobId } : {}),
  };
  const toolContext: ToolContext = {
    tenant: 'host',
    principal: owner,
    turnId: record.id,
    sessionId: 's1',
    taint: () => snapshot.currentTaint(),
    intrinsicTaint: () => snapshot.intrinsicTaint(),
    suspend: (spec) => {
      run.barrier = spec;
    },
  };
  /**
   * The pre-loop's own door closures, rebuilt here exactly as `guidaIlTurno`
   * builds them — plus one line that appends to the shared log, which is what
   * makes "asked before the model call" an assertion instead of a sentence.
   */
  const door = (capability: CapabilityId, resource: DecisionRequest['resource']): Decision => {
    options.log?.push(`door:${capability}`);
    if (options.denyReply === true && capability === replyCapability.id) {
      return { effect: 'deny', code: 'taint_exceeded' };
    }
    return snapshot.check(capability, resource, {});
  };
  const doorRefusal = (decision: Decision): Exclude<Decision, { effect: 'allow' }> | undefined => {
    switch (decision.effect) {
      case 'allow':
        return undefined;
      case 'deny':
      case 'ask':
      case 'draft':
        return decision;
      default:
        return assertNever(decision);
    }
  };
  const scope: RoundScope = {
    deps,
    record,
    turn: span,
    input,
    run,
    snapshot,
    recupero: [],
    exposed: tools,
    toolContext,
    noteSensitiveResourceEcho: () => undefined,
    turnClass: 'owner',
    now: options.now ?? (() => new Date('2026-09-05T12:00:00.000Z')),
    door,
    doorRefusal,
    refusalLabel: (refusal) => (refusal.effect === 'deny' ? refusal.code : refusal.effect),
    memoryDoorOpen: () => true,
    toolMenu: new SessionToolMenu(),
    execution:
      options.execution ??
      new ExecutionBudget({ modelCallDeadlineMs: 90_000, turnWallDeadlineMs: 180_000 }),
  };
  return { scope, deps, turns, record, span, run, id, home };
}

describe('la porta di risposta è chiesta prima della chiamata al modello', () => {
  /**
   * Inv. 7, as an order and not as a presence. The log interleaves both events
   * from the *same* array, so a `door(replyCapability.id, …)` moved below
   * `requestChatResult()` reverses two entries and this fails — even though the
   * policy floor answers `allow` and the turn ends identically.
   */
  it('su ogni giro, e prima anche del secondo', async () => {
    const log: string[] = [];
    const { tool, decl } = okTool('noop');
    const h = harness({
      provider: scriptedProvider({ chat: [calls('noop'), reply('fatto')], log }),
      tools: [tool],
      decls: [decl],
      log,
    });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(log.filter((e) => e === 'chat' || e === `door:${replyCapability.id}`)).toEqual([
      `door:${replyCapability.id}`,
      'chat',
      `door:${replyCapability.id}`,
      'chat',
    ]);
  });

  /**
   * The other half of the same property: when the row refuses, the model is
   * never called at all — which is only true if the question came first. The
   * text is the kernel's own sentence, byte-identical (§4 inv. 9).
   */
  it('e quando rifiuta, il modello non viene chiamato affatto', async () => {
    const provider = scriptedProvider({ chat: [reply('non deve uscire')] });
    const h = harness({ provider, denyReply: true });

    const result = await runRounds(h.scope);

    expect(provider.chatCalls).toHaveLength(0);
    expect(provider.streamCalls).toHaveLength(0);
    expect(result.stopped).toBe('answered');
    expect(result.text).toBe(
      'La risposta è stata trattenuta dal kernel dei permessi (taint_exceeded). Una conversazione nuova riparte con il contesto pulito.',
    );
    expect(h.span.attrs['muffin.reply.refused']).toBe('taint_exceeded');
  });
});

describe('ChatGPT transport recovery through the production loop', () => {
  it('does not retry an unfinished ChatGPT stream after the persisted budget is spent', async () => {
    let requests = 0;
    const provider = new OpenAIChatGPTProvider(
      { accessToken: async () => 'synthetic-token', listModels: async () => [] },
      {
        fetch: (async () => {
          requests += 1;
          return new Response(
            'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"discarded"}\n\n',
            {
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        }) as typeof fetch,
      },
    );
    const h = harness({
      provider,
      model: 'gpt-6.1-sol',
      profile: { ...CONSERVATIVE, thinking: 'adaptive' },
    });
    h.run.transportRetriesLeft = 0;
    await expect(runRounds(h.scope)).rejects.toMatchObject({
      name: 'ProviderError',
      retryable: true,
      source: 'transport',
    });
    expect(requests).toBe(1);
    expect(h.run.transportRetriesLeft).toBe(0);
  });

  it.each(['truncated stream', 'connection failure'])(
    'retries %s with the persisted transport budget',
    async (failure) => {
      let requests = 0;
      const provider = new OpenAIChatGPTProvider(
        {
          accessToken: async () => 'synthetic-token',
          listModels: async () => [],
        },
        {
          fetch: (async () => {
            requests += 1;
            if (requests === 1) {
              if (failure === 'connection failure')
                throw new TypeError('synthetic connection reset');
              return new Response(
                'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"discarded partial"}\n\n',
                {
                  headers: { 'content-type': 'text/event-stream' },
                },
              );
            }
            const response = {
              id: 'resp_recovered',
              model: 'gpt-6.1-sol',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'Recovered answer.' }],
                },
              ],
              usage: { input_tokens: 1, output_tokens: 1 },
            };
            return new Response(
              `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`,
              {
                headers: { 'content-type': 'text/event-stream' },
              },
            );
          }) as typeof fetch,
        },
      );
      const progress: TurnEvent[] = [];
      const deltas: TurnDelta[] = [];
      const h = harness({
        provider,
        model: 'gpt-6.1-sol',
        profile: { ...CONSERVATIVE, thinking: 'adaptive' },
        onDelta: (event) => deltas.push(event),
        onProgress: (event) => progress.push(event),
      });
      const result = await runRounds(h.scope);
      expect(requests).toBe(2);
      expect(result).toMatchObject({
        stopped: 'answered',
        text: 'Recovered answer.',
        iterations: 2,
      });
      expect(h.run.transportRetriesLeft).toBe(MAX_TRANSPORT_RETRIES - 1);
      expect(h.turns.get(h.id)?.counters.transportRetriesLeft).toBe(MAX_TRANSPORT_RETRIES - 1);
      expect(progress.filter((event) => event.type === 'model_retry')).toHaveLength(1);
      expect(JSON.stringify(deltas)).not.toContain('discarded partial');
    },
  );
});

describe('un solo fallback, mai un secondo tentativo in streaming', () => {
  /**
   * The mutation this case exists for: a stream that breaks retried *as a
   * stream*. Counted per method, so the second `chatStream` is visible even
   * though the turn still answers and the total number of provider calls is
   * the same.
   */
  it('uno stream rotto ricade su chat() una volta sola, e chatStream non è richiamato', async () => {
    const deltas: TurnDelta[] = [];
    const provider = scriptedProvider({
      stream: [
        [{ type: 'text_delta', text: 'mezza ri' }, new ProviderStreamError('SSE troncato', true)],
      ],
      chat: [reply('la risposta intera')],
    });
    const h = harness({ provider, onDelta: (d) => deltas.push(d) });

    const result = await runRounds(h.scope);

    expect(provider.streamCalls).toHaveLength(1);
    expect(provider.chatCalls).toHaveLength(1);
    expect(provider.chatCalls[0]?.stream).toBe(false);
    expect(result.text).toBe('la risposta intera');
    // Il testo del tentativo fallito è chiuso come superato, e quello nuovo
    // arriva intero: senza questa consegna la superficie resterebbe con la
    // bozza superata sullo schermo.
    expect(deltas).toEqual([
      { type: 'text', text: 'mezza ri' },
      { type: 'boundary', reason: 'superseded' },
      { type: 'text', text: 'la risposta intera' },
    ]);
  });

  /**
   * A transport failure is the *other* budget, and it does re-stream — on a
   * later iteration, which rebuilds `call` and opens its own span. That is not
   * the thing the case above forbids, and pinning it here is what keeps the
   * fix for one from silently deleting the other.
   */
  it('un guasto di trasporto invece ritenta, e il ritentativo è un giro nuovo', async () => {
    const provider = scriptedProvider({
      stream: [
        [new ProviderError('429', true, 429, 'transport')],
        [{ type: 'done', result: reply('alla seconda') }],
      ],
    });
    const progress: TurnEvent[] = [];
    const h = harness({ provider, onDelta: () => undefined, onProgress: (e) => progress.push(e) });

    const result = await runRounds(h.scope);

    expect(provider.streamCalls).toHaveLength(2);
    expect(provider.chatCalls).toHaveLength(0);
    expect(result.text).toBe('alla seconda');
    expect(h.run.transportRetriesLeft).toBe(9);
    expect(h.turns.get(h.id)?.counters.transportRetriesLeft).toBe(9);
    expect(result.iterations).toBe(2);
    // L'attesa è dichiarata prima del `sleep`, con lo stesso valore che il
    // sleep riceve: senza evento, due minuti di jitter sono muti.
    const retries = progress.filter((e) => e.type === 'model_retry');
    expect(retries).toEqual([
      {
        type: 'model_retry',
        class: 'transport',
        attempt: 1,
        max: MAX_TRANSPORT_RETRIES,
        inMs: expect.any(Number),
        ms: expect.any(Number),
      },
    ]);
  });

  it('un HTTP 404 della route OpenRouter Free attraversa il retry durevole del runtime', async () => {
    let tentativiHttp = 0;
    const richieste: Record<string, unknown>[] = [];
    const provider = new OpenAICompatProvider(
      'sk-test',
      'https://openrouter.ai/api/v1',
      {},
      {
        metadataFetch: async () =>
          new Response(JSON.stringify({ data: { id: 'openrouter/free' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        fetch: async (_input: string | URL | Request, init?: RequestInit) => {
          const body = typeof init?.body === 'string' ? init.body : '{}';
          richieste.push(JSON.parse(body) as Record<string, unknown>);
          tentativiHttp += 1;
          if (tentativiHttp === 1) {
            return new Response(
              JSON.stringify({ error: { message: 'stale free route', code: 404 } }),
              {
                status: 404,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          const chunk = {
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 0,
            model: 'openrouter/free',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: 'recuperato' },
                finish_reason: 'stop',
              },
            ],
          };
          return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      },
    );
    const progress: TurnEvent[] = [];
    const h = harness({
      provider,
      model: 'openrouter/free',
      profile: { ...CONSERVATIVE, thinking: 'adaptive' },
      onDelta: () => undefined,
      onProgress: (event) => progress.push(event),
    });

    const result = await runRounds(h.scope);

    expect(tentativiHttp).toBe(2);
    expect(richieste).toHaveLength(2);
    expect(richieste.map((request) => request.model)).toEqual([
      'openrouter/free',
      'openrouter/free',
    ]);
    expect(typeof richieste[0]?.session_id).toBe('string');
    expect(richieste[1]?.session_id).toBe(richieste[0]?.session_id);
    expect(result).toMatchObject({ stopped: 'answered', text: 'recuperato', iterations: 2 });
    expect(h.run.transportRetriesLeft).toBe(MAX_TRANSPORT_RETRIES - 1);
    expect(h.turns.get(h.id)?.counters.transportRetriesLeft).toBe(MAX_TRANSPORT_RETRIES - 1);
    expect(progress.filter((event) => event.type === 'model_retry')).toHaveLength(1);
  });
});

describe('il tetto conta le chiamate, non i giri', () => {
  /**
   * One completion carrying more `tool_use` blocks than the profile allows.
   * The refused ones still get a `tool_result` — a hole in the batch is a
   * protocol error every provider rejects — and the sentence is the one the
   * owner's model reads, asserted verbatim.
   */
  it('rifiuta le chiamate oltre il tetto e risponde comunque a ognuna', async () => {
    const { tool, decl } = okTool('noop');
    const provider = scriptedProvider({ chat: [calls('noop', 'noop', 'noop'), reply('ok')] });
    const h = harness({
      provider,
      profile: { ...CONSERVATIVE, maxToolCallsPerTurn: 2 },
      tools: [tool],
      decls: [decl],
    });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(h.run.toolCallsMade).toBe(2);
    const batch = h.run.messages.find(
      (m) =>
        m.role === 'user' &&
        m.content.some((b) => b.type === 'tool_result' && b.toolCallId === 'c2'),
    );
    const refused = batch?.content.find((b) => b.type === 'tool_result' && b.toolCallId === 'c2');
    expect(refused).toEqual({
      type: 'tool_result',
      toolCallId: 'c2',
      content:
        'Tetto di 2 tool call per turno raggiunto: chiamata non eseguita. ' +
        "Chiudi il turno con quello che hai, o dì all'owner cosa resta da fare.",
      isError: true,
    });
    // Ogni blocco `tool_use` ha il suo `tool_result`: nessun buco nel batch.
    expect(batch?.content).toHaveLength(3);
  });

  it('un profilo senza tetto numerico completa oltre 15 step consecutivi', async () => {
    const { tool, decl } = okTool('noop');
    const steps: ChatResult[] = Array.from({ length: 20 }, (_, index) => ({
      text: null,
      toolCalls: [{ id: `step-${index}`, name: 'noop', args: {} }],
      stopReason: 'tool_use',
      usage,
      model: 'test',
    }));
    const provider = scriptedProvider({ chat: [...steps, reply('completato')] });
    const h = harness({
      provider,
      profile: { ...CONSERVATIVE, maxToolCallsPerTurn: null },
      tools: [tool],
      decls: [decl],
    });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(h.run.toolCallsMade).toBe(20);
    expect(result.iterations).toBe(21);
    expect(result.text).toBe('completato');
  });
});

describe('recover cammina la cascata del profilo, un passo per tentativo', () => {
  it('nell ordine dichiarato, e si ferma quando è esaurita', () => {
    const h = harness({
      provider: scriptedProvider({}),
      profile: { ...CONSERVATIVE, recovery: ['nudge', 'retryOnce'] },
    });

    expect(recover(h.scope, 'empty')).toBe(true);
    expect(h.span.attrs['muffin.recovery.strategy']).toBe('nudge');
    expect(recover(h.scope, 'empty')).toBe(true);
    expect(h.span.attrs['muffin.recovery.strategy']).toBe('retryOnce');
    expect(recover(h.scope, 'empty')).toBe(false);
    expect(h.run.recoveriesUsed).toBe(2);
  });
  /** Un profilo senza stampelle è una modifica di JSON, non un ramo di codice. */
  it('un profilo con recovery vuota non recupera mai', () => {
    const h = harness({
      provider: scriptedProvider({}),
      profile: { ...CONSERVATIVE, recovery: [] },
    });
    expect(recover(h.scope, 'malformed')).toBe(false);
  });
});

describe('il gate di completezza registra e non richiama', () => {
  it('la prima risposta con testo resta, al primo giro, dichiarata sullo span', async () => {
    // Simple-loop: testo + zero call = risposta terminale. Il gate rileva
    // (attributi per Control/eval) ma non spende un secondo giro a modello.
    const { tool, decl } = okTool('fs_write');
    const provider = scriptedProvider({
      chat: [reply('Ho usato fs_write per salvarlo.')],
    });
    const h = harness({ provider, tools: [tool], decls: [decl] });

    const result = await runRounds(h.scope);

    expect(provider.chatCalls).toHaveLength(1);
    expect(result.stopped).toBe('answered');
    expect(result.text).toBe('Ho usato fs_write per salvarlo.');
    expect(h.run.nudgedForCompletion).toBe(true);
    expect(h.span.attrs['muffin.completion.named_uncalled']).toBe('fs_write');
    expect(h.span.attrs['muffin.completion.unresolved']).toBe(true);
  });
});

describe('il gate di completezza legge i contatori di vita del turno (#603)', () => {
  /**
   * The owner-visible failure of 2026-09-19: a continued turn on the same
   * durable identity, 6 tool calls folded into `lifetime` by the prior lease
   * and 0 in the fresh one, answering from that prior evidence while naming
   * the tool. Lease-local truth misclassifies it as narrating an action it
   * never took, and the valid streamed draft is closed as `superseded`.
   *
   * MUTATION-PROVABLE: with the gate reverted to `run.toolCallsMade`, the
   * nudge fires, the second scripted answer is consumed, and the call-count
   * assertion below goes red.
   */
  it('un turno continuato che risponde da prove del lease precedente non è mai superseded', async () => {
    const { tool, decl } = okTool('fs_read');
    const deltas: TurnDelta[] = [];
    const first = 'Ho letto il file con fs_read: ecco cosa contiene.';
    const provider = scriptedProvider({
      stream: [
        [
          { type: 'text_delta', text: first },
          { type: 'done', result: reply(first) },
        ],
        [
          { type: 'text_delta', text: 'seconda risposta' },
          { type: 'done', result: reply('seconda risposta') },
        ],
      ],
    });
    const h = harness({ provider, tools: [tool], decls: [decl], onDelta: (d) => deltas.push(d) });
    // Durable evidence from the prior lease, fresh lease with zero new calls.
    h.scope.record.lifetime.toolCallsMade = 6;

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(result.text).toBe(first);
    expect(provider.streamCalls).toHaveLength(1);
    expect(h.run.nudgedForCompletion).toBe(false);
    expect(deltas.filter((d) => d.type === 'boundary')).toEqual([]);
  });

  /**
   * The other direction: the detection must not delete the answer either. A
   * turn with zero calls in every lease that narrates a tool still ends
   * `answered` on the first text — recorded, never re-asked, never
   * `superseded`.
   */
  it('un turno davvero senza chiamate che narra un tool resta risposto, mai superseded', async () => {
    const { tool, decl } = okTool('fs_write');
    const deltas: TurnDelta[] = [];
    const first = 'Ho usato fs_write per salvarlo.';
    const provider = scriptedProvider({
      stream: [
        [
          { type: 'text_delta', text: first },
          { type: 'done', result: reply(first) },
        ],
      ],
    });
    const h = harness({ provider, tools: [tool], decls: [decl], onDelta: (d) => deltas.push(d) });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(provider.streamCalls).toHaveLength(1);
    expect(h.run.nudgedForCompletion).toBe(true);
    expect(h.span.attrs['muffin.completion.unresolved']).toBe(true);
    expect(deltas).not.toContainEqual({ type: 'boundary', reason: 'superseded' });
    expect(result.text).toBe(first);
  });
});

describe('execution budget', () => {
  it('does not invoke the provider when the cumulative model budget is already spent', async () => {
    let calls = 0;
    const provider: Provider = {
      kind: 'openai-compat',
      async chat() {
        calls += 1;
        return reply('non dovrebbe partire');
      },
    };
    const h = harness({
      provider,
      execution: new ExecutionBudget({
        modelCallDeadlineMs: 100,
        turnWallDeadlineMs: 200,
        activeModelBudgetMs: 0,
      }),
    });

    const result = await runRounds(h.scope);

    expect(calls).toBe(0);
    // P0-B: budget esaurito prima di partire — la lease cede da continuable,
    // il lavoro (qui: niente) resta dov'è invece di chiudersi in errore.
    expect(result).toMatchObject({ stopped: 'continuable', reason: 'active_model_budget' });
  });

  it('aborta una model call lunga senza trasformarla in un transport retry', async () => {
    let calls = 0;
    const provider: Provider = {
      kind: 'openai-compat',
      async chat(call) {
        calls += 1;
        await new Promise<never>((_, reject) => {
          call.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
        });
        throw new Error('unreachable');
      },
    };
    const h = harness({
      provider,
      profile: { ...CONSERVATIVE, recovery: ['retryOnce'] },
      // The model deadline is under test; the wall deadline must leave room
      // for four aborts even when the test runner is sharing the host.
      execution: new ExecutionBudget({
        modelCallDeadlineMs: 10,
        turnWallDeadlineMs: 5_000,
        stallTimeoutMs: 20,
      }),
    });

    const result = await runRounds(h.scope);

    // Fase 1 calm harness: la lease lenta si rinnova in silenzio (1 + 3
    // rinnovi) invece di parcheggiare il turno al primo colpo — poi cede
    // onestamente per la via continuable normale, dove la conta il breaker.
    expect(calls).toBe(4);
    expect(result).toMatchObject({ stopped: 'continuable', reason: 'model_deadline' });
    expect(h.span.attrs['muffin.turn.stop_reason']).toBe('model_deadline');
  });

  it('un abort da deadline conserva la parte di storia del provider sullo span', async () => {
    // Regressione del 16/10/2026: cinque `model_deadline` di fila sul main
    // senza un byte dal provider, e dal DB non si poteva dire "mai connesso"
    // da "connesso ma muto" — lo span portava solo `abort_reason`.
    const provider: Provider = {
      kind: 'openai-compat',
      async chat(call) {
        await new Promise<never>((_, reject) => {
          call.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new ProviderError('aborted', false, undefined, 'transport', undefined, false, {
                  requestId: 'gen-123',
                  upstream: 'nvidia',
                  model: 'test',
                  receivedAnyEvent: false,
                  bytesReceived: 0,
                }),
              ),
            { once: true },
          );
        });
        throw new Error('unreachable');
      },
    };
    const h = harness({
      provider,
      profile: { ...CONSERVATIVE, recovery: ['retryOnce'] },
      execution: new ExecutionBudget({
        modelCallDeadlineMs: 10,
        turnWallDeadlineMs: 5_000,
        stallTimeoutMs: 20,
      }),
    });

    const result = await runRounds(h.scope);

    expect(result).toMatchObject({ stopped: 'continuable', reason: 'model_deadline' });
    const dir = join(h.home, 'traces');
    const chiamata = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n'))
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as { name: string; attributes: Record<string, AttributeValue> })
      .filter((r) => r.name === 'muffin.chat_call')
      .at(-1);
    if (chiamata === undefined) throw new Error('nessuno span muffin.chat_call esportato');
    const attrs = chiamata.attributes;
    expect(attrs['muffin.chat_call.abort_reason']).toBe('model_deadline');
    expect(attrs['muffin.chat_call.error_name']).toBe('ProviderError');
    expect(attrs['muffin.chat_call.provider_request_id']).toBe('gen-123');
    expect(attrs['muffin.chat_call.provider_upstream']).toBe('nvidia');
    expect(attrs['muffin.chat_call.stream_received_any_event']).toBe(false);
    expect(attrs['muffin.chat_call.stream_bytes_received']).toBe(0);
  });

  it('una risposta alla terza chiamata chiude answered, senza parcheggi intermedi', async () => {
    let calls = 0;
    const provider: Provider = {
      kind: 'openai-compat',
      async chat(call) {
        calls += 1;
        if (calls < 3) {
          await new Promise<never>((_, reject) => {
            call.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('aborted', 'AbortError')),
              { once: true },
            );
          });
          throw new Error('unreachable');
        }
        return reply('eccomi');
      },
    };
    const h = harness({
      provider,
      execution: new ExecutionBudget({
        modelCallDeadlineMs: 10,
        turnWallDeadlineMs: 500,
        stallTimeoutMs: 20,
      }),
    });

    const result = await runRounds(h.scope);

    expect(calls).toBe(3);
    expect(result).toMatchObject({ stopped: 'answered' });
    expect(result.text).toBe('eccomi');
  });

  it('a call our own deadline aborted is never read as the provider answering empty', async () => {
    // The SDK shape measured on the owner's install: abort swallowed, call
    // returns success-shaped and empty. Before the loop-level guard this was
    // classified `provider_empty` and re-driven three times against the same
    // machine; the signal is the fact that decides.
    let calls = 0;
    const provider: Provider = {
      kind: 'openai-compat',
      async chat() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          text: null,
          toolCalls: [],
          stopReason: 'error',
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          model: 'test',
        };
      },
    };
    const h = harness({
      provider,
      profile: { ...CONSERVATIVE, recovery: ['retryOnce'] },
      execution: new ExecutionBudget({
        modelCallDeadlineMs: 20,
        turnWallDeadlineMs: 500,
        stallTimeoutMs: 20,
      }),
    });

    const result = await runRounds(h.scope);

    // Fase 1: i rinnovi silenziosi provano 4 volte prima di cedere — ma mai
    // come provider_empty (la ragione resta il segnale, non la forma).
    expect(calls).toBe(4);
    expect(result).toMatchObject({ stopped: 'continuable', reason: 'model_deadline' });
  });
});

describe('requireTool non arma mai il filo (simple-loop)', () => {
  const vuota: ChatResult = { text: null, toolCalls: [], stopReason: 'end', usage, model: 'test' };

  it('il giro dopo un vuoto resta auto: parole sì, forzatura no', async () => {
    // SOTA (OpenAI final-output rule, LangGraph tools_condition): nessun giro
    // chiede mai tool_choice: required. L'ultimo rung prescrive a parole,
    // come strictJson — fabbricare una call che il modello non ha scelto
    // era la disonestà che round.ts stesso nominava.
    const { tool, decl } = okTool('noop');
    const provider = scriptedProvider({ chat: [vuota, reply('fatto')] });
    const h = harness({
      provider,
      profile: { ...CONSERVATIVE, recovery: ['requireTool'] },
      tools: [tool],
      decls: [decl],
    });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(provider.chatCalls).toHaveLength(2);
    expect(provider.chatCalls[0]!.toolChoice).toBe('auto');
    expect(provider.chatCalls[1]!.toolChoice).toBe('auto');
    expect(h.span.attrs['muffin.recovery.strategy']).toBe('requireTool');
    expect(h.span.attrs['muffin.recovery.tool_choice']).toBeUndefined();
  });

  it('a cascata esaurita non arma niente', () => {
    const h = harness({
      provider: scriptedProvider({}),
      profile: { ...CONSERVATIVE, recovery: [] },
    });
    expect(recover(h.scope, 'empty')).toBe(false);
  });
});

describe('la telemetria di first activity arriva sullo span (#497)', () => {
  function spanChatCall(home: string) {
    // Lo span di chiamata è figlio di quello di turno: gli attributi
    // `muffin.chat_call.*` vivono nell'esportazione JSONL, non su `h.span`.
    const dir = join(home, 'traces');
    const righe = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n'))
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as { name: string; attributes: Record<string, number> });
    const chiamate = righe.filter((r) => r.name === 'muffin.chat_call');
    if (chiamate.length === 0) throw new Error('nessuno span muffin.chat_call esportato');
    return chiamate.at(-1)!.attributes;
  }

  it.each([true, false])(
    'traces the first nonblank ChatGPT text delta only when observed (%s)',
    async (withTextDelta) => {
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      try {
        let opened!: () => void;
        const open = new Promise<void>((resolve) => {
          opened = resolve;
        });
        const model = 'gpt-6.1-sol';
        const text = 'Final answer.';
        let requests = 0;
        const provider = new OpenAIChatGPTProvider(
          { accessToken: async () => 'fixture-token', listModels: async () => [] },
          {
            fetch: async () => {
              requests += 1;
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  const encoder = new TextEncoder();
                  const emit = (type: string, fields: Record<string, unknown>) => {
                    controller.enqueue(
                      encoder.encode(
                        `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
                      ),
                    );
                  };
                  setTimeout(() => emit('response.output_text.delta', { delta: ' ' }), 10);
                  if (withTextDelta)
                    setTimeout(() => emit('response.output_text.delta', { delta: text }), 40);
                  setTimeout(() => {
                    emit('response.completed', {
                      response: {
                        id: 'resp_fixture',
                        model,
                        status: 'completed',
                        output: [
                          {
                            type: 'message',
                            role: 'assistant',
                            status: 'completed',
                            content: [{ type: 'output_text', text }],
                          },
                        ],
                      },
                    });
                    controller.close();
                  }, 120);
                  opened();
                },
              });
              return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
            },
          },
        );
        const h = harness({ provider, model, profile: { ...CONSERVATIVE, thinking: 'adaptive' } });
        const result = runRounds(h.scope);
        await open;
        await vi.advanceTimersByTimeAsync(120);
        expect(await result).toMatchObject({ text, stopped: 'answered' });
        expect(requests).toBe(1);
        const attrs = spanChatCall(h.home);
        expect(attrs['muffin.chat_call.first_text_ms']).toBe(withTextDelta ? 40 : undefined);
        expect(attrs['muffin.chat_call.first_activity_at']).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('uno stream con delta registra first/last activity e ttft', async () => {
    const provider = scriptedProvider({
      stream: [
        [
          { type: 'text_delta', text: 'ciao' },
          { type: 'done', result: reply('ciao') },
        ],
      ],
    });
    // Con onDelta la corsia chiede lo stream: senza, andrebbe di chat() e non
    // ci sarebbe nessuna activity da registrare (vedi il test sotto).
    const h = harness({ provider, onDelta: () => undefined });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    const attrs = spanChatCall(h.home);
    expect(attrs['muffin.chat_call.first_activity_at']).toBeDefined();
    expect(attrs['muffin.chat_call.ttft_ms']).toBeDefined();
    expect(attrs['muffin.chat_call.last_activity_at']).toBeDefined();
    const started = Number(attrs['muffin.chat_call.invocation.1.started_at']);
    expect(Number(attrs['muffin.chat_call.first_activity_at'])).toBeGreaterThanOrEqual(started);
    expect(Number(attrs['muffin.chat_call.last_activity_at'])).toBeGreaterThanOrEqual(
      Number(attrs['muffin.chat_call.first_activity_at']),
    );
  });

  it('una chat non streaming non inventa first activity', async () => {
    const provider = scriptedProvider({ chat: [reply('secca')] });
    const h = harness({ provider });

    await runRounds(h.scope);

    const attrs = spanChatCall(h.home);
    expect(attrs['muffin.chat_call.first_activity_at']).toBeUndefined();
    expect(attrs['muffin.chat_call.ttft_ms']).toBeUndefined();
    expect(attrs['muffin.chat_call.last_activity_at']).toBeUndefined();
  });
});

describe('verità del fallimento provider/risultato (P0-A)', () => {
  /**
   * La forma dell'incidente 2026-09-18: una risposta completata con
   * `stop=error`, zero token e nessuna attività — uno stallo upstream dentro
   * una forma di successo. Non deve mai entrare nella cascata semantica solo
   * perché testo e tool call sono vuoti: quella sgrida un modello innocente
   * e brucia tutte e cinque le stampelle su uno stallo.
   *
   * La mutazione che questo blocco uccide è la rimozione della
   * classificazione: senza, gli stessi script finiscono nella cascata con
   * `recoveriesUsed` pieno e il testo generico.
   */
  const zeroUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const stall = (finishReason: string | null = null): ChatResult => ({
    text: null,
    toolCalls: [],
    stopReason: 'error',
    ...(finishReason === null ? {} : { finishReason }),
    usage: zeroUsage,
    model: 'test',
  });

  it('stop=error + zero token + nessuna attività non consuma la cascata semantica', async () => {
    const provider = scriptedProvider({
      chat: [stall(), stall(), stall(), stall(), stall(), stall()],
    });
    const progress: TurnEvent[] = [];
    const h = harness({ provider, onProgress: (e) => progress.push(e) });

    const result = await runRounds(h.scope);

    // P0-B: esaurito il re-drive limitato, la lease cede da continuable —
    // mai la cascata semantica, mai un errore terminale generico.
    expect(result.stopped).toBe('continuable');
    expect(result.reason).toBe('provider_empty');
    expect(h.run.recoveriesUsed).toBe(0);
    // Un tentativo iniziale + tre re-drive limitati, poi stop veritiero.
    expect(provider.chatCalls).toHaveLength(4);
    expect(h.run.transportRetriesLeft).toBe(MAX_TRANSPORT_RETRIES - 3);
    expect(result.text).toContain('risposte vuote');
    expect(result.text).toContain(h.id.slice(0, 12));
    expect(result.text).toContain('nessuna tool call ancora completata');
    expect(result.text).toContain('riprendi');
    // Ogni re-drive è visibile mentre accade: quale budget, quale tentativo,
    // quale attesa — mai una pausa muta.
    expect(progress.filter((e) => e.type === 'model_retry')).toEqual([
      {
        type: 'model_retry',
        class: 'provider_empty',
        attempt: 1,
        max: 3,
        inMs: expect.any(Number),
        ms: 0,
      },
      {
        type: 'model_retry',
        class: 'provider_empty',
        attempt: 2,
        max: 3,
        inMs: expect.any(Number),
        ms: 0,
      },
      {
        type: 'model_retry',
        class: 'provider_empty',
        attempt: 3,
        max: 3,
        inMs: expect.any(Number),
        ms: 0,
      },
    ]);
  });

  it('neanche con requireTool in cascata il filo viene armato su uno stallo', async () => {
    const { tool, decl } = okTool('noop');
    const provider = scriptedProvider({ chat: [stall(), stall(), stall(), stall()] });
    const h = harness({
      provider,
      profile: {
        ...CONSERVATIVE,
        recovery: ['nudge', 'reinjectTools', 'retryOnce', 'strictJson', 'requireTool'],
      },
      tools: [tool],
      decls: [decl],
    });

    const result = await runRounds(h.scope);

    expect(result.reason).toBe('provider_empty');
    expect(h.run.recoveriesUsed).toBe(0);
    for (const call of provider.chatCalls) expect(call.toolChoice).not.toBe('required');
  });

  /**
   * Il 25/09/2026 l'installazione dell'owner era senza pin di routing: lo
   * stesso modello finiva su dodici provider a monte, e uno che rispondeva
   * vuoto inchiodava il turno per quattro tentativi identici (~2 minuti) prima
   * di parcheggiarlo `continuable`. Il re-drive deve invece nominare chi ha
   * taciuto, così il tentativo dopo atterra altrove.
   *
   * MUTATION-PROVABLE: senza la riga che aggiunge `result.upstream` a
   * `run.providerEmptyUpstreams`, il secondo `chatCalls` non porta
   * `providerIgnore`.
   */
  it('dopo una risposta vuota il re-drive ignora il provider che non ha risposto', async () => {
    const provider = scriptedProvider({
      chat: [{ ...stall(), upstream: 'Reka' }, reply('eccomi')],
    });
    const h = harness({ provider });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(provider.chatCalls[0]?.providerIgnore).toBeUndefined();
    expect(provider.chatCalls[1]?.providerIgnore).toEqual(['Reka']);
  });

  it('il testo veritiero conta il lavoro già completato, senza segreti', async () => {
    const { tool, decl } = okTool('noop');
    // Due giri utili, poi lo stallo: la diagnosi deve nominare il completato.
    const provider = scriptedProvider({
      chat: [calls('noop'), calls('noop'), stall(), stall(), stall(), stall(), reply('fatto')],
    });
    const h = harness({ provider, tools: [tool], decls: [decl] });

    const result = await runRounds(h.scope);

    expect(result.reason).toBe('provider_empty');
    expect(result.text).toContain('2 tool call completate');
    expect(result.text).toContain(h.id.slice(0, 12));
    expect(h.run.recoveriesUsed).toBe(0);
  });

  it('max_tokens vuoto è troncamento, non un modello che tace', async () => {
    const troncato: ChatResult = { ...stall(), stopReason: 'max_tokens' };
    const provider = scriptedProvider({ chat: [troncato, troncato, troncato, troncato] });
    const h = harness({ provider });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('continuable');
    expect(result.reason).toBe('truncated');
    expect(h.run.recoveriesUsed).toBe(0);
    expect(result.text).toContain('limite di output');
  });

  it('un rifiuto vuoto è terminale subito, senza re-drive', async () => {
    const rifiuto: ChatResult = { ...stall(), stopReason: 'refusal' };
    const provider = scriptedProvider({ chat: [rifiuto, reply('non deve uscire')] });
    const h = harness({ provider });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('error');
    expect(result.reason).toBe('refusal');
    expect(provider.chatCalls).toHaveLength(1);
    expect(result.text).toContain('rifiutato');
  });

  it('una risposta con solo reasoning tiene la cascata semantica', async () => {
    // Il modello HA lavorato (token + thinking): la strettezza della
    // classificazione sta tutta qui — solo zero output E zero attività
    // lasciano la cascata.
    const soloReasoning: ChatResult = {
      text: null,
      toolCalls: [],
      thinking: [{ type: 'thinking', thinking: 'sto pensando', signature: 'sig' }],
      stopReason: 'error',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'test',
    };
    const provider = scriptedProvider({ chat: [soloReasoning, reply('eccomi')] });
    const h = harness({ provider });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(result.text).toBe('eccomi');
    expect(h.run.recoveriesUsed).toBe(1);
  });

  it('un vuoto genuino (stop=end con token) resta della cascata', async () => {
    const genuino: ChatResult = {
      text: null,
      toolCalls: [],
      stopReason: 'end',
      usage,
      model: 'test',
    };
    const provider = scriptedProvider({ chat: [genuino, reply('eccomi')] });
    const h = harness({ provider });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(h.run.recoveriesUsed).toBe(1);
  });

  it('la finish reason grezza arriva sullo span della chiamata', async () => {
    const provider = scriptedProvider({
      chat: [{ ...reply('secca'), finishReason: 'ragione-futura-sconosciuta' }],
    });
    const h = harness({ provider });

    await runRounds(h.scope);

    const dir = join(h.home, 'traces');
    const righe = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n'))
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as { name: string; attributes: Record<string, unknown> });
    const chiamata = righe.filter((r) => r.name === 'muffin.chat_call').at(-1)!;
    expect(chiamata.attributes['muffin.chat_call.finish_reason']).toBe(
      'ragione-futura-sconosciuta',
    );
    expect(chiamata.attributes['muffin.stop_reason']).toBe('end');
  });

  it('la classe di fallimento provider arriva sullo span della chiamata', async () => {
    // Chiude il buco per cui il blocco di handling girava ma il verdetto non
    // atterrava mai sullo span (classificazione senza telemetria).
    const provider = scriptedProvider({ chat: [stall('unmapped-xyz'), stall(), stall(), stall()] });
    const h = harness({ provider });

    await runRounds(h.scope);

    const dir = join(h.home, 'traces');
    const righe = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n'))
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as { name: string; attributes: Record<string, unknown> });
    const chiamate = righe.filter((r) => r.name === 'muffin.chat_call');
    expect(chiamate).toHaveLength(4);
    for (const c of chiamate) {
      expect(c.attributes['muffin.provider_failure.class']).toBe('provider_empty');
    }
    expect(chiamate[0]!.attributes['muffin.provider_failure.finish_reason']).toBe('unmapped-xyz');
  });
});

describe('la compattazione segue il budget del profilo', () => {
  /**
   * Misurato il 30/09/2026: un turno vero morto due volte in `model_deadline`
   * mandava 32k char di tool_result a ogni chiamata con TTFT fino a 35s,
   * mentre la compattazione non scattava mai — il default globale (60k) è
   * tarato su modelli frontier, non su un profilo locale con 90s di deadline.
   * Questi casi inchiodano il filo fra profilo e chiamata: stesso transcript,
   * due budget, due wire diversi.
   */
  const big = (n: number): string => 'x'.repeat(n);
  function transcriptSporco(): Message[] {
    return [
      { role: 'user', content: [{ type: 'text', text: 'ciao' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'vecchio', name: 'fs_read', input: {} }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', toolCallId: 'vecchio', content: big(12_000) }],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'nuovo', name: 'fs_read', input: {} }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', toolCallId: 'nuovo', content: big(12_000) }],
      },
    ];
  }
  function risultatiInviati(provider: { chatCalls: ChatCall[] }): string[] {
    return provider.chatCalls[0]!.messages.flatMap((m) => m.content).flatMap((b) =>
      b.type === 'tool_result' ? [b.content] : [],
    );
  }

  it('un budget stretto compatta il vecchio e tiene il recente', async () => {
    const provider = scriptedProvider({ chat: [reply('fatto')] });
    const h = harness({
      provider,
      profile: { ...CONSERVATIVE, toolResultBudgetChars: 16_000 },
      messages: transcriptSporco(),
    });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    const risultati = risultatiInviati(provider);
    // Le coppie restano intatte: due use, due result — mai un buco.
    expect(risultati).toHaveLength(2);
    expect(risultati.find((c) => c.includes('rimosso dal contesto'))).toBeDefined();
    // Il più recente è quello su cui il modello sta ragionando: resta intero.
    expect(risultati).toContain(big(12_000));
  });

  it('senza budget nel profilo vale il default globale', async () => {
    // CONSERVATIVE non dichiara il campo: 24k < 60k passa intatto. La
    // mutazione che legge `?? 0` invece del default fallisce qui spedendo
    // placeholder a un profilo che non ne ha chiesto nessuno.
    const provider = scriptedProvider({ chat: [reply('fatto')] });
    const h = harness({ provider, messages: transcriptSporco() });

    await runRounds(h.scope);

    expect(risultatiInviati(provider)).toEqual([big(12_000), big(12_000)]);
  });
});

describe('tryAutoRenewLease — rinnovo silenzioso delle lease lente', () => {
  const run = (over: Record<string, number> = {}) => ({
    toolCallsMade: 0,
    autoRenewsUsed: 0,
    autoRenewBaselineCalls: 0,
    ...over,
  });
  it('rinnova model_stall e model_deadline fino al tetto', () => {
    const r = run();
    expect(tryAutoRenewLease(r, 'model_deadline')).toBe(true);
    expect(tryAutoRenewLease(r, 'model_deadline')).toBe(true);
    expect(tryAutoRenewLease(r, 'model_stall')).toBe(true);
    expect(r.autoRenewsUsed).toBe(3);
    expect(tryAutoRenewLease(r, 'model_deadline')).toBe(false);
  });
  it('il progresso azzera la conta', () => {
    const r = run({ toolCallsMade: 0, autoRenewsUsed: 2, autoRenewBaselineCalls: 0 });
    r.toolCallsMade = 5;
    expect(tryAutoRenewLease(r, 'model_deadline')).toBe(true);
    expect(r.autoRenewsUsed).toBe(1);
  });
  it('muro, budget e stop non rinnovano mai', () => {
    for (const reason of ['turn_deadline', 'active_model_budget_exhausted', 'user_stop'] as const) {
      const r = run();
      expect(tryAutoRenewLease(r, reason)).toBe(false);
      expect(r.autoRenewsUsed).toBe(0);
    }
  });
});

describe('conversational interims between ReAct steps', () => {
  function spokenCall(text: string, name = 'noop'): ChatResult {
    return {
      text,
      toolCalls: [{ id: 'c0', name, args: {} }],
      stopReason: 'tool_use',
      usage,
      model: 'test',
    };
  }

  function sessionOf(h: ReturnType<typeof harness>) {
    return h.deps.sessions.read({ id: 's1', file: join(h.home, 's1.jsonl') });
  }

  it('promotes a qualified preamble on the REPL, records it, and keeps only the final in the answering append', async () => {
    const { tool, decl } = okTool('noop');
    const progress: TurnEvent[] = [];
    const deltas: TurnDelta[] = [];
    const provider = scriptedProvider({
      stream: [
        [
          { type: 'text_delta', text: 'Ok, vado a guardare' },
          {
            type: 'done',
            result: spokenCall('Ok, vado a guardare'),
          },
        ],
        [{ type: 'done', result: reply('ho guardato') }],
      ],
    });
    const h = harness({
      provider,
      tools: [tool],
      decls: [decl],
      onDelta: (delta) => deltas.push(delta),
      onProgress: (event) => progress.push(event),
    });

    const result = await runRounds(h.scope);

    expect(result.text).toBe('ho guardato');
    expect(progress.filter((event) => event.type === 'interim')).toEqual([
      { type: 'interim', text: 'Ok, vado a guardare', source: 'preamble' },
    ]);
    expect(deltas).toContainEqual({ type: 'boundary', reason: 'tool-call' });
    const interims = sessionOf(h).filter((row) => row.interim === 'preamble');
    expect(interims).toHaveLength(1);
    expect(interims[0]).toMatchObject({
      role: 'assistant',
      content: 'Ok, vado a guardare',
      traceId: h.span.traceId,
    });
    const finals = sessionOf(h).filter(
      (row) => row.role === 'assistant' && row.interim === undefined,
    );
    expect(finals.map((row) => row.content)).toEqual(['ho guardato']);
  });

  it('does not promote “Ecco cosa ho trovato” and never emits an interim event', async () => {
    const { tool, decl } = okTool('noop');
    const progress: TurnEvent[] = [];
    const provider = scriptedProvider({
      stream: [
        [{ type: 'done', result: spokenCall('Ecco cosa ho trovato') }],
        [{ type: 'done', result: reply('Ecco cosa ho trovato: è pronto.') }],
      ],
    });
    const h = harness({
      provider,
      tools: [tool],
      decls: [decl],
      onDelta: () => undefined,
      onProgress: (event) => progress.push(event),
    });

    const result = await runRounds(h.scope);

    expect(result.text).toBe('Ecco cosa ho trovato: è pronto.');
    expect(progress.filter((event) => event.type === 'interim')).toEqual([]);
    expect(sessionOf(h).filter((row) => row.interim !== undefined)).toEqual([]);
  });

  it.each([
    { name: 'a Telegram group', surface: 'telegram' as const },
    { name: 'the REPL', surface: 'cli' as const },
  ])('promotes a qualified preamble on $name', async ({ surface }) => {
    const { tool, decl } = okTool('noop');
    const sent: string[] = [];
    const progress: TurnEvent[] = [];
    const first = spokenCall('Prima devo controllare.');
    const last = reply('fatto');
    const provider = scriptedProvider({
      chat: [first, last],
      stream: [[{ type: 'done', result: first }], [{ type: 'done', result: last }]],
    });
    const h = harness({
      provider,
      tools: [tool],
      decls: [decl],
      surface,
      ...(surface === 'cli' ? { onDelta: () => undefined } : {}),
      onProgress: (event) => progress.push(event),
      sendInterimMessage: async (_turnId, _id, text) => {
        sent.push(text);
        return 'sent';
      },
    });

    await runRounds(h.scope);

    expect(progress.filter((event) => event.type === 'interim')).toEqual([
      { type: 'interim', text: 'Prima devo controllare.', source: 'preamble' },
    ]);
    if (surface === 'telegram') expect(sent).toEqual(['Prima devo controllare.']);
    else expect(sent).toEqual([]);
  });

  it('does not promote on a job or a minimal prompt', async () => {
    const { tool, decl } = okTool('noop');
    for (const extra of [{ jobId: 'job-1' }, { promptMode: 'minimal' as const }]) {
      const progress: TurnEvent[] = [];
      const sent: string[] = [];
      const h = harness({
        provider: scriptedProvider({
          chat: [spokenCall('Ok, vado a guardare'), reply('fatto')],
        }),
        tools: [tool],
        decls: [decl],
        surface: 'telegram',
        onProgress: (event) => progress.push(event),
        sendInterimMessage: async (_turnId, _id, text) => {
          sent.push(text);
          return 'sent';
        },
        ...extra,
      });
      await runRounds(h.scope);
      expect(sent).toEqual([]);
      expect(progress.filter((event) => event.type === 'interim')).toEqual([]);
    }
  });

  it('promotes at most one preamble per turn and skips a batch that already has work_message', async () => {
    const { tool, decl } = okTool('noop');
    const progress: TurnEvent[] = [];
    const sent: string[] = [];
    const provider = scriptedProvider({
      chat: [
        spokenCall('Ok, vado a guardare'),
        spokenCall('Adesso leggo il secondo file.'),
        {
          text: 'Ok, aggiorno.',
          toolCalls: [
            { id: 'w1', name: 'work_message', args: { text: 'Ci sto lavorando' } },
            { id: 'c1', name: 'noop', args: {} },
          ],
          stopReason: 'tool_use',
          usage,
          model: 'test',
        },
        reply('fine'),
      ],
    });
    const h = harness({
      provider,
      tools: [tool],
      decls: [decl],
      surface: 'telegram',
      onProgress: (event) => progress.push(event),
      sendInterimMessage: async (_turnId, _id, text) => {
        sent.push(text);
        return 'sent';
      },
    });

    await runRounds(h.scope);

    expect(sent).toEqual(['Ok, vado a guardare']);
    expect(
      progress.filter((event) => event.type === 'interim' && event.source === 'preamble'),
    ).toHaveLength(1);
  });

  it('does not promote when sendInterimMessage does not confirm delivery', async () => {
    const { tool, decl } = okTool('noop');
    const progress: TurnEvent[] = [];
    const h = harness({
      provider: scriptedProvider({
        chat: [spokenCall('Ok, vado a guardare'), reply('fatto')],
      }),
      tools: [tool],
      decls: [decl],
      surface: 'telegram',
      onProgress: (event) => progress.push(event),
      sendInterimMessage: async () => 'deferred',
    });

    await runRounds(h.scope);

    expect(progress.filter((event) => event.type === 'interim')).toEqual([]);
    expect(sessionOf(h).filter((row) => row.interim !== undefined)).toEqual([]);
  });
});

describe('batch di tool di sola lettura già allow in parallelo', () => {
  function delayedTool(
    name: string,
    delayMs: number,
    log: string[],
    over: { tier?: 0 | 1 | 2 | 3; effect?: CapabilityDecl['effect']; rerunnable?: boolean } = {},
  ): { tool: RegisteredTool; decl: CapabilityDecl } {
    const decl: CapabilityDecl = {
      ...searchCapability,
      id: `sys.${name}` as CapabilityId,
      hostOnly: false,
      // `context` + `none` so the kernel floor allows the call; search's
      // `query` resource would deny an empty-args fixture as resource_denied.
      effect: over.effect ?? 'context',
      resourceKind: 'none',
      policyArgs: [],
      risk: 'low',
      rerunnable: over.rerunnable ?? true,
    };
    return {
      decl,
      tool: {
        capability: decl.id,
        spec: { ...searchSpec, name },
        handler: async () => {
          log.push(`start:${name}`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          log.push(`end:${name}`);
          return { content: `res-${name}`, tier: over.tier ?? 0 };
        },
        throwTier: 0,
      },
    };
  }

  function resultsOf(h: ReturnType<typeof harness>, ids: string[]) {
    const batch = h.run.messages.find(
      (message) =>
        message.role === 'user' &&
        message.content.some(
          (block) => block.type === 'tool_result' && block.toolCallId === ids[0],
        ),
    );
    return ids.map((id) => {
      const block = batch?.content.find(
        (item) => item.type === 'tool_result' && item.toolCallId === id,
      );
      return block && block.type === 'tool_result' ? block.content : undefined;
    });
  }

  it("esegue tre web_search-like in parallelo, con result e taint nell'ordine originale", async () => {
    const log: string[] = [];
    const a = delayedTool('alpha', 80, log, { tier: 1 });
    const b = delayedTool('beta', 40, log, { tier: 3 });
    const c = delayedTool('gamma', 10, log, { tier: 2 });
    const taintOrder: Array<0 | 1 | 2 | 3> = [];
    const h = harness({
      provider: scriptedProvider({ chat: [calls('alpha', 'beta', 'gamma'), reply('ok')] }),
      tools: [a.tool, b.tool, c.tool],
      decls: [a.decl, b.decl, c.decl],
    });
    const original = h.scope.snapshot.raiseTaint.bind(h.scope.snapshot);
    h.scope.snapshot.raiseTaint = (tier, origin) => {
      taintOrder.push(tier);
      original(tier, origin);
    };

    const started = Date.now();
    const result = await runRounds(h.scope);
    const elapsed = Date.now() - started;

    expect(result.stopped).toBe('answered');
    expect(resultsOf(h, ['c0', 'c1', 'c2'])).toEqual(['res-alpha', 'res-beta', 'res-gamma']);
    expect(taintOrder).toEqual([1, 3, 2]);
    expect(h.scope.snapshot.currentTaint()).toBe(3);
    // Serial wall time would be 80+40+10ms plus overhead; keep a loose bound so CI jitter cannot fail a real overlap.
    expect(elapsed).toBeLessThan(400);
    expect(log.indexOf('start:alpha')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('start:beta')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('start:gamma')).toBeGreaterThanOrEqual(0);
    expect(
      Math.max(log.indexOf('start:alpha'), log.indexOf('start:beta'), log.indexOf('start:gamma')),
    ).toBeLessThan(
      Math.min(log.indexOf('end:alpha'), log.indexOf('end:beta'), log.indexOf('end:gamma')),
    );
  });

  it('tiene strettamente sequenziali i tool che non sono read-only allow, e il prefisso parallelo finisce prima', async () => {
    const log: string[] = [];
    const a = delayedTool('alpha', 40, log, { tier: 1 });
    const b = delayedTool('beta', 40, log, { tier: 1 });
    // `todo` is a mutating context tool: allow, but must not join the parallel run.
    const write = delayedTool('todo', 20, log, { effect: 'context', rerunnable: true, tier: 0 });
    const h = harness({
      provider: scriptedProvider({ chat: [calls('alpha', 'beta', 'todo'), reply('ok')] }),
      tools: [a.tool, b.tool, write.tool],
      decls: [a.decl, b.decl, write.decl],
    });

    const result = await runRounds(h.scope);

    expect(result.stopped).toBe('answered');
    expect(resultsOf(h, ['c0', 'c1', 'c2'])).toEqual(['res-alpha', 'res-beta', 'res-todo']);
    expect(log.indexOf('start:todo')).toBeGreaterThan(log.indexOf('end:alpha'));
    expect(log.indexOf('start:todo')).toBeGreaterThan(log.indexOf('end:beta'));
  });

  it('dopo un write sequenziale riprende il parallelo sul run contiguo successivo', async () => {
    const log: string[] = [];
    const write = delayedTool('todo', 15, log, { effect: 'context', rerunnable: true, tier: 0 });
    const a = delayedTool('alpha', 40, log, { tier: 1 });
    const b = delayedTool('beta', 40, log, { tier: 1 });
    const h = harness({
      provider: scriptedProvider({ chat: [calls('todo', 'alpha', 'beta'), reply('ok')] }),
      tools: [write.tool, a.tool, b.tool],
      decls: [write.decl, a.decl, b.decl],
    });

    await runRounds(h.scope);

    expect(resultsOf(h, ['c0', 'c1', 'c2'])).toEqual(['res-todo', 'res-alpha', 'res-beta']);
    expect(Math.max(log.indexOf('start:alpha'), log.indexOf('start:beta'))).toBeLessThan(
      Math.min(log.indexOf('end:alpha'), log.indexOf('end:beta')),
    );
    expect(log.indexOf('start:alpha')).toBeGreaterThan(log.indexOf('end:todo'));
  });
});
