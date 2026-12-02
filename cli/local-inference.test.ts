import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigSchema, inferenceChain, loadConfig, saveConfig } from '../core/config/config.js';
import { runDoctor } from './doctor.js';
import { cmdFallback } from './fallback.js';
import { runInit } from './init.js';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function fakeLocal(models: string[]): Promise<string> {
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
    } else res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'muffin-local-'));
  runInit({ home: dir, provider: 'openai-compat', apiKey: 'unused-synthetic-key' });
  return dir;
}

describe('runInit with auth none (a local runtime)', () => {
  it('writes auth none, no secret file, and a re-run keeps it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-local-init-'));
    const steps = runInit({
      home: dir,
      provider: 'openai-compat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      auth: 'none',
      mainModel: 'qwen3:1.7b',
      lightModel: 'qwen3:1.7b',
    });
    expect(steps.every((s) => s.done)).toBe(true);
    const config = loadConfig(dir);
    expect(config.provider.auth).toBe('none');
    expect(config.provider.apiKeyRef).toBeUndefined();
    runInit({ home: dir });
    expect(loadConfig(dir).provider.auth).toBe('none');
  });

  it('a key given later replaces auth none instead of conflicting with it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-local-init-'));
    runInit({
      home: dir,
      provider: 'openai-compat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      auth: 'none',
    });
    runInit({ home: dir, apiKey: 'synthetic-key-123456' });
    const provider = loadConfig(dir).provider;
    expect(provider.auth).toBeUndefined();
    expect(provider.apiKeyRef).toMatch(/^secret:\/\//);
  });
});

describe('muffin fallback add local', () => {
  it('adds a keyless local link to a lane, default Ollama endpoint or --url', () => {
    const dir = home();
    const out: string[] = [];
    const run = (...a: string[]) => cmdFallback(dir, a, { out: (l) => out.push(l) });
    expect(run('add', 'local', 'qwen3:1.7b', '--light')).toBe(0);
    expect(run('add', 'local', 'gemma3:1b', '--light', '--url', 'http://127.0.0.1:8080/v1/')).toBe(
      0,
    );
    const chain = inferenceChain(loadConfig(dir), 'light');
    expect(chain.slice(1).map((l) => [l.provider.baseUrl, l.model, l.provider.auth])).toEqual([
      ['http://127.0.0.1:11434/v1', 'qwen3:1.7b', 'none'],
      ['http://127.0.0.1:8080/v1', 'gemma3:1b', 'none'],
    ]);
    expect(out.join('\n')).not.toContain('manca la credenziale');
    expect(out.join('\n')).not.toContain('strumenti');
    expect(run('add', 'local', 'big:70b')).toBe(0);
    expect(out.join('\n')).toContain('strumenti');
    expect(out.join('\n')).not.toContain('né nella tua rete');
    expect(run('add', 'local', 'y', '--url', 'http://192.168.1.20:8080/v1')).toBe(0);
    expect(out.join('\n')).not.toContain('né nella tua rete');
    expect(run('add', 'local', 'z', '--url', 'https://api.example.com/v1')).toBe(0);
    expect(out.join('\n')).toContain('né nella tua rete');
    expect(run('add', 'local', 'x', '--url', 'not a url')).toBe(2);
    expect(run('add', 'local', 'x', '--url', 'file:///tmp/fixture')).toBe(2);
    expect(run('add', 'local', 'x', '--url', 'http://user:fixture@127.0.0.1:8080/v1')).toBe(2);
    expect(run('add', 'local', 'x', '--account', 'test')).toBe(2);
    expect(out.join('\n')).not.toContain('user:fixture');
    expect(run('add', 'openrouter', 'x/y', '--url', 'http://a')).toBe(2);
  });
});

describe('doctor on a local connection', () => {
  it('does not contact an explicitly configured remote keyless endpoint without --online', async () => {
    const dir = home();
    const baseUrl = 'https://remote.example/v1';
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ data: [] }));
    try {
      expect(cmdFallback(dir, ['add', 'local', 'x', '--url', baseUrl], { out: () => {} })).toBe(0);
      await runDoctor(dir);
      expect(fetch.mock.calls.some(([input]) => String(input).startsWith(baseUrl))).toBe(false);
    } finally {
      fetch.mockRestore();
    }
  });

  it('says up + model present, model absent, and unreachable — from the server itself', async () => {
    const dir = home();
    const up = await fakeLocal(['qwen3:1.7b']);
    const local = (baseUrl: string, model: string) => ({
      provider: { kind: 'openai-compat' as const, baseUrl, auth: 'none' as const },
      model,
    });
    const refused = 'http://127.0.0.1:1/v1';
    saveConfig(
      ConfigSchema.parse({
        ...loadConfig(dir),
        fallbacks: {
          light: [local(up, 'qwen3:1.7b'), local(up, 'missing:1b'), local(refused, 'x')],
        },
      }),
      dir,
    );
    const checks = (await runDoctor(dir)).checks.filter((c) => c.name === 'server locale (light)');
    expect(checks.map((c) => c.level)).toEqual(['ok', 'warn', 'warn']);
    expect(checks[0]?.detail).toContain('qwen3:1.7b presente');
    expect(checks[1]?.detail).toContain('non elenca `missing:1b`');
    expect(checks[2]?.detail).toContain('non risponde');
  });
});
