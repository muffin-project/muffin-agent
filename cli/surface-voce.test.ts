import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { configuredAudio, configuredProvider, voiceTarget } from '../agent/providers/configured.js';
import { dimenticaModalita } from '../agent/providers/modalita.js';
import { buildRuntime } from '../agent/runtime.js';
import { loadConfig, saveConfig } from '../core/config/config.js';
import { runInit } from './init.js';
import { voceFor } from './surface.js';

it('production voice routing sends real bytes to a model that listens, without touching whisper', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-voce-wiring-'));
  const home = join(root, '.muffin');
  const workspace = join(root, 'workspace');
  const mainUrl = 'https://main.synthetic.test/v1';
  runInit({
    home,
    apiKey: 'main-canary',
    provider: 'openai-compat',
    baseUrl: mainUrl,
    mainModel: 'm/ascolta',
    lightModel: 'm/ascolta-light',
  });
  const audio = join(root, 'vocale.ogg');
  const bytes = readFileSync(new URL('../evals/acceptance/fixtures/voce-c8.oga', import.meta.url));
  writeFileSync(audio, bytes);
  const requests: Request[] = [];
  dimenticaModalita();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    requests.push(req);
    if (req.url.endsWith('/models'))
      return Response.json({
        data: [{ id: 'm/ascolta', architecture: { input_modalities: ['text', 'audio'] } }],
      });
    if (req.url === `${mainUrl}/chat/completions`) {
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'fixture reply' } }],
      });
    }
    throw new Error(`unexpected request in voice wiring test: ${req.url}`);
  });
  const runtime = buildRuntime(home, workspace);
  try {
    const esito = await voceFor(runtime, home)(audio);
    expect(esito.modo).toBe('ascolta');
    if (esito.modo !== 'ascolta') return;
    expect(esito.blocco).toEqual(
      expect.objectContaining({ type: 'audio', mediaType: 'audio/ogg' }),
    );
    // La misura è passata dal provider reale: una sola domanda ai modelli,
    // nessuna trascrizione, nessun byte oltre l'intestazione annusata.
    expect(esito.blocco.data).toBe(bytes.toString('base64'));
    expect(requests.map((req) => [req.url, req.method, req.body, req.redirect])).toEqual([
      [`${mainUrl}/models`, 'GET', null, 'error'],
    ]);
    const call = {
      model: 'm/ascolta',
      system: [],
      messages: [{ role: 'user' as const, content: [esito.blocco] }],
      tools: [],
      maxOutputTokens: 10,
      stream: false,
    };
    const adapter = configuredProvider(runtime.config, home, globalThis.fetch);
    await adapter.chat(call);
    expect(requests).toHaveLength(2);
    const wire = requests.at(1);
    if (!wire) throw new Error('missing voice request');
    expect([wire.url, wire.method, wire.redirect]).toEqual([
      `${mainUrl}/chat/completions`,
      'POST',
      'error',
    ]);
    expect(await wire.json()).toMatchObject({
      messages: expect.arrayContaining([
        {
          role: 'user',
          content: [
            { type: 'input_audio', input_audio: { data: bytes.toString('base64'), format: 'ogg' } },
          ],
        },
      ]),
    });
    const changed = {
      ...runtime.config,
      provider: { ...runtime.config.provider, baseUrl: 'https://other.synthetic.test/v1' },
    };
    const redirected = configuredProvider(changed, home, globalThis.fetch);
    await expect(redirected.chat(call)).rejects.toThrow('voice destination changed');
    expect(requests).toHaveLength(2);

    const chained = {
      ...runtime.config,
      fallbacks: { main: [{ model: 'm/other', provider: changed.provider }] },
    };
    expect(await configuredAudio(voiceTarget(chained))).toEqual({ accepted: undefined });
    expect(requests).toHaveLength(2);

    writeFileSync(audio, 'OggS\x00\x00');
    expect(await voceFor(runtime, home)(audio)).toMatchObject({
      modo: 'no',
      why: expect.stringMatching(/codec.*modello whisper configurato non c'è/),
    });
    // No dry-run upload, download of a Whisper model, or request to the other destination.
    expect(requests).toHaveLength(2);
  } finally {
    runtime.close();
    vi.restoreAllMocks();
    dimenticaModalita();
    rmSync(root, { recursive: true, force: true });
  }
});

