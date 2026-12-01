import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configuredProvider } from '../../agent/providers/configured.js';
import { cmdFallback } from '../../cli/fallback.js';
import { runInit } from '../../cli/init.js';
import { credentialPresent } from './chain-describe.js';
import {
  ConfigSchema,
  FALLBACK_CHAIN_MAX,
  InferenceProviderSchema,
  inferenceChain,
  loadConfig,
  NO_AUTH_REF,
  saveConfig,
} from './config.js';
import { linkId, linkLabel } from './provider-chain.js';

const local = { kind: 'openai-compat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none' };

describe("a connection with auth: 'none' (local inference server)", () => {
  it('parses without a key and carries the non-secret NO_AUTH_REF', () => {
    const parsed = InferenceProviderSchema.parse(local);
    expect(parsed.apiKeyRef).toBe(NO_AUTH_REF);
    expect(parsed.auth).toBe('none');
  });

  it('refuses ambiguity: a key AND auth none, auth none on a native adapter, or no auth at all', () => {
    expect(InferenceProviderSchema.safeParse({ ...local, apiKeyRef: 'secret://k' }).success).toBe(
      false,
    );
    expect(InferenceProviderSchema.safeParse({ ...local, kind: 'anthropic' }).success).toBe(false);
    expect(InferenceProviderSchema.safeParse({ kind: 'openai-compat' }).success).toBe(false);
    // the shape a parsed config carries must reload
    expect(InferenceProviderSchema.safeParse({ ...local, apiKeyRef: NO_AUTH_REF }).success).toBe(
      true,
    );
  });

  it('survives save → load, has a stable link identity, and a label without an account suffix', () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-auth-none-'));
    runInit({ home, provider: 'openai-compat', apiKey: 'unused-synthetic-key' });
    const base = loadConfig(home);
    saveConfig(
      ConfigSchema.parse({
        ...base,
        fallbacks: { light: [{ provider: local, model: 'qwen3:1.7b' }] },
      }),
      home,
    );
    const link = inferenceChain(loadConfig(home), 'light')[1];
    if (link === undefined) throw new Error('fallback link missing');
    expect(link.provider.auth).toBe('none');
    expect(linkId(link)).toBe(`openai-compat|http://127.0.0.1:11434/v1|${NO_AUTH_REF}|qwen3:1.7b`);
    expect(linkLabel(link)).toBe('127.0.0.1:11434 · qwen3:1.7b');
    expect(credentialPresent(link, home)).toBe(true);
  });

  it('builds an adapter with no secret on disk and reaches the endpoint', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-auth-none-'));
    runInit({ home, provider: 'openai-compat', apiKey: 'unused-synthetic-key' });
    const config = ConfigSchema.parse({
      ...loadConfig(home),
      provider: local,
      models: { main: 'qwen3:1.7b', light: 'qwen3:1.7b' },
    });
    const urls: string[] = [];
    const fetch = (async (input: unknown, init?: RequestInit) => {
      urls.push(new Request(input as string | Request, init).url);
      return Response.json({
        id: 'x',
        model: 'qwen3:1.7b',
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }) as typeof globalThis.fetch;
    const provider = configuredProvider(config, home, fetch, 'main');
    await provider.chat({
      model: 'qwen3:1.7b',
      system: [{ type: 'text', text: 's' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      maxOutputTokens: 8,
      stream: false,
    });
    expect(urls).toEqual(['http://127.0.0.1:11434/v1/chat/completions']);
  });
});

describe('FALLBACK_CHAIN_MAX is one number, used by the schema and the CLI', () => {
  it('muffin fallback stops at the schema bound', () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-chain-max-'));
    runInit({ home, provider: 'openai-compat', apiKey: 'unused-synthetic-key' });
    const out: string[] = [];
    const run = (...argv: string[]) => cmdFallback(home, argv, { out: (l) => out.push(l) });
    for (let i = 0; i < FALLBACK_CHAIN_MAX; i++) {
      expect(run('add', 'openrouter', `m/${i}`)).toBe(0);
    }
    expect(run('add', 'openrouter', 'm/over')).toBe(1);
    expect(out.at(-1)).toContain(`${FALLBACK_CHAIN_MAX} ripieghi`);
    expect(loadConfig(home).fallbacks?.main).toHaveLength(FALLBACK_CHAIN_MAX);
  });
});
