import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Update } from '@grammyjs/types';
import { describe, expect, it } from 'vitest';
import { COMANDI } from '../../agent/comandi.js';
import type { LoopDeps } from '../../agent/loop.js';
import type { ChatResult, Provider } from '../../agent/providers/types.js';
import { buildRuntime } from '../../agent/runtime.js';
import { runInit } from '../../cli/init.js';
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
  over: {
    chatId: number;
    fromId: number;
    text: string;
    type?: string;
    /** Forum topic the message lives in (supergroup). */
    threadId?: number;
    /** The text arrived as a forward, not typed in this chat. */
    forwarded?: boolean;
  },
): Update =>
  ({
    update_id: id,
    message: {
      message_id: id,
      // A realistic wire date: `date: 0` is not an original direct
      // message (`reactions.ts` requires date > 0), so owner-DM-only
      // commands silently never ran against this fixture.
      date: Math.floor(Date.now() / 1000),
      chat: { id: over.chatId, type: over.type ?? 'private' },
      from: { id: over.fromId, is_bot: false, first_name: 'x' },
      text: over.text,
      ...(over.threadId === undefined
        ? {}
        : { is_topic_message: true, message_thread_id: over.threadId }),
      ...(over.forwarded === true
        ? {
            forward_origin: {
              type: 'user',
              date: Math.floor(Date.now() / 1000),
              sender_user: { id: STRANGER, is_bot: false, first_name: 'y' },
            },
          }
        : {}),
    },
  }) as unknown as Update;

function harness(
  comandi?: (
    riga: string,
    sessionId: string,
    controlli?: object,
    owner?: object,
    threadId?: number,
    chatId?: number,
  ) => Promise<{ testo: string } | null>,
) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-cmd-tg-'));
  const workspace = mkdtempSync(join(tmpdir(), 'muffin-cmd-tg-ws-'));
  runInit({ home, apiKey: 'sk-comandi-never-called' });
  const runtime = buildRuntime(home, workspace);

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
    // The sealed-owner binding `currentOwnerChat` reads: without it
    // owner-DM-only commands (/riavvia, /debug) can never run here,
    // however realistic the update fixture is.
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
    config: { token: 't', ownerUserId: OWNER, ownerChatId: OWNER },
    ...(comandi ? { comandi } : {}),
    ...(runtime.deps.approvals === undefined ? {} : { approvals: runtime.deps.approvals }),
  });
  return { connector, sent, turns, menu, controller, failRich, runtime };
}

async function deliver(h: ReturnType<typeof harness>, updates: Update[]): Promise<void> {
  const inbox = (h.connector as unknown as { deps: { inbox: UpdateInbox } }).deps.inbox;
  inbox.accept(updates, new Date().toISOString());
  await (h.connector as unknown as { drain: () => Promise<void> }).drain();
}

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

    // Two publications: the native menu for everyone, then the
    // owner-DM-scoped one (this harness binds the owner, like a real
    // install) which adds the soloOwnerDm commands.
    expect(h.menu).toHaveLength(2);
    const nomi = (h.menu[0] ?? []).map((c) => c.command);
    const nomiOwner = (h.menu[1] ?? []).map((c) => c.command);
    expect(nomiOwner).toEqual([
      ...nomi,
      ...COMANDI.filter((c) => c.soloOwnerDm === true).map((c) => c.nome),
    ]);
    // Uno solo, e generato: un secondo elenco scritto a mano qui dentro
    // proverebbe soltanto che so scrivere lo stesso codice due volte.
    expect(nomi).toEqual(
      COMANDI.filter((c) => c.soloTerminale !== true && c.soloOwnerDm !== true).map((c) => c.nome),
    );
    expect(nomi).not.toContain('riavvia');
    expect(nomi).not.toContain('aggiorna');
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

