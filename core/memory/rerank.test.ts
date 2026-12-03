import { describe, expect, it } from 'vitest';
import { CONSERVATIVE } from '../../agent/profiles/profile.js';
import { DEFAULT_COOLDOWN_MS, failoverReason } from '../../agent/providers/chain.js';
import { lightLane } from '../../agent/providers/light-lane.js';
import {
  type ChatCall,
  type ChatResult,
  type Provider,
  ProviderError,
} from '../../agent/providers/types.js';
import { AuxiliaryHealth } from '../config/auxiliary.js';
import type { RecallItem } from './recall.js';
import { GuardedReranker, LlmReranker, RERANK_MIN_CANDIDATES } from './rerank.js';

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  calls = 0;
  readonly seen: ChatCall[] = [];
  constructor(private readonly reply: string | Error) {}
  async chat(request?: ChatCall): Promise<ChatResult> {
    if (request) this.seen.push(request);
    this.calls += 1;
    if (this.reply instanceof Error) throw this.reply;
    return {
      text: this.reply,
      toolCalls: [],
      stopReason: 'end',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'test',
    };
  }
}

const items = (n: number): RecallItem[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: 'episode' as const,
    id: i,
    text: `frammento ${i}`,
    trustTier: 0 as const,
    source: 'tu, 2026-08-04',
    score: 1 / (i + 1),
  }));

describe('reranking', () => {
  it('a failure that is not a budget abort leaves the route usable', async () => {
    const provider = new Scripted(new Error('rete giù'));
    const reranker = new LlmReranker(provider, 'light');
    await reranker.rerank('q', items(20), 3);
    await reranker.rerank('q', items(20), 3);
    expect(provider.calls).toBe(2);
  });

  it("hands recall's abort signal to the model call, so a budget stops the spend", async () => {
    const provider = new Scripted('{"order":[1,0]}');
    const abort = new AbortController();
    await new LlmReranker(provider, 'light').rerank('q', items(20), 3, undefined, abort.signal);
    expect(provider.seen[0]?.signal).toBe(abort.signal);
  });

  it('does not pay for a model call on a small candidate set', async () => {
    const provider = new Scripted('{"order":[2,1,0]}');
    const reranked = (await new LlmReranker(provider, 'light').rerank('q', items(5), 3)).items;
    expect(provider.calls).toBe(0); // nothing to reorder that was not already in
    expect(reranked).toHaveLength(3);
  });

  it('reorders a vault-sized set by relevance', async () => {
    const provider = new Scripted('{"order":[14,3,7]}');
    const reranked = (await new LlmReranker(provider, 'light').rerank('q', items(20), 3)).items;
    expect(provider.calls).toBe(1);
    expect(reranked.map((i) => i.id)).toEqual([14, 3, 7]);
    // Honesty about what this pin defends: the marker is correct by
    // construction, and TODAY it is a no-op — this prefix is ~190 tokens and
    // the light lane's model (Haiku) ignores cache_control below a 4096-token
    // minimum. No write happens, no price changes either way. The pin exists so
    // the marker survives refactors and starts working the day the prefix
    // grows past the floor — not because it saves money now. Whoever sees a
    // "cache miss" here later: it is a length problem, not a bug.
    expect(provider.seen[0]?.system[0]).toMatchObject({ cache: 'stable' });
  });

  it('keeps the RRF order when the reranker breaks', async () => {
    // A worse order is a worse answer; no answer is a broken turn.
    const provider = new Scripted(new Error('502'));
    const reranked = (await new LlmReranker(provider, 'light').rerank('q', items(20), 3)).items;
    expect(reranked.map((i) => i.id)).toEqual([0, 1, 2]);
  });

  it('ignores indices the model invented, and fills the rest', async () => {
    const provider = new Scripted('{"order":[5,999,-2,5,1]}');
    const reranked = (await new LlmReranker(provider, 'light').rerank('q', items(20), 4)).items;
    // 999 and -2 do not exist, 5 is repeated: what is left is 5 and 1, then the
    // tail fills the remaining slots rather than returning short.
    expect(reranked.slice(0, 2).map((i) => i.id)).toEqual([5, 1]);
    expect(reranked).toHaveLength(4);
    expect(new Set(reranked.map((i) => i.id)).size).toBe(4);
  });

  it('survives prose wrapped around the JSON', async () => {
    const provider = new Scripted(
      'Ecco l\'ordine che propongo:\n```json\n{"order":[9,2]}\n```\nSpero sia utile.',
    );
    const reranked = (await new LlmReranker(provider, 'light').rerank('q', items(20), 2)).items;
    expect(reranked.map((i) => i.id)).toEqual([9, 2]);
  });

  it('fires exactly at the declared threshold', async () => {
    const below = new Scripted('{"order":[1]}');
    await new LlmReranker(below, 'light').rerank('q', items(RERANK_MIN_CANDIDATES - 1), 3);
    expect(below.calls).toBe(0);

    const at = new Scripted('{"order":[1]}');
    await new LlmReranker(at, 'light').rerank('q', items(RERANK_MIN_CANDIDATES), 3);
    expect(at.calls).toBe(1);
  });
  it('chiede un tetto che lascia spazio al reasoning — 200 token non bastano nemmeno a iniziare', async () => {
    // Il più piccolo dei tre tetti della corsia leggera, e quindi il primo a
    // morire contro un modello che ragiona: misurato il 27/08, l'estrazione con
    // 1500 tornava `stop=max_tokens` a 1502 token in uscita. Con 200 non c'è
    // nemmeno una domanda da porsi.
    const provider = new Scripted('{"order":[14,3,7]}');
    await new LlmReranker(provider, 'light').rerank('q', items(20), 3);
    expect(provider.seen[0]?.maxOutputTokens).toBeGreaterThan(200);
  });
});

