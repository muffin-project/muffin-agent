import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  audioDestination,
  configuredAudio,
  configuredProvider,
  voiceTarget,
} from '../agent/providers/configured.js';
import { dimenticaModalita } from '../agent/providers/modalita.js';
import { buildRuntime } from '../agent/runtime.js';
import { MODELLO_MAGIC_GGML, MODELLO_MIN_BYTE } from '../core/audio/trascrivi.js';
import { inferenceChain, loadConfig, saveConfig } from '../core/config/config.js';
import { linkId, writeLaneChainState } from '../core/config/provider-chain.js';
import { runInit } from './init.js';
import { voceFor } from './surface.js';

const modelloPlausibileBytes = (): Buffer => {
  const byte = Buffer.alloc(MODELLO_MIN_BYTE);
  byte.writeUInt32LE(MODELLO_MAGIC_GGML, 0);
  return byte;
};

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
      why: expect.stringContaining('destinazione non verificata'),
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

/** Fake ffmpeg/whisper-cli executables: the production wiring runs them for real. */
function fakeBins(root: string): { ffmpegBin: string; whisperBin: string } {
  const ffmpegBin = join(root, 'ffmpeg');
  const whisperBin = join(root, 'whisper-cli');
  writeFileSync(ffmpegBin, '#!/bin/sh\nexit 0\n');
  writeFileSync(
    whisperBin,
    '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "-of" ]; then shift; printf "ciao dal vocale" > "$1.txt"; fi; shift; done\nexit 0\n',
  );
  chmodSync(ffmpegBin, 0o755);
  chmodSync(whisperBin, 0o755);
  return { ffmpegBin, whisperBin };
}

it('local mode transcribes with a mute catalogue and records content-free timings (#1316)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-voice-local-'));
  const home = join(root, '.muffin');
  runInit({
    home,
    apiKey: 'fixture-key',
    provider: 'openai-compat',
    baseUrl: 'https://mute.synthetic.test/v1',
    mainModel: 'm/muto',
    lightModel: 'm/light',
  });
  const bins = fakeBins(root);
  const modello = join(root, 'ggml-base.bin');
  writeFileSync(modello, modelloPlausibileBytes());
  const config = loadConfig(home);
  saveConfig({ ...config, audio: { mode: 'local', whisperModel: modello, ...bins } }, home);
  const audio = join(root, 'vocale.ogg');
  writeFileSync(
    audio,
    readFileSync(new URL('../evals/acceptance/fixtures/voce-c8.oga', import.meta.url)),
  );
  dimenticaModalita();
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('catalogue must not be asked in local mode');
  });
  const runtime = buildRuntime(home, join(root, 'workspace'));
  try {
    const esito = await voceFor(runtime, home)(audio, false, { durationSeconds: 9 });
    expect(esito).toMatchObject({ modo: 'trascritto', testo: 'ciao dal vocale' });
    expect(fetch).not.toHaveBeenCalled();
    const stats = JSON.parse(readFileSync(join(home, 'voice-last.json'), 'utf8')) as {
      outcome: string;
      durationSeconds: number;
      timings: Record<string, number>;
    };
    expect(stats.outcome).toBe('local');
    expect(stats.durationSeconds).toBe(9);
    expect(stats.timings.whisperMs).toBeTypeOf('number');
    expect(JSON.stringify(stats)).not.toContain('ciao dal vocale');
  } finally {
    runtime.close();
    vi.restoreAllMocks();
    dimenticaModalita();
    rmSync(root, { recursive: true, force: true });
  }
});

