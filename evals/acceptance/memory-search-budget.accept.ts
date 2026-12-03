import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { makeEmbedder } from '../../core/memory/embed.js';
import { RERANK_MIN_CANDIDATES } from '../../core/memory/rerank.js';
import { MemoryStore } from '../../core/memory/store.js';
import { VectorIndex } from '../../core/memory/vectors.js';
import { install } from './harness.js';

it.each(['ollama', 'openai-compat'] as const)(
  'memory_search cancels stalled %s I/O and discards a response processed beyond the deadline',
  async (kind) => {
    const slowQuery = 'quartz';
    const fastQuery = 'paraphrase';
    const stalledQuery = 'quartz note';
    const semanticText = 'The cedar cabinet contains a sealed envelope.';
    let observeClose!: (early: boolean) => void;
    const aborted = new Promise<boolean>((resolve) => {
      observeClose = resolve;
    });
    let slowResponse: ServerResponse | undefined;
    let abortedWhileTurnWasRunning: boolean | undefined;
    let fallbackRequests = 0;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        prompt?: string;
        input?: string[];
      };
      const query = body.prompt ?? body.input?.[0];
      const ollama = req.url?.endsWith('/api/embeddings');
      const vector = [1, 0, 0, 0];
      const reply = JSON.stringify(
        ollama ? { embedding: vector } : { data: [{ embedding: vector }] },
      );
      if (req.url?.startsWith('/fallback/')) fallbackRequests++;
      if (query === slowQuery) {
        slowResponse = res;
        res.once('close', () => observeClose(!res.writableFinished));
        res.setHeader('content-type', 'application/json');
        // Cover a fetch waiting for headers and a fetch reading the body.
        if (kind === 'openai-compat') res.flushHeaders();
        return;
      }
      if (query === fastQuery) {
        abortedWhileTurnWasRunning = await Promise.race([aborted, delay(750, false)]);
        // Keep the unfixed CLI from waiting for its 30s transport timeout.
        if (!abortedWhileTurnWasRunning) slowResponse?.end(reply);
      }
      if (query === stalledQuery) res.setHeader('x-fixture-stall', 'yes');
      res.setHeader('content-type', 'application/json');
      res.end(reply);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let inst: Awaited<ReturnType<typeof install>> | undefined;
    try {
      inst = await install({
        env: {
          NODE_OPTIONS: `--import=${new URL('./fixtures/recall-response-stall.mjs', import.meta.url).href}`,
        },
        main: [
          { tool: { name: 'memory_search', args: { query: slowQuery } } },
          { tool: { name: 'memory_search', args: { query: fastQuery } } },
          { tool: { name: 'memory_search', args: { query: stalledQuery } } },
          { text: 'I found the notes.' },
        ],
      });
      const secret = await inst.muffin(['secret', 'set', 'fixture_embedder'], 'fixture-only');
      expect(secret.code, secret.err).toBe(0);
      const embedder = {
        kind,
        model: 'fixture-embedder',
        dimensions: 4,
        baseUrl: `${endpoint}/primary`,
        apiKeyRef: 'secret://fixture_embedder',
        fallback: {
          kind: kind === 'ollama' ? ('openai-compat' as const) : ('ollama' as const),
          model: 'fixture-fallback',
          dimensions: 4,
          baseUrl: `${endpoint}/fallback`,
          apiKeyRef: 'secret://fixture_embedder',
        },
      };
      const configPath = join(inst.home, 'config.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      writeFileSync(
        configPath,
        JSON.stringify({
          ...config,
          embedder,
          auxiliary: { rerank: { model: 'fixture-light', budgetMs: 1_000 } },
        }),
      );

      const db = new Database(join(inst.home, 'muffin.db'));
      try {
        const store = new MemoryStore(db);
        const add = (content: string) =>
          store.addEpisode({
            tenantId: 'host',
            connector: 'cli',
            threadKey: 'fixture',
            role: 'user',
            kind: 'message',
            content,
            trustTier: 0,
            createdAt: '2026-08-04T10:00:00Z',
          });
        for (let i = 0; i < RERANK_MIN_CANDIDATES + 2; i++) add(`The quartz note is number ${i}.`);
        const sourceId = add(semanticText);
        const index = new VectorIndex(
          db,
          makeEmbedder(embedder, () => 'fixture-only'),
        );
        expect(
          await index.index(
            'host',
            [{ kind: 'episode', sourceId, text: semanticText }],
            '2026-08-04T10:00:00Z',
          ),
        ).toBe(1);
      } finally {
        db.close();
      }

      const turn = await inst.muffin([
        'run',
        '--session',
        'recall-budget',
        '--timeout',
        '20',
        'Find the notes.',
      ]);
      expect(turn.code, turn.err).toBe(0);
      const [, afterSlow, afterFast, afterStalled] = inst.provider.main();
      expect(afterSlow?.transcript).toContain('vector-non-disponibile(budget di 1000ms superato)');
      expect(afterSlow?.transcript).toContain('The quartz note');
      expect(afterSlow?.transcript).toContain('budget di 1000ms già esaurito');
      expect(
        inst.provider.requests.some(
          ({ transcript }) =>
            transcript.includes('Ordini frammenti') && transcript.includes(slowQuery),
        ),
      ).toBe(false);
      expect(afterFast?.transcript).toContain('ricordi (vector)');
      expect(afterFast?.transcript).toContain(semanticText);
      const stalledResult = afterStalled?.messages
        .filter(({ role }) => role === 'tool')
        .at(-1)?.content;
      expect(stalledResult, 'the monotonic deadline elapsed before the timer could run').toContain(
        'vector-non-disponibile(budget di 1000ms superato)',
      );
      expect(stalledResult).toContain('The quartz note');
      expect(stalledResult).toContain('budget di 1000ms già esaurito');
      expect(stalledResult).not.toContain(semanticText);
      expect(inst.provider.requests.some(({ system }) => system.includes('Ordini frammenti'))).toBe(
        false,
      );
      expect(fallbackRequests).toBe(0);
      expect(
        abortedWhileTurnWasRunning,
        'the slow HTTP response closed before the next tool reply',
      ).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await inst?.cleanup();
    }
  },
);