/**
 * Un rerank fallito è una risposta peggiore, non nessuna risposta — e va detto.
 *
 * `RecallResult.strategies` promette di «nominare le metà che hanno davvero
 * girato, così un recall degradato non è mai silenzioso». Per questa metà
 * diceva il falso: `rerank(id)` finiva nell'elenco anche quando l'ordine veniva
 * da RRF, perché il fallimento restituiva gli stessi candidati e nient'altro.
 */
describe('il rerank dice se ha davvero riordinato', () => {
  it('riordinato dal modello: lo dichiara, senza motivo da dare', async () => {
    const out = await new LlmReranker(new Scripted('{"order":[14,3,7]}'), 'light').rerank(
      'q',
      items(20),
      3,
    );
    expect(out.reordered).toBe(true);
    expect(out.why).toBeUndefined();
  });

  it('il modello lancia: torna RRF e dice perché', async () => {
    const out = await new LlmReranker(new Scripted(new Error('rete giù')), 'light').rerank(
      'q',
      items(20),
      3,
    );
    expect(out.reordered).toBe(false);
    expect(out.why).toContain('rete giù');
    // E l'ordine di prima resta, che è il punto: peggiore, non assente.
    expect(out.items.map((i) => i.id)).toEqual([0, 1, 2]);
  });

  it('risposta illeggibile: stessa cosa, motivo diverso', async () => {
    const out = await new LlmReranker(new Scripted('non è affatto JSON'), 'light').rerank(
      'q',
      items(20),
      3,
    );
    expect(out.reordered).toBe(false);
    expect(out.why).toContain('non leggibile');
  });

  it('troppo pochi candidati: non è un fallimento, ed è comunque un non-riordino', async () => {
    const out = await new LlmReranker(new Scripted('{"order":[2,1,0]}'), 'light').rerank(
      'q',
      items(5),
      3,
    );
    expect(out.reordered).toBe(false);
    expect(out.why).toContain('troppo pochi');
  });
});

/**
 * Una chiamata che è stata pagata si vede.
 *
 * Era l'ultima chiamata al modello che non compariva da nessuna parte: un turno
 * mostrava un recall lento e nessuno poteva vedere che dentro c'era un giro di
 * modello. Esce col risultato invece che da uno span perché `recall()` non ha
 * un tracer, e darglielo sarebbe plumbing attraverso quattro file per un numero.
 */
