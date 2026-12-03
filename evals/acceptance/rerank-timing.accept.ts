import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { RERANK_MIN_CANDIDATES } from '../../core/memory/rerank.js';
import { MemoryStore } from '../../core/memory/store.js';
import { install } from './harness.js';
import { extraction, type RecordedRequest } from './provider.js';

const MODEL = 'fixture-light';
const isRerank = (wire: RecordedRequest) => wire.system.includes('Ordini frammenti');
const toolResult = (wire: RecordedRequest | undefined) =>
  JSON.stringify(wire?.messages.filter((message) => message.role === 'tool').at(-1)?.content);

it.each([
  {
    label: 'low budget and default cooldown',
    budgetMs: 250,
    cooldownMs: undefined,
    timedOut: true,
    secondRerank: false,
  },
  {
    label: 'high budget with the same provider response',
    budgetMs: 2_400,
    cooldownMs: undefined,
    timedOut: false,
    secondRerank: true,
  },
  {
    label: 'low budget and short cooldown',
    budgetMs: 250,
    cooldownMs: 200,
    timedOut: true,
    secondRerank: true,
  },
  {
    label: 'a rerank response processed after the deadline, before the timeout callback',
    budgetMs: 750,
    cooldownMs: 4_000,
    timedOut: true,
    secondRerank: false,
    delayProcessing: true,
  },
])(
  'memory_search distinguishes $label',
  async ({ budgetMs, cooldownMs, timedOut, secondRerank, delayProcessing }) => {
    let reranks = 0;
    const inst = await install({
      ...(delayProcessing && {
        env: {
          NODE_OPTIONS: `--import=${new URL('./fixtures/recall-response-stall.mjs', import.meta.url).href}`,
        },
      }),
      main: [
        { tool: { name: 'memory_search', args: { query: 'mineral' } } },
        { tool: { name: 'memory_search', args: { query: 'mineral' } }, delayMs: 900 },
        { text: 'I found the records.' },
      ],
      light: (wire) => {
        if (!isRerank(wire)) return extraction([]);
        const first = reranks++ === 0;
        if (delayProcessing && first) {
          return { text: '{"order":[0,1],"fixture":"stall-cli-rerank"}' };
        }
        return { text: '{"order":[0,1]}', delayMs: first ? 650 : 0 };
      },
    });
    try {
      const configPath = join(inst.home, 'config.json');
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      writeFileSync(
        configPath,
        JSON.stringify({
          ...config,
          embedder: { kind: 'ollama', enabled: false },
          auxiliary: {
            rerank: { model: MODEL, budgetMs },
            ...(cooldownMs === undefined ? {} : { rerankCooldownMs: cooldownMs }),
          },
        }),
      );

      const db = new Database(join(inst.home, 'muffin.db'));
      try {
        const store = new MemoryStore(db);
        for (let i = 0; i < RERANK_MIN_CANDIDATES + 2; i++) {
          store.addEpisode({
            tenantId: 'host',
            connector: 'cli',
            threadKey: 'fixture',
            role: 'user',
            kind: 'message',
            content: `The mineral record has serial number ${i}.`,
            trustTier: 0,
            createdAt: '2026-08-04T10:00:00Z',
          });
        }
      } finally {
        db.close();
      }

      const turn = await inst.muffin([
        'run',
        '--session',
        'rerank-timing',
        '--timeout',
        '20',
        'Find the records.',
      ]);
      expect(turn.code, turn.err).toBe(0);
      const [, afterFirst, afterSecond] = inst.provider.main();
      const first = toolResult(afterFirst);
      const second = toolResult(afterSecond);
      expect(first).toContain('The mineral record');
      expect(second).toContain('The mineral record');
      expect(first).toContain('fts');
      const reordered = `rerank(llm:${MODEL})):`;
      expect(first).toContain(timedOut ? `budget di ${budgetMs}ms superato` : reordered);
      expect(second).toContain(
        secondRerank ? reordered : 'saltato: tutti i modelli del rerank sono in pausa',
      );
      expect(inst.provider.requests.filter(isRerank)).toHaveLength(secondRerank ? 2 : 1);
    } finally {
      await inst.cleanup();
    }
  },
);