it('local mode refuses when the destination switches between reads, catalogue untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-voice-local-switch-'));
  const home = join(root, '.muffin');
  runInit({
    home,
    apiKey: 'fixture-key',
    provider: 'openai-compat',
    baseUrl: 'https://mute.synthetic.test/v1',
    mainModel: 'm/prima',
    lightModel: 'm/light',
  });
  const bins = fakeBins(root);
  const modello = join(root, 'ggml-base.bin');
  writeFileSync(modello, modelloPlausibileBytes());
  const config = loadConfig(home);
  saveConfig({ ...config, audio: { mode: 'local', whisperModel: modello, ...bins } }, home);
  const audio = join(root, 'vocale.ogg');
  writeFileSync(
    audio,
    readFileSync(new URL('../evals/acceptance/fixtures/voce-c8.oga', import.meta.url)),
  );
  dimenticaModalita();
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('catalogue must not be asked in local mode');
  });
  const runtime = buildRuntime(home, join(root, 'workspace'));
  try {
    // The destination resolves, then the live re-read finds another model:
    // the transcript would bind to a destination that is no longer live.
    const prepareTurn = runtime.deps.prepareTurn;
    let reads = 0;
    runtime.deps.prepareTurn = () => {
      reads++;
      if (reads === 2) {
        const current = loadConfig(home);
        saveConfig({ ...current, models: { ...current.models, main: 'm/dopo' } }, home);
      }
      prepareTurn?.();
    };
    const esito = await voceFor(runtime, home)(audio);
    expect(esito).toMatchObject({
      modo: 'no',
      why: expect.stringContaining('destinazione non verificata'),
    });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    runtime.close();
    vi.restoreAllMocks();
    dimenticaModalita();
    rmSync(root, { recursive: true, force: true });
  }
});

it('provisioning downloads the model only with recorded consent (#1316)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-voice-provision-'));
  const home = join(root, '.muffin');
  runInit({
    home,
    apiKey: 'fixture-key',
    provider: 'openai-compat',
    baseUrl: 'https://text.synthetic.test/v1',
    mainModel: 'm/testo',
    lightModel: 'm/light',
  });
  const bins = fakeBins(root);
  const audio = join(root, 'vocale.ogg');
  writeFileSync(
    audio,
    readFileSync(new URL('../evals/acceptance/fixtures/voce-c8.oga', import.meta.url)),
  );
  const urls: string[] = [];
  dimenticaModalita();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    urls.push(req.url);
    if (req.url.endsWith('/models'))
      return Response.json({
        data: [{ id: 'm/testo', architecture: { input_modalities: ['text'] } }],
      });
    if (req.url.includes('huggingface.co'))
      return new Response(new Uint8Array(modelloPlausibileBytes()), { status: 200 });
    throw new Error(`unexpected request: ${req.url}`);
  });
  const runtime = buildRuntime(home, join(root, 'workspace'));
  try {
    // No consent: no download, honest refusal.
    let config = loadConfig(home);
    saveConfig({ ...config, audio: { ...bins } }, home);
    runtime.config.audio = { ...bins };
    const senza = await voceFor(runtime, home)(audio);
    expect(senza.modo).toBe('no');
    expect(urls.some((u) => u.includes('huggingface'))).toBe(false);
    expect(existsSync(join(home, 'models', 'ggml-base.bin'))).toBe(false);

    // Recorded consent: model downloads on first need, note transcribed.
    config = loadConfig(home);
    saveConfig({ ...config, audio: { ...bins, provisionModel: true } }, home);
    runtime.config.audio = { ...bins, provisionModel: true };
    mkdirSync(join(home, 'models'), { recursive: true });
    const con = await voceFor(runtime, home)(audio, false, { durationSeconds: 4 });
    expect(con).toMatchObject({ modo: 'trascritto', testo: 'ciao dal vocale' });
    expect(urls.some((u) => u.includes('huggingface'))).toBe(true);
    expect(existsSync(join(home, 'models', 'ggml-base.bin'))).toBe(true);
  } finally {
    runtime.close();
    vi.restoreAllMocks();
    dimenticaModalita();
    rmSync(root, { recursive: true, force: true });
  }
});

it('the catalogue probe carries the configured key (#1316)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-voice-authprobe-'));
  const home = join(root, '.muffin');
  runInit({
    home,
    apiKey: 'fixture-key-segreta',
    provider: 'openai-compat',
    baseUrl: 'https://auth.synthetic.test/v1',
    mainModel: 'm/ascolta',
    lightModel: 'm/light',
  });
  const audio = join(root, 'vocale.ogg');
  writeFileSync(
    audio,
    readFileSync(new URL('../evals/acceptance/fixtures/voce-c8.oga', import.meta.url)),
  );
  dimenticaModalita();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.headers.get('authorization') !== 'Bearer fixture-key-segreta')
      return new Response('unauthorized', { status: 401 });
    return Response.json({
      data: [{ id: 'm/ascolta', architecture: { input_modalities: ['text', 'audio'] } }],
    });
  });
  const runtime = buildRuntime(home, join(root, 'workspace'));
  try {
    const esito = await voceFor(runtime, home)(audio);
    expect(esito.modo).toBe('ascolta');
  } finally {
    runtime.close();
    vi.restoreAllMocks();
    dimenticaModalita();
    rmSync(root, { recursive: true, force: true });
  }
});