describe('il rerank dice quanto è costato', () => {
  class Costoso extends Scripted {
    override async chat(request: ChatCall): Promise<ChatResult> {
      const base = await super.chat(request);
      return {
        ...base,
        usage: { inputTokens: 812, outputTokens: 19, cacheReadTokens: 5, cacheWriteTokens: 0 },
      };
    }
  }

  it('porta i token quando ha riordinato', async () => {
    const out = await new LlmReranker(new Costoso('{"order":[14,3,7]}'), 'light').rerank(
      'q',
      items(20),
      3,
    );
    expect(out.usage).toEqual({ inputTokens: 812, outputTokens: 19, cacheReadTokens: 5 });
  });

  it('li porta anche quando la risposta era illeggibile — è il caso in cui non vederli inganna', async () => {
    const out = await new LlmReranker(new Costoso('non è JSON'), 'light').rerank('q', items(20), 3);
    expect(out.reordered).toBe(false);
    expect(out.usage?.inputTokens).toBe(812);
  });

  it('nessun uso quando la chiamata non è mai avvenuta', async () => {
    // Troppo pochi candidati: non è stato speso niente, e dire zero sarebbe
    // diverso da dire niente.
    const out = await new LlmReranker(new Costoso('{"order":[2,1,0]}'), 'light').rerank(
      'q',
      items(5),
      3,
    );
    expect(out.usage).toBeUndefined();
  });

  it('se il modello lancia non si inventa un costo', async () => {
    const out = await new LlmReranker(new Scripted(new Error('rete giù')), 'light').rerank(
      'q',
      items(20),
      3,
    );
    expect(out.usage).toBeUndefined();
  });
});

describe('GuardedReranker — the latency guard over the resolved routes', () => {
  const route = (key: string, provider: Scripted) => ({
    key,
    reranker: new LlmReranker(provider, key),
  });

  it("a route that outlives recall's budget is paused and the next search uses the next route", async () => {
    const slow = new Scripted(new Error('aborted'));
    const fast = new Scripted('{"order":[2,1,0]}');
    const reranker = new GuardedReranker(
      [route('slow', slow), route('fast', fast)],
      new AuxiliaryHealth(60_000),
    );
    const budget = new AbortController();
    budget.abort('recall_budget');
    await reranker.rerank('q', items(20), 3, undefined, budget.signal);
    expect(slow.calls).toBe(1);
    const next = await reranker.rerank('q', items(20), 3);
    expect(slow.calls).toBe(1); // paused, not asked again
    expect(fast.calls).toBe(1);
    expect(next.reordered).toBe(true);
    expect(reranker.id).toBe('llm:fast'); // `strategies` names the route that served
  });

  it('with every route paused, keeps the text order and says why', async () => {
    const only = new Scripted(new Error('aborted'));
    const reranker = new GuardedReranker([route('only', only)], new AuxiliaryHealth(60_000));
    const budget = new AbortController();
    budget.abort('recall_budget');
    await reranker.rerank('q', items(20), 3, undefined, budget.signal);
    const next = await reranker.rerank('q', items(20), 3);
    expect(only.calls).toBe(1);
    expect(next.reordered).toBe(false);
    expect(next.items.map((i) => i.id)).toEqual([0, 1, 2]);
    expect(next.why).toBe('saltato: tutti i modelli del rerank sono in pausa');
  });

  it('pauses the route on abort even before its request settles', async () => {
    let finish!: () => void;
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    class Delayed extends Scripted {
      started = 0;
      override async chat(request?: ChatCall): Promise<ChatResult> {
        if (this.started++ === 0) await response;
        return super.chat(request);
      }
    }
    const provider = new Delayed('{"order":[2,1,0]}');
    const reranker = new GuardedReranker([route('slow', provider)], new AuxiliaryHealth(60_000));
    const budget = new AbortController();
    const pending = reranker.rerank('first', items(20), 3, undefined, budget.signal);
    budget.abort('recall_budget');
    try {
      expect((await reranker.rerank('next', items(20), 3)).why).toContain('saltato');
    } finally {
      finish();
      await pending;
    }
    expect(provider.calls).toBe(1);
  });

  it('a plain failure does not pause the route', async () => {
    const flaky = new Scripted(new Error('rete giù'));
    const reranker = new GuardedReranker([route('flaky', flaky)], new AuxiliaryHealth(60_000));
    await reranker.rerank('q', items(20), 3);
    await reranker.rerank('q', items(20), 3);
    expect(flaky.calls).toBe(2);
  });

  it('with no route at all, says so instead of pretending', async () => {
    const out = await new GuardedReranker([], new AuxiliaryHealth(1)).rerank('q', items(20), 3);
    expect(out.reordered).toBe(false);
    expect(out.why).toContain('nessun modello');
  });
});

