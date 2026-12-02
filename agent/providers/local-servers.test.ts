import { describe, expect, it, vi } from 'vitest';
import { detectLocalServers, isEmbeddingModelId, LOCAL_SERVERS } from './local-servers.js';

const serve = (live: Record<string, string[]>) =>
  (async (input: unknown, init?: RequestInit) => {
    const url = new Request(input as string | Request, init).url;
    const base = url.replace(/\/models$/, '');
    const models = live[base];
    if (models === undefined)
      throw Object.assign(new Error('refused'), { cause: { code: 'ECONNREFUSED' } });
    return Response.json({ data: models.map((id) => ({ id })) });
  }) as typeof globalThis.fetch;

describe('detectLocalServers', () => {
  it('finds only the servers that answer, with their models, in catalog order', async () => {
    const ollama = LOCAL_SERVERS[0]?.baseUrl as string;
    const vllm = LOCAL_SERVERS[3]?.baseUrl as string;
    const found = await detectLocalServers({
      fetch: serve({ [ollama]: ['qwen3:1.7b', 'nomic-embed-text:latest'], [vllm]: ['m'] }),
    });
    expect(found.map((s) => [s.id, s.models])).toEqual([
      ['ollama', ['qwen3:1.7b']],
      ['vllm', ['m']],
    ]);
  });

  it('reads silence as "nothing to propose", never as an error', async () => {
    expect(await detectLocalServers({ fetch: serve({}) })).toEqual([]);
  });

  it('treats a malformed explicit endpoint as absent without probing other servers', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(await detectLocalServers({ only: ['not a URL'], fetch })).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('an owner-supplied URL replaces the defaults: nothing else is probed', async () => {
    const ollama = LOCAL_SERVERS[0]?.baseUrl as string;
    const found = await detectLocalServers({
      only: ['http://127.0.0.1:9999/v1'],
      fetch: serve({ 'http://127.0.0.1:9999/v1': ['x'], [ollama]: ['running-but-not-asked'] }),
    });
    expect(found.map((s) => [s.id, s.baseUrl])).toEqual([['custom', 'http://127.0.0.1:9999/v1']]);
  });

  it('does not offer embedding-only models as chat models', () => {
    for (const id of [
      'nomic-embed-text',
      'bge-m3',
      'text-embedding-3-small',
      'qwen3-embedding:0.6b',
    ])
      expect(isEmbeddingModelId(id)).toBe(true);
    for (const id of ['qwen3:1.7b', 'gemma3:1b', 'llama3.2:1b'])
      expect(isEmbeddingModelId(id)).toBe(false);
  });
});
