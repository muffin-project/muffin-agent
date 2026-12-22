import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Update } from '@grammyjs/types';
import { describe, expect, it, vi } from 'vitest';
import { type Controlli, eseguiComando } from '../../agent/comandi.js';
import type { LoopDeps } from '../../agent/loop.js';
import type { ChatCall, ChatResult, Provider } from '../../agent/providers/types.js';
import { buildRuntime } from '../../agent/runtime.js';
import { runInit } from '../../cli/init.js';
import { sealOwnerBinding } from '../../core/rot/owner.js';
import { Pausa } from '../../core/runtime/pausa.js';
import { ModelLane } from '../../core/turns/model-lane.js';
import type { TurnRecord } from '../../core/turns/store.js';
import { type LaneRegistry, laneKey } from '../shared/ingress/lane.js';
import type { TelegramApi } from './api.js';
import { TelegramConnector } from './connector.js';
import { TelegramDeliveryStore } from './delivery.js';
import { UpdateInbox } from './updates.js';

/**
 * Un messaggio mentre un turno è vivo (ADR-0054), attraverso il **poller
 * vero**: `run()` con un `getUpdates` finto che consegna i batch quando il
 * test glieli dà, e un modello finto che si ferma dove il test lo tiene.
 *
 * È il solo modo di provare la metà che mancava (B2): che `getUpdates` giri
 * *mentre* il modello sta rispondendo. Guidare `drain()` a mano, come fanno
 * gli altri test del connettore, salterebbe esattamente la riga che fino al
 * 03/09 era `await this.drain()`.
 */

const OWNER = 777001;
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

const msg = (id: number, text: string): Update =>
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

type Risposta = (call: ChatCall) => Promise<ChatResult>;
const testo =
  (t: string): Risposta =>
  async () => ({ text: t, toolCalls: [], stopReason: 'end', usage, model: 'test' });
const tool = (): Risposta => async () => ({
  text: null,
  toolCalls: [{ id: 'c1', name: 'tool_inesistente', args: {} }],
  stopReason: 'tool_use',
  usage,
  model: 'test',
});
/**
 * Una risposta che aspetta il test — o l'abort del turno, che fa quello che fa
 * un SDK vero: la richiesta viene rigettata con un `AbortError`, non
 * completata.
 */
function tenuta(poi: Risposta): { risposta: Risposta; rilascia: () => void } {
  let rilascia: () => void = () => {};
  const porta = new Promise<void>((r) => (rilascia = r));
  return {
    rilascia: () => rilascia(),
    risposta: async (call) => {
      const abortita = new Promise<never>((_r, reject) =>
        call.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })),
        ),
      );
      await Promise.race([porta, abortita]);
      return poi(call);
    },
  };
}

/** Il testo visibile di un payload rich, letto dai blocchi (il finale in DM è a blocchi). */
function richTesto(rich: { html?: string; blocks?: unknown[] }): string {
  const blockText = (b: unknown): string => {
    if (b === null || typeof b !== 'object') return '';
    const o = b as { text?: unknown; summary?: unknown; blocks?: unknown[] };
    const parts: string[] = [];
    if (typeof o.summary === 'string') parts.push(o.summary);
    if (typeof o.text === 'string') parts.push(o.text);
    else if (Array.isArray(o.text)) parts.push(JSON.stringify(o.text));
    if (Array.isArray(o.blocks)) parts.push(o.blocks.map(blockText).join('\n'));
    return parts.join('\n');
  };
  if (typeof rich.html === 'string') return rich.html;
  return Array.isArray(rich.blocks) ? rich.blocks.map(blockText).join('\n') : '';
}