describe("GuardedReranker — a fault of the route pauses it for the chain's own time (ADR-0110)", () => {
  it('ends a backoff at the recall deadline and keeps the known 429 pause', async () => {
    let now = 0;
    let calls = 0;
    const budget = new AbortController();
    const deadlineExpired = () => {
      if (now >= 750) budget.abort('recall_budget');
      return budget.signal.aborted;
    };
    const provider = lightLane(
      {
        kind: 'openai-compat',
        async chat() {
          if (++calls > 1) return new Scripted('{"order":[0,1]}').chat();
          now = 750;
          throw new ProviderError('429 Rate limit exceeded', true, 429);
        },
      },
      { profile: CONSERVATIVE },
    );
    const guard = new GuardedReranker(
      [{ key: 'light', reranker: new LlmReranker(provider, 'light', failoverReason) }],
      new AuxiliaryHealth(300_000, () => now),
      750,
      (reason) => DEFAULT_COOLDOWN_MS[reason],
      200,
    );
    const result = await guard.rerank('q', items(20), 3, undefined, budget.signal, deadlineExpired);
    expect(result.fault).toBe('rate_limit');
    expect(calls).toBe(1);
    now += 201;
    expect((await guard.rerank('paused', items(20), 3)).why).toBe(
      'saltato: tutti i modelli del rerank sono in pausa',
    );
    expect(calls).toBe(1);
    now = 750 + DEFAULT_COOLDOWN_MS.rate_limit;
    expect((await guard.rerank('probe', items(20), 3)).reordered).toBe(true);
    expect(calls).toBe(2);
  });

  it('a concurrent budget abort cannot shorten a provider rate-limit pause', async () => {
    let now = 0;
    let calls = 0;
    let finishSlow!: () => void;
    const slow = new Promise<void>((resolve) => {
      finishSlow = resolve;
    });
    const provider: Provider = {
      kind: 'openai-compat',
      chat: async () => {
        calls++;
        if (calls === 1) {
          await slow;
          throw new Error('budget exhausted');
        }
        if (calls === 2) throw new ProviderError('429 Rate limit exceeded', true, 429);
        return new Scripted('{"order":[0,1]}').chat();
      },
    };
    const guard = new GuardedReranker(
      [{ key: 'light', reranker: new LlmReranker(provider, 'light', failoverReason) }],
      new AuxiliaryHealth(300_000, () => now),
      800,
      (reason) => DEFAULT_COOLDOWN_MS[reason],
      200,
    );
    const budget = new AbortController();
    const pending = guard.rerank('slow', items(20), 3, undefined, budget.signal);
    expect((await guard.rerank('limited', items(20), 3)).fault).toBe('rate_limit');
    now = 800;
    budget.abort('recall_budget');
    finishSlow();
    await pending;

    now = 1_000;
    const paused = await guard.rerank('still on pause', items(20), 3);
    expect(calls).toBe(2);
    expect(paused.why).toContain('saltato');
    now = DEFAULT_COOLDOWN_MS.rate_limit;
    expect((await guard.rerank('probe', items(20), 3)).reordered).toBe(true);
    expect(calls).toBe(3);
  });

  it('reports an active pause after a 429 without attributing it to the recall budget', async () => {
    let now = 0;
    const health = new AuxiliaryHealth(300_000, () => now);
    const limited = new Scripted(new ProviderError('429 Rate limit exceeded', true, 429));
    const reranker = new GuardedReranker(
      [{ key: 'free', reranker: new LlmReranker(limited, 'free', failoverReason) }],
      health,
      undefined,
      (reason) => DEFAULT_COOLDOWN_MS[reason],
      200,
    );
    const limitedResult = await reranker.rerank('q', items(20), 3);
    expect(limitedResult.fault).toBe('rate_limit');
    expect(limitedResult.why).toContain('429');
    now += 200; // the budget-overrun setting does not shorten rate-limit pauses
    const paused = await reranker.rerank('q', items(20), 3);
    expect(paused.why).toBe('saltato: tutti i modelli del rerank sono in pausa');
    expect(limited.calls).toBe(1); // second search did not pay a failed round trip
    now += 61_000; // rate limits are short by nature
    await reranker.rerank('q', items(20), 3);
    expect(limited.calls).toBe(2);
  });

  it('a malformed answer is not a route fault', async () => {
    const odd = new Scripted('boh');
    const reranker = new GuardedReranker(
      [{ key: 'odd', reranker: new LlmReranker(odd, 'odd') }],
      new AuxiliaryHealth(300_000),
    );
    await reranker.rerank('q', items(20), 3);
    await reranker.rerank('q', items(20), 3);
    expect(odd.calls).toBe(2);
  });
});
