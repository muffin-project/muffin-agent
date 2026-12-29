import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Update } from '@grammyjs/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoopDeps } from '../../agent/loop.js';
import type { ChatResult, Provider } from '../../agent/providers/types.js';
import { buildRuntime } from '../../agent/runtime.js';
import { runInit } from '../../cli/init.js';
import { telegramVault } from '../../cli/surface.js';
import type { Sintesi } from '../../core/audio/sintetizza.js';
import type { VoiceOut } from '../../core/audio/voce-uscita.js';
import { paths } from '../../core/config/config.js';
import { ModelLane } from '../../core/turns/model-lane.js';
import type { TelegramApi } from './api.js';
import { TelegramConnector } from './connector.js';
import { TelegramDeliveryStore } from './delivery.js';
import { UpdateInbox } from './updates.js';

/**
 * La voce in uscita (#1319) sul percorso vero: vocale in DM owner →
 * risposta testo consegnata **e** bolla vocale accanto; gruppo o stanza
 * non owner → solo testo. Montaggio di produzione come
 * `voice-arrival.test.ts`; finti solo modello, rete e sintesi Piper.
 *
 * Il caso che conta di più è il primo: il vocale trascritto in locale
 * non porta blocchi audio, e prima di questa slice la modality della
 * room restava `text` — lo specchio non sarebbe mai scattato sulla
 * rotta comune. Se il threading del fatto «ha parlato» si rompe, questo
 * test diventa rosso.
 */

const OWNER = 4242;
const BOT = 999;
const GROUP = -100123;
const USAGE = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const RECEIVED_AT = '2026-12-29T12:00:00.000Z';
const OGG = Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(512)]);

const voiceDm = (id: number, from = OWNER): Update =>
  ({
    update_id: id,
    message: {
      message_id: id,
      date: 0,
      chat: { id: from, type: 'private' },
      from: { id: from, is_bot: false, first_name: 'o' },
      voice: {
        file_id: `v${id}`,
        file_unique_id: `u${id}`,
        duration: 4,
        mime_type: 'audio/ogg',
        file_size: OGG.length,
      },
    },
  }) as unknown as Update;

const textDm = (id: number, text: string): Update =>
  ({
    update_id: id,
    message: {
      message_id: id,
      date: 0,
      chat: { id: OWNER, type: 'private' },
      from: { id: OWNER, is_bot: false, first_name: 'o' },
      text,
    },
  }) as unknown as Update;

const voiceGroup = (id: number): Update =>
  ({
    update_id: id,
    message: {
      message_id: id,
      date: 0,
      chat: { id: GROUP, type: 'supergroup' },
      from: { id: OWNER, is_bot: false, first_name: 'o' },
      reply_to_message: {
        message_id: id - 1,
        date: 0,
        chat: { id: GROUP, type: 'supergroup' },
        from: { id: BOT, is_bot: true, first_name: 'muffin' },
        text: 'dimmi',
      },
      voice: {
        file_id: `v${id}`,
        file_unique_id: `u${id}`,
        duration: 4,
        mime_type: 'audio/ogg',
        file_size: OGG.length,
      },
    },
  }) as unknown as Update;

type HarnessOpts = {
  answer?: string;
  configurata?: boolean;
  sintesi?: Sintesi;
};

