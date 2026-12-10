import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Update } from '@grammyjs/types';
import { describe, expect, it } from 'vitest';
import type { Controlli } from '../../agent/comandi.js';
import { COMANDI } from '../../agent/comandi.js';
import type { LoopDeps } from '../../agent/loop.js';
import type { ChatResult, Provider } from '../../agent/providers/types.js';
import { buildRuntime } from '../../agent/runtime.js';
import { runInit } from '../../cli/init.js';
import { type SubmitUpdate, UpdateRequestStore } from '../../core/maintenance/update-requests.js';
import { ModelLane } from '../../core/turns/model-lane.js';
import type { TelegramApi } from './api.js';
import { TelegramError } from './api.js';
import { TelegramConnector } from './connector.js';
import { TelegramDeliveryStore } from './delivery.js';
import { TELEGRAM_MAX } from './render.js';
import { UpdateInbox } from './updates.js';

/**
 * I comandi, dal telefono.
 *
 * La richiesta dell'owner era «tutti i / commands che abbiamo nella CLI
 * dobbiamo riportarli su telegram, SEMPRE», e il modo di tradirla non è
 * dimenticarne uno: è farne esistere due elenchi. Quindi qui si prova che
 * l'elenco è **uno** (`agent/comandi.ts`), che passa dal connettore senza
 * toccare il modello, e le tre cose che su Telegram si comportano
 * diversamente dal terminale.
 */

const OWNER = 555001;
const STRANGER = 555002;

const msg = (
  id: number,
  over: { chatId: number; fromId: number; text: string; type?: string },
): Update =>
  ({
    update_id: id,
    message: {
      message_id: id,
      date: 0,
      chat: { id: over.chatId, type: over.type ?? 'private' },
      from: { id: over.fromId, is_bot: false, first_name: 'x' },
      text: over.text,
    },
  }) as unknown as Update;

function harness(
  comandi?: (riga: string, sessionId: string) => Promise<{ testo: string } | null>,
  maintenance: boolean | 'unavailable' = false,
  verifyUpdateOwner?: () => boolean,
) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-cmd-tg-'));
  const workspace = mkdtempSync(join(tmpdir(), 'muffin-cmd-tg-ws-'));
  runInit({ home, apiKey: 'sk-comandi-never-called' });
  const runtime = buildRuntime(home, workspace);
  const updates = maintenance === true ? new UpdateRequestStore(runtime.db) : undefined;
  const submitUpdate: SubmitUpdate | undefined =
    updates === undefined ? undefined : (origin, channel) => updates.submit(origin, channel);

  const sent: { method: string; chatId: number; text: string; replyTo?: number }[] = [];
  const failRich = { value: false };
  const turns: string[] = [];
  const menu: { command: string; description: string }[][] = [];
  const controller = new AbortController();

  const api = {
    getMe: async () => ({ id: 1, is_bot: true, first_name: 'muffin', username: 'muffinbot' }),
    // Un giro solo: il poller si ferma da sé, così `run()` arriva in fondo
    // senza che il test debba aspettare un timer vero.
    getUpdates: async () => {
      controller.abort();
      return [];
    },
    setMyCommands: async (commands: { command: string; description: string }[]) => {
      menu.push(commands);
      return true;
    },
    sendMessage: async (chatId: number, text: string, options?: { replyTo?: number }) => {
      sent.push({
        method: 'sendMessage',
        chatId,
        text,
        ...(options?.replyTo === undefined ? {} : { replyTo: options.replyTo }),
      });
      return {} as never;
    },
    // La lane rich si registra come il suo gemello legacy; con `failRich` il
    // rifiuto è deterministico e `present` scende ai pezzi sotto il limite.
    sendRichMessage: async (
      chatId: number,
      rich: { html?: string; blocks?: unknown[] },
      options?: { replyTo?: number },
    ) => {
      if (failRich.value) throw new TelegramError(400, 'Bad Request: ricco rifiutato (simulato)');
      sent.push({
        method: 'sendRichMessage',
        chatId,
        text: rich.html ?? JSON.stringify(rich.blocks ?? []),
        ...(options?.replyTo === undefined ? {} : { replyTo: options.replyTo }),
      });
      return {} as never;
    },
    sendChatAction: async () => true,
    sendMessageDraft: async () => true,
    editMessageText: async () => ({}) as never,
    deleteMessage: async () => true,
  } as unknown as TelegramApi;

  // Un comando che arriva al modello è un comando che il gate non ha fermato.
  const provider: Provider = {
    kind: 'openai-compat',
    chat: async (): Promise<ChatResult> => {
      turns.push('turn ran');
      return {
        text: 'ok',
        toolCalls: [],
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        model: 'test-model',
      };
    },
  };

  const connector = new TelegramConnector({
    loop: {
      ...runtime.deps,
      provider,
      ...(maintenance ? { workMessageOwner: () => ({ userId: OWNER, chatId: OWNER }) } : {}),
    } satisfies LoopDeps,
    sessions: runtime.deps.sessions,
    lane: new ModelLane(),
    inbox: new UpdateInbox(runtime.db),
    delivery: new TelegramDeliveryStore(runtime.db),
    api,
    config: { token: 't', ownerUserId: OWNER, ownerChatId: OWNER },
    ...(comandi ? { comandi } : {}),
    submitUpdate,
    verifyUpdateOwner,
    // Come `cli/surface.ts`: senza registro i pulsanti non si mandano e la
    // leva di delega non si costruisce — l'harness deve dirlo come la produzione.
    ...(runtime.deps.approvals === undefined ? {} : { approvals: runtime.deps.approvals }),
  });
  return { connector, sent, turns, menu, controller, failRich, runtime, updates };
}

