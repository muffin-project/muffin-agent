import type { Provider } from '../../agent/providers/types.js';
import { ProviderError, REASONING_HEADROOM } from '../../agent/providers/types.js';
import type { AuxiliaryHealth } from '../config/auxiliary.js';
import type { FailoverReason } from '../config/provider-chain.js';
import type { RecallItem } from './recall.js';
import { fence } from './spotlight.js';

/**
 * Reranking.
 *
 * RRF gives a candidate set that is roughly right and ordered badly. With a
 * handful of memories that hardly matters; with a vault of years of notes and
 * papers it is the whole game, because only the top few make it into the prompt
 * and everything below the cut may as well not exist. The previous system
 * shipped without this and carried it as a declared gap.
 *
 * A cross-encoder would be the textbook answer, but it means another model to
 * serve and another thing to install. An LLM on the light lane costs one short
 * call, works with whatever provider is already configured, and is what most
 * systems actually do. The interface is here so a cross-encoder can replace it
 * without touching recall.
 */

/**
 * Cosa è successo davvero, non solo cosa è tornato.
 *
 * Un rerank che fallisce restituisce l'ordine RRF, che è **una risposta
 * peggiore, non nessuna risposta** — la scelta giusta, e per questo il
 * fallimento era indistinguibile dal successo da fuori. `RecallResult.strategies`
 * promette di «nominare le metà che hanno davvero girato, così un recall
 * degradato non è mai silenzioso», e per questa metà diceva il falso:
 * `rerank(id)` finiva nell'elenco anche quando l'ordine veniva da RRF.
 */
export type RerankOutcome = {
  items: RecallItem[];
  /** Vero solo quando l'ordine viene dal modello. */
  reordered: boolean;
  /** Perché no, quando no. Assente quando ha riordinato davvero. */
  why?: string;
  /**
   * Il fallimento era della rotta (quota, accesso, troppe richieste, servizio
   * giù: la stessa classificazione di ADR-0110), non della richiesta. Chi sta
   * sopra mette in pausa quella rotta invece di pagarla a ogni ricerca.
   */
  fault?: FailoverReason;
  /**
   * Cosa è costata la chiamata, quando è stata fatta.
   *
   * Torna col risultato invece di finire in uno span perché `recall()` non ha
   * un tracer e dargliene uno sarebbe plumbing attraverso quattro file per un
   * numero. Chi chiama `recall` uno span ce l'ha già — `agent/loop.ts` apre
   * `muffin.tool_call`/`memory.recall` attorno — e sa dove metterlo.
   *
   * Presente anche quando `reordered` è falso: una chiamata che è fallita è
   * stata pagata lo stesso, ed è esattamente il caso in cui non vederla
   * inganna. Assente solo quando la chiamata non è avvenuta affatto.
   */
  usage?: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
};

export interface Reranker {
  readonly id: string;
  /**
   * The recall budget this reranker's owner asked for (`auxiliary.rerank.budgetMs`),
   * when they set one. Absent = recall's own default.
   */
  readonly budgetMs?: number | undefined;
  /**
   * `jobId` is spend attribution, not behaviour: when recall runs inside a
   * scheduled job's turn, the reranker's model call must land on that job's
   * ledger or the job's own ceiling (`BudgetEngine.jobMonthUsd`) is blind to
   * it. Absent on every other recall — the interactive pre-turn recall, a
   * deliberate `memory_search`, the CLI.
   */
  rerank(
    query: string,
    candidates: RecallItem[],
    topK: number,
    jobId?: string,
    /**
     * Aborted when recall's time budget runs out. The reranker must stop its
     * model call on it, not only be abandoned: an abandoned request keeps
     * spending on the light lane for as long as the provider takes.
     */
    signal?: AbortSignal,
    /** Refresh the budget signal against its monotonic deadline if the timer has not run. */
    deadlineExpired?: () => boolean,
  ): Promise<RerankOutcome>;
}

/**
 * Below this many candidates, reordering is not worth a model call: the set is
 * already small enough that everything relevant is in the prompt anyway.
 */
export const RERANK_MIN_CANDIDATES = 12;

