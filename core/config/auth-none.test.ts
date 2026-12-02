import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectionProvider } from '../../agent/providers/configured.js';
import { runDoctor } from '../../cli/doctor.js';
import { runInit } from '../../cli/init.js';
import { credentialPresent, credentialRemedy } from './chain-describe.js';
import { type Config, ConfigSchema, InferenceProviderSchema, loadConfig } from './config.js';
import { endpointLocality } from './local-endpoint.js';
import { linkId, linkLabel } from './provider-chain.js';

const OLLAMA = 'http://127.0.0.1:11434/v1';

afterEach(() => vi.unstubAllEnvs());

describe("auth: 'none' — the schema", () => {
  it('accepts an openai-compat connection that declares it', () => {
    expect(
      InferenceProviderSchema.safeParse({ kind: 'openai-compat', baseUrl: OLLAMA, auth: 'none' })
        .success,
    ).toBe(true);
  });

  it('never treats a missing key as "none": no apiKeyRef and no declaration is still an error', () => {
    const parsed = InferenceProviderSchema.safeParse({ kind: 'openai-compat', baseUrl: OLLAMA });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain("auth: 'none'");
    // A remote host is no different: the default is still "a key is required".
    expect(
      InferenceProviderSchema.safeParse({
        kind: 'openai-compat',
        baseUrl: 'https://api.example.com/v1',
      }).success,
    ).toBe(false);
  });

  it('refuses both at once, and refuses it for adapters whose identity is the key or the login', () => {
    expect(
      InferenceProviderSchema.safeParse({
        kind: 'openai-compat',
        baseUrl: OLLAMA,
        auth: 'none',
        apiKeyRef: 'secret://x',
      }).success,
    ).toBe(false);
    expect(InferenceProviderSchema.safeParse({ kind: 'anthropic', auth: 'none' }).success).toBe(
      false,
    );
    expect(
      InferenceProviderSchema.safeParse({
        kind: 'openai-chatgpt',
        baseUrl: 'https://api.openai.com/v1',
        auth: 'none',
      }).success,
    ).toBe(false);
  });

  it('is explicit on a remote host too, and says so in the link identity', () => {
    const remote = InferenceProviderSchema.parse({
      kind: 'openai-compat',
      baseUrl: 'https://llm.example.com/v1',
      auth: 'none',
    });
    const keyed = InferenceProviderSchema.parse({
      kind: 'openai-compat',
      baseUrl: 'https://llm.example.com/v1',
      apiKeyRef: 'secret://k',
    });
    expect(linkId({ provider: remote, model: 'm' })).not.toBe(
      linkId({ provider: keyed, model: 'm' }),
    );
    expect(linkLabel({ provider: remote, model: 'm' })).toContain('llm.example.com');
  });
});

