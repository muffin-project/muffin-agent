import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runTurn, type TurnInput } from '../agent/loop.js';
import { buildRuntime } from '../agent/runtime.js';
import { loadConfig, saveConfig } from '../core/config/config.js';
import { runInit } from './init.js';

it.each(['transcript', 'excerpt'] as const)(
  'keeps a private voice %s on its original route across history and restart',
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'muffin-voice-history-'));
    const home = join(root, '.muffin');
    const workspace = join(root, 'workspace');
    const main = 'https://first.synthetic.test/v1';
    const other = 'https://second.synthetic.test/v1';
    const embed = 'https://embed.synthetic.test/v1';
    const marker = 'synthetic-voice-evidence-1275';
    const reply = 'synthetic-first-response-1275';
    const model = 'fixture/history';
    runInit({
      home,
      apiKey: 'fixture',
      provider: 'openai-compat',
      baseUrl: main,
      mainModel: model,
      lightModel: 'fixture/light',
    });
    const config = loadConfig(home);
    saveConfig(
      {
        ...config,
        embedder: {
          kind: 'openai-compat',
          model: 'fixture/vector',
          dimensions: 64,
          apiKeyRef: config.provider.apiKeyRef,
          baseUrl: embed,
        },
      },
      home,
    );
    const requests: { url: string; body: string; redirect: Request['redirect'] }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.method === 'GET') return Response.json({ data: [{ id: model }] });
      requests.push({ url: request.url, body: await request.text(), redirect: request.redirect });
      if (request.url === `${embed}/embeddings`) {
        return Response.json({ data: [{ index: 0, embedding: Array(64).fill(0.125) }] });
      }
      return Response.json({
        model,
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content:
                requests.filter((r) => r.url.endsWith('/chat/completions')).length === 1
                  ? reply
                  : 'ok',
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 5 },
      });
    });
    const send = async (voice: boolean) => {
      const runtime = buildRuntime(home, workspace);
      try {
        const { deps } = runtime;
        deps.workMessageOwner = () => ({ userId: 4242, chatId: 4242 });
        const destination = deps.voiceTranscriptDestination;
        if (!destination) throw new Error('Missing single voice route');
        const base: TurnInput = {
          principal: { kind: 'owner', connector: 'telegram', externalId: '4242' },
          tenant: 'host',
          surface: 'telegram',
          session: deps.sessions.open('owner'),
          replyTo: { channel: 'telegram:4242', messageId: 122, chatId: 4242 },
          text: 'Which note?',
          authoredText: 'Which note?',
        };
        const note: TurnInput =
          kind === 'transcript'
            ? { ...base, text: marker, authoredText: '', voiceTranscriptDestination: destination }
            : {
                ...base,
                text: '[nota vocale]',
                authoredText: '',
                audios: [{ type: 'audio', mediaType: 'audio/ogg', data: 'T2dnUw==', destination }],
                privateVoiceEvidence: { scope: 'telegram:4242', tier: 0, text: marker },
              };
        expect(await runTurn(deps, voice ? note : base)).toMatchObject({ stopped: 'answered' });
        return destination;
      } finally {
        runtime.close();
      }
    };
    try {
      const origin = await send(true);
      await send(false);
      const current = loadConfig(home);
      saveConfig({ ...current, provider: { ...current.provider, baseUrl: other } }, home);
      await send(false);
      const chats = requests.filter((r) => r.url.endsWith('/chat/completions'));
      expect(chats.map((r) => r.url)).toEqual([
        `${main}/chat/completions`,
        `${main}/chat/completions`,
        `${other}/chat/completions`,
      ]);
      expect(chats[1]?.body).toContain(marker);
      expect(chats[1]?.body).toContain(reply);
      expect(chats[1]?.body).not.toContain(origin);
      expect.soft(chats[1]?.redirect).toBe('error');
      expect.soft(chats[2]?.body.includes(marker)).toBe(false);
      expect.soft(chats[2]?.body.includes(reply)).toBe(false);
      const vectors = requests.filter((r) => r.url === `${embed}/embeddings`);
      expect(vectors.length).toBeGreaterThan(0);
      expect(vectors.some((r) => r.body.includes(marker))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