export const SYSTEM = `Ordini frammenti di memoria per quanto rispondono a una domanda.

Ti arriva una domanda e una lista numerata di frammenti. Restituisci gli indici
dei più pertinenti, dal migliore al peggiore.

REGOLE:
- Pertinenza alla domanda, non qualità del testo. Un appunto sgrammaticato che
  risponde vale più di un paragrafo elegante che non c'entra.
- Un frammento che contraddice gli altri è pertinente, non da scartare: se la
  memoria si contraddice, chi legge deve vederlo.
- Non inventare indici che non esistono. Non ripetere lo stesso indice.
- Se meno frammenti del richiesto sono davvero pertinenti, restituiscine meno.

Rispondi SOLO con JSON: {"order":[3,1,7]}`;

/**
 * After a call ran out of recall's budget, skip that route for this long
 * (`AuxiliaryHealth`, `GuardedReranker`).
 *
 * A light lane that took more than the budget once (a free route queued behind
 * others: median 22 s in the 2026-12-01 measurement) will do it again on the
 * next search; paying the full budget on every `memory_search` for an order
 * that never arrives is the wait this exists to stop. A probe every few minutes
 * finds out when the lane is fast again.
 */
export const RERANK_COOLDOWN_MS = 5 * 60_000;

export class LlmReranker implements Reranker {
  readonly id: string;
  constructor(
    private readonly provider: Provider,
    private readonly model: string,
    /**
     * Tells a fault of the route (quota, sign-in, rate limit, outage) from any
     * other failure. Injected because the classification is the provider
     * chain's (`failoverReason`, agent/) and core/ does not import agent/.
     */
    private readonly classify: (error: unknown) => FailoverReason | null = () => null,
  ) {
    this.id = `llm:${model}`;
  }

  async rerank(
    query: string,
    candidates: RecallItem[],
    topK: number,
    jobId?: string,
    signal?: AbortSignal,
    deadlineExpired?: () => boolean,
  ): Promise<RerankOutcome> {
    const asIs = (why: string, usage?: RerankOutcome['usage']): RerankOutcome => ({
      items: candidates.slice(0, topK),
      reordered: false,
      why,
      ...(usage === undefined ? {} : { usage }),
    });
    if (candidates.length < RERANK_MIN_CANDIDATES)
      return asIs('troppo pochi candidati per pagare una chiamata');

    const listing = candidates
      .map((c, i) => `[${i}] (${c.source}) ${c.text.replace(/\s+/g, ' ').slice(0, 300)}`)
      .join('\n');

    let text: string | null = null;
    let usage: RerankOutcome['usage'];
    try {
      const result = await this.provider.chat({
        model: this.model,
        system: [{ type: 'text', text: SYSTEM, cache: 'stable' }],
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                // The candidates are data, and some of them came from strangers.
                // Delimited so a fragment cannot rewrite the ranking instruction.
                text:
                  `Domanda: ${query}\n\nRestituisci i migliori ${topK}.\n\n` +
                  fence('FRAMMENTI', listing).block,
              },
            ],
          },
        ],
        // Il più piccolo dei tre e quindi il primo a morire: 200 token non
        // bastano nemmeno a iniziare a ragionare. Vedi `REASONING_HEADROOM`.
        maxOutputTokens: 200 + REASONING_HEADROOM,
        // Queste tre corsie chiedono JSON e non leggono prosa: il ragionamento qui
        // non è un extra, è un costo puro. Dirlo è la metà che mancava — l'adapter
        // sa spegnerlo da 27/08, ma nessuno glielo chiedeva: il profilo lo dichiara
        // per il turno (`agent/loop.ts`), e queste corsie il profilo non lo leggono.
        // ChatGPT plan models require reasoning. This internal structured task
        // deliberately chooses low; the adapter never rewrites an explicit off.
        ...(this.provider.kind === 'openai-chatgpt'
          ? { reasoning: { mode: 'on' as const, effort: 'low' as const } }
          : { thinking: 'off' as const }),
        temperature: 0,
        stream: false,
        ...(signal === undefined ? {} : { signal }),
        ...(deadlineExpired === undefined ? {} : { deadlineExpired }),
        // Attribution only: the light lane copies it into the spend row. It is
        // absent when recall is not a job's turn, which is most of the time.
        ...(jobId === undefined ? {} : { jobId }),
      });
      text = result.text;
      usage = {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cacheReadTokens: result.usage.cacheReadTokens,
      };
    } catch (error) {
      // A reranker that fails must not take recall down with it: the RRF order
      // is a worse answer, not no answer. Ma peggiore va **detto**: chi legge
      // `strategies` deve poter distinguere «riordinato dal modello» da
      // «l'ordine è quello di prima».
      // A wire status is still evidence of a provider fault if the recall
      // deadline cut a retry short. An abort alone is a budget timeout.
      const fault =
        signal?.aborted && !(error instanceof ProviderError && error.status !== undefined)
          ? null
          : this.classify(error);
      return {
        ...asIs(
          `il modello non ha risposto: ${error instanceof Error ? error.message : String(error)}`,
        ),
        ...(fault === null ? {} : { fault }),
      };
    }

    const order = parseOrder(text, candidates.length);
    if (order.length === 0) return asIs('risposta del modello non leggibile come un ordine', usage);

    const ranked = order.map((i) => candidates[i]!).slice(0, topK);
    // Anything the model dropped still fills the tail: losing a candidate to a
    // parsing hiccup is worse than keeping it in a slightly wrong place.
    const chosen = new Set(order);
    const tail = candidates.filter((_, i) => !chosen.has(i));
    return {
      items: [...ranked, ...tail].slice(0, topK),
      reordered: true,
      ...(usage === undefined ? {} : { usage }),
    };
  }
}