it('surface enable records voice-model consent, downloads and smokes; without the flag it only declares (#1316)', async () => {
  const { cmdSurfaceEnable } = await import('./surface.js');
  const { writeAuthoritativeSecret } = await import('../core/config/config.js');
  const root = mkdtempSync(join(tmpdir(), 'muffin-voice-enable-'));
  const home = join(root, '.muffin');
  runInit({
    home,
    apiKey: 'fixture-key',
    provider: 'openai-compat',
    baseUrl: 'https://text.synthetic.test/v1',
    mainModel: 'm/testo',
    lightModel: 'm/light',
  });
  const xdgPrima = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'xdg');
  writeAuthoritativeSecret('telegram_token', '123:fixture', home);
  const bins = fakeBins(root);
  const config = loadConfig(home);
  saveConfig({ ...config, audio: { ...bins } }, home);
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url.includes('/getMe'))
      return Response.json({
        ok: true,
        result: { id: 101, is_bot: true, first_name: 'fixture', username: 'fixture_bot' },
      });
    if (req.url.endsWith('/models'))
      return Response.json({
        data: [{ id: 'm/testo', architecture: { input_modalities: ['text'] } }],
      });
    throw new Error(`unexpected request: ${req.url}`);
  });
  try {
    // Without the flag: declaration only, no consent, no model.
    expect(await cmdSurfaceEnable(home, 'telegram', '202')).toBe(0);
    expect(out.join('')).toContain('note vocali: trascrizione in casa non pronta');
    expect(out.join('')).toContain('--download-voice-model');
    expect(loadConfig(home).audio?.provisionModel).toBeUndefined();
    expect(existsSync(join(home, 'models', 'ggml-base.bin'))).toBe(false);

    // With the flag: consent recorded, model downloaded, smoke run.
    out.length = 0;
    expect(
      await cmdSurfaceEnable(home, 'telegram', '202', undefined, undefined, {
        downloadVoiceModel: true,
        fetch: (async () =>
          new Response(new Uint8Array(modelloPlausibileBytes()), {
            status: 200,
          })) as unknown as typeof globalThis.fetch,
        run: async () => ({ stdout: '' }),
      }),
    ).toBe(0);
    expect(loadConfig(home).audio?.provisionModel).toBe(true);
    expect(existsSync(join(home, 'models', 'ggml-base.bin'))).toBe(true);
    expect(out.join('')).toContain('modello whisper scaricato');
    expect(out.join('')).toContain('trascrizione in casa pronta');
  } finally {
    write.mockRestore();
    vi.restoreAllMocks();
    if (xdgPrima === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdgPrima;
    rmSync(root, { recursive: true, force: true });
  }
});