describe("auth: 'none' — the wire", () => {
  it('uses the keyless compatibility wire even on the xAI hostname', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}', { status: 400 }));
    const provider = connectionProvider(
      InferenceProviderSchema.parse({
        kind: 'openai-compat',
        baseUrl: 'https://api.x.ai/v1',
        auth: 'none',
      }),
      tmpdir(),
      fetch,
    );

    await expect(
      provider.chat({
        model: 'grok',
        system: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [],
        maxOutputTokens: 16,
        stream: false,
      }),
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://api.x.ai/v1/chat/completions');
    expect(new Headers(options?.headers).has('authorization')).toBe(false);
  });

  async function capture(): Promise<{
    url: string;
    headers: () => Record<string, string | string[] | undefined>[];
    close: () => Promise<void>;
  }> {
    const seen: Record<string, string | string[] | undefined>[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'x',
            model: 'qwen',
            choices: [
              { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}/v1`,
      headers: () => seen,
      close: () => new Promise((r) => server.close(() => r())),
    };
  }

  it('sends no Authorization header and looks up no secret (empty home)', async () => {
    const srv = await capture();
    const home = mkdtempSync(join(tmpdir(), 'muffin-authnone-'));
    try {
      const provider = connectionProvider(
        InferenceProviderSchema.parse({ kind: 'openai-compat', baseUrl: srv.url, auth: 'none' }),
        home,
      );
      const r = await provider.chat({
        model: 'qwen',
        system: [{ type: 'text', text: 's' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [],
        maxOutputTokens: 16,
        stream: false,
      });
      expect(r.text).toBe('ok');
      expect(srv.headers()).toHaveLength(1);
      expect(srv.headers()[0]?.authorization).toBeUndefined();
    } finally {
      await srv.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('still sends the bearer when the connection names a key', async () => {
    const srv = await capture();
    const home = mkdtempSync(join(tmpdir(), 'muffin-authkey-'));
    try {
      const { writeSecret } = await import('./config.js');
      vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
      writeSecret('local_k', 'synthetic-key', home, 'home');
      const provider = connectionProvider(
        InferenceProviderSchema.parse({
          kind: 'openai-compat',
          baseUrl: srv.url,
          apiKeyRef: 'secret://local_k',
        }),
        home,
      );
      await provider.chat({
        model: 'qwen',
        system: [{ type: 'text', text: 's' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [],
        maxOutputTokens: 16,
        stream: false,
      });
      expect(srv.headers()[0]?.authorization).toBe('Bearer synthetic-key');
    } finally {
      await srv.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("auth: 'none' — init, doctor, chain", () => {
  it('runInit writes the declaration and no secret at all', () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-init-none-'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    try {
      const steps = runInit({
        home,
        provider: 'openai-compat',
        baseUrl: OLLAMA,
        auth: 'none',
        mainModel: 'qwen2.5:3b',
        lightModel: 'qwen2.5:3b',
      });
      expect(steps.find((s) => s.name === 'api key')?.done).toBe(true);
      const config = loadConfig(home);
      expect(config.provider).toMatchObject({
        kind: 'openai-compat',
        baseUrl: OLLAMA,
        auth: 'none',
      });
      expect(config.provider.apiKeyRef).toBeUndefined();
      expect(readFileSync(join(home, 'config.json'), 'utf8')).not.toContain('apiKeyRef');
      const secrets = (() => {
        try {
          return readdirSync(join(home, 'secrets'));
        } catch {
          return [];
        }
      })();
      expect(secrets).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('re-running init with a key replaces the declaration (no stale auth: none next to a ref)', () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-init-flip-'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    try {
      runInit({ home, provider: 'openai-compat', baseUrl: OLLAMA, auth: 'none' });
      runInit({
        home,
        provider: 'openai-compat',
        baseUrl: 'https://proxy.example/v1',
        apiKey: 'sk-test-flip',
        force: true,
      });
      const config = loadConfig(home);
      expect(config.provider.auth).toBeUndefined();
      expect(config.provider.apiKeyRef).toMatch(/^secret:\/\//);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('preserves an existing keyless connection on init even with an unrelated stored key', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-init-resume-none-'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    try {
      runInit({ home, provider: 'openai-compat', baseUrl: OLLAMA, auth: 'none' });
      const { writeSecret } = await import('./config.js');
      writeSecret('provider_api_key', 'synthetic-unrelated-key', home, 'home');
      const steps = runInit({ home });
      expect(steps.find((step) => step.name === 'api key')?.done).toBe(true);
      expect(loadConfig(home).provider).toMatchObject({
        kind: 'openai-compat',
        baseUrl: OLLAMA,
        auth: 'none',
      });
      expect(loadConfig(home).provider.apiKeyRef).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('doctor: a local key-less endpoint is ok, a public one is a warning', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-doctor-none-'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    try {
      runInit({ home, provider: 'openai-compat', baseUrl: OLLAMA, auth: 'none' });
      let c = (await runDoctor(home)).checks.find((x) => x.name === 'auth: none');
      expect(c?.level).toBe('ok');
      runInit({
        home,
        provider: 'openai-compat',
        baseUrl: 'https://llm.example.com/v1',
        auth: 'none',
        force: true,
      });
      c = (await runDoctor(home)).checks.find((x) => x.name === 'auth: none');
      expect(c?.level).toBe('warn');
      expect(c?.detail).toContain('llm.example.com');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('a key-less chain link has nothing missing and nothing to remedy', () => {
    const link = {
      provider: InferenceProviderSchema.parse({
        kind: 'openai-compat',
        baseUrl: OLLAMA,
        auth: 'none',
      }),
      model: 'm',
    };
    expect(credentialPresent(link, '/nonexistent')).toBe(true);
    expect(credentialRemedy(link)).toContain('auth: none');
  });

  it('the whole config validates with a key-less fallback link (ADR-0110 chain)', () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-chain-none-'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    try {
      runInit({
        home,
        provider: 'openai-compat',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-or-x',
      });
      const raw = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as Config;
      const withFallback = {
        ...raw,
        fallbacks: {
          main: [
            {
              provider: { kind: 'openai-compat', baseUrl: OLLAMA, auth: 'none' },
              model: 'qwen2.5:3b',
            },
          ],
        },
      };
      expect(ConfigSchema.safeParse(withFallback).success).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('endpointLocality', () => {
  it.each([
    ['http://127.0.0.1:11434/v1', 'loopback'],
    ['http://localhost:1234/v1', 'loopback'],
    ['http://[::1]:8080/v1', 'loopback'],
    ['http://host.docker.internal:11434/v1', 'loopback'],
    ['http://192.168.1.20:8000/v1', 'private'],
    ['http://10.0.0.5:8000/v1', 'private'],
    ['http://gpu-box.local:11434/v1', 'private'],
    ['http://gpu-box:11434/v1', 'private'],
    ['https://api.openai.com/v1', 'remote'],
    ['http://8.8.8.8/v1', 'remote'],
    ['not a url', 'remote'],
  ])('%s → %s', (url, expected) => {
    expect(endpointLocality(url)).toBe(expected);
  });
});
