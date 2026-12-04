import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuxiliaryHealth } from '../../core/config/auxiliary.js';
import {
  type Config,
  ConfigSchema,
  DEFAULT_CONFIG,
  writeSecret,
} from '../../core/config/config.js';
import type { RecallItem } from '../../core/memory/recall.js';
import { buildAuxiliaryReranker } from './auxiliary.js';

const xai = { kind: 'openai-compat', baseUrl: 'https://api.x.ai/v1', apiKeyRef: 'secret://xai' };
const openrouter = {
  kind: 'openai-compat',
  baseUrl: 'https://openrouter.ai/api/v1',
  apiKeyRef: 'secret://openrouter',
};

const homes: string[] = [];
function home(): string {
  const h = mkdtempSync(join(tmpdir(), 'muffin-aux-'));
  homes.push(h);
  return h;
}
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

const config = (over: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({
    ...DEFAULT_CONFIG,
    provider: xai,
    lightProvider: openrouter,
    models: { main: 'grok-4.7', light: 'openrouter/free' },
    ...over,
  });

const items = (n: number): RecallItem[] =>
  Array.from({ length: n }, (_, i) => ({
    kind: 'episode' as const,
    id: i,
    text: `frammento ${i}`,
    trustTier: 0 as const,
    source: 'tu',
    score: 1 / (i + 1),
  }));

/** Inference fixtures that record the requested model on both provider wires. */
function endpoint() {
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (init?.body === undefined)
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    asked.push(JSON.parse(String(init.body)).model);
    const text = '{"order":[2,1,0]}';
    if (new URL(String(url)).pathname === '/v1/responses') {
      const completed = {
        type: 'response.completed',
        sequence_number: 1,
        response: {
          id: 'x',
          object: 'response',
          status: 'completed',
          model: asked.at(-1),
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text, annotations: [] }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      };
      return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return new Response(
      JSON.stringify({
        id: 'x',
        model: asked.at(-1),
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: text },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return { asked, fetch };
}

const deps = (h: string, fetch: typeof globalThis.fetch, notes: string[] = []) => ({
  home: h,
  health: new AuxiliaryHealth(60_000),
  profileFor: () => undefined,
  record: () => {},
  onUnavailable: (line: string) => notes.push(line),
  fetch,
});

describe('buildAuxiliaryReranker', () => {
  it.each([
    { setting: undefined, pause: 300_000 },
    { setting: 200, pause: 200 },
    { setting: 600_000, pause: 600_000 },
  ])('uses a $pause ms budget-overrun cooldown (setting: $setting)', async ({ setting, pause }) => {
    const h = home();
    writeSecret('openrouter', 'k2', h);
    const { asked, fetch } = endpoint();
    let now = 1_000;
    const reranker = buildAuxiliaryReranker(
      config({
        auxiliary: {
          rerank: 'light',
          ...(setting === undefined ? {} : { rerankCooldownMs: setting }),
        },
      }),
      { ...deps(h, fetch), health: new AuxiliaryHealth(300_000, () => now) },
    );
    if (reranker === undefined) throw new Error('light reranker missing');

    await reranker.rerank('q', items(20), 3, undefined, AbortSignal.abort('recall_budget'));
    const callsBeforeProbe = asked.length;
    now += pause - 1;
    const paused = await reranker.rerank('q', items(20), 3);
    expect(paused.why).toContain('saltato');
    expect(asked).toHaveLength(callsBeforeProbe);

    now++;
    expect((await reranker.rerank('q', items(20), 3)).reordered).toBe(true);
    expect(asked).toHaveLength(callsBeforeProbe + 1);
  });

  it.each([1, 86_400_000])('accepts a rerank cooldown boundary (%s ms)', (rerankCooldownMs) => {
    const parsed = ConfigSchema.safeParse({ ...config(), auxiliary: { rerankCooldownMs } });
    expect(parsed.success).toBe(true);
  });

  it.each([0, -1, 1.5, 86_400_001])(
    'rejects an invalid rerank cooldown (%s ms)',
    (rerankCooldownMs) => {
      const parsed = ConfigSchema.safeParse({ ...config(), auxiliary: { rerankCooldownMs } });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(parsed.error.issues[0]?.path).toEqual(['auxiliary', 'rerankCooldownMs']);
    },
  );

  it('auto asks the fast route first: the main model, not the free light one', async () => {
    const h = home();
    writeSecret('xai', 'k1', h);
    writeSecret('openrouter', 'k2', h);
    const { asked, fetch } = endpoint();
    const reranker = buildAuxiliaryReranker(config(), deps(h, fetch));
    const out = await reranker?.rerank('q', items(20), 3);
    expect(asked).toEqual(['grok-4.7']);
    expect(out?.reordered).toBe(true);
    expect(reranker?.id).toBe('llm:grok-4.7');
  });

  it('a pinned light route is the only one asked', async () => {
    const h = home();
    writeSecret('xai', 'k1', h);
    writeSecret('openrouter', 'k2', h);
    const { asked, fetch } = endpoint();
    const reranker = buildAuxiliaryReranker(
      config({ auxiliary: { rerank: 'light' } }),
      deps(h, fetch),
    );
    await reranker?.rerank('q', items(20), 3);
    expect(asked).toEqual(['openrouter/free']);
  });

  it('off builds no reranker, so recall never calls a model', () => {
    const { fetch } = endpoint();
    expect(
      buildAuxiliaryReranker(config({ auxiliary: { rerank: 'off' } }), deps(home(), fetch)),
    ).toBeUndefined();
  });

  it('leaves out a route whose credential is missing, and says so once', async () => {
    const h = home();
    writeSecret('openrouter', 'k2', h); // no xai key
    const { asked, fetch } = endpoint();
    const notes: string[] = [];
    const reranker = buildAuxiliaryReranker(config(), deps(h, fetch, notes));
    await reranker?.rerank('q', items(20), 3);
    expect(asked).toEqual(['openrouter/free']);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('grok-4.7');
  });

  it('with no credential anywhere, keeps the text order instead of throwing', async () => {
    const { asked, fetch } = endpoint();
    const reranker = buildAuxiliaryReranker(config(), deps(home(), fetch));
    const out = await reranker?.rerank('q', items(20), 3);
    expect(asked).toEqual([]);
    expect(out?.reordered).toBe(false);
  });

  it('a refused model name (404) pauses that route instead of costing a round trip per search', async () => {
    const h = home();
    writeSecret('xai', 'k1', h);
    let calls = 0;
    const refuse: typeof globalThis.fetch = async (_url, init) => {
      if (init?.body === undefined)
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      calls += 1;
      return new Response(JSON.stringify({ error: { message: 'model not found' } }), {
        status: 404,
      });
    };
    const reranker = buildAuxiliaryReranker(
      config({ auxiliary: { rerank: 'main' } }),
      deps(h, refuse),
    );
    await reranker?.rerank('q', items(20), 3);
    const first = calls;
    await reranker?.rerank('q', items(20), 3);
    expect(first).toBeGreaterThan(0);
    expect(calls).toBe(first);
  });
});