function parseOrder(text: string | null, candidateCount: number): number[] {
  if (!text) return [];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { order?: unknown };
    if (!Array.isArray(parsed.order)) return [];
    const seen = new Set<number>();
    return parsed.order
      .filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
      .filter((n) => n >= 0 && n < candidateCount && !seen.has(n) && (seen.add(n), true));
  } catch {
    return [];
  }
}

/** One route a guarded reranker may use: a health key and the reranker bound to that route. */
export interface RerankRoute {
  readonly key: string;
  readonly reranker: Reranker;
}

/**
 * The reranker behind `auxiliary.rerank`: tries the resolved routes in order,
 * and moves past one that ran out of recall's budget until its pause ends.
 *
 * This is the latency guard (#1061's budget and cooldown, kept per route in
 * `AuxiliaryHealth` instead of per reranker instance). The route that blew the
 * budget is paused; the next search goes to the next route, or — when every
 * route is paused — skips the model and keeps the full-text order, declared in
 * `why`. A probe after the pause finds out when a route is fast again.
 */
export class GuardedReranker implements Reranker {
  private last: RerankRoute | undefined;
  constructor(
    private readonly routes: readonly RerankRoute[],
    private readonly health: AuxiliaryHealth,
    readonly budgetMs?: number,
    /** How long a route stays paused after a fault of that kind (the chain's own times, ADR-0110). */
    private readonly faultPauseMs: (reason: FailoverReason) => number = () => RERANK_COOLDOWN_MS,
    private readonly slowCooldownMs?: number,
  ) {}

  get id(): string {
    return this.last?.reranker.id ?? this.routes[0]?.reranker.id ?? 'llm:nessun-modello';
  }

  async rerank(
    query: string,
    candidates: RecallItem[],
    topK: number,
    jobId?: string,
    signal?: AbortSignal,
    deadlineExpired?: () => boolean,
  ): Promise<RerankOutcome> {
    const route = this.health.pick(this.routes);
    if (route === undefined) {
      return {
        items: candidates.slice(0, topK),
        reordered: false,
        why:
          this.routes.length === 0
            ? 'nessun modello ausiliario configurato per il rerank'
            : 'saltato: ogni modello del rerank ha superato il budget da poco, riprovo allo scadere della pausa',
      };
    }
    if (deadlineExpired?.()) {
      return {
        items: candidates.slice(0, topK),
        reordered: false,
        why: 'budget del rerank esaurito prima della chiamata',
      };
    }
    this.last = route;
    const pauseOnTimeout = () => this.health.markSlow(route.key, this.slowCooldownMs);
    if (signal?.aborted) pauseOnTimeout();
    else signal?.addEventListener('abort', pauseOnTimeout, { once: true });
    try {
      const outcome = await route.reranker.rerank(
        query,
        candidates,
        topK,
        jobId,
        signal,
        deadlineExpired,
      );
      if (outcome.fault !== undefined) {
        this.health.markSlow(route.key, this.faultPauseMs(outcome.fault));
      }
      return outcome;
    } finally {
      // A late response can settle before the timer fires. Refresh the signal
      // before removing the listener so this route still enters cooldown.
      deadlineExpired?.();
      signal?.removeEventListener('abort', pauseOnTimeout);
    }
  }
}
