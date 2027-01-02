import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { createDecide } from '../../core/policy/decide.js';
import { POLICY_FLOOR } from '../../core/policy/matrix.js';
import type { Principal } from '../../core/policy/types.js';
import { SessionStore } from '../../core/session/store.js';
import { JsonlExporter, SimpleTracer } from '../../core/tracing/tracer.js';
import { TurnStore } from '../../core/turns/store.js';
import { TodoStore } from '../../core/turns/todo.js';
import { type LoopDeps, runTurn } from '../loop.js';
import { CONSERVATIVE } from '../profiles/profile.js';
import type { ChatCall, ChatResult, Provider } from '../providers/types.js';
import {
  createTurnMeter,
  createTurnTimingRegistry,
  HISTORY_TOKEN_BUDGET,
  renderDebugReport,
  renderDiagnostic,
  trimHistoryToTokenBudget,
} from './turn-timing.js';

describe('trimHistoryToTokenBudget', () => {
  const msg = (role: 'user' | 'assistant', chars: number) => ({ role, content: 'x'.repeat(chars) });
  const alternating = (n: number, chars: number) =>
    Array.from({ length: n }, (_, i) => msg(i % 2 === 0 ? 'user' : 'assistant', chars));

  it('keeps history under budget untouched, dropped still 0', () => {
    const history = { kept: alternating(2, 400), dropped: 0 };
    expect(trimHistoryToTokenBudget(history)).toBe(history);
  });

  it('trims oldest first until the estimated-token ceiling holds', () => {
    const trimmed = trimHistoryToTokenBudget({ kept: alternating(40, 4_000), dropped: 0 });
    const tokens = trimmed.kept.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
    expect(tokens).toBeLessThanOrEqual(HISTORY_TOKEN_BUDGET);
    expect(trimmed.kept.length).toBeLessThan(40);
  });

  it('dropped=0 in, budget cut out: dropped counts the cut and alignment opens on a user', () => {
    // The judge case: the window itself dropped nothing, so without
    // this accounting buildContext would neither announce the cut
    // nor align past an orphaned assistant reply.
    const kept = alternating(40, 4_000);
    const trimmed = trimHistoryToTokenBudget({ kept, dropped: 0 });
    expect(trimmed.dropped).toBe(kept.length - trimmed.kept.length);
    expect(trimmed.dropped).toBeGreaterThan(0);
    expect(trimmed.kept[0]?.role).toBe('user');
  });

  it('upstream dropped rows stay counted when the budget cuts further', () => {
    const kept = alternating(40, 4_000);
    const trimmed = trimHistoryToTokenBudget({ kept, dropped: 20 });
    expect(trimmed.dropped).toBe(20 + kept.length - trimmed.kept.length);
    expect(trimmed.kept[0]?.role).toBe('user');
  });

  it('floor is the declared exception: six huge recent messages can exceed the budget', () => {
    const trimmed = trimHistoryToTokenBudget({ kept: alternating(8, 40_000), dropped: 0 });
    expect(trimmed.kept).toHaveLength(6);
    const tokens = trimmed.kept.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
    // Honest claim: the ceiling holds except for the floor.
    expect(tokens).toBeGreaterThan(HISTORY_TOKEN_BUDGET);
  });
});