function harness(opts: HarnessOpts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-voce-out-'));
  const workspace = mkdtempSync(join(tmpdir(), 'muffin-voce-out-ws-'));
  runInit({ home, apiKey: '<redacted>' });
  const runtime = buildRuntime(home, workspace);
  const vaultRoot = paths(home).vault;
  mkdirSync(join(vaultRoot, 'inbox'), { recursive: true });

  vi.stubGlobal('fetch', async (input: unknown) => {
    if (String(input).includes('api.telegram.example')) return new Response(new Uint8Array(OGG));
    throw new TypeError('fetch failed');
  });

  const provider: Provider = {
    kind: 'openai-compat',
    chat: async (): Promise<ChatResult> => ({
      text: opts.answer ?? 'Domani sole, venti gradi.',
      toolCalls: [],
      stopReason: 'end',
      usage: USAGE,
      model: 'test-model',
    }),
  };

  const uploads: { method: string; form: FormData }[] = [];
  const sentTexts: string[] = [];
  const actions: string[] = [];
  let nextMessageId = 100;
  const api = {
    fileUrl: async () => 'https://api.telegram.example/file/bot-token/voice/x.oga',
    sendMessage: async (_chatId: number, html: string) => {
      sentTexts.push(html);
      return { message_id: nextMessageId++ };
    },
    sendRichMessage: async (_chatId: number, rich: unknown) => {
      sentTexts.push(JSON.stringify(rich));
      return { message_id: nextMessageId++ };
    },
    editMessageText: async (_chatId: number, _id: number, html: string) => {
      sentTexts.push(html);
      return { message_id: nextMessageId++ };
    },
    editMessageRichText: async (_chatId: number, _id: number, rich: unknown) => {
      sentTexts.push(JSON.stringify(rich));
      return { message_id: nextMessageId++ };
    },
    sendChatAction: async (_chatId: number, action: string) => {
      actions.push(action);
      return true;
    },
    sendMessageDraft: async () => true,
    sendRichMessageDraft: async () => true,
    upload: async (method: string, form: FormData, validReceipt?: (r: unknown) => boolean) => {
      uploads.push({ method, form });
      const chatId = Number(form.get('chat_id'));
      const result = {
        message_id: nextMessageId++,
        chat: { id: chatId, type: 'private' },
        voice: { file_id: 'voice-out-1', duration: 3 },
      };
      if (validReceipt !== undefined && !validReceipt(result))
        throw new Error('receipt non valido');
      return result;
    },
  } as unknown as TelegramApi;

  const registrati: Parameters<VoiceOut['registra']>[0][] = [];
  const voceUscita: VoiceOut = {
    configurata: () => opts.configurata ?? true,
    sintetizza: async () =>
      opts.sintesi ?? {
        ok: true,
        ogg: OGG,
        durationSeconds: 3,
        timings: { piperMs: 40, ffmpegMs: 10, totalMs: 50 },
      },
    registra: (esito) => registrati.push(esito),
  };

  const connector = new TelegramConnector({
    loop: {
      ...runtime.deps,
      provider,
      workMessageOwner: () => ({ userId: OWNER, chatId: OWNER }),
    } satisfies LoopDeps,
    sessions: runtime.deps.sessions,
    lane: new ModelLane(),
    inbox: new UpdateInbox(runtime.db),
    delivery: new TelegramDeliveryStore(runtime.db),
    api,
    vault: telegramVault(runtime, vaultRoot),
    voce: async () => ({ modo: 'trascritto', testo: 'che tempo fa domani?' }),
    voceUscita,
    config: { token: 't', ownerUserId: OWNER, ownerChatId: OWNER },
    now: () => new Date(RECEIVED_AT),
  });
  (connector as unknown as { meId: number }).meId = BOT;

  const deliver = async (updates: Update[]): Promise<void> => {
    const inbox = (connector as unknown as { deps: { inbox: UpdateInbox } }).deps.inbox;
    inbox.accept(updates, RECEIVED_AT);
    await (connector as unknown as { drain: () => Promise<void> }).drain();
  };

  return { connector, runtime, deliver, uploads, sentTexts, actions, registrati };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('specchio vocale in DM owner', () => {
  it('vocale trascritto in locale → testo consegnato e bolla vocale accanto', async () => {
    const h = harness();
    await h.deliver([voiceDm(1)]);

    expect(h.sentTexts.join('\n')).toContain('Domani sole');
    expect(h.uploads).toHaveLength(1);
    expect(h.uploads[0]!.method).toBe('sendVoice');
    expect(h.uploads[0]!.form.get('chat_id')).toBe(String(OWNER));
    expect(h.uploads[0]!.form.get('duration')).toBe('3');
    expect(h.actions).toContain('record_voice');
    expect(h.registrati).toMatchObject([{ outcome: 'sent', trigger: 'specchio' }]);
  });

  it('replay della consegna: la bolla non si ripete', async () => {
    const h = harness();
    await h.deliver([voiceDm(1)]);
    expect(h.uploads).toHaveLength(1);
    const row = h.runtime.db.prepare('SELECT id FROM turns LIMIT 1').get() as { id: string };
    await h.connector.deliverTo(
      row.id,
      { chatId: OWNER, messageId: 1, channel: `telegram:${OWNER}` },
      'Domani sole, venti gradi.',
    );
    expect(h.uploads).toHaveLength(1);
  });

  it('richiesta esplicita scritta → bolla vocale', async () => {
    const h = harness();
    await h.deliver([textDm(1, 'Rispondi a voce: che tempo fa domani?')]);
    expect(h.uploads).toHaveLength(1);
    expect(h.registrati).toMatchObject([{ outcome: 'sent', trigger: 'richiesta' }]);
  });

  it('testo scritto senza richiesta → solo testo', async () => {
    const h = harness();
    await h.deliver([textDm(1, 'che tempo fa domani?')]);
    expect(h.uploads).toHaveLength(0);
    expect(h.registrati).toHaveLength(0);
  });
});

describe('mai voce fuori dalla stanza owner-private', () => {
  it('vocale in gruppo (anche dell owner, anche indirizzato) → solo testo', async () => {
    const h = harness();
    await h.deliver([voiceGroup(2)]);
    expect(h.uploads).toHaveLength(0);
    expect(h.registrati).toHaveLength(0);
  });

  it('vocale in DM di una persona non owner → solo testo', async () => {
    const h = harness();
    await h.deliver([voiceDm(1, 7777)]);
    expect(h.uploads).toHaveLength(0);
  });
});

describe('fallback onesto: testo sempre, motivo quando dovuto', () => {
  it('sintesi fallita → testo + riga col motivo e il rimedio', async () => {
    const h = harness({
      sintesi: {
        ok: false,
        why: 'piper non è installato (piper non è nel PATH)',
        rimedio: 'pip install piper-tts',
        timings: {},
      },
    });
    await h.deliver([voiceDm(1)]);
    expect(h.uploads).toHaveLength(0);
    expect(h.sentTexts.join('\n')).toContain('Domani sole');
    expect(h.sentTexts.join('\n')).toContain('Non sono riuscito a dirla a voce');
    expect(h.sentTexts.join('\n')).toContain('pip install piper-tts');
    expect(h.registrati).toMatchObject([{ outcome: 'failed', trigger: 'specchio' }]);
  });

  it('audio.tts assente: specchio silenzioso, richiesta esplicita avvisata', async () => {
    const specchio = harness({ configurata: false });
    await specchio.deliver([voiceDm(1)]);
    expect(specchio.uploads).toHaveLength(0);
    expect(specchio.sentTexts.join('\n')).not.toContain('spenta');

    const richiesta = harness({ configurata: false });
    await richiesta.deliver([textDm(1, 'rispondi a voce: che tempo fa?')]);
    expect(richiesta.uploads).toHaveLength(0);
    expect(richiesta.sentTexts.join('\n')).toContain('risposta a voce è spenta');
  });

  it('risposta oltre il tetto parlato: solo testo, esito registrato', async () => {
    const h = harness({ answer: 'parola '.repeat(120).trim() });
    await h.deliver([voiceDm(1)]);
    expect(h.uploads).toHaveLength(0);
    expect(h.registrati).toMatchObject([{ outcome: 'too-long', trigger: 'specchio' }]);
  });
});
