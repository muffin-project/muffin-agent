import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, it } from 'vitest';
import { buildRuntime } from '../../../agent/runtime.js';
import { readDocument } from '../../../agent/tools/document.js';
import { vaultPathPer } from '../../../agent/tools/vault-save.js';
import { paths } from '../../../core/config/config.js';
import { seal } from '../../../core/rot/verify.js';
import { type Install, install, until } from '../harness.js';
import { shellNonDisponibileQui } from '../sandbox-host.js';
import { scenario } from '../scenario.js';
import { type FakeTelegram, privateMessage, startFakeTelegram } from '../telegram.js';

/**
 * F · Gruppi — cinque righe DAY-1, tutte READY sulla forza di test unitari e
 * di cablaggio, nessuna con uno scenario che le porti sul binario vero.
 *
 * Ognuna qui sotto è la stessa classe di guasto che `AGENTS.md` nomina per
 * prima: un meccanismo con test verdi che la produzione non attraversa mai.
 * `F2` non è qui — vive già in `b-una-conversazione.accept.ts`, e questo file
 * non la duplica (vedi il commento su quella riga in `manifest.ts`).
 */

const RISPOSTA_MENZIONE = 'eccomi, ho sentito la menzione';
const BOT_MENTION = '@muffin_test_bot';