it('surface enable declares the real voice route: mode, chained, capability, surface', async () => {
  const { cmdSurfaceEnable } = await import('./surface.js');
  const { writeAuthoritativeSecret } = await import('../core/config/config.js');
  const root = mkdtempSync(join(tmpdir(), 'muffin-voice-route-'));
  const home = join(root, '.muffin');
  runInit({
    home,
    apiKey: 'fixture-key',
    provider: 'openai-compat',
    baseUrl: 'https://route.synthetic.test/v1',
    mainModel: 'm/testo',
    lightModel: 'm/light',
  });
  const xdgPrima = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'xdg');
  writeAuthoritativeSecret('telegram_token', '123:fixture', home);
  writeAuthoritativeSecret('discord_token', 'discord-fixture', home);
  const bins = fakeBins(root);
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    if (req.url.includes('/getMe'))
      return Response.json({
        ok: true,
        result: { id: 101, is_bot: true, first_name: 'fixture', username: 'fixture_bot' },
      });
    if (req.url.includes('/users/@me'))
      return Response.json({ id: '303', username: 'fixture_discord' });
    throw new Error(`unexpected request: ${req.url}`);
  });
  let downloads = 0;
  const downloadFetch = (async () => {
    downloads++;
    return new Response(new Uint8Array(modelloPlausibileBytes()), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const enable = async (
    audio: Record<string, unknown>,
    deps: Record<string, unknown>,
    fallbacks?: unknown,
  ): Promise<string> => {
    const config = loadConfig(home);
    saveConfig(
      {
        ...config,
        audio: { ...bins, ...audio },
        ...(fallbacks === undefined ? { fallbacks: undefined } : { fallbacks }),
      } as typeof config,
      home,
    );
    out.length = 0;
    expect(
      await cmdSurfaceEnable(home, 'telegram', '202', undefined, undefined, {
        fetch: downloadFetch,
        run: async () => ({ stdout: '' }),
        ...deps,
      }),
    ).toBe(0);
    return out.join('');
  };
  const chained = {
    main: [
      {
        model: 'm/altro',
        provider: {
          kind: 'openai-compat',
          baseUrl: 'https://altro.synthetic.test/v1',
          auth: 'none',
        },
      },
    ],
  };
  try {
    // Auto + model listens, single destination: direct route, but a file
    // the provider cannot load falls back locally, so consent downloads.
    let detto = await enable({}, { downloadVoiceModel: true, accettaAudio: async () => true });
    expect(detto).toContain('accetta audio, le note vocali vanno al modello');
    expect(detto).toContain('se un file non è inviabile, trascrivo in casa');
    expect(loadConfig(home).audio?.provisionModel).toBe(true);
    expect(downloads).toBe(1);
    expect(existsSync(join(home, 'models', 'ggml-base.bin'))).toBe(true);

    // Direct + model does not listen: refusal declared, no local preparation.
    detto = await enable({ mode: 'direct' }, { accettaAudio: async () => false });
    expect(detto).toContain('audio.mode è "direct" ma');
    expect(detto).toContain('senza invio né trascrizione');
    expect(downloads).toBe(1);

    // Auto + unverified capability: held, not "local not ready".
    detto = await enable({}, { accettaAudio: async () => undefined });
    expect(detto).toContain('capacità audio di m/testo non verificata');
    expect(detto).not.toContain('trascrizione in casa non pronta');
    expect(downloads).toBe(1);

    // Auto + text model + chained destinations: local route suspended.
    detto = await enable({}, { accettaAudio: async () => false }, chained);
    expect(detto).toContain('con più destinazioni la trascrizione in casa è sospesa');
    expect(downloads).toBe(1);

    // Local + chained: suspended without asking the catalogue.
    detto = await enable(
      { mode: 'local' },
      {
        accettaAudio: async () => {
          throw new Error('catalogue must not be asked in local mode');
        },
      },
      chained,
    );
    expect(detto).toContain('audio.mode è "local" ma con più destinazioni');
    expect(downloads).toBe(1);

    // Local, single destination: the local route is real and declared.
    rmSync(join(home, 'models', 'ggml-base.bin'), { force: true });
    detto = await enable(
      { mode: 'local', provisionModel: false },
      {
        accettaAudio: async () => {
          throw new Error('catalogue must not be asked in local mode');
        },
      },
    );
    expect(detto).toContain('trascrizione in casa non pronta');
    expect(detto).toContain('--download-voice-model');
    expect(downloads).toBe(1);

    // Local + consent + plausible-but-corrupt model: smoke fails at whisper,
    // consent replaces the model once and the second smoke passes.
    mkdirSync(join(home, 'models'), { recursive: true });
    writeFileSync(join(home, 'models', 'ggml-base.bin'), modelloPlausibileBytes());
    let whisperRuns = 0;
    detto = await enable(
      { mode: 'local', provisionModel: true },
      {
        run: async (bin: string) => {
          if (bin.endsWith('whisper-cli') && ++whisperRuns === 1)
            throw new Error('failed to load model');
          return { stdout: '' };
        },
      },
    );
    expect(detto).toContain('sostituito con uno nuovo');
    expect(detto).toContain('trascrizione in casa pronta');
    expect(downloads).toBe(2);

    // Discord carries no voice route: declared, nothing prepared.
    out.length = 0;
    expect(
      await cmdSurfaceEnable(home, 'discord', '404404', undefined, undefined, {
        downloadVoiceModel: true,
        fetch: downloadFetch,
      }),
    ).toBe(0);
    expect(out.join('')).toContain('su discord non sono ancora ascoltate');
    expect(downloads).toBe(2);
  } finally {
    write.mockRestore();
    vi.restoreAllMocks();
    if (xdgPrima === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdgPrima;
    rmSync(root, { recursive: true, force: true });
  }
});

it('surface enable voice declaration honours a persisted chain cooldown', async () => {
  const { cmdSurfaceEnable } = await import('./surface.js');
  const { writeAuthoritativeSecret } = await import('../core/config/config.js');
  const root = mkdtempSync(join(tmpdir(), 'muffin-voice-cooldown-'));
  const home = join(root, '.muffin');
  runInit({
    home,
    apiKey: 'sk-fixture',
    provider: 'openai-compat',
    baseUrl: 'https://primary.synthetic.test/v1',
    mainModel: 'm/ascolta',
    lightModel: 'm/light',
  });
  const xdgPrima = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'xdg');
  writeAuthoritativeSecret('telegram_token', '123:fixture', home);
  const config = loadConfig(home);
  const chained = {
    ...config,
    audio: { ...fakeBins(root) },
    fallbacks: {
      main: [
        {
          model: 'm/testo',
          provider: {
            kind: 'openai-compat' as const,
            baseUrl: 'https://secondary.synthetic.test/v1',
            auth: 'none' as const,
          },
        },
      ],
    },
  };
  saveConfig(chained, home);
  // The primary listens but is paused by a previous process: the live
  // destination is the text-only secondary, and the declaration must say so
  // instead of promising the primary's audio route.
  const [primary] = inferenceChain(chained);
  const now = Date.now();
  writeLaneChainState(home, 'main', {
    active: linkId(primary),
    since: now,
    cooldowns: {
      [linkId(primary)]: { reason: 'quota', at: now, until: now + 60_000, declared: true },
    },
  });
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const urls: string[] = [];
  dimenticaModalita();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    urls.push(req.url);
    if (req.url.includes('/getMe'))
      return Response.json({
        ok: true,
        result: { id: 101, is_bot: true, first_name: 'fixture', username: 'fixture_bot' },
      });
    if (req.url === 'https://primary.synthetic.test/v1/models')
      return Response.json({
        data: [{ id: 'm/ascolta', architecture: { input_modalities: ['text', 'audio'] } }],
      });
    if (req.url === 'https://secondary.synthetic.test/v1/models')
      return Response.json({
        data: [{ id: 'm/testo', architecture: { input_modalities: ['text'] } }],
      });
    throw new Error(`unexpected request: ${req.url}`);
  });
  try {
    expect(await cmdSurfaceEnable(home, 'telegram', '202')).toBe(0);
    const detto = out.join('');
    expect(detto).toContain('m/testo non accetta audio');
    expect(detto).toContain('con più destinazioni la trascrizione in casa è sospesa');
    expect(detto).not.toContain('vanno al modello');
    expect(urls).toContain('https://secondary.synthetic.test/v1/models');
    expect(urls).not.toContain('https://primary.synthetic.test/v1/models');
  } finally {
    write.mockRestore();
    vi.restoreAllMocks();
    dimenticaModalita();
    if (xdgPrima === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdgPrima;
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps the destination when the catalogue cannot verify audio capability', async () => {
  // An unknown capability must refuse as unverified, not as a changed
  // destination: `voceFor` compares this destination against the live one.
  const target = {
    model: 'm/ignoto',
    provider: {
      kind: 'openai-compat' as const,
      baseUrl: 'https://ignoto.synthetic.test/v1',
      auth: 'none' as const,
    },
  };
  dimenticaModalita();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [] }));
  try {
    expect(await configuredAudio(target)).toEqual({
      accepted: undefined,
      destination: audioDestination(target),
    });
  } finally {
    vi.restoreAllMocks();
    dimenticaModalita();
  }
});