describe('createTurnMeter', () => {
  it('parallel tools count once (wall union of tool_end.ms), not summed past the total', () => {
    const meter = createTurnMeter(0);
    meter.observe({ type: 'tool_start', name: 'a' }, 100);
    meter.observe({ type: 'tool_start', name: 'b' }, 100);
    // Both ran 100..900 in parallel: 800ms of wall, 1600ms of work.
    meter.observe({ type: 'tool_end', name: 'a', ms: 800, isError: false }, 900);
    meter.observe({ type: 'tool_end', name: 'b', ms: 800, isError: true }, 900);
    const t = meter.finish(1_000, 'requested', 'answered', undefined);
    expect(t.toolMs).toBe(800);
    expect(t.otherMs).toBe(200);
    expect(t.toolsCalled).toEqual(['a', 'b']);
    expect(t.toolsFailed).toBe(1);
  });

  it('provider retries and failures are provider time; tool retries are counted apart', () => {
    const meter = createTurnMeter(0);
    // Failed transport attempt 300ms + declared wait 500ms.
    meter.observe({ type: 'model_retry', ms: 300, inMs: 500 }, 300);
    meter.observe(
      { type: 'model', ms: 1_000, model: 'served/model-x', inputTokens: 10, outputTokens: 2 },
      1_800,
    );
    meter.observe({ type: 'tool_retry', name: 'a', inMs: 200 }, 1_800);
    const t = meter.finish(2_000, 'openrouter/free', 'answered', undefined);
    expect(t.modelMs).toBe(1_800);
    expect(t.providerRetries).toBe(1);
    expect(t.toolRetries).toBe(1);
    expect(t.toolMs).toBe(200);
    // Served model wins over the requested router id.
    expect(t.model).toBe('served/model-x');
    expect(t.modelServed).toBe(true);
  });

  it('an interrupted retry wait attributes only the effective wait (abort)', () => {
    // Provider: a 60s declared Retry-After, aborted 2s into the wait.
    // The declared wait is not provider time the owner waited.
    const provider = createTurnMeter(0);
    provider.observe({ type: 'model_retry', ms: 300, inMs: 60_000 }, 300);
    const aborted = provider.finish(2_300, 'openrouter/free', 'aborted', undefined);
    expect(aborted.modelMs).toBe(2_300);
    expect(aborted.modelMs).toBeLessThanOrEqual(aborted.totalMs);
    expect(aborted.providerRetries).toBe(1);
    expect(aborted.outcome).toBe('aborted');

    // Tool: same shape — declared 60s, aborted after 1s of it.
    const tool = createTurnMeter(0);
    tool.observe({ type: 'tool_retry', name: 'a', inMs: 60_000 }, 500);
    const toolAborted = tool.finish(1_500, 'm', 'aborted', undefined);
    expect(toolAborted.toolMs).toBe(1_000);
    expect(toolAborted.toolMs).toBeLessThanOrEqual(toolAborted.totalMs);
    expect(toolAborted.modelMs).toBeLessThanOrEqual(toolAborted.totalMs);
  });

  it('a turn that only failed reports the requested model, honestly unserved', () => {
    const meter = createTurnMeter(0);
    meter.observe({ type: 'model_failed', ms: 700 }, 700);
    const t = meter.finish(800, 'openrouter/free', 'error', undefined);
    expect(t.modelMs).toBe(700);
    expect(t.model).toBe('openrouter/free');
    expect(t.modelServed).toBe(false);
    expect(t.outcome).toBe('error');
  });
});