it('does not hand a mode switch to the Telegram command handler', async () => {
  const controls: string[] = [];
  const h = harness(async (_line, _session, supplied?: object) => {
    controls.push(...Object.keys(supplied ?? {}));
    return { testo: 'ok' };
  });
  await deliver(h, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/help' })]);
  expect(controls).toContain('stop');
  expect(controls).not.toContain('delega');
  expect(h.turns).toEqual([]);
});

describe('/debug è solo DM owner (#1325)', () => {
  it('owner DM: il comando gira, nessun turno modello', async () => {
    const visti: string[] = [];
    const h = harness(async (riga) => {
      visti.push(riga);
      return { testo: 'Modello: openrouter/free' };
    });
    await deliver(h, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/debug' })]);
    expect(visti).toEqual(['/debug']);
    expect(h.turns).toEqual([]);
    expect(h.sent.some((s) => s.text.includes('openrouter/free'))).toBe(true);
  });

  it('canary: gruppo (anche owner) e DM non-owner non vedono il comando', async () => {
    let chiamato = false;
    const h = harness(async () => {
      chiamato = true;
      return { testo: 'segreto-debug' };
    });
    await deliver(h, [msg(1, { chatId: -900, fromId: OWNER, text: '/debug', type: 'supergroup' })]);
    expect(chiamato).toBe(false);
    expect(h.sent.some((s) => s.text.includes('segreto-debug'))).toBe(false);

    const h2 = harness(async () => {
      chiamato = true;
      return { testo: 'segreto-debug' };
    });
    await deliver(h2, [msg(1, { chatId: STRANGER, fromId: STRANGER, text: '/debug dettaglio' })]);
    expect(chiamato).toBe(false);
    expect(h2.sent.some((s) => s.text.includes('segreto-debug'))).toBe(false);
  });

  it('canary: topic forum (anche owner) e inoltrato in DM owner non vedono il comando', async () => {
    let chiamato = false;
    const comando = async () => {
      chiamato = true;
      return { testo: 'segreto-debug' };
    };
    const h = harness(comando);
    await deliver(h, [
      msg(1, { chatId: -900, fromId: OWNER, text: '/debug', type: 'supergroup', threadId: 42 }),
    ]);
    expect(chiamato).toBe(false);
    expect(h.sent.some((s) => s.text.includes('segreto-debug'))).toBe(false);

    const h2 = harness(comando);
    await deliver(h2, [
      msg(1, { chatId: OWNER, fromId: OWNER, text: '/debug dettaglio', forwarded: true }),
    ]);
    expect(chiamato).toBe(false);
    expect(h2.sent.some((s) => s.text.includes('segreto-debug'))).toBe(false);
  });
});

describe('/riavvia live status (#1333)', () => {
  it('owner DM: chat id reaches the command and an empty reply sends no second message', async () => {
    const visti: (number | undefined)[] = [];
    const h = harness(async (_riga, _session, _controlli, _owner, _thread, chatId) => {
      visti.push(chatId);
      // The live status message was already sent by the surface.
      return { testo: '' };
    });
    await deliver(h, [msg(1, { chatId: OWNER, fromId: OWNER, text: '/riavvia conferma' })]);
    expect(visti).toEqual([OWNER]);
    expect(h.sent).toEqual([]);
    expect(h.turns).toEqual([]);
  });

  it('canary: group and non-owner DM never reach the restart command', async () => {
    let chiamato = false;
    const comando = async () => {
      chiamato = true;
      return { testo: '' };
    };
    const h = harness(comando);
    await deliver(h, [
      msg(1, { chatId: -900, fromId: OWNER, text: '/riavvia conferma', type: 'supergroup' }),
    ]);
    expect(chiamato).toBe(false);
    const h2 = harness(comando);
    await deliver(h2, [
      msg(1, { chatId: STRANGER, fromId: STRANGER, text: '/aggiorna conferma aaaaaaa' }),
    ]);
    expect(chiamato).toBe(false);
  });
});