it('discards an obsolete declaration when the main model changes during the probe', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-voice-probe-'));
  const home = join(root, '.muffin');
  const main = 'fixture-before';
  runInit({
    home,
    apiKey: 'synthetic',
    provider: 'openai-compat',
    baseUrl: 'https://switch.synthetic.test/v1',
    mainModel: main,
    lightModel: 'fixture-light',
  });
  const runtime = buildRuntime(home, join(root, 'workspace'));
  dimenticaModalita();
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const config = loadConfig(home);
    saveConfig({ ...config, models: { ...config.models, main: 'fixture-after' } }, home);
    return Response.json({ data: [{ id: main, architecture: { input_modalities: ['text'] } }] });
  });
  try {
    const result = await voceFor(runtime, home)(join(root, 'not-read.ogg'));
    expect(result).toMatchObject({
      modo: 'no',
      why: expect.stringContaining('capacità audio non verificata'),
    });
    expect(runtime.deps.model).toBe('fixture-after');
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    runtime.close();
    vi.restoreAllMocks();
    dimenticaModalita();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'does not replay bound voice on failover or a later retry (stream %s)',
  async (stream) => {
    const root = mkdtempSync(join(tmpdir(), 'muffin-voice-failover-'));
    const home = join(root, '.muffin');
    const mainUrl = 'https://primary.synthetic.test/v1';
    const nextUrl = 'https://secondary.synthetic.test/v1';
    const model = 'fixture-shared-slug';
    runInit({
      home,
      apiKey: 'synthetic',
      provider: 'openai-compat',
      baseUrl: mainUrl,
      mainModel: model,
      lightModel: 'fixture-light',
    });
    const config = loadConfig(home);
    saveConfig(
      {
        ...config,
        fallbacks: {
          main: [{ model, provider: { kind: 'openai-compat', baseUrl: nextUrl, auth: 'none' } }],
        },
      },
      home,
    );
    const audio = join(root, 'voice.ogg');
    writeFileSync(
      audio,
      readFileSync(new URL('../evals/acceptance/fixtures/voce-c8.oga', import.meta.url)),
    );
    const requests: Request[] = [];
    dimenticaModalita();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      if (request.method === 'GET')
        return Response.json({
          data: [{ id: model, architecture: { input_modalities: ['text', 'audio'] } }],
        });
      return Response.json({ error: { message: 'fixture unavailable' } }, { status: 503 });
    });
    const runtime = buildRuntime(home, join(root, 'workspace'));
    try {
      const result = await voceFor(runtime, home)(audio);
      expect(result.modo).toBe('ascolta');
      if (result.modo !== 'ascolta') return;
      const chain = runtime.deps.provider;
      const send = async () => {
        const call = {
          model,
          system: [],
          messages: [{ role: 'user' as const, content: [result.blocco] }],
          maxOutputTokens: 10,
          stream,
        };
        if (!stream) return chain.chat(call);
        if (!chain.chatStream) throw new Error('Missing chain stream');
        return chain.chatStream(call)[Symbol.asyncIterator]().next();
      };
      await expect(send()).rejects.toMatchObject({ status: 503 });
      expect(voiceTarget(runtime.config, chain)?.provider.baseUrl).toBe(nextUrl);
      await expect(send()).rejects.toThrow('voice destination changed');
      expect(requests.map((r) => r.url)).toEqual([
        `${mainUrl}/models`,
        `${mainUrl}/chat/completions`,
      ]);
      expect(await requests[1]?.text()).toContain('input_audio');
    } finally {
      runtime.close();
      vi.restoreAllMocks();
      dimenticaModalita();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