async function deliver(h: ReturnType<typeof harness>, updates: Update[]): Promise<void> {
  const inbox = (h.connector as unknown as { deps: { inbox: UpdateInbox } }).deps.inbox;
  inbox.accept(updates, new Date().toISOString());
  await (h.connector as unknown as { drain: () => Promise<void> }).drain();
}

it('reserves an original DM update request once without a model turn', async () => {
  const h = harness(undefined, true);
  await h.connector.run(h.controller.signal);
  const original = msg(572, {
    chatId: OWNER,
    fromId: OWNER,
    text: '/update@muffinbot --channel dev',
  });
  await deliver(h, [original, original]);
  expect(h.turns).toEqual([]);
  expect(h.sent).toHaveLength(1);
  expect(h.sent[0]?.text).toContain('richiesta di aggiornamento');
  expect(h.updates?.active()).toMatchObject({
    channel: 'dev',
    state: 'queued',
    origin: { surface: 'telegram', ownerId: String(OWNER), eventId: `1:${OWNER}:572` },
  });
});

it('explains unavailable maintenance in the owner DM without asking a model', async () => {
  const h = harness(undefined, 'unavailable');
  await h.connector.run(h.controller.signal);
  await deliver(h, [msg(577, { chatId: OWNER, fromId: OWNER, text: '/update' })]);
  expect(h.turns).toEqual([]);
  expect(h.sent[0]?.text).toContain('muffin update');
  expect(h.menu.flat().some((command) => command.command === 'update')).toBe(false);
});

it('does not reply to a maintenance command from a stale Telegram binding', async () => {
  const h = harness(undefined, 'unavailable', () => false);
  await h.connector.run(h.controller.signal);
  await deliver(h, [msg(578, { chatId: OWNER, fromId: OWNER, text: '/update' })]);
  expect(h.turns).toEqual([]);
  expect(h.sent).toEqual([]);
});

it('keeps edits, forwarded commands, group commands and another bot out of maintenance', async () => {
  const h = harness(undefined, true);
  await h.connector.run(h.controller.signal);
  const original = msg(573, { chatId: OWNER, fromId: OWNER, text: '/update' });
  if (!('message' in original)) throw new Error('test fixture has no message');
  const edited = { update_id: 573, edited_message: original.message } as Update;
  const forwarded = {
    update_id: 574,
    message: { ...original.message, message_id: 574, forward_date: 1 },
  } as Update;
  const group = msg(575, { chatId: -80, fromId: OWNER, text: '/update', type: 'group' });
  const otherBot = msg(576, { chatId: OWNER, fromId: OWNER, text: '/update@anotherbot' });
  await deliver(h, [edited, forwarded, group, otherBot]);
  expect(h.updates?.active()).toBeNull();
  expect(h.sent.every((message) => !message.text.includes('registrato la richiesta'))).toBe(true);
});