describe('renderDiagnostic / renderDebugReport', () => {
  const last = {
    totalMs: 20_000,
    modelMs: 17_000,
    toolMs: 0,
    otherMs: 3_000,
    model: 'served/model-x',
    modelServed: true,
    at: '2026-12-29T12:00:00Z',
    toolsCalled: [],
    inputTokens: 9_000,
    outputTokens: 2,
    providerRetries: 1,
    toolRetries: 0,
    outcome: 'answered',
    stateIncluded: true,
    toolsExposed: 8,
  };
  const facts = {
    model: 'openrouter/free',
    providerKind: 'openai-compat',
    providerBaseUrl: 'https://openrouter.ai/api/v1',
    lightModel: 'some/light',
    last,
    totals: [1_000, 2_000, 20_000],
  };

  it('says model, lane and where the seconds went, in plain words', () => {
    const text = renderDiagnostic(facts);
    expect(text).toContain('openrouter/free');
    expect(text).toContain('lane principale su OpenRouter');
    expect(text).toContain('rotta free');
    expect(text).toContain('20,0 s');
    expect(text).toContain('modello/provider 17,0 s');
    expect(text).toContain('modello servito served/model-x');
    expect(text).toContain('lane light');
  });

  it('admits when no turn is measured yet instead of inventing one', () => {
    expect(renderDiagnostic({ model: 'm' })).toContain('Non ho ancora un turno misurato');
  });

  it('/debug simple: doctor summary, percentiles, fix actions offered not run', () => {
    const text = renderDebugReport(
      {
        ...facts,
        doctor: [
          { name: 'database', level: 'ok' as const, detail: 'ok' },
          {
            name: 'sandbox',
            level: 'warn' as const,
            detail: 'non disponibile',
            remedy: 'installa bwrap',
          },
        ],
      },
      false,
    );
    expect(text).toContain('1 da guardare');
    expect(text).toContain('dimmi tu se farlo');
    expect(text).toContain('Turni misurati: 3');
    expect(text).toContain('/debug dettaglio');
    expect(text).not.toContain('dettaglio tecnico —');
  });

  it('doctor details/remedies never carry paths or URLs raw (sys_inspect rule)', () => {
    const text = renderDebugReport(
      {
        ...facts,
        doctor: [
          {
            name: 'embedder',
            level: 'fail' as const,
            detail:
              'ECONNREFUSED su https://127.0.0.1:11434/api?token=segreto, log in /home/owner/.muffin/gateway.err',
            remedy: 'controlla ~/.muffin/config.json o C:\\Users\\owner\\muffin.ini',
          },
        ],
      },
      false,
    );
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('segreto');
    expect(text).not.toContain('/home/owner');
    expect(text).not.toContain('config.json');
    expect(text).not.toContain('C:\\Users');
    expect(text).toContain('[url]');
    expect(text).toContain('[percorso]');
    expect(text).toContain('embedder');
  });

  it('doctor redaction covers relative paths and schemeless URLs with tokens', () => {
    const text = renderDebugReport(
      {
        ...facts,
        doctor: [
          {
            name: 'embedder',
            level: 'fail' as const,
            detail:
              'endpoint openrouter.ai/api/v1?token=segreto-relativo, fallback localhost:11434/api?api_key=segreto-locale, config in config/muffin.json, db ./data/muffin.db, log data/logs/gateway.err',
            remedy: 'controlla ../secrets/key.pem e 127.0.0.1:11434/api',
          },
        ],
      },
      false,
    );
    expect(text).not.toContain('segreto-relativo');
    expect(text).not.toContain('segreto-locale');
    expect(text).not.toContain('openrouter.ai');
    expect(text).not.toContain('localhost');
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('config/muffin.json');
    expect(text).not.toContain('data/muffin.db');
    expect(text).not.toContain('data/logs');
    expect(text).not.toContain('secrets/key.pem');
    expect(text).toContain('[url]');
    expect(text).toContain('[percorso]');
    expect(text).toContain('embedder');
  });

  it('/debug dettaglio: phases, context, tools, retries, doctor levels', () => {
    const text = renderDebugReport(
      { ...facts, doctor: [{ name: 'database', level: 'ok' as const, detail: 'ok' }] },
      true,
    );
    expect(text).toContain('totale 20000 ms (modello/provider 17000 ms');
    expect(text).toContain('9000 token in');
    expect(text).toContain('stato compilato incluso: sì');
    expect(text).toContain('tool esposti: 8');
    expect(text).toContain('tool chiamati: nessuno');
    expect(text).toContain('retry provider: 1');
    expect(text).toContain('modello servito: served/model-x');
    expect(text).toContain('database=ok');
    expect(text).toContain('Plugin: nessun controllo dedicato');
  });

  // Chain snapshots (#1342) as the surface hands them in: main's primary
  // paused on quota, the fallback serving next; light healthy.
  const chains = [
    {
      lane: 'main' as const,
      links: [
        {
          index: 0,
          model: 'gpt-test',
          providerLabel: 'ChatGPT plan',
          label: 'ChatGPT plan · gpt-test',
          primary: true,
          next: false,
          lastServed: false,
          connection: 'plan-limited' as const,
          cooldown: {
            reason: 'quota' as const,
            reasonText: 'quota/piano esaurito',
            until: Date.UTC(2027, 0, 2, 15, 30),
            at: Date.UTC(2027, 0, 2, 14, 30),
            declared: true,
            active: true,
          },
        },
        {
          index: 1,
          model: 'free/model',
          providerLabel: 'OpenRouter',
          label: 'OpenRouter · free/model',
          primary: false,
          next: true,
          lastServed: true,
          connection: 'present' as const,
        },
      ],
      next: undefined as never,
      lastServed: undefined as never,
      degraded: true,
      allPaused: false,
      lastError: {
        linkIndex: 0,
        model: 'gpt-test',
        providerLabel: 'ChatGPT plan',
        at: Date.UTC(2027, 0, 2, 14, 30),
        kind: 'ProviderError',
        status: 402,
        reason: 'quota' as const,
        reasonText: 'quota/piano esaurito',
      },
      lastFallbackError: {
        linkIndex: 1,
        model: 'free/model',
        providerLabel: 'OpenRouter',
        at: Date.UTC(2027, 0, 2, 14, 31),
        kind: 'ProviderError',
        status: 404,
      },
    },
    {
      lane: 'light' as const,
      links: [
        {
          index: 0,
          model: 'light/model',
          providerLabel: 'OpenRouter',
          label: 'OpenRouter · light/model',
          primary: true,
          next: true,
          lastServed: false,
          connection: 'present' as const,
        },
      ],
      next: undefined as never,
      degraded: false,
      allPaused: false,
    },
  ];
  chains[0]!.next = chains[0]!.links[1] as never;
  chains[0]!.lastServed = chains[0]!.links[1] as never;
  chains[1]!.next = chains[1]!.links[0] as never;

  it('/debug semplice con catena degradata: modello del prossimo anello, una sola riga (#1342)', () => {
    const text = renderDebugReport({ ...facts, chains }, false);
    // The model named is the fallback's, not the configured primary's.
    expect(text).toContain('Modello: free/model, lane principale (OpenRouter).');
    expect(text).toContain('Lane light (memoria): light/model.');
    const degraded = text.split('\n').filter((line) => line.startsWith('Catena modelli'));
    expect(degraded).toHaveLength(1);
    expect(degraded[0]).toContain('main principale in pausa (quota/piano esaurito');
    expect(degraded[0]).toContain('prossimo anello OpenRouter · free/model');
    expect(degraded[0]).not.toContain('light');
    // No chain detail leaks into the plain report.
    expect(text).not.toContain('catena modelli —');
    expect(text).not.toContain('ultimo errore');
  });

  it('/debug semplice: la pausa non nasconde la credenziale rotta del prossimo anello', () => {
    // Primary paused, and the fallback that should cover it has no
    // credential: both facts, still one degraded line.
    const mainChain = chains[0] as (typeof chains)[number];
    const lightChain = chains[1] as (typeof chains)[number];
    const brokenNext = {
      ...(mainChain.links[1] as (typeof mainChain.links)[number]),
      connection: 'missing' as const,
      remedy: 'muffin secret set openrouter_api_key',
    };
    const main = {
      ...mainChain,
      links: [mainChain.links[0] as (typeof mainChain.links)[number], brokenNext],
      next: brokenNext as never,
    };
    const text = renderDebugReport({ ...facts, chains: [main, lightChain] }, false);
    const degraded = text.split('\n').filter((line) => line.startsWith('Catena modelli'));
    expect(degraded).toHaveLength(1);
    expect(degraded[0]).toContain('principale in pausa');
    expect(degraded[0]).toContain(
      'prossimo anello: credenziale mancante → muffin secret set openrouter_api_key',
    );
    // The primary's own plan limit is named too, not masked by its pause.
    expect(degraded[0]).toContain('principale: limite del piano raggiunto');
  });

  it('/debug semplice: tutti in pausa non nasconde il login da rifare del prossimo anello', () => {
    const mainChain = chains[0] as (typeof chains)[number];
    const lightChain = chains[1] as (typeof chains)[number];
    const primary = {
      ...(mainChain.links[0] as (typeof mainChain.links)[number]),
      connection: 'needs-login' as const,
      remedy: 'muffin chatgpt login',
      next: true,
    };
    const fallback = {
      ...(mainChain.links[1] as (typeof mainChain.links)[number]),
      next: false,
    };
    const main = {
      ...mainChain,
      links: [primary, fallback],
      next: primary as never,
      allPaused: true,
    };
    const text = renderDebugReport({ ...facts, chains: [main, lightChain] }, false);
    const degraded = text.split('\n').filter((line) => line.startsWith('Catena modelli'));
    expect(degraded).toHaveLength(1);
    expect(degraded[0]).toContain('tutti gli anelli in pausa');
    expect(degraded[0]).toContain('login da rifare → muffin chatgpt login');
  });

  it('/debug semplice con catena sana: nessuna riga degradata (#1342)', () => {
    const healthy = [{ ...chains[1]!, lane: 'main' as const }, chains[1]!];
    const text = renderDebugReport({ ...facts, chains: healthy }, false);
    expect(text).not.toContain('Catena modelli degradata');
  });

  it('/debug dettaglio: sezione catena con anelli, cooldown e ultimo errore (#1342)', () => {
    const text = renderDebugReport({ ...facts, chains }, true);
    expect(text).toContain('— catena modelli —');
    expect(text).toContain(
      'lane main: prossimo anello 2 (OpenRouter · free/model); ultimo servito: anello 2 (OpenRouter · free/model)',
    );
    expect(text).toContain(
      '1. ChatGPT plan · gpt-test [principale] — connessione: limite del piano raggiunto',
    );
    expect(text).toContain('cooldown attivo: quota/piano esaurito');
    expect(text).toContain('(orario dato dal provider)');
    expect(text).toContain(
      '2. OpenRouter · free/model [prossimo, ultimo servito] — connessione: presente; nessun cooldown',
    );
    expect(text).toContain(
      'ultimo errore: anello 1 (ChatGPT plan · gpt-test), ProviderError, HTTP 402, quota/piano esaurito',
    );
    expect(text).toContain(
      'ultimo rifiuto di un ripiego: anello 2 (OpenRouter · free/model), ProviderError, HTTP 404',
    );
    expect(text).toContain(
      'lane light: prossimo anello 1 (OpenRouter · light/model); ultimo servito: nessuno registrato',
    );
    expect(text).toContain('ultimo errore: nessuno registrato');
    // The degraded one-liner belongs to the plain report only.
    expect(text).not.toContain('Catena modelli degradata:');
  });
});

