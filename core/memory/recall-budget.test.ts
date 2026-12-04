import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { Embedder, EmbeddingBudget } from './embed.js';
import { RECALL_BUDGET_MS, recall } from './recall.js';
import { RERANK_MIN_CANDIDATES, type Reranker, type RerankOutcome } from './rerank.js';
import { MemoryStore } from './store.js';
import { VectorIndex } from './vectors.js';

const HOST = 'host';
const NOW = '2026-08-04T10:00:00Z';

function populated(vectors = false) {
  const db = new DatabaseCtor(':memory:');
  const store = new MemoryStore(db);
  for (let i = 0; i < RERANK_MIN_CANDIDATES + 4; i++) {
    store.addEpisode({
      tenantId: HOST,
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: `commercialista numero ${i}`,
      trustTier: 0,
      createdAt: NOW,
    });
  }
  return { db, store, vectors: vectors ? new VectorIndex(db, hangingEmbedder) : undefined };
}

/** Never answers: what a remote embedder that hangs looks like to the turn. */
const hangingEmbedder: Embedder = {
  id: 'hang:v1',
  dimensions: 4,
  embed: () => new Promise(() => {}),
};

const hangingReranker = (seen: { signal?: AbortSignal }): Reranker => ({
  id: 'lento',
  rerank: (_q, _c, _k, _job, signal) => {
    if (signal !== undefined) seen.signal = signal;
    return new Promise<RerankOutcome>(() => {});
  },
});

describe('recall budget — a slow optional half degrades to full text instead of blocking the turn', () => {
  it('a rerank that never answers is abandoned at the budget, aborted, and named', async () => {
    const { store } = populated();
    const seen: { signal?: AbortSignal } = {};
    const t0 = Date.now();
    const r = await recall({ store, reranker: hangingReranker(seen) }, HOST, 'commercialista', {
      budgetMs: 80,
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.items.length).toBeGreaterThan(0); // the full-text answer is still an answer
    expect(r.strategies).toContain('fts');
    expect(
      r.strategies.some((s) => s.startsWith('rerank(lento) non riuscito: budget di 80ms')),
    ).toBe(true);
    expect(seen.signal?.aborted).toBe(true); // the model call is stopped, not left spending
  });

  it('a semantic half that never answers is dropped at the budget and says so, not "embedder down"', async () => {
    const { store, vectors } = populated(true);
    const t0 = Date.now();
    const r = await recall({ store, vectors }, HOST, 'commercialista', { budgetMs: 80 });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.strategies).toContain('fts');
    expect(r.strategies).toContain('vector-non-disponibile(budget di 80ms superato)');
    expect(r.strategies).not.toContain('vector');
  });

  it.each(['timer', 'clock'] as const)(
    'skips rerank and a late vector when the %s expires first',
    async (first) => {
      const { db, store } = populated();
      let releaseVector!: (value: Float32Array[]) => void;
      const late = new Promise<Float32Array[]>((resolve) => {
        releaseVector = resolve;
      });
      const embed = vi.fn((_texts: string[], _budget?: EmbeddingBudget) => late);
      const vectors = new VectorIndex(db, { ...hangingEmbedder, embed });
      const prepare = vi.spyOn(db, 'prepare');
      let called = false;
      const reranker: Reranker = {
        id: 'lento',
        rerank: async (_q, c, k) => {
          called = true;
          return { items: c.slice(0, k), reordered: true };
        },
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const wallClock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(NOW));
      const monotonicClock = vi.spyOn(performance, 'now').mockReturnValue(0);
      try {
        const result = recall({ store, vectors, reranker }, HOST, 'commercialista', {
          budgetMs: 60,
        });
        if (first === 'timer') {
          await vi.advanceTimersByTimeAsync(60);
        } else {
          // Resolve the HTTP continuation after the deadline, before serving the timer.
          monotonicClock.mockReturnValue(60);
          releaseVector([Float32Array.of(1, 0, 0, 0)]);
        }
        const r = await result;
        expect(called).toBe(false);
        expect(r.strategies).toContain('vector-non-disponibile(budget di 60ms superato)');
        expect(r.strategies).toContain('rerank(lento) non riuscito: budget di 60ms già esaurito');
        expect(embed.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
        if (first === 'timer') releaseVector([Float32Array.of(1, 0, 0, 0)]);
        await late;
        expect(prepare.mock.calls.some(([sql]) => sql.includes('FROM chunks_vec v'))).toBe(false);
      } finally {
        prepare.mockRestore();
        db.close();
        monotonicClock.mockRestore();
        wallClock.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('a fast rerank inside the budget is used as before', async () => {
    const { store } = populated();
    const reranker: Reranker = {
      id: 'veloce',
      rerank: async (_q, c, k) => ({ items: [...c].reverse().slice(0, k), reordered: true }),
    };
    const r = await recall({ store, reranker }, HOST, 'commercialista');
    expect(r.strategies).toContain('rerank(veloce)');
  });

  it('budgetMs: null removes the budget (a person waiting at the terminal)', async () => {
    const { store } = populated();
    const reranker: Reranker = {
      id: 'comodo',
      rerank: async (_q, c, k) => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return { items: c.slice(0, k), reordered: true };
      },
    };
    const r = await recall({ store, reranker }, HOST, 'commercialista', { budgetMs: null });
    expect(r.strategies).toContain('rerank(comodo)');
  });

  it('the default budget is the documented constant', () => {
    expect(RECALL_BUDGET_MS).toBe(3_000);
  });
});

describe("the reranker's owner can set the recall budget (auxiliary.rerank.budgetMs)", () => {
  it('uses the reranker budget when the call sets none', async () => {
    const { store } = populated();
    const seen: { signal?: AbortSignal } = {};
    const reranker = { ...hangingReranker(seen), budgetMs: 60 };
    const t0 = Date.now();
    const r = await recall({ store, reranker }, HOST, 'commercialista');
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.strategies.some((s) => s.includes('budget di 60ms'))).toBe(true);
  });
});