function harness(
  script: Risposta[],
  opts: {
    notifications?: 'important' | 'all';
    status?: (replyTo?: number) => Promise<void>;
    seed?: (inbox: UpdateInbox, previous: TelegramDeliveryStore) => void;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-busy-tg-'));
  const workspace = mkdtempSync(join(tmpdir(), 'muffin-busy-tg-ws-'));
  runInit({ home, apiKey: 'sk-busy-never-called' });
  expect(
    sealOwnerBinding(home, { telegram: { userId: OWNER, chatId: OWNER } }, { out: () => {} }).ok,
  ).toBe(true);
  const runtime = buildRuntime(home, workspace);

  const sent: { method: string; text: string; replyTo?: number; silent?: boolean }[] = [];
  const chiamate: ChatCall[] = [];
  const batches: Update[][] = [];
  let sveglia: (() => void) | null = null;
  const controller = new AbortController();

  const api = {
    getMe: async () => ({ id: 1, is_bot: true, first_name: 'muffin', username: 'muffinbot' }),
    getUpdates: async () => {
      while (batches.length === 0 && !controller.signal.aborted) {
        await new Promise<void>((r) => (sveglia = r));
      }
      return batches.shift() ?? [];
    },
    setMyCommands: async () => true,
    sendMessage: async (
      _chatId: number,
      text: string,
      options?: { replyTo?: number; silent?: boolean },
    ) => {
      sent.push({
        method: 'sendMessage',
        text,
        ...(options?.replyTo === undefined ? {} : { replyTo: options.replyTo }),
        ...(options?.silent === true ? { silent: true } : {}),
      });
      if (text === 'overview') await opts.status?.(options?.replyTo);
      return { message_id: sent.length } as never;
    },

    sendRichMessage: async (
      _chatId: number,
      rich: { html?: string; blocks?: unknown[] },
      options?: { replyTo?: number; silent?: boolean },
    ) => {
      sent.push({
        method: 'sendRichMessage',
        text: richTesto(rich),
        ...(options?.replyTo === undefined ? {} : { replyTo: options.replyTo }),
        ...(options?.silent === true ? { silent: true } : {}),
      });
      return { message_id: sent.length } as never;
    },
    sendChatAction: async () => true,
    sendMessageDraft: async () => true,
    sendRichMessageDraft: async () => true,
    editMessageText: async () => ({}) as never,
    editMessageRichText: async () => ({}) as never,
    deleteMessage: async () => true,
  } as unknown as TelegramApi;

  const provider: Provider = {
    kind: 'openai-compat',
    chat: async (call) => {
      chiamate.push(call);
      const r = script[chiamate.length - 1] ?? testo('fine');
      return r(call);
    },
  };

  const pausa = new Pausa(runtime.db);
  const inbox = new UpdateInbox(runtime.db);
  opts.seed?.(inbox, new TelegramDeliveryStore(runtime.db));
  const delivery = new TelegramDeliveryStore(runtime.db);
  const connector = new TelegramConnector({
    loop: { ...runtime.deps, provider } satisfies LoopDeps,
    sessions: runtime.deps.sessions,
    lane: new ModelLane(),
    inbox,
    delivery,
    ...(opts.status || opts.seed
      ? { activity: { overview: () => ({ text: 'overview', ids: [] }), detail: () => null } }
      : {}),
    api,
    config: { token: 't', ownerUserId: OWNER, ownerChatId: OWNER },
    notifications: () => opts.notifications,
    comandi: async (riga, sessionId, controlli: Controlli) => {
      const e = await eseguiComando(riga, {
        home,
        config: runtime.config,
        profilo: { name: 'test', thinking: 'unset' },
        budget: runtime.budget,
        sessionId,
        verbosity: 'normale',
        puoiUscire: false,
        model: async () => undefined,
        controlli,
      });
      return e.sconosciuto === true ? null : { testo: e.testo };
    },
    pausa,
  });

  const running = connector.run(controller.signal);
  const manda = (...updates: Update[]): void => {
    batches.push(updates);
    sveglia?.();
  };
  const chiudi = async (): Promise<void> => {
    connector.stop();
    controller.abort();
    sveglia?.();
    await running;
    runtime.close();
  };
  return { sent, chiamate, manda, chiudi, pausa, connector, inbox, delivery };
}

async function until(
  check: () => boolean,
  stato: () => unknown = () => '',
  ms = 5_000,
): Promise<void> {
  const inizio = Date.now();
  while (!check()) {
    if (Date.now() - inizio > ms)
      throw new Error(`condizione mai vera — stato: ${JSON.stringify(stato())}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const testiUtente = (call: ChatCall): string[] =>
  call.messages
    .filter((m) => m.role === 'user')
    .flatMap((m) => m.content.map((b) => (b.type === 'text' ? b.text : '')));

describe('quali messaggi suonano (ADR-0118, U5)', () => {
  it('di default la conferma di coda esce senza suono; la risposta e il verdetto di /stop suonano', async () => {
    const primo = tenuta(testo('prima risposta'));
    const h = harness([primo.risposta, testo('seconda risposta')]);
    try {
      h.manda(msg(1, 'una cosa lunga'));
      await until(() => h.chiamate.length === 1);
      h.manda(msg(2, 'e poi questa'));
      await until(() => h.sent.some((s) => s.text.includes('in coda')));
      h.manda(msg(3, '/stop'));
      await until(
        () => h.sent.some((s) => s.text.includes('fermato')),
        () => h.sent,
      );
      await until(
        () => h.sent.some((s) => s.text === 'Interrotto.'),
        () => h.sent,
      );
      expect(h.sent.find((s) => s.text.includes('in coda'))?.silent).toBe(true);
      expect(h.sent.find((s) => s.text.includes('fermato'))?.silent).toBeUndefined();
      expect(h.sent.find((s) => s.text === 'Interrotto.')?.silent).toBeUndefined();
    } finally {
      await h.chiudi();
    }
  });

  it('con notifications: all niente esce senza suono (falsificatore della manopola)', async () => {
    const primo = tenuta(testo('prima risposta'));
    const h = harness([primo.risposta, testo('seconda risposta')], { notifications: 'all' });
    try {
      h.manda(msg(1, 'una cosa lunga'));
      await until(() => h.chiamate.length === 1);
      h.manda(msg(2, 'e poi questa'));
      await until(() => h.sent.some((s) => s.text.includes('in coda')));
      expect(h.sent.find((s) => s.text.includes('in coda'))?.silent).toBeUndefined();
    } finally {
      await h.chiudi();
    }
  });
});

describe('a full page of /stato updates', () => {
  const batch = () => [
    ...Array.from({ length: 50 }, (_, i) => msg(i + 2, '/stato')),
    msg(52, 'ordinary input'),
  ];

  it('keeps /stop responsive and drains the next input without another poll result', async () => {
    const first = tenuta(testo('cancelled'));
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const h = harness([first.risposta, testo('ordinary answer')], {
      status: async (id) => {
        if (id !== 2) return;
        await held;
        throw new Error('lost receipt');
      },
    });
    const state = h.connector as unknown as {
      gestiti: Set<number>;
      draining: Promise<void> | null;
    };
    try {
      h.manda(msg(1, 'start'));
      await until(() => h.chiamate.length === 1);
      h.manda(...batch());
      await until(() => h.sent.some((s) => s.text.includes('in coda') && s.replyTo === 52));
      expect(state.gestiti.size).toBe(50);
      expect(h.delivery.parts('activity-update:2')[0]?.status).toBe('attempting');
      h.manda(msg(53, '/stop'));
      await until(() => h.sent.some((s) => s.text.includes('fermato')));
      await until(() => h.sent.some((s) => s.text === 'Interrotto.') && state.draining === null);
      expect(state.gestiti.size).toBe(50);
      // The next input was visible as soon as the lane freed up, even with
      // the entire first page still reserved. The drain has gone idle.
      expect(h.inbox.stats().pending).toBe(50);
      const reads = vi.spyOn(h.inbox, 'pending');
      release();
      await until(() => state.gestiti.size === 0 && state.draining === null);
      expect(h.inbox.stats().pending).toBe(0);
      expect(h.sent.filter((s) => s.text === 'ordinary answer')).toHaveLength(1);
      expect(h.chiamate).toHaveLength(2);
      expect(testiUtente(h.chiamate[1]!)).toContain('ordinary input');
      expect(h.sent.filter((s) => s.text === 'overview').map((s) => s.replyTo)).toEqual(
        batch()
          .slice(0, 50)
          .map((u) => u.update_id),
      );
      expect(h.delivery.parts('activity-update:2')[0]?.status).toBe('possibly_sent');
      expect(reads).not.toHaveBeenCalled();
    } finally {
      release();
      first.rilascia();
      await h.chiudi();
    }
  });

  it('reaches page two on startup without replaying a lost receipt', async () => {
    const h = harness([testo('recovered')], {
      seed(inbox, previous) {
        const at = new Date().toISOString();
        inbox.accept(batch(), at);
        const key = 'activity-update:2';
        const [part] = previous.plan(
          key,
          [
            {
              operation: 'send',
              chatId: OWNER,
              threadId: null,
              replyTo: 2,
              editMessageId: null,
              html: 'activity overview',
            },
          ],
          at,
          0,
        );
        expect(previous.claim(key, part!.partIndex, 'before-crash', at)).toBe(true);
      },
    });
    try {
      await until(
        () =>
          h.sent.filter((s) => s.text === 'overview').length === 49 &&
          (h.connector as unknown as { draining: Promise<void> | null }).draining === null,
      );
      expect(h.delivery.parts('activity-update:2')[0]?.status).toBe('possibly_sent');
      expect(h.sent.some((s) => s.replyTo === 2)).toBe(false);
      expect(h.inbox.stats().pending).toBe(0);
      expect(h.sent.filter((s) => s.text === 'recovered')).toHaveLength(1);
      expect(h.chiamate).toHaveLength(1);
    } finally {
      await h.chiudi();
    }
  });
});

describe('il poller riceve mentre un turno gira', () => {
  it('un secondo messaggio viene confermato «in coda» subito, e risposto dopo il primo', async () => {
    const primo = tenuta(testo('prima risposta'));
    const h = harness([primo.risposta, testo('seconda risposta')]);
    try {
      h.manda(msg(1, 'una cosa lunga'));
      await until(() => h.chiamate.length === 1);
      h.manda(msg(2, 'e poi questa'));
      await until(() => h.sent.some((s) => s.text.includes('in coda')));
      // Confermato mentre il modello è ancora fermo sulla prima: una chiamata sola.
      expect(h.chiamate).toHaveLength(1);
      const conferma = h.sent.find((s) => s.text.includes('in coda'))!;
      expect(conferma.replyTo).toBe(2);
      // La conferma di coda esce dalla lane ricca: `dilloA` non è più un
      // `sendMessage` ad hoc.
      expect(conferma.method).toBe('sendRichMessage');

      primo.rilascia();
      await until(() => h.sent.some((s) => s.text === 'seconda risposta'));
      const testi = h.sent.map((s) => s.text);
      expect(testi.indexOf('prima risposta')).toBeLessThan(testi.indexOf('seconda risposta'));
      expect(testi.filter((t) => t.includes('in coda'))).toHaveLength(1);
    } finally {
      await h.chiudi();
    }
  });

  it('/stop ferma il turno vivo: la risposta è «Interrotto.»', async () => {
    const primo = tenuta(testo('non dovrei arrivare'));
    const h = harness([primo.risposta]);
    try {
      h.manda(msg(1, 'una cosa lunga'));
      await until(() => h.chiamate.length === 1);
      h.manda(msg(2, '/stop'));
      await until(
        () => h.sent.some((s) => s.text.includes('fermato')),
        () => h.sent,
      );
      await until(
        () => h.sent.some((s) => s.text === 'Interrotto.'),
        () => h.sent,
      );
      expect(h.sent.map((s) => s.text)).not.toContain('non dovrei arrivare');
    } finally {
      await h.chiudi();
    }
  });

  it('/steer entra al giro dopo, come parole dell owner', async () => {
    const primo = tenuta(tool());
    const h = harness([primo.risposta, testo('fatto in italiano')]);
    try {
      h.manda(msg(1, 'cerca una cosa'));
      await until(() => h.chiamate.length === 1);
      h.manda(msg(2, '/steer in italiano, per favore'));
      await until(() => h.sent.some((s) => s.text.includes('ricevuto')));
      primo.rilascia();
      await until(() => h.sent.some((s) => s.text === 'fatto in italiano'));
      expect(h.chiamate).toHaveLength(2);
      expect(testiUtente(h.chiamate[1]!).at(-1)).toBe('in italiano, per favore');
    } finally {
      await h.chiudi();
    }
  });

  it('/steer di un turno che nessun giro consuma resta, e apre il turno dopo', async () => {
    // Il caso comune: una risposta senza tool è **un** giro, e l'owner scrive
    // `/steer` proprio mentre quella chiamata è in corso. Non c'è nessun
    // confine di giro successivo, quindi la correzione non viene mai letta dal
    // loop: se sparisse, la conferma «ricevuto» sarebbe una bugia.
    const primo = tenuta(testo('risposta finale'));
    const h = harness([primo.risposta, testo('seconda')]);
    try {
      h.manda(msg(1, 'una cosa lunga'));
      await until(() => h.chiamate.length === 1);
      h.manda(msg(2, '/steer in italiano, per favore'));
      await until(
        () => h.sent.some((s) => s.text.includes('ricevuto')),
        () => h.sent,
      );
      primo.rilascia();
      await until(
        () => h.sent.some((s) => s.text === 'risposta finale'),
        () => h.sent,
      );
      // Un giro solo: la correzione non è entrata in nessuna chiamata di questo turno.
      expect(h.chiamate).toHaveLength(1);

      h.manda(msg(3, 'e adesso?'));
      await until(
        () => h.chiamate.length === 2,
        () => h.sent,
      );
      expect(testiUtente(h.chiamate[1]!).join('\n')).toContain('in italiano, per favore');
    } finally {
      await h.chiudi();
    }
  });

  it('/steer senza turno vivo lo dice, e non lascia niente in giro', async () => {
    const h = harness([testo('ciao')]);
    try {
      h.manda(msg(1, '/steer x'));
      await until(() => h.sent.some((s) => s.text.includes('nessun turno')));
      expect(h.chiamate).toHaveLength(0);
    } finally {
      await h.chiudi();
    }
  });
});

describe('/pause e /resume', () => {
  it('in pausa un messaggio viene confermato e non parte; al /resume parte da solo', async () => {
    const h = harness([testo('eccomi')]);
    try {
      h.manda(msg(1, '/pause'));
      await until(() => h.sent.some((s) => s.text.includes('in pausa')));
      expect(h.pausa.attiva()).toBe(true);
      h.manda(msg(2, 'ci sei?'));
      await until(() => h.sent.some((s) => s.text.includes('⏸')));
      await new Promise((r) => setTimeout(r, 200));
      expect(h.chiamate).toHaveLength(0);
      h.manda(msg(3, '/resume'));
      await until(() => h.sent.some((s) => s.text === 'eccomi'));
      expect(h.pausa.attiva()).toBe(false);
      // Confermato una volta sola, anche se il drain lo ha rivisto più volte.
      expect(h.sent.filter((s) => s.text.includes('⏸'))).toHaveLength(1);
    } finally {
      await h.chiudi();
    }
  });

  it('/pause e /resume nello stesso batch: due risposte, non tre', async () => {
    // I due comandi arrivano in un `getUpdates` solo. `controlla` serve il
    // primo e, mentre lo attende, un drain partito nel frattempo legge lo
    // stesso batch dall'inbox e serve il secondo una seconda volta: il
    // `/resume` doppio risponde «non ero in pausa.» a un owner che ha scritto
    // un comando solo.
    const h = harness([testo('eccomi')]);
    try {
      h.manda(msg(1, '/pause'), msg(2, '/resume'));
      await until(
        () => h.sent.some((s) => s.text.includes('ripreso')),
        () => h.sent,
      );
      await new Promise((r) => setTimeout(r, 200));
      const risposte = h.sent.map((s) => s.text);
      expect(risposte).not.toContain('non ero in pausa.');
      expect(risposte.filter((t) => t.includes('in pausa:'))).toHaveLength(1);
      expect(risposte.filter((t) => t.includes('ripreso'))).toHaveLength(1);
      expect(h.pausa.attiva()).toBe(false);
    } finally {
      await h.chiudi();
    }
  });

  /**
   * `gestiti` esiste per coprire la finestra fra la registrazione anticipata
   * di un comando di controllo e `markProcessed` — vedi il commento sopra il
   * ciclo in `controlla()` (`connectors/telegram/connector.ts`). Una volta
   * che `markProcessed` è stato chiamato, `inbox.pending()` non restituirà
   * mai più quell'`updateId`, quindi `drain()` non consulterà mai più quella
   * voce: tenerla in `gestiti` per sempre non protegge niente, cresce e
   * basta. Misurato 2026-09-04: senza la `delete` in `controlla()` il set
   * aveva una voce per ogni `/pause`/`/resume` mai servito, per tutta la vita
   * del processo — un agente pensato per restare acceso mesi, non un
   * comando che gira e finisce.
   */
  it('`gestiti` non cresce senza fine: un comando di controllo servito lascia il set com era prima', async () => {
    const h = harness([testo('eccomi'), testo('eccomi'), testo('eccomi')]);
    try {
      const gestiti = (h.connector as unknown as { gestiti: Set<number> }).gestiti;

      h.manda(msg(1, '/pause'));
      await until(() => h.sent.some((s) => s.text.includes('in pausa')));
      h.manda(msg(2, '/resume'));
      await until(() => h.sent.some((s) => s.text.includes('ripreso')));
      const dopoUnGiro = gestiti.size;

      h.manda(msg(3, '/pause'));
      await until(() => h.sent.filter((s) => s.text.includes('in pausa')).length === 2);
      h.manda(msg(4, '/resume'));
      await until(() => h.sent.filter((s) => s.text.includes('ripreso')).length === 2);

      // Non cresciuto: ogni comando servito si toglie da solo, non solo si
      // aggiunge. Se la `delete` viene tolta questo conta 2 (o più, con più
      // giri), mai 0/rimasto uguale.
      expect(gestiti.size).toBe(dopoUnGiro);
      expect(gestiti.size).toBe(0);
    } finally {
      await h.chiudi();
    }
  });
});

/**
 * ADR-0054's leva, per un turno che la CORSIA sta riprendendo (dopo
 * un'approvazione, un `wait`, un riavvio) invece di uno che `handle()` ha
 * appena accettato. Chiuso 2026-09-04.
 *
 * `resumeStream` (`AttachStream` di questo connettore) prima non toccava
 * `vivi` affatto — solo `handle()` lo faceva. Un `/steer`/`/stop` mandato
 * mentre la corsia eseguiva un turno ripreso trovava quindi
 * `vivi.has(chatId)` falso e rispondeva «nessun turno in corso», che era
 * falso: un turno stava esattamente girando, solo non attraverso la porta
 * che registrava `vivi`. `agent/steer-sospeso.test.ts` prova il livello
 * sotto (che `resumeTurn` inoltri `steer`/`signal` a `drive`); questo prova
 * che QUESTO connettore usa quella leva per tenere `vivi` onesto.
 */
describe('resumeStream tiene `vivi` onesto per un turno che la corsia riprende', () => {
  it('registra la chat come viva finché lo stream è attaccato, e la toglie a `stop`', async () => {
    const h = harness([]);
    try {
      const chatId = 555001;
      const record = { id: 'turno-ripreso-1', replyTo: { chatId } } as unknown as TurnRecord;
      // Il registro condiviso (`connectors/shared/ingress/lane.ts`), con la
      // chiave che porta il prefisso della porta.
      const corsie = (h.connector as unknown as { corsie: LaneRegistry }).corsie;
      const key = laneKey('telegram', chatId);

      expect(corsie.isLive(key)).toBe(false);

      const stream = h.connector.resumeStream(record);
      expect(stream).toBeDefined();
      // La stessa leva che `handle()` passa a `runTurn` — ora passata a
      // `resumeTurn` per un turno che la corsia riprende.
      expect(corsie.isLive(key)).toBe(true);
      expect(typeof stream!.steer).toBe('function');
      expect(stream!.signal).toBeInstanceOf(AbortSignal);

      // La correzione scritta nella corsia (quella che `/steer` scriverebbe
      // attraverso `controlli.steer` in `tryCommand`) arriva attraverso
      // `stream.steer()`, esattamente come per un turno fresco.
      expect(corsie.steer(key, 'corretto durante la ripresa')).toBe(true);
      expect(stream!.steer!()).toEqual(['corretto durante la ripresa']);
      expect(corsie.get(key)!.correzioni).toEqual([]); // drenata

      await stream!.stop!();
      expect(corsie.isLive(key)).toBe(false);
    } finally {
      await h.chiudi();
    }
  });

  it('non spegne una chat già viva per un turno fresco — un `/stop` in quel turno resta il suo', async () => {
    const h = harness([]);
    try {
      const chatId = 555002;
      const corsie = (h.connector as unknown as { corsie: LaneRegistry }).corsie;
      const key = laneKey('telegram', chatId);
      const turnoFresco = corsie.open(key);

      const record = { id: 'turno-ripreso-2', replyTo: { chatId } } as unknown as TurnRecord;
      const stream = h.connector.resumeStream(record);

      // La leva restituita è quella del turno fresco già vivo, non una
      // nuova — spegnerla con `stop()` non deve togliere la corsia, che
      // appartiene ancora a quel turno.
      expect(stream!.signal).toBe(turnoFresco.controller.signal);
      await stream!.stop!();
      expect(corsie.isLive(key)).toBe(true);
    } finally {
      await h.chiudi();
    }
  });
});