describe('createTurnTimingRegistry', () => {
  it('keeps the last turn and totals; context is bound to its turn and consumed', () => {
    const r = createTurnTimingRegistry();
    expect(r.last()).toBeUndefined();
    r.noteContext('turn-a', { stateIncluded: true, toolsExposed: 8 });
    // Another turn (a job, the next owner turn) must not inherit it.
    expect(r.context('turn-b')).toBeUndefined();
    expect(r.context('turn-a')?.toolsExposed).toBe(8);
    // Consumed: a second read is stale by definition.
    expect(r.context('turn-a')).toBeUndefined();
    r.record({ totalMs: 5, modelMs: 4, toolMs: 0, otherMs: 1, model: 'm', at: 'x' });
    expect(r.last()?.totalMs).toBe(5);
    expect(r.totals()).toEqual([5]);
  });
});

/**
 * Wiring, not units: the meter is recorded by `drive`, the trim and
 * `noteContext` run in the engine, on a real `runTurn`. Removing any
 * of those call sites turns this red.
 */
describe('wiring: drive meter + engine trim/noteContext on a real turn', () => {
  const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };

  function world() {
    const home = mkdtempSync(join(tmpdir(), 'muffin-turn-timing-'));
    const db = new DatabaseCtor(':memory:');
    const sessions = new SessionStore(home);
    const seen: ChatCall[] = [];
    const provider: Provider = {
      kind: 'openai-compat',
      chat: async (request: ChatCall): Promise<ChatResult> => {
        seen.push(request);
        return {
          text: 'ecco',
          toolCalls: [],
          stopReason: 'end',
          usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          model: 'served/model-x',
        };
      },
    };
    const registry = createTurnTimingRegistry();
    const capabilities = new Map();
    const deps: LoopDeps = {
      provider,
      profile: CONSERVATIVE,
      model: 'openrouter/free',
      tools: [],
      capabilities,
      decide: createDecide({
        matrix: POLICY_FLOOR,
        capabilities,
        budgetExhausted: () => false,
        hardened: true,
      }),
      tracer: new SimpleTracer(new JsonlExporter(home)),
      sessions,
      turns: new TurnStore(db),
      todos: new TodoStore(db),
      budgetExhausted: () => false,
      systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite.' },
      turnTiming: registry,
    };
    return { deps, sessions, seen, registry };
  }

  it('trims a dropped=0 history with announcement, records served model and context facts', async () => {
    const w = world();
    const session = w.sessions.open('timing');
    // 40 messages = the full window, dropped 0 upstream, each ~1k
    // estimated tokens: only the budget can cut this.
    for (let i = 0; i < 40; i++) {
      w.sessions.append(session, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `MARCATORE-${i} ${'x'.repeat(4_000)}`,
        surface: 'cli',
        createdAt: new Date().toISOString(),
        tier: 0,
      });
    }
    const r = await runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'ciao',
    });
    expect(r.stopped).toBe('answered');
    const request = JSON.stringify(w.seen[0]?.messages);
    // The cut is announced, the oldest rows are gone, the recent stay.
    expect(request).toContain('Messaggi precedenti di questa sessione non sono nel contesto');
    expect(request).not.toContain('MARCATORE-0 ');
    expect(request).toContain('MARCATORE-39');
    // Meter recorded by drive, context facts noted by the engine and
    // bound to this turn (consumed, not left stale).
    const last = w.registry.last();
    expect(last?.model).toBe('served/model-x');
    expect(last?.modelServed).toBe(true);
    expect(last?.outcome).toBe('answered');
    expect(last?.toolsExposed).toBeTypeOf('number');
    expect(last?.stateIncluded).toBeTypeOf('boolean');
    expect(w.registry.context(r.turnId)).toBeUndefined();
  });

  it('a job fire (owner principal, jobId set) does not pollute the meter', async () => {
    const w = world();
    const session = w.sessions.open('timing-job');
    const r = await runTurn(w.deps, {
      principal: owner,
      tenant: 'host',
      surface: 'cli',
      session,
      text: 'fai il job',
      jobId: 'job-1',
    });
    expect(r.stopped).toBe('answered');
    expect(w.registry.last()).toBeUndefined();
    expect(w.registry.totals()).toEqual([]);
  });
});