describe('un comando dell owner non passa dal modello', () => {
  it('risponde con quello che dice `agent/comandi.ts`, e nessun turno gira', async () => {
    const visti: string[] = [];
    const h = harness(async (riga, sessionId) => {
      visti.push(`${riga} ${sessionId}`);
      return { testo: '$0.0031 / $20 questo mese' };
    });

    await deliver(h, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/spend' })]);

    expect(h.turns).toEqual([]);
    // La risposta dei comandi esce dalla lane ricca: è la policy, non un
    // `sendMessage` che per caso dice le stesse parole.
    expect(h.sent[0]?.method).toBe('sendRichMessage');
    expect(h.sent[0]?.text).toContain('$0.0031');
    // La sessione è quella che il turno aprirebbe, e da ADR-0056 per la DM
    // dell'owner è `owner`: `/new` da qui deve archiviare la conversazione che
    // il terminale riaprirà, non un'altra con lo stesso nome.
    expect(visti[0]).toBe('/spend owner');
  });

  /**
   * La risposta è citata sul messaggio che l'ha chiesta. Su Telegram una
   * risposta può arrivare dopo altri messaggi, e senza citazione si legge
   * come se rispondesse all'ultimo.
   */
  it('e la risposta cita il messaggio che l ha chiesta', async () => {
    const h = harness(async () => ({ testo: 'ok' }));
    await deliver(h, [msg(7, { chatId: OWNER, fromId: OWNER, text: '/session' })]);
    expect(h.sent[0]?.replyTo).toBe(7);
  });

  /**
   * `/model --list` supera i 4096 caratteri con una manciata di modelli.
   * Mandare solo il primo pezzo sarebbe un elenco troncato in silenzio — che
   * è esattamente il difetto che `renderForTelegram`/`splitHtml` esistono per
   * non avere. Sotto il tetto di compatibilità (8192) la risposta intera sta
   * in un messaggio ricco; se il ricco viene rifiutato — o il testo lo
   * supera — scende ai pezzi legacy, mai troncata.
   */
  it('e una risposta lunga arriva tutta — ricca in un messaggio, o a pezzi sotto il limite', async () => {
    const lunga = Array.from(
      { length: 150 },
      (_, i) => `riga numero ${i} del catalogo dei modelli`,
    ).join('\n');
    const h = harness(async () => ({ testo: lunga }));

    await deliver(h, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/model --list' })]);

    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.method).toBe('sendRichMessage');
    expect(h.sent[0]?.text).toContain('riga numero 149');
    // La citazione sta su un pezzo soltanto: citarne cinque sarebbe cinque
    // risposte alla stessa domanda.
    expect(h.sent.filter((s) => s.replyTo !== undefined)).toHaveLength(1);
    expect(h.sent[0]?.replyTo).toBe(1);

    const h2 = harness(async () => ({ testo: lunga }));
    h2.failRich.value = true;
    await deliver(h2, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/model --list' })]);

    expect(h2.sent.length).toBeGreaterThan(1);
    for (const s of h2.sent) expect(s.text.length).toBeLessThanOrEqual(TELEGRAM_MAX);
    expect(h2.sent.map((s) => s.text).join('')).toContain('riga numero 149');
    expect(h2.sent.filter((s) => s.replyTo !== undefined)).toHaveLength(1);
    expect(h2.sent[0]?.replyTo).toBe(1);
  });
});

describe('un comando che non è dell owner non è un comando', () => {
  /**
   * `/spend` da uno sconosciuto in un gruppo non è una domanda a cui
   * rispondere. E nemmeno «non sei autorizzato»: direbbe a un estraneo che
   * quel comando esiste ed è di qualcuno. Il testo prosegue verso il modello
   * come una frase qualunque, che è quello che è.
   */
  it('prosegue verso il modello, senza dire che esiste', async () => {
    let chiamato = false;
    const h = harness(async () => {
      chiamato = true;
      return { testo: 'segreto' };
    });

    await deliver(h, [
      msg(1, { chatId: -900, fromId: STRANGER, text: '/spend', type: 'supergroup' }),
    ]);

    expect(chiamato).toBe(false);
    expect(h.turns).toEqual(['turn ran']);
    expect(h.sent.some((s) => s.text.includes('segreto'))).toBe(false);
  });
});

describe('senza `comandi` configurati il connettore si comporta come prima', () => {
  it('uno slash finisce al modello, non in un errore', async () => {
    const h = harness();
    await deliver(h, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/spend' })]);
    expect(h.turns).toEqual(['turn ran']);
  });
});

describe('il menu dei comandi lo dichiara l avvio', () => {
  it('con l elenco di `agent/comandi.ts`, senza quelli che qui non esistono', async () => {
    const h = harness(async () => ({ testo: 'ok' }));
    await h.connector.run(h.controller.signal);

    expect(h.menu).toHaveLength(1);
    const nomi = (h.menu[0] ?? []).map((c) => c.command);
    // Uno solo, e generato: un secondo elenco scritto a mano qui dentro
    // proverebbe soltanto che so scrivere lo stesso codice due volte.
    expect(nomi).toEqual(COMANDI.filter((c) => c.soloTerminale !== true).map((c) => c.nome));
    // `/exit` su Telegram prometterebbe una cosa che non succede.
    expect(nomi).not.toContain('exit');
    // La forma che Telegram accetta: minuscole, cifre e underscore, 1-32.
    for (const c of h.menu[0] ?? []) {
      expect(c.command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(c.description.length).toBeGreaterThan(0);
      expect(c.description.length).toBeLessThanOrEqual(256);
    }
  });

  /**
   * Il menu è una comodità, non una condizione per partire: i comandi li
   * riconosce `tryCommand` leggendo il testo. Una rete storta al momento
   * dell'avvio non può spegnere Telegram.
   */
  it('e se Telegram rifiuta il menu, il connettore parte lo stesso', async () => {
    const h = harness(async () => ({ testo: 'ok' }));
    const api = (h.connector as unknown as { deps: { api: TelegramApi } }).deps.api as unknown as {
      setMyCommands: () => Promise<boolean>;
    };
    api.setMyCommands = async () => {
      throw new Error('429 Too Many Requests');
    };

    await expect(h.connector.run(h.controller.signal)).resolves.toBeUndefined();
  });
});

describe('/yolo dal telefono: la leva è vera, e solo dell owner', () => {
  /**
   * Il fake non decide: cattura i controlli che il connettore passa ai
   * comandi veri, così qui si prova che `tryCommand` costruisce la leva sugli
   * store del loop — non che `eseguiComando` sa leggere una leva (quello sta
   * in `agent/comandi.test.ts`).
   */
  type Visto = { riga: string; controlli: Controlli };
  const leve = () => {
    const visti: Visto[] = [];
    const comandi = async (riga: string, _sessione: string, controlli?: Controlli) => {
      visti.push({ riga, controlli: controlli! });
      return { testo: 'ok' };
    };
    return { visti, comandi };
  };

  const accodaLavoro = (h: ReturnType<typeof harness>) =>
    h.runtime.deps.turns.enqueue({
      id: 'lavoro-in-corso',
      principal: { kind: 'owner', connector: 'telegram', externalId: String(OWNER) },
      tenant: 'host',
      surface: 'telegram',
      sessionId: 'owner',
      model: 'm',
      messages: [],
      taint: 0,
      counters: {
        iterations: 0,
        recoveriesUsed: 0,
        transportRetriesLeft: 2,
        truncationsUsed: 0,
        toolCallsMade: 0,
        nudgedForCompletion: false,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        spentUsd: 0,
        resumes: 0,
        contextBuilt: false,
      },
    });

  it('la leva arriva ai comandi e si lega al lavoro della conversazione', async () => {
    const l = leve();
    const h = harness(l.comandi);
    accodaLavoro(h);

    await deliver(h, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/yolo' })]);

    expect(h.turns).toEqual([]);
    expect(l.visti).toHaveLength(1);
    const esito = l.visti[0]!.controlli.delega?.metti('yolo');
    expect(esito?.turnId).toBe('lavoro-in-corso');
    expect(h.runtime.deps.delega?.modo('lavoro-in-corso')).toBe('yolo');
  });

  it('senza lavoro la leva c è ma non lega niente', async () => {
    const l = leve();
    const h = harness(l.comandi);

    await deliver(h, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/yolo' })]);

    expect(h.turns).toEqual([]);
    expect(l.visti[0]!.controlli.delega).toBeDefined();
    expect(l.visti[0]!.controlli.delega?.metti('yolo')).toBeNull();
  });

  it('un estraneo non riceve leve e il testo va al modello', async () => {
    const l = leve();
    const h = harness(l.comandi);
    accodaLavoro(h);

    await deliver(h, [
      msg(1, { chatId: -900, fromId: STRANGER, text: '/yolo', type: 'supergroup' }),
    ]);

    expect(l.visti).toEqual([]);
    expect(h.turns).toEqual(['turn ran']);
    expect(h.runtime.deps.delega?.modo('lavoro-in-corso')).toBe('manual');
  });
});