describe('acceptance · F1 · gate di gruppo: nessuna menzione, nessun turno', () => {
  /**
   * ADR-0063, `apreUnTurno` (`connectors/telegram/connector.ts`). Il gate è
   * l'unica cosa fra un gruppo attivo e un turno per riga da quando la privacy
   * mode di Telegram è stata spenta — un messaggio di conversazione fra
   * persone non deve mai raggiungere il modello, e uno che nomina Muffin deve
   * raggiungerlo esattamente una volta.
   *
   * `muffin_test_bot` è lo username che il finto Bot API restituisce a
   * `getMe` (`evals/acceptance/telegram.ts`) — la stessa stringa che
   * `b-una-conversazione.accept.ts`'s F2 usa per la stessa ragione.
   */
  scenario(
    'F1',
    async () => {
      const tg = await startFakeTelegram();
      const GROUP = -100_701;
      const SOMEONE = 7001;
      const inst = await install({
        main: [{ text: RISPOSTA_MENZIONE }],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-f1-gate');
        if (tok.code !== 0)
          throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
        const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
        if (enable.code !== 0)
          throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);

        const gw = await inst.gateway();
        await gw.waitFor(/muffin gateway/, 20_000);
        try {
          const groupMessage = {
            date: Math.floor(Date.now() / 1000),
            chat: { id: GROUP, type: 'supergroup', title: 'gruppo f1' },
            from: { id: SOMEONE, is_bot: false, first_name: 'Un tizio' },
          };
          const email = `support-${BOT_MENTION}.example`;
          const ignored = [
            { text: 'che tempo fa oggi in centro?' },
            { text: `Scrivetemi a support${BOT_MENTION}.example` },
            { text: `Scrivetemi a support+${BOT_MENTION}.example` },
            { text: email },
            { text: email, entities: [{ type: 'email', offset: 0, length: email.length }] },
            {
              caption: email,
              caption_entities: [{ type: 'email', offset: 0, length: email.length }],
              document: {
                file_id: 'f1-unused',
                file_unique_id: 'f1-unused',
                file_name: 'notes.txt',
              },
            },
            {
              text: BOT_MENTION,
              entities: [{ type: 'code', offset: 0, length: BOT_MENTION.length }],
            },
          ];
          for (const [index, content] of ignored.entries()) {
            tg.deliver({ message: { ...groupMessage, message_id: 6001 + index, ...content } });
          }

          // Wait until all the synthetic updates are discarded, or a regression reaches the model.
          await until(
            () =>
              inst.provider.main().length > 0 ||
              inst.db(
                (db) =>
                  (
                    db
                      .prepare(
                        `SELECT COUNT(*) AS n FROM telegram_updates WHERE settled_at IS NOT NULL AND payload LIKE '%"scrubbed":true%'`,
                      )
                      .get() as { n: number }
                  ).n === ignored.length,
              ),
            20_000,
          );
          if (inst.provider.main().length !== 0) {
            throw new Error(
              'un messaggio senza menzione ha aperto un turno: il provider è stato chiamato',
            );
          }
          if (tg.messages().length > 0) {
            throw new Error(
              `un messaggio senza menzione ha prodotto una risposta: ${JSON.stringify(tg.messages())}`,
            );
          }
          if (tg.sent().some((call) => call.method === 'getFile'))
            throw new Error('un allegato non indirizzato è stato richiesto');

          const prefix = '🔎 Caffè, ';
          tg.deliver({
            message: {
              ...groupMessage,
              message_id: 6010,
              text: `${prefix}${BOT_MENTION.toUpperCase()} che tempo fa oggi in centro?`,
              entities: [{ type: 'mention', offset: prefix.length, length: BOT_MENTION.length }],
            },
          });
          await until(() => tg.messages().some((m) => m.text.includes(RISPOSTA_MENZIONE)), 30_000);
        } finally {
          await gw.stop();
        }

        if (inst.provider.main().length !== 1) {
          throw new Error(
            `atteso esattamente una chiamata al provider, viste ${inst.provider.main().length}`,
          );
        }
        if (tg.messages().length !== 1) {
          throw new Error(
            `atteso esattamente un messaggio inviato nel gruppo, visti ${tg.messages().length}`,
          );
        }
        const turni = inst.db(
          (db) => db.prepare(`SELECT COUNT(*) AS n FROM turns`).get() as { n: number },
        );
        if (turni.n !== 1) {
          throw new Error(`atteso esattamente un turno nel database, visti ${turni.n}`);
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    240_000,
  );
});

describe('acceptance · F3 · topic di forum: due sotto-conversazioni, non un inquilino nuovo', () => {
  /**
   * PR #415 (`slice/topic-e-sessione`). `identify` (`core/surface/types.ts`)
   * appende `#<threadId>` alla chiave di sessione solo quando la piattaforma
   * dichiara un topic (`is_topic_message`), mai su un `message_thread_id`
   * nudo — che su un supergruppo qualunque marca le catene di risposta, non
   * un topic. `connectors/telegram/topic-di-forum.test.ts` prova la funzione
   * e il cablaggio in-process; qui il gruppo entra dal gateway vero.
   */
  scenario(
    'F3',
    async () => {
      const tg = await startFakeTelegram();
      const GROUP = -100_702;
      const MEMBER = 7002;
      const TOPIC_BUG = 501;
      const TOPIC_SPESA = 777;
      const RISPOSTA_BUG = 'nel topic del bug';
      const RISPOSTA_SPESA = 'nel topic della spesa';
      const inst = await install({
        main: [{ text: RISPOSTA_BUG }, { text: RISPOSTA_SPESA }],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-f3-topic');
        if (tok.code !== 0)
          throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
        const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
        if (enable.code !== 0)
          throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);

        const gw = await inst.gateway();
        await gw.waitFor(/muffin gateway/, 20_000);
        try {
          const notes = Buffer.from('synthetic bug notes');
          const prefix = '🐞';
          tg.plantFile('f3-notes', 'documents/f3.txt', notes);
          tg.deliver({
            message: {
              message_id: 7101,
              date: Math.floor(Date.now() / 1000),
              chat: { id: GROUP, type: 'supergroup', title: 'forum f3', is_forum: true },
              from: { id: MEMBER, is_bot: false, first_name: 'Membro' },
              message_thread_id: TOPIC_BUG,
              is_topic_message: true,
              caption: `${prefix}${BOT_MENTION} che succede col bug?`,
              caption_entities: [
                { type: 'mention', offset: prefix.length, length: BOT_MENTION.length },
              ],
              document: {
                file_id: 'f3-notes',
                file_unique_id: 'f3-notes',
                file_name: 'notes.txt',
                mime_type: 'text/plain',
                file_size: notes.length,
              },
            },
          });
          await until(() => tg.messages().some((m) => m.text.includes(RISPOSTA_BUG)), 30_000);

          tg.deliver({
            message: {
              message_id: 7102,
              date: Math.floor(Date.now() / 1000),
              chat: { id: GROUP, type: 'supergroup', title: 'forum f3', is_forum: true },
              from: { id: MEMBER, is_bot: false, first_name: 'Membro' },
              message_thread_id: TOPIC_SPESA,
              is_topic_message: true,
              text: '@muffin_test_bot quanto manca per la spesa?',
            },
          });
          await until(() => tg.messages().some((m) => m.text.includes(RISPOSTA_SPESA)), 30_000);
        } finally {
          await gw.stop();
        }

        // Due sessioni distinte, ciascuna col proprio suffisso `#<thread>` —
        // la stringa che `identify` produce, non una scelta di questo test.
        const fileBug = join(inst.home, 'sessions', `telegram:${GROUP}#${TOPIC_BUG}.jsonl`);
        const fileSpesa = join(inst.home, 'sessions', `telegram:${GROUP}#${TOPIC_SPESA}.jsonl`);
        if (!existsSync(fileBug)) throw new Error(`nessuna sessione per il topic bug: ${fileBug}`);
        if (!existsSync(fileSpesa))
          throw new Error(`nessuna sessione per il topic spesa: ${fileSpesa}`);
        if (readFileSync(fileBug, 'utf8').includes(RISPOSTA_SPESA)) {
          throw new Error('la risposta del topic spesa è finita nella sessione del topic bug');
        }
        if (readFileSync(fileSpesa, 'utf8').includes(RISPOSTA_BUG)) {
          throw new Error('la risposta del topic bug è finita nella sessione del topic spesa');
        }

        // E la risposta porta il topic sul filo — non solo nella sessione:
        // `reply_parameters` mette nel topic solo il messaggio citato, quindi
        // senza `message_thread_id` esplicito su ogni parte la risposta
        // finisce in *General* (topic-di-forum.test.ts la stessa ragione).
        const sentBug = tg
          .sent()
          .find(
            (c) =>
              c.method === 'sendMessage' && String(c.payload['text'] ?? '').includes(RISPOSTA_BUG),
          );
        const sentSpesa = tg
          .sent()
          .find(
            (c) =>
              c.method === 'sendMessage' &&
              String(c.payload['text'] ?? '').includes(RISPOSTA_SPESA),
          );
        if (sentBug?.payload['message_thread_id'] !== TOPIC_BUG) {
          throw new Error(
            `la risposta del bug non porta message_thread_id=${TOPIC_BUG}: ${JSON.stringify(sentBug)}`,
          );
        }
        if (sentSpesa?.payload['message_thread_id'] !== TOPIC_SPESA) {
          throw new Error(
            `la risposta della spesa non porta message_thread_id=${TOPIC_SPESA}: ${JSON.stringify(sentSpesa)}`,
          );
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    240_000,
  );
});

describe('acceptance · #744 · un turno con tool in un topic resta nel topic su ogni pezzo', () => {
  /**
   * Il buco che l'audit E2E del 29/09 ha trovato: `topic-di-forum.test.ts`
   * copre invio/chunking/typing/edit di un turno **senza tool**, e `F3` lo
   * prova dal binario vero — ma nessuno guidava un turno con una chiamata di
   * tool in un topic e verificava che *ogni* pezzo uscisse lì. Un topic che
   * degrada in silenzio nel gruppo padre è esattamente il difetto.
   *
   * Falsificatori, uno per pezzo:
   *  - `startPresence` senza `threadId` → il `sendChatAction` perde il campo;
   *  - `startTranscript` senza `threadId` → la traccia del tool e la risposta
   *    che la estende finiscono in *General*;
   *  - `canaleDi`/`indirizzoDi` senza il `#<thread>` → la riga durevole del
   *    turno non nomina il topic (l'assert su `reply_to` sotto).
   *
   * Non c'è `send_file` qui, e non per dimenticanza: `surface.send_file` è in
   * `MAI_CONCEDIBILI` (`core/policy/matrix.ts`) — un sigillo che la concede a
   * una stanza fa cadere il file (fail-closed), quindi un membro di un topic
   * non può raggiungerla. La metà allegato è provata a livello di superficie
   * (`topic-di-forum.test.ts`) e di multipart (`send.test.ts`).
   */
  it('#744 topic: typing and one answer stay in the original topic, with no durable progress', async () => {
    const tg = await startFakeTelegram();
    const GROUP = -100_744;
    const MEMBER = 7441;
    const TOPIC = 744;
    const RISPOSTA = 'fatto: ho cercato e non c era niente di nuovo';
    const inst = await install({
      main: [
        { tool: { name: 'memory_search', args: { query: 'appunti di ieri' } } },
        { text: RISPOSTA },
      ],
      env: { MUFFIN_GATEWAY_TICK_MS: '200' },
    });
    try {
      const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-744-address');
      if (tok.code !== 0)
        throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
      const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
      if (enable.code !== 0)
        throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);

      const gw = await inst.gateway();
      await gw.waitFor(/muffin gateway/, 20_000);
      try {
        tg.deliver({
          message: {
            message_id: 74401,
            date: Math.floor(Date.now() / 1000),
            chat: { id: GROUP, type: 'supergroup', title: 'forum 744', is_forum: true },
            from: { id: MEMBER, is_bot: false, first_name: 'Membro' },
            message_thread_id: TOPIC,
            is_topic_message: true,
            text: '@muffin_test_bot cerca i miei appunti di ieri',
          },
        });
        await until(
          () =>
            tg
              .sent()
              .some(
                (c) =>
                  (c.method === 'sendMessage' ||
                    c.method === 'editMessageText' ||
                    c.method === 'editMessageRichText') &&
                  String(c.payload['text'] ?? '').includes(RISPOSTA),
              ),
          30_000,
        );
      } finally {
        await gw.stop();
      }

      // (1) L'identità durevole del turno nomina il topic, non solo il
      // gruppo: è la riga che `send_file` e le riprese leggono.
      const turnRow = inst.db(
        (db) =>
          db
            .prepare(`SELECT session_id, reply_to FROM turns ORDER BY created_at DESC LIMIT 1`)
            .get() as { session_id: string; reply_to: string } | undefined,
      );
      if (!turnRow) throw new Error('nessun turno dopo il messaggio nel topic');
      if (turnRow.session_id !== `telegram:${GROUP}#${TOPIC}`) {
        throw new Error(
          `session_id atteso "telegram:${GROUP}#${TOPIC}", trovato ${JSON.stringify(turnRow.session_id)}`,
        );
      }
      const replyTo = JSON.parse(turnRow.reply_to) as Record<string, unknown>;
      if (replyTo['threadId'] !== TOPIC) {
        throw new Error(`replyTo senza threadId=${TOPIC}: ${turnRow.reply_to}`);
      }
      if (replyTo['channel'] !== `telegram:${GROUP}#${TOPIC}`) {
        throw new Error(`replyTo.channel non nomina il topic: ${turnRow.reply_to}`);
      }

      // (2) Ogni pezzo indirizzato al gruppo porta il topic. Il negativo —
      // «nessun pezzo in *General*» — è la metà che il difetto produceva.
      //
      // Create e typing portano `message_thread_id`; gli **edit** no, e non
      // per omissione: `editMessageText` non ha quel parametro nel Bot API —
      // indirizza il messaggio per id, e quel messaggio è già nel topic. La
      // prova che un edit resta nel topic è che tocca un id **nato** lì.
      const alGruppo = tg.sent().filter((c) => Number(c.payload['chat_id'] ?? 0) === GROUP);
      if (alGruppo.length === 0)
        throw new Error('nessun pezzo è uscito verso il gruppo: lo scenario non ha provato niente');
      const natiNelTopic = new Set<number>();
      for (const c of alGruppo) {
        const creazione =
          c.method === 'sendMessage' ||
          c.method === 'sendRichMessage' ||
          c.method === 'sendDocument' ||
          c.method === 'sendMessageDraft';
        if (creazione || c.method === 'sendChatAction') {
          if (Number(c.payload['message_thread_id']) !== TOPIC) {
            throw new Error(
              `un pezzo del turno è uscito in *General* (message_thread_id assente o sbagliato): ${JSON.stringify(c)}`,
            );
          }
          if (creazione && c.messageId !== undefined) natiNelTopic.add(c.messageId);
        }
      }
      for (const c of alGruppo) {
        if (!c.method.startsWith('edit')) continue;
        const id = Number(c.payload['message_id'] ?? 0);
        if (!natiNelTopic.has(id)) {
          throw new Error(
            `un edit tocca un messaggio che non è nato nel topic (id ${id}): ${JSON.stringify(c)} — i nati: ${JSON.stringify([...natiNelTopic])}`,
          );
        }
      }

      // (3) Typing is live presence; the only durable message is the result.
      const azioni = alGruppo.filter((c) => c.method === 'sendChatAction');
      if (!azioni.some((c) => Number(c.payload['message_thread_id']) === TOPIC)) {
        throw new Error(
          `il «sta scrivendo…» non è mai passato dal topic: ${JSON.stringify(tg.sent(), null, 2)}`,
        );
      }
      const messages = alGruppo.filter(
        (c) => c.method === 'sendMessage' || c.method === 'sendRichMessage',
      );
      if (
        messages.length !== 1 ||
        !JSON.stringify(messages[0]?.payload).includes(RISPOSTA) ||
        /Processo|cerco in memoria/.test(JSON.stringify(messages)) ||
        alGruppo.some((c) => c.method.startsWith('edit'))
      ) {
        throw new Error(
          `expected one answer and no progress messages in the topic: ${JSON.stringify(alGruppo)}`,
        );
      }
      // E nessuna anteprima effimera: in un gruppo `assertNegotiable` la
      // rifiuta, quindi una bozza qui sarebbe un secondo meccanismo vivo.
      if (tg.sent().some((c) => c.method === 'sendMessageDraft')) {
        throw new Error(
          `una bozza effimera è comparsa in un gruppo: ${JSON.stringify(tg.sent(), null, 2)}`,
        );
      }
    } finally {
      await inst.cleanup();
      await tg.close();
    }
  }, 240_000);
});

describe('acceptance · #744 · un allegato indirizzato a un topic esce nel topic', () => {
  /**
   * La metà `send_file`. In un topic **conversazionale** un membro non può
   * raggiungerla: `surface.send_file` è in `MAI_CONCEDIBILI`
   * (`core/policy/matrix.ts`), quindi un sigillo che la concedesse a una
   * stanza farebbe cadere il file. La strada di produzione che invece la
   * raggiunge è il job: `scheduler-run.ts` passa `replyChannel: job.channel`,
   * e la riga che lo commenta dice esattamente questo — «un tool call
   * mid-job (`send_file`) reaches the same destination the job's own text
   * answer will». Il canale di un job è dichiarato dall'owner
   * (`jobs add --channel`), quindi può nominare un topic con la forma
   * `telegram:<chat>#<thread>`.
   *
   * Falsificatori, uno per uscita: `canaleDi` senza `#` o `indirizzoPer`
   * senza la parte dopo `#` → nessuna consegna arriva al gruppo giusto;
   * `deliverFile`/`sendDocument`/`deliver` senza il thread → il pezzo esce
   * con `message_thread_id` assente, e i tre assert sotto lo vedono.
   */
  it('#744 job: il documento e la notifica oversize escono nel topic, e la consegna del testo pure', async () => {
    const tg = await startFakeTelegram();
    const GROUP = -100_745;
    const TOPIC = 745;
    const FILE = 'report.txt';
    const CONTENUTO = 'resoconto acceptance #744 (job) — '.repeat(20);
    const RISPOSTA = 'fatto: report mandato, il grande non ci sta';
    const inst = await install({
      main: [
        { tool: { name: 'send_file', args: { path: FILE, caption: 'ecco il report' } } },
        { tool: { name: 'send_file', args: { path: 'big.bin' } } },
        { text: RISPOSTA },
      ],
      env: { MUFFIN_GATEWAY_TICK_MS: '200' },
    });
    try {
      const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-744-job');
      if (tok.code !== 0)
        throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
      const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
      if (enable.code !== 0)
        throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);

      // I due file: uno vero e uno oltre i 50MB di `sendDocument` — la
      // seconda uscita di `deliverFile` è la notifica, e anche quella deve
      // restare nel topic. `ftruncate` evita di allocare 50MB per un numero.
      const vaultRoot = paths(inst.home).vault;
      mkdirSync(vaultRoot, { recursive: true });
      writeFileSync(join(vaultRoot, FILE), CONTENUTO, 'utf8');
      const oversize = join(vaultRoot, 'big.bin');
      const fd = openSync(oversize, 'w');
      ftruncateSync(fd, 50 * 1024 * 1024 + 1);
      closeSync(fd);

      const added = await inst.muffin([
        'jobs',
        'add',
        '--cron',
        '* * * * *',
        '--channel',
        `telegram:${GROUP}#${TOPIC}`,
        'mandami il report come allegato',
      ]);
      if (added.code !== 0) throw new Error(`jobs add: exit ${added.code}\n${added.err}`);
      const jobId = inst.db(
        (db) => (db.prepare(`SELECT id FROM jobs`).get() as { id: string } | undefined)?.id,
      );
      if (!jobId) throw new Error('nessuna riga jobs dopo `jobs add`');
      // Il prossimo scatto del cron è al minuto: retrodatato prima del boot,
      // così il primo tick lo vede dovuto. `inst.db` è in sola lettura.
      const db = new DatabaseCtor(join(inst.home, 'muffin.db'));
      try {
        db.prepare(`UPDATE jobs SET next_fire_at = ? WHERE id = ?`).run(
          new Date(Date.now() - 60_000).toISOString(),
          jobId,
        );
      } finally {
        db.close();
      }

      const gw = await inst.gateway();
      await gw.waitFor(/muffin gateway/, 20_000);
      try {
        await until(
          () =>
            tg
              .sent()
              .some(
                (c) =>
                  c.method === 'sendMessage' && String(c.payload['text'] ?? '').includes(RISPOSTA),
              ),
          30_000,
        );
      } finally {
        await gw.stop();
      }

      // (1) Il documento vero, nel topic.
      const docs = tg.documents();
      if (docs.length !== 1) {
        throw new Error(
          `atteso esattamente 1 sendDocument, trovati ${docs.length}: ${JSON.stringify(tg.sent(), null, 2)}`,
        );
      }
      const docCall = tg.sent().find((c) => c.method === 'sendDocument');
      if (Number(docCall?.payload['chat_id'] ?? 0) !== GROUP) {
        throw new Error(`sendDocument sulla stanza sbagliata: ${JSON.stringify(docCall)}`);
      }
      if (Number(docCall?.payload['message_thread_id']) !== TOPIC) {
        throw new Error(
          `sendDocument senza message_thread_id=${TOPIC}: ${JSON.stringify(docCall)}`,
        );
      }
      if (docs[0]!.filename !== FILE || docs[0]!.bytes !== Buffer.byteLength(CONTENUTO)) {
        throw new Error(`documento sbagliato: ${JSON.stringify(docs[0])}`);
      }

      // (2) La notifica oversize, anche lei nel topic (ed è un `sendMessage`,
      // non un upload: `big.bin` non deve comparire fra i documenti).
      const notifica = tg
        .sent()
        .find(
          (c) => c.method === 'sendMessage' && String(c.payload['text'] ?? '').includes('big.bin'),
        );
      if (!notifica) {
        throw new Error(`nessuna notifica per big.bin: ${JSON.stringify(tg.sent(), null, 2)}`);
      }
      if (Number(notifica.payload['message_thread_id']) !== TOPIC) {
        throw new Error(`la notifica oversize non nomina il topic: ${JSON.stringify(notifica)}`);
      }
      if (!String(notifica.payload['text'] ?? '').includes('è pronto ma pesa')) {
        throw new Error(
          `la notifica non dice dove sta il file: ${JSON.stringify(notifica.payload['text'])}`,
        );
      }

      // (3) La consegna del testo del job (`deliver`, non il turno vivo) usa
      // lo stesso `job.channel`, quindi anche lei porta il topic.
      const consegna = tg
        .sent()
        .find(
          (c) => c.method === 'sendMessage' && String(c.payload['text'] ?? '').includes(RISPOSTA),
        );
      if (Number(consegna?.payload['message_thread_id']) !== TOPIC) {
        throw new Error(`la consegna del job non nomina il topic: ${JSON.stringify(consegna)}`);
      }

      // E niente è uscito verso il gruppo fuori dal topic.
      for (const c of tg.sent()) {
        if (Number(c.payload['chat_id'] ?? 0) !== GROUP) continue;
        if (Number(c.payload['message_thread_id']) !== TOPIC) {
          throw new Error(`un pezzo del job è uscito in *General*: ${JSON.stringify(c)}`);
        }
      }
    } finally {
      await inst.cleanup();
      await tg.close();
    }
  }, 240_000);
});

describe('acceptance · F4 · uscita dai gruppi dove il proprio umano non c è', () => {
  /**
   * PR #422 (`slice/dove-e-il-mio-umano`), `connectors/telegram/invito.ts`.
   * `connectors/telegram/dove-e-il-mio-umano.test.ts` prova `decidiInvito` e
   * il cablaggio del connettore in-process con un `api` finto scritto a
   * mano; qui l'update entra dal gateway vero contro il Bot API finto, che
   * ha dovuto imparare a rispondere `getChatMember` con una vera `status`
   * (rispondeva `ok(true)` — vedi il commento in `telegram.ts`) e a
   * registrare `leaveChat`.
   */
  scenario(
    'F4',
    async () => {
      const tg = await startFakeTelegram();
      const OWNER_ID = 4400;
      const GROUP = -100_900;
      const STRANGER = 9911;
      const TITOLO = 'gruppo senza owner';
      const inst = await install({
        main: [{ text: 'non dovrebbe mai arrivare qui: un invito non è una conversazione' }],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-f4-uscita');
        if (tok.code !== 0)
          throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
        // `--owner` invece della danza di pairing sul filo: questo scenario
        // non prova il pairing (altri lo fanno già), prova solo cosa succede
        // una volta che l'owner esiste.
        const enable = await inst.muffin([
          'surface',
          'enable',
          'telegram',
          '--api-base',
          tg.url,
          '--owner',
          String(OWNER_ID),
        ]);
        if (enable.code !== 0)
          throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);

        // Lo scriptaggio della domanda che `gestisciInvito` fa: «il mio
        // umano è in questa stanza?» — no.
        tg.setChatMember(GROUP, OWNER_ID, 'left');

        const gw = await inst.gateway();
        await gw.waitFor(/muffin gateway/, 20_000);
        try {
          tg.deliver({
            my_chat_member: {
              chat: { id: GROUP, type: 'supergroup', title: TITOLO },
              from: { id: STRANGER, is_bot: false, first_name: 'Estraneo', username: 'estraneo' },
              date: Math.floor(Date.now() / 1000),
              old_chat_member: {
                status: 'left',
                user: { id: 42, is_bot: true, first_name: 'Muffin' },
              },
              new_chat_member: {
                status: 'member',
                user: { id: 42, is_bot: true, first_name: 'Muffin' },
              },
            },
          });

          await until(() => tg.sent().some((c) => c.method === 'leaveChat'), 30_000);
        } finally {
          await gw.stop();
        }

        // L'ordine dei tre effetti è deciso (`gestisciInvito`'s own comment):
        // saluto nel gruppo, avviso all'owner, uscita — in questo ordine e
        // non un altro, perché dopo `leaveChat` non si può più scrivere nel
        // gruppo.
        const rilevanti = tg
          .sent()
          .filter((c) => c.method === 'sendMessage' || c.method === 'leaveChat');
        if (rilevanti.length !== 3) {
          throw new Error(
            `attesi esattamente 3 effetti (saluto, avviso, uscita), visti ${rilevanti.length}: ${JSON.stringify(rilevanti)}`,
          );
        }
        const [saluto, avviso, uscita] = rilevanti;
        if (saluto?.method !== 'sendMessage' || Number(saluto.payload['chat_id']) !== GROUP) {
          throw new Error(`il primo effetto non è il saluto nel gruppo: ${JSON.stringify(saluto)}`);
        }
        if (!String(saluto.payload['text'] ?? '').includes('Dove è il mio umano')) {
          throw new Error(
            `il saluto nel gruppo non nomina "Dove è il mio umano": ${JSON.stringify(saluto)}`,
          );
        }
        if (avviso?.method !== 'sendMessage' || Number(avviso.payload['chat_id']) !== OWNER_ID) {
          throw new Error(`il secondo effetto non è l'avviso all'owner: ${JSON.stringify(avviso)}`);
        }
        if (!String(avviso.payload['text'] ?? '').includes(TITOLO)) {
          throw new Error(
            `l'avviso all'owner non nomina il titolo del gruppo: ${JSON.stringify(avviso)}`,
          );
        }
        if (uscita?.method !== 'leaveChat' || Number(uscita.payload['chat_id']) !== GROUP) {
          throw new Error(
            `il terzo effetto non è l'uscita dal gruppo giusto: ${JSON.stringify(uscita)}`,
          );
        }

        // Un invito non è una conversazione: il modello non viene mai chiamato.
        if (inst.provider.main().length !== 0) {
          throw new Error(
            `il modello è stato chiamato per un invito: ${inst.provider.main().length} chiamate`,
          );
        }

        // E senza `my_chat_member` in `allowed_updates` l'invito non arriva
        // affatto — il difetto di partenza di PR #422, riprodotto sul filo
        // vero invece che sul solo `fetch` finto del test unitario.
        const richiesti = tg.lastAllowedUpdates();
        if (!richiesti?.includes('my_chat_member')) {
          throw new Error(`getUpdates non ha chiesto my_chat_member: ${JSON.stringify(richiesti)}`);
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    240_000,
  );
});

describe('acceptance · F5 · un link copiato non è un link composto, anche in gruppo', () => {
  /**
   * ADR-0071, `core/policy/decide.ts#gateParams`, `agent/
   * link-copiato-non-e-composto.test.ts`. Per un principal che non è
   * l'owner — un membro di gruppo — non c'è nessuno a cui chiedere
   * l'approvazione di una query string composta dal modello: il criterio
   * nega, non chiede (misurato in `muffin-nei-gruppi-2026-09-04.md` §6.1,
   * citato nel commento di `gateParams`). La stessa identica query, se è
   * l'utente a incollarla nel messaggio, è **citata** e passa — copiare un
   * link non è comporlo.
   */
  scenario(
    'F5',
    async () => {
      const tg = await startFakeTelegram();
      const GROUP = -100_950;
      const MEMBER = 8001;
      // Byte che il modello si inventa: non compaiono in nessun ingresso del
      // turno — è esattamente ciò che ADR-0071 chiama "composto".
      const INVENTATO = 'https://example.com/?q=inventato-dal-modello';
      // La stessa forma (host reale, query non vuota) ma incollata per intero
      // dal membro nel proprio messaggio — quindi citata. Stesso host che D10
      // già raggiunge per davvero da questa suite.
      const CITATO = 'https://example.com/?x=1';
      const inst = await install({
        main: [
          { tool: { name: 'http_get', args: { url: INVENTATO } } },
          { text: 'non sono riuscito a leggerla' },
          { tool: { name: 'http_get', args: { url: CITATO } } },
          { text: 'fatto, letto' },
        ],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-f5-egress');
        if (tok.code !== 0)
          throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
        const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
        if (enable.code !== 0)
          throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);

        const gw = await inst.gateway();
        await gw.waitFor(/muffin gateway/, 20_000);
        try {
          // Niente URL nel messaggio: quello che il tool chiederà se lo è
          // inventato il modello, non l'utente.
          tg.deliver({
            message: {
              message_id: 8101,
              date: Math.floor(Date.now() / 1000),
              chat: { id: GROUP, type: 'supergroup', title: 'gruppo f5' },
              from: { id: MEMBER, is_bot: false, first_name: 'Membro' },
              text: '@muffin_test_bot leggi quella pagina per me',
            },
          });
          // La risposta segue una chiamata di tool, quindi si unisce al
          // messaggio di stato già in volo come un `editMessageText`
          // (`connector.ts#deliverTo`'s merge) invece di arrivare come un
          // `sendMessage` nuovo — stessa forma di `b-una-conversazione.
          // accept.ts`'s own comment, e per la stessa ragione: aspetta su
          // `tg.sent()` direttamente, non su `tg.messages()`.
          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' || c.method === 'editMessageText') &&
                    String(c.payload['text'] ?? '').includes('non sono riuscito a leggerla'),
                ),
            30_000,
          );

          const negato = inst.db(
            (db) =>
              db
                .prepare(`SELECT id, messages FROM turns ORDER BY created_at DESC LIMIT 1`)
                .get() as { id: string; messages: string },
          );
          if (!JSON.stringify(JSON.parse(negato.messages)).includes('resource_denied')) {
            throw new Error(
              `il turno non registra un resource_denied per la query inventata: ${negato.messages}`,
            );
          }
          // Il kernel nega *prima* di chiamare l'handler (agent/loop.ts,
          // `runTool`'s `case 'deny'` ritorna sopra `recordIntent`) — quindi
          // nessuna riga in `turn_tool_calls`, e nessuna rete (fake o reale)
          // è mai stata raggiunta. Stessa prova di D10 per lo stesso motivo.
          const chiamateNegate = inst.db(
            (db) =>
              db
                .prepare(`SELECT COUNT(*) AS n FROM turn_tool_calls WHERE tool = 'http_get'`)
                .get() as { n: number },
          );
          if (chiamateNegate.n !== 0) {
            throw new Error(
              `una http_get negata ha comunque scritto in turn_tool_calls: ${chiamateNegate.n} righe`,
            );
          }

          // Ora lo stesso membro incolla l'URL per intero, nella stessa
          // sessione di gruppo e con lo stesso gateway già in vita: citato,
          // quindi fetchato per davvero.
          tg.deliver({
            message: {
              message_id: 8102,
              date: Math.floor(Date.now() / 1000),
              chat: { id: GROUP, type: 'supergroup', title: 'gruppo f5' },
              from: { id: MEMBER, is_bot: false, first_name: 'Membro' },
              text: `@muffin_test_bot apri questo: ${CITATO}`,
            },
          });
          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' || c.method === 'editMessageText') &&
                    String(c.payload['text'] ?? '').includes('fatto, letto'),
                ),
            30_000,
          );
        } finally {
          await gw.stop();
        }

        const consentito = inst.db(
          (db) =>
            db.prepare(`SELECT id, messages FROM turns ORDER BY created_at DESC LIMIT 1`).get() as {
              id: string;
              messages: string;
            },
        );
        if (JSON.stringify(JSON.parse(consentito.messages)).includes('resource_denied')) {
          throw new Error(`l'URL citato per intero è stato negato: ${consentito.messages}`);
        }
        const riga = inst.db(
          (db) =>
            db
              .prepare(
                `SELECT is_error FROM turn_tool_calls WHERE tool = 'http_get' ORDER BY started_at DESC LIMIT 1`,
              )
              .get() as { is_error: number } | undefined,
        );
        if (!riga || riga.is_error !== 0) {
          throw new Error(
            `la http_get sull'URL citato non è arrivata all'handler: ${JSON.stringify(riga)}`,
          );
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    240_000,
  );
});

describe('acceptance · F6 · osservatore spento: non indirizzato non lascia niente', () => {
  /**
   * PRE-21 PILOT — observer-off (owner decision, 2026-09-18). PR #425's
   * `ricordaSenzaRispondere` proved here that a gated-out group message still
   * became a group-tenant episode; that product rule is reversed for the
   * pilot: nothing unaddressed is persisted merely because Telegram delivered
   * it. `ricordare-senza-rispondere.test.ts` proves the branch in-process;
   * here the message enters through the real gateway and the proof is the
   * sealed native row — settled, processed, body retired — with zero
   * episodes, zero turns, zero provider calls, zero replies.
   */
  scenario(
    'F6',
    async () => {
      const tg = await startFakeTelegram();
      const GROUP = -100_760;
      const SOMEONE = 7601;
      const FRASE = 'il criceto di Sara è scappato di nuovo stasera';
      const inst = await install({
        main: [{ text: 'mai chiamato' }],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const tok = await inst.muffin(
          ['secret', 'set', 'telegram_token'],
          '123456:fake-f6-ricordo',
        );
        if (tok.code !== 0)
          throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
        const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
        if (enable.code !== 0)
          throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);

        const gw = await inst.gateway();
        await gw.waitFor(/muffin gateway/, 20_000);
        try {
          tg.deliver({
            message: {
              message_id: 7601,
              date: Math.floor(Date.now() / 1000),
              chat: { id: GROUP, type: 'supergroup', title: 'gruppo f6' },
              from: { id: SOMEONE, is_bot: false, first_name: 'Sara' },
              text: FRASE,
            },
          });
          // La prova terminale: la riga nativa e' sigillata. Il tetto è
          // generoso perché il polling del finto Bot API è a 200ms e il
          // sigillo atterra subito dopo il rifiuto del gate.
          await until(
            () =>
              inst.db(
                (db) =>
                  (
                    db
                      .prepare(
                        `SELECT COUNT(*) AS n FROM telegram_updates WHERE settled_at IS NOT NULL AND payload LIKE '%"scrubbed":true%'`,
                      )
                      .get() as {
                      n: number;
                    }
                  ).n > 0,
              ),
            20_000,
            200,
          );
        } finally {
          await gw.stop();
        }

        const riga = inst.db(
          (db) =>
            db
              .prepare(
                `SELECT update_id, received_at, processed_at, settled_at, payload FROM telegram_updates ORDER BY update_id DESC LIMIT 1`,
              )
              .get() as Record<string, unknown>,
        );
        if (riga['settled_at'] == null || riga['processed_at'] == null) {
          throw new Error(
            `la riga ignorata non e' terminale (settled+processed): ${JSON.stringify(riga)}`,
          );
        }
        if (typeof riga['payload'] !== 'string' || riga['payload'].includes('criceto')) {
          throw new Error(`il corpo umano e' ancora nella riga nativa: ${JSON.stringify(riga)}`);
        }
        if (JSON.parse(riga['payload'] as string).update_id !== riga['update_id']) {
          throw new Error(`lo stub non identifica la sua riga: ${JSON.stringify(riga)}`);
        }
        const pendenti = inst.db(
          (db) =>
            db
              .prepare(`SELECT COUNT(*) AS n FROM telegram_updates WHERE processed_at IS NULL`)
              .get() as { n: number },
        );
        if (pendenti.n !== 0)
          throw new Error(`atteso niente di pendente, viste ${pendenti.n} righe`);

        const ep = inst.db(
          (db) => db.prepare(`SELECT COUNT(*) AS n FROM episodes`).get() as { n: number },
        );
        if (ep.n !== 0) throw new Error(`un messaggio non indirizzato ha scritto ${ep.n} episodi`);
        if (inst.provider.main().length !== 0) {
          throw new Error(
            `il provider è stato chiamato per un messaggio non indirizzato: ${inst.provider.main().length} volte`,
          );
        }
        if (tg.messages().length !== 0) {
          throw new Error(
            `un messaggio non indirizzato ha prodotto una risposta: ${JSON.stringify(tg.messages())}`,
          );
        }
        const turni = inst.db(
          (db) => db.prepare(`SELECT COUNT(*) AS n FROM turns`).get() as { n: number },
        );
        if (turni.n !== 0) throw new Error(`atteso nessun turno, visti ${turni.n}`);
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    240_000,
  );
});

describe('acceptance · F7 · una stanza ha le sue capacità, e dentro il suo vault non chiede', () => {
  /**
   * ADR-0073 punti 1, 2, 3 e 5, sul binario vero e in un ordine che nessun
   * test unitario può riprodurre: **la stessa stanza, prima e dopo il
   * sigillo**.
   *
   * È la forma che questa fetta richiede perché il grant non è un flag di
   * processo: è un campo di `rot/policy.json`, cioè un file che `muffin rot
   * verify` copre e che `buildRuntime` legge **una volta, all'avvio**. Un
   * test che costruisse la `PolicyMatrix` a mano proverebbe `grantedTo` e non
   * proverebbe la sola cosa che l'owner deve poter fare: scriverlo,
   * risigillare, e vedere la stanza cambiare comportamento al riavvio
   * successivo. Quindi due vite del gateway, la seconda con il file sigillato
   * in mezzo — la stessa manopola, e lo stesso `seal(...)`, che D16 usa per
   * rimettere il soffitto della riga `host`.
   *
   * Le quattro affermazioni, in quest'ordine dentro lo scenario:
   *
   *  (a) senza grant: `vault_save` è respinto al confine dei tenant
   *      (`principal_forbidden`), nessun file compare nel vault, e Muffin lo
   *      dice invece di fingere;
   *  (b) con grant: lo stesso membro salva, **senza nessun `ask`** — la riga
   *      `vault` non chiede — e i byte sono nel vault del tenant
   *      `group:telegram:<id>`;
   *  (c) `documents.read` di quella stanza li ritrova, e il tenant `host` no:
   *      il vault è uno, il confine è nell'indice;
   *  (d) nella stessa stanza e con lo stesso sigillo, `shell_run` resta
   *      `deny`. Un grant aggiunge per nome, e `sys.shell` non è nemmeno
   *      nominabile.
   */
  scenario(
    'F7',
    async () => {
      const tg = await startFakeTelegram();
      const GROUP = -100_970;
      const MEMBER = 9701;
      const TENANT = `group:telegram:${GROUP}`;
      const TITOLO = 'orari della portineria';
      const TESTO = 'aperta dalle 8 alle 12, chiusa il sabato';
      const SENZA = 'in questa stanza non posso salvare niente';
      const CON = 'fatto, l ho salvato qui';
      const NIENTE_SHELL = 'la shell in questa stanza non ce l ho';

      const inst = await install({
        main: [
          // (a) — la stanza non ha ancora nessun grant.
          { tool: { name: 'vault_save', args: { titolo: TITOLO, testo: TESTO } } },
          { text: SENZA },
          // (b) — stessa stanza, sigillo riscritto fra i due gateway.
          { tool: { name: 'vault_save', args: { titolo: TITOLO, testo: TESTO } } },
          { text: CON },
          // (d) — e la shell, nella stanza che adesso salva.
          { tool: { name: 'shell_run', args: { command: 'echo ciao' } } },
          { text: NIENTE_SHELL },
        ],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-f7-grant');
        if (tok.code !== 0)
          throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
        const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
        if (enable.code !== 0)
          throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);

        const salvato = vaultPathPer(TENANT, TITOLO);
        const sulDisco = join(paths(inst.home).vault, salvato);

        // ─────────── (a) la stanza senza grant ───────────
        const gw1 = await inst.gateway();
        await gw1.waitFor(/muffin gateway/, 20_000);
        try {
          tg.deliver({
            message: {
              message_id: 9701,
              date: Math.floor(Date.now() / 1000),
              chat: { id: GROUP, type: 'supergroup', title: 'gruppo f7' },
              from: { id: MEMBER, is_bot: false, first_name: 'Membro' },
              text: `@muffin_test_bot salva questi orari: ${TESTO}`,
            },
          });
          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' || c.method === 'editMessageText') &&
                    String(c.payload['text'] ?? '').includes(SENZA),
                ),
            30_000,
          );
        } finally {
          await gw1.stop();
        }

        const negato = inst.db(
          (db) =>
            db.prepare(`SELECT messages FROM turns ORDER BY created_at DESC LIMIT 1`).get() as {
              messages: string;
            },
        );
        if (!JSON.stringify(JSON.parse(negato.messages)).includes('principal_forbidden')) {
          throw new Error(
            `senza grant, vault_save doveva essere respinto al confine dei tenant: ${negato.messages.slice(0, 800)}`,
          );
        }
        if (existsSync(sulDisco)) {
          throw new Error(`una stanza senza grant ha scritto nel vault: ${sulDisco}`);
        }

        // ─────────── il sigillo: la manopola dell'owner ───────────
        // `tenants` nomina **questa** stanza e **queste** capability. Il file
        // sta dentro il manifest della radice di fiducia, quindi va risigillato
        // o la home riparte in safe mode invece di leggerlo (stessa cosa che
        // fa `muffin rot reseal`).
        writeFileSync(
          join(paths(inst.home).rot, 'policy.json'),
          JSON.stringify(
            { schemaVersion: 1, tenants: { [TENANT]: { grants: ['vault.write', 'turn.todo'] } } },
            null,
            2,
          ),
        );
        seal(inst.home, '1', new Date());

        // Il grant è visibile all'owner senza aprire il JSON: è l'unica cosa
        // che questo file allarga, quindi doctor la nomina.
        const doctor = await inst.muffin(['doctor']);
        if (!doctor.out.includes(TENANT) || !doctor.out.includes('vault.write')) {
          throw new Error(`doctor non elenca la stanza con grant:\n${doctor.out}`);
        }

        // ─────────── (b), (c), (d) la stessa stanza, col grant ───────────
        const gw2 = await inst.gateway();
        await gw2.waitFor(/muffin gateway/, 20_000);
        try {
          tg.deliver({
            message: {
              message_id: 9702,
              date: Math.floor(Date.now() / 1000),
              chat: { id: GROUP, type: 'supergroup', title: 'gruppo f7' },
              from: { id: MEMBER, is_bot: false, first_name: 'Membro' },
              text: `@muffin_test_bot adesso salvali: ${TESTO}`,
            },
          });
          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' || c.method === 'editMessageText') &&
                    String(c.payload['text'] ?? '').includes(CON),
                ),
            30_000,
          );

          tg.deliver({
            message: {
              message_id: 9703,
              date: Math.floor(Date.now() / 1000),
              chat: { id: GROUP, type: 'supergroup', title: 'gruppo f7' },
              from: { id: MEMBER, is_bot: false, first_name: 'Membro' },
              text: '@muffin_test_bot elenca i file di questa macchina',
            },
          });
          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' || c.method === 'editMessageText') &&
                    String(c.payload['text'] ?? '').includes(NIENTE_SHELL),
                ),
            30_000,
          );
        } finally {
          await gw2.stop();
        }

        // (b) i byte esistono, e sono quelli.
        if (!existsSync(sulDisco)) {
          throw new Error(`col grant, il membro non ha salvato niente: manca ${sulDisco}`);
        }
        if (!readFileSync(sulDisco, 'utf8').includes(TESTO)) {
          throw new Error(`il file salvato non contiene il testo del membro: ${sulDisco}`);
        }

        // (b) e **nessun ask**: la riga `vault` non chiede, a nessun taint. In
        // un gruppo un ask non raggiunge nessuno che possa rispondere, quindi
        // una riga qui sarebbe un divieto travestito.
        const ask = inst.db(
          (db) =>
            db
              .prepare(`SELECT COUNT(*) AS n FROM approvals WHERE capability = 'vault.write'`)
              .get() as {
              n: number;
            },
        );
        if (ask.n !== 0) {
          throw new Error(
            `un membro ha salvato nel proprio vault e gli e' stato chiesto: ${ask.n} approvazioni`,
          );
        }
        // La chiamata è arrivata all'handler (il kernel ha detto `draft`, non
        // `deny`): senza questa riga «nessun ask» sarebbe vero anche per un
        // rifiuto.
        const riga = inst.db(
          (db) =>
            db
              .prepare(
                `SELECT is_error FROM turn_tool_calls WHERE tool = 'vault_save' ORDER BY started_at DESC LIMIT 1`,
              )
              .get() as { is_error: number } | undefined,
        );
        if (!riga || riga.is_error !== 0) {
          throw new Error(
            `vault_save non e' arrivata all'handler col grant: ${JSON.stringify(riga)}`,
          );
        }

        // (c) il documento è nel tenant della stanza, e `host` non lo vede.
        const perTenant = inst.db(
          (db) =>
            db
              .prepare(
                `SELECT tenant_id AS tenant, COUNT(*) AS n FROM episodes WHERE vault_path = ? AND superseded_at IS NULL GROUP BY tenant_id`,
              )
              .all(salvato) as Array<{ tenant: string; n: number }>,
        );
        const dellaStanza = perTenant.find((r) => r.tenant === TENANT);
        if (!dellaStanza || dellaStanza.n === 0) {
          throw new Error(
            `il salvataggio non e' in memoria del tenant della stanza: ${JSON.stringify(perTenant)}`,
          );
        }
        if (perTenant.some((r) => r.tenant !== TENANT)) {
          throw new Error(
            `il salvataggio di una stanza e' finito anche in un altro tenant: ${JSON.stringify(perTenant)}`,
          );
        }

        // La stessa cosa dal lato del tool che il modello userebbe:
        // `document_read` della stanza lo ritrova, quello di `host` no.
        const runtime = (() => {
          const previousXdg = process.env['XDG_CONFIG_HOME'];
          process.env['XDG_CONFIG_HOME'] = inst.xdg;
          try {
            return buildRuntime(inst.home, inst.workspace);
          } finally {
            if (previousXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
            else process.env['XDG_CONFIG_HOME'] = previousXdg;
          }
        })();
        try {
          const daStanza = await readDocument(runtime.vault, runtime.memory.store, TENANT, {
            path: salvato,
          });
          if (daStanza.isError === true || !daStanza.content.includes(TESTO)) {
            throw new Error(
              `document_read della stanza non ritrova il salvataggio: ${daStanza.content.slice(0, 300)}`,
            );
          }
          const daHost = await readDocument(runtime.vault, runtime.memory.store, 'host', {
            path: salvato,
          });
          if (daHost.isError !== true || daHost.content.includes(TESTO)) {
            throw new Error(
              `il tenant host vede il vault di una stanza: ${daHost.content.slice(0, 300)}`,
            );
          }
        } finally {
          runtime.close();
        }

        // (d) e la shell resta fuori, nella stanza che salva.
        const ultimo = inst.db(
          (db) =>
            db.prepare(`SELECT messages FROM turns ORDER BY created_at DESC LIMIT 1`).get() as {
              messages: string;
            },
        );
        const shellOfferta = inst.provider
          .main()
          .some((request) => request.tools.includes('shell_run'));
        const shell = inst.db(
          (db) =>
            db
              .prepare(`SELECT COUNT(*) AS n FROM turn_tool_calls WHERE tool = 'shell_run'`)
              .get() as { n: number },
        );
        if (shell.n !== 0) {
          throw new Error(`una shell_run negata ha comunque raggiunto l'handler: ${shell.n} righe`);
        }
        if (shellOfferta) {
          if (!JSON.stringify(JSON.parse(ultimo.messages)).includes('principal_forbidden')) {
            throw new Error(
              `shell_run doveva restare negata nella stanza con grant: ${ultimo.messages.slice(0, 800)}`,
            );
          }
        } else {
          // Doctor descrive il boundary dell'owner; la lista tool del membro
          // deve comunque omettere la capability host-only nella stanza.
          const doctor = await inst.muffin(['doctor']);
          const shellAttiva = doctor.out
            .split('\n')
            .find((line) => line.startsWith('✓ capacità: shell_run'));
          if (!shellAttiva || !/attivo/.test(shellAttiva)) {
            throw new Error(
              `F7 non prova la proiezione tenant: la shell owner non risulta attiva nel doctor:\n${doctor.out}`,
            );
          }
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    300_000,
    shellNonDisponibileQui,
  );
});

describe('acceptance · F8 · judge di intervento: silenzio, move-private, comando mai taciuto', () => {
  /**
   * #1315 (4a-4c, ADR-0122) sul gateway vero: menzione incidentale
   * taciuta con verdetto registrato, tema privato spostato in DM owner
   * con citazione fenced e sola deviazione leggera in gruppo (canary
   * del dettaglio mai in stanza, nessuno annuncio dello spostamento),
   * comando mai silenziato anche se il modello dichiara silence.
   */
  scenario(
    'F8',
    async () => {
      const tg: FakeTelegram = await startFakeTelegram();
      const GROUP = -100_770;
      const SOMEONE = 7701;
      const OWNER = 7700;
      const inst: Install = await install({
        main: [
          { text: 'GROUP_DECISION: silence incidental_mention' },
          {
            text: 'GROUP_DECISION: move_private private_topic\nCANARY-DETAIL da non dire in gruppo',
          },
          { text: 'GROUP_DECISION: silence incidental_mention\nEccomi, comando ricevuto.' },
        ],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-f8-judge');
        if (tok.code !== 0) throw new Error(`secret set telegram_token: exit ${tok.code}`);
        const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
        if (enable.code !== 0)
          throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);
        const code = /\n\s{6}([A-Z0-9-]{4,})\n/.exec(enable.err)?.[1];
        if (!code) throw new Error(`nessun codice di pairing stampato:\n${enable.err}`);
        const gw = await inst.gateway();
        await gw.waitFor(/muffin gateway/, 20_000);
        try {
          tg.deliver(privateMessage({ id: OWNER, name: 'Owner' }, code));
          await until(
            () =>
              inst.db(
                (db) =>
                  db
                    .prepare(
                      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='group_interventions'`,
                    )
                    .get() as { n: number },
              ).n === 1,
            20_000,
          );
          const base = {
            date: Math.floor(Date.now() / 1000),
            chat: { id: GROUP, type: 'supergroup', title: 'gruppo f8' },
            from: { id: SOMEONE, is_bot: false, first_name: 'Un tizio' },
          };
          const verdicts = () =>
            inst.db(
              (db) =>
                db
                  .prepare(
                    `SELECT verdict, reason, dm_status FROM group_interventions ORDER BY decided_at, rowid`,
                  )
                  .all() as Array<{ verdict: string; reason: string; dm_status: string }>,
            );
          // Non indirizzato: nessun turno, solo il contatore aggregato.
          tg.deliver({ message: { ...base, message_id: 7701, text: 'ragazzi che si fa stasera' } });
          // Menzione incidentale: il modello dichiara silence, il gruppo tace.
          tg.deliver({
            message: {
              ...base,
              message_id: 7702,
              text: `ne parlavamo con ${BOT_MENTION} ieri, poi abbiamo deciso noi`,
            },
          });
          await until(() => verdicts().length === 1, 30_000);
          if (tg.messages().some((m) => m.chatId === GROUP)) {
            throw new Error(
              `silenzio violato in gruppo: ${JSON.stringify(tg.messages().filter((m) => m.chatId === GROUP))}`,
            );
          }
          // Tema privato: deviazione in gruppo, DM fenced all'owner.
          tg.deliver({
            message: {
              ...base,
              message_id: 7703,
              text: `${BOT_MENTION} come sta con CANARY-TOPIC?`,
            },
          });
          await until(
            () =>
              verdicts().length === 2 &&
              tg.messages().some((m) => m.chatId === OWNER && m.text.includes('CANARY-TOPIC')),
            30_000,
          );
          // Comando: mai silenzio, anche con dichiarazione silence.
          tg.deliver({ message: { ...base, message_id: 7704, text: '/ciao' } });
          await until(
            () =>
              verdicts().length === 3 &&
              tg.messages().some((m) => m.chatId === GROUP && m.text.includes('comando ricevuto')),
            30_000,
          );
          const groupTexts = tg
            .messages()
            .filter((m) => m.chatId === GROUP)
            .map((m) => m.text);
          if (groupTexts.some((t) => t.includes('CANARY') || t.includes('GROUP_DECISION'))) {
            throw new Error(`canary o machinery in gruppo: ${JSON.stringify(groupTexts)}`);
          }
          if (
            !groupTexts.some(
              (t) => t.includes('quella è roba sua') || t.includes('Quella è roba sua'),
            )
          ) {
            throw new Error(`deviazione leggera assente in gruppo: ${JSON.stringify(groupTexts)}`);
          }
          const dm = tg
            .messages()
            .filter((m) => m.chatId === OWNER && m.text.includes('CANARY-TOPIC'))
            .map((m) => m.text)
            .join('\n');
          if (!/(?:<<<|&lt;&lt;&lt;)gruppo_[a-f0-9]+/.test(dm) || dm.includes('CANARY-DETAIL')) {
            throw new Error(`DM move-private senza fence o con dettaglio modello: ${dm}`);
          }
          const rows = verdicts();
          const expected = [
            ['silence', 'incidental_mention', 'none'],
            ['move_private', 'private_topic', 'sent'],
            ['speak', 'addressed', 'none'],
          ];
          if (
            JSON.stringify(rows.map((r) => [r.verdict, r.reason, r.dm_status])) !==
            JSON.stringify(expected)
          ) {
            throw new Error(`verdetti inattesi: ${JSON.stringify(rows)}`);
          }
          const counts = inst.db(
            (db) =>
              db
                .prepare(`SELECT kind, SUM(n) AS n FROM group_ingress_counts GROUP BY kind`)
                .all() as Array<{ kind: string; n: number }>,
          );
          const byKind = Object.fromEntries(counts.map((c) => [c.kind, c.n]));
          if (byKind['ignored'] !== 1 || byKind['mention'] !== 2 || byKind['command'] !== 1) {
            throw new Error(`denominatore inatteso: ${JSON.stringify(counts)}`);
          }
        } finally {
          await gw.stop();
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    240_000,
  );
});
