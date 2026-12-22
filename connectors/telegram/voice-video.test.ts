import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Update } from '@grammyjs/types';
import { expect, it, vi } from 'vitest';
import { resumeTurn } from '../../agent/loop.js';
import { buildRuntime } from '../../agent/runtime.js';
import { runInit } from '../../cli/init.js';
import { telegramVault } from '../../cli/surface.js';
import { loadConfig, paths, saveConfig } from '../../core/config/config.js';
import * as frames from '../../core/media/fotogramma.js';
import { sealOwnerBinding } from '../../core/rot/owner.js';
import { ModelLane } from '../../core/turns/model-lane.js';
import type { TelegramApiLike } from './api.js';
import { TelegramConnector } from './connector.js';
import { TelegramDeliveryStore } from './delivery.js';
import { UpdateInbox } from './updates.js';

it.each(['video', 'video_note', 'animation'])(
  'keeps the queued %s transcript on its verified route across restart',
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'muffin-video-route-'));
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const owner = 4242;
    const marker = 'synthetic-media-voice-1275';
    const original = 'https://first.synthetic.test/v1';
    const other = 'https://other.synthetic.test/v1';
    const model = 'fixture/video';
    const media = 'https://media.synthetic.test/video.mp4';
    const bytes = Buffer.from('0000ftypisom');
    const send = async () => ({ message_id: 7 });
    const api = {
      fileUrl: async () => media,
      sendMessage: send,
      sendRichMessage: send,
    } as unknown as TelegramApiLike;
    vi.spyOn(frames, 'estraiFotogramma').mockResolvedValue({ ok: false, why: 'fixture' });
    const requests: { url: string; body: string; redirect: string }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url === media) return new Response(bytes);
      if (req.method === 'GET') return Response.json({ data: [{ id: model }] });
      requests.push({ url: req.url, body: await req.text(), redirect: req.redirect });
      return Response.json({
        model,
        choices: [{ finish_reason: 'stop', message: { content: 'OK' } }],
        usage: { prompt_tokens: 120, completion_tokens: 5 },
      });
    });
    try {
      runInit({
        home,
        apiKey: 'fixture',
        provider: 'openai-compat',
        baseUrl: original,
        mainModel: model,
      });
      mkdirSync(join(paths(home).vault, 'inbox'), { recursive: true });
      expect(
        sealOwnerBinding(home, { telegram: { userId: owner, chatId: owner } }, { out: () => {} })
          .ok,
      ).toBe(true);
      const queue = async () => {
        const runtime = buildRuntime(home, workspace);
        try {
          const { db, deps } = runtime;
          const destination = deps.voiceTranscriptDestination;
          if (!destination) throw new Error('Missing fixture route');
          const lane = new ModelLane();
          lane.take('jobs');
          const inbox = new UpdateInbox(db);
          const connector = new TelegramConnector({
            loop: deps,
            sessions: deps.sessions,
            lane,
            inbox,
            api,
            delivery: new TelegramDeliveryStore(db),
            config: { token: 'fixture', ownerUserId: owner, ownerChatId: owner },
            onWork: () => {},
            vault: telegramVault(runtime, paths(home).vault),
            voce: async () => ({ modo: 'trascritto', testo: marker, destination }),
          });
          // One matched route as a control, then leave the other turn queued.
          for (const id of [1, 2]) {
            inbox.accept(
              [
                {
                  update_id: id,
                  message: {
                    message_id: id,
                    date: Math.floor(Date.now() / 1000),
                    from: { id: owner, is_bot: false, first_name: 'Fixture' },
                    chat: { id: owner, type: 'private', first_name: 'Fixture' },
                    [kind]: {
                      file_id: `f${id}`,
                      file_unique_id: `u${id}`,
                      duration: 1,
                      width: 1,
                      height: 1,
                      length: 1,
                      file_size: bytes.length,
                    },
                  },
                } as Update,
              ],
              new Date().toISOString(),
            );
            await (connector as unknown as { drain: () => Promise<void> }).drain();
          }
          return deps.turns.due().map((turn) => {
            expect(turn.inputText).toContain(marker);
            return turn.id;
          });
        } finally {
          runtime.close();
        }
      };
      const ids = await queue();
      expect(ids).toHaveLength(2);
      const resume = async (id: string) => {
        const runtime = buildRuntime(home, workspace);
        try {
          return await resumeTurn(runtime.deps, id);
        } finally {
          runtime.close();
        }
      };
      const [first, second] = ids;
      if (!first || !second) throw new Error('Missing queued video');
      expect(await resume(first)).toMatchObject({ stopped: 'answered' });
      const sent = requests.filter((r) => r.body.includes(marker));
      expect.soft(sent).toMatchObject([{ url: `${original}/chat/completions`, redirect: 'error' }]);
      const current = loadConfig(home);
      saveConfig({ ...current, provider: { ...current.provider, baseUrl: other } }, home);
      requests.length = 0;
      expect
        .soft(await resume(second))
        .toMatchObject({ stopped: 'error', reason: 'voice_destination_changed' });
      expect(requests.map((r) => r.url)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
