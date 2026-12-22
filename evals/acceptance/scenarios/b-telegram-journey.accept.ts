import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../../../core/memory/store.js';
import { type Install, install, until } from '../harness.js';
import { annunciaSalto } from '../non-provabile.js';
import { shellNonDisponibileQui } from '../sandbox-host.js';
import { scenario } from '../scenario.js';
import {
  callbackQuery,
  type FakeTelegram,
  privateMessage,
  startFakeTelegram,
} from '../telegram.js';
import { HEADLESS_TURN_TIMEOUT_SECONDS, headlessTestTimeoutMs } from '../turn-budget.js';

/**
 * B/D · Four DAY-1 rows, all BLOCKER for the same reason: the mechanism is in
 * HEAD, and nobody had driven it over the real Telegram surface.
 *
 * `requirements-status.md` names B1, B13, B14 and D12 as blocked purely on a
 * missing acceptance scenario — each row's own text cites the file and line
 * where the mechanism already lives. This file is that missing proof, against
 * `evals/acceptance/telegram.ts`'s fake Bot API server and a real `muffin
 * gateway`, the same seam `b-telegram-pairing.accept.ts` and
 * `e2e-giro-owner.accept.ts` already use.
 *
 * ## Why B1 is not registered through `scenario()`
 *
 * B1 already has a `verde` manifest entry, proven by `b-continuity.accept.ts`
 * — the CLI half of "CLI and Telegram share session and memory", by that
 * file's own admission ("no real Telegram bot is reachable from here"). A
 * second `scenario('B1', …)` call would register a **second** `it()` whose
 * title is the *same* manifest string (`scenario()` always uses
 * `entry(row).title` verbatim) — and `report.ts#verdictFor` treats two
 * vitest results ending in the same manifest title as `rosso-inatteso`
 * ("titolo ambiguo… un verdetto scelto fra questi sarebbe un lancio di
 * moneta"), which would break the CLI scenario's own reporting for no
 * reason. So the Telegram half below is a plain, unmanifested `describe`/
 * `it()` — the same shape `b-telegram-pairing.accept.ts` already uses for
 * B16's pairing proof: it runs, it must stay green, and `report.ts` counts
 * it as "fuori inventario" rather than against a specific row. B13/B14/D12
 * had no manifest entry at all before this slice, so those three *do* go
 * through `scenario()`, with fresh `verde()` entries in `manifest.ts`.
 *
 * ## Two extensions this file leans on
 *
 *  - `evals/acceptance/telegram.ts` gained a `multipart/form-data` reader
 *    (`sendDocument`, B14 needs the real filename and byte count, which a
 *    naive `JSON.parse` on a multipart body silently turns into `{}`), a
 *    `callbackQuery()` update builder (D12's button presses), and a recorded
 *    `messageId` for every message this server creates (needed to tell "the
 *    status line was edited" apart from "a new message was sent", and to
 *    address a callback press at the right bubble).
 *  - `evals/acceptance/provider.ts` gained `ScriptedReply.delayMs` — a named,
 *    minimal test seam (see its own comment) so a scripted round can take
 *    real wall-clock time without a fake clock inside `progress.ts` itself.
 *    B13 is the only scenario that uses it: `progress.ts`'s own throttle
 *    (`MIN_EDIT_MS` = 3s) never reopens if every round trip here answers in
 *    under a millisecond, and without a real gap the *edit* half of "one
 *    message, throttled, edited" would never fire.
 */

const OWNER_ID = 999;
const IMPOSTOR_ID = 555;

/** The Telegram-visible owner id `config.json` records once pairing lands. */
function ownerDalFile(home: string): number | undefined {
  try {
    const c = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as {
      surfaces?: { telegram?: { ownerUserId?: number } };
    };
    return c.surfaces?.telegram?.ownerUserId;
  } catch {
    return undefined;
  }
}

type Gw = Awaited<ReturnType<Install['gateway']>>;

/**
 * The pairing half every scenario below needs, factored out because none of
 * the four rows is *about* pairing (`b-telegram-pairing.accept.ts` already
 * proves that). Sends the right code straight away — a matched pairing code
 * is answered directly by the connector (`connector.ts#tryPair`) and never
 * calls the model, so it does not consume anything off a scenario's own
 * `main` script, unlike a stranger's ordinary text would.
 */
async function pairOwner(inst: Install, tg: FakeTelegram, ownerId: number): Promise<Gw> {
  const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-journey-token');
  if (tok.code !== 0) throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
  const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
  if (enable.code !== 0)
    throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);
  const code = /\n\s{6}([A-Z0-9-]{4,})\n/.exec(enable.err)?.[1];
  if (!code) throw new Error(`nessun codice di pairing stampato:\n${enable.err}`);

  // The gateway reads config exactly once, at boot (`buildRuntime`) — it must
  // start **after** `secret set`/`surface enable` have already landed on disk,
  // or it boots with `surfaces.enabled` not yet naming `telegram` at all and
  // never connects the connector, silently (`cli/surface.ts#connectSurfaces`
  // only pushes a boot line — "telegram: connessa…" — inside the `if
  // (enabled.includes('telegram'))` branch; nothing else on this path throws).
  const gw = await inst.gateway();
  await gw.waitFor(/muffin gateway/, 20_000);
  tg.deliver(privateMessage({ id: ownerId, name: 'Owner' }, code));
  await until(() => ownerDalFile(inst.home) === ownerId, 20_000);
  if (ownerDalFile(inst.home) !== ownerId) {
    throw new Error(`owner atteso ${ownerId}, trovato ${String(ownerDalFile(inst.home))}`);
  }
  return gw;
}

/** Same shape as `d-capability.accept.ts`'s `plantTier3Episode`, at tier 2 — D12 needs an ask whose taint is shown but not exceeded (the `host` row's ceiling of 2). */
function plantTier2Episode(home: string, threadKey: string): void {
  const db = new DatabaseCtor(join(home, 'muffin.db'));
  try {
    new MemoryStore(db).addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey,
      role: 'user',
      kind: 'message',
      content: 'nota interna: promemoria di gruppo su una faccenda qualsiasi',
      trustTier: 2,
      createdAt: new Date().toISOString(),
    });
  } finally {
    db.close();
  }
}

/**
 * The visible text of one outbound call: legacy `text`, or a rich payload.
 *
 * `editMessageRichText` reaches the wire as `editMessageText` carrying
 * `rich_message` instead of `text` (`connectors/telegram/api.ts`), so the
 * discriminator is the payload key, never the method name.
 */
const testoDi = (c: { method: string; payload: Record<string, unknown> }): string =>
  c.payload['rich_message'] !== undefined
    ? JSON.stringify(c.payload['rich_message'])
    : String(c.payload['text'] ?? '');

/** Un blocco `rich_message`: basta per leggere `details` e la risposta. */
type Block = { type: string; summary?: string; blocks?: unknown[] };

describe('acceptance · B1 Telegram · cronologia privata tra le superfici associate', () => {
  // The paired terminal reads the owner conversation. A disposable run has
  // its own session and receives no evidence from that conversation.
  it(
    'la cronologia del DM è disponibile nella sessione owner e separata dai run usa e getta',
    async () => {
      const tg = await startFakeTelegram();
      const inst = await install({
        main: [
          { text: 'certo, il tuo animale preferito da oggi è il tasso' },
          { text: 'sì, il tasso, me lo avevi detto tu su Telegram' },
          { text: 'In questa sessione non ho un appunto.' },
        ],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const gw = await pairOwner(inst, tg, OWNER_ID);
        try {
          tg.deliver(
            privateMessage({ id: OWNER_ID, name: 'Owner' }, 'il mio animale preferito è il tasso'),
          );
          await until(() => tg.messages().some((m) => m.text.includes('tasso')), 20_000);

          // The construction claim, checked directly rather than inferred:
          // `connectors/telegram/connector.ts` opens the session with the key
          // `identify` computed, which for the owner's DM is exactly `owner`
          // — never a literal written in the connector (ADR-0056).
          const turnRow = inst.db(
            (db) =>
              db
                .prepare(
                  `SELECT session_id, tenant, surface FROM turns ORDER BY created_at DESC LIMIT 1`,
                )
                .get() as { session_id: string; tenant: string; surface: string } | undefined,
          );
          if (!turnRow) throw new Error('nessun turno dopo il messaggio Telegram');
          if (turnRow.session_id !== 'owner') {
            throw new Error(
              `session_id atteso "owner", trovato ${JSON.stringify(turnRow.session_id)}`,
            );
          }
          if (turnRow.tenant !== 'host' || turnRow.surface !== 'telegram') {
            throw new Error(
              `tenant/surface inattesi sul turno Telegram: ${JSON.stringify(turnRow)}`,
            );
          }
        } finally {
          await gw.stop();
        }

        const ask = (...session: string[]) =>
          inst.muffin([
            'run',
            ...session,
            '--timeout',
            String(HEADLESS_TURN_TIMEOUT_SECONDS),
            'qual è il mio animale preferito?',
          ]);
        const paired = await ask('--session', 'owner');
        expect(paired.code, paired.err).toBe(0);
        expect(inst.provider.main().at(-1)?.transcript).toContain(
          'il mio animale preferito è il tasso',
        );

        const separate = await ask();
        expect(separate.code, separate.err).toBe(0);
        const sent = inst.provider.main().at(-1);
        expect(sent?.transcript).toContain('qual è il mio animale preferito?');
        expect(sent?.transcript).not.toContain('tasso');
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    headlessTestTimeoutMs(2),
  );
});

describe('acceptance · B13 · la trascrizione del turno su Telegram', () => {
  /**
   * Since 03/09/2026 the steps live in one message per segment, never
   * deleted (`docs/evidence/dogfood-superfici-2026-09-03.md` §5.1). Since
   * 04/09/2026 (`docs/evidence/turno-sospendibile.md`) the real answer joins
   * that **same** message instead of arriving as a second `sendMessage`
   * beside it — the two-bubble defect measured on the owner's own chat: a
   * stray message id sitting between the question and the answer on every
   * turn that used a tool.
   *
   * Falsifier: delete the `seg.messageId === null` branch in
   * `transcript.ts#sendSegment` (always call `sendMessage`) and the "exactly
   * one create" assertion below breaks. Delete the `await transcript.stop()`
   * in `connector.ts` and the "no live counter left" assertion breaks. Put a
   * `deleteMessage` back into `stop()` and the "never deleted" one does.
   * Drop the `handoff` branch of `deliverTo`'s plan in `connector.ts` and the
   * "exactly one sendMessage total" / "the answer is the transcript's own
   * last edit" assertions below break — the answer goes back to being a
   * second, separate `sendMessage`.
   */
  scenario(
    'B13',
    async () => {
      const tg = await startFakeTelegram();
      const inst = await install({
        main: [
          { tool: { name: 'memory_search', args: { query: 'appunti di ieri' } } },
          // Delayed on purpose — see this file's own docstring on
          // `ScriptedReply.delayMs`: without a real gap, every `TurnEvent`
          // here fires inside the *first* MIN_EDIT_MS window and coalesces
          // into one send, and the edit this scenario exists to prove would
          // never happen.
          { tool: { name: 'memory_search', args: { query: 'appunti di oggi' } }, delayMs: 3_500 },
          { text: 'fatto, ecco il resoconto: niente di nuovo da ieri a oggi', delayMs: 3_500 },
        ],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        const gw = await pairOwner(inst, tg, OWNER_ID);
        try {
          tg.deliver(
            privateMessage({ id: OWNER_ID, name: 'Owner' }, 'fammi un resoconto dei miei appunti'),
          );
          // The answer now lands as an edit, not a fresh `sendMessage` —
          // `tg.messages()` only ever sees genuinely new messages
          // (`evals/acceptance/telegram.ts`'s own contract), so this scenario
          // waits on `tg.sent()` directly instead.
          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' ||
                      c.method === 'editMessageText' ||
                      c.method === 'editMessageRichText' ||
                      c.method === 'sendRichMessage') &&
                    testoDi(c).includes('niente di nuovo da ieri a oggi'),
                ),
            30_000,
          );

          // Option B: the process rides the ephemeral draft — never a
          // persistent transcript message. The turn's one durable message is
          // a fresh rich send whose `details` block collapses the process.
          const sent = tg.sent();
          const drafts = sent.filter((c) => c.method === 'sendMessageDraft');
          expect(drafts.map(testoDi).join('\n')).toContain('sto lavorando');
          expect(drafts.every((c) => c.payload['can_stop'] === true)).toBe(true);
          expect(JSON.stringify(drafts)).not.toMatch(/Processo|appunti di ieri|appunti di oggi/);

          // Exactly two durable creates in the whole scenario: the pairing
          // confirmation plus the turn's one final message.
          const allCreates = sent.filter(
            (c) => c.method === 'sendMessage' || c.method === 'sendRichMessage',
          );
          if (allCreates.length !== 2) {
            throw new Error(
              `attesi esattamente 2 sendMessage in tutto lo scenario (pairing + risposta), trovati ${allCreates.length}:\n` +
                JSON.stringify(allCreates, null, 2),
            );
          }
          if (
            sent.some((c) => c.method === 'editMessageText' || c.method === 'editMessageRichText')
          ) {
            throw new Error(
              `un edit persistente su questo turno — in DM il processo non è mai un messaggio:\n${JSON.stringify(sent, null, 2)}`,
            );
          }
          if (sent.some((c) => c.method === 'deleteMessage')) {
            throw new Error(`qualcosa è stato cancellato:\n${JSON.stringify(sent, null, 2)}`);
          }

          const finaleCall = allCreates.find(
            (c) =>
              (c.payload['rich_message'] as { blocks?: Block[] } | undefined)?.blocks !==
                undefined && testoDi(c).includes('niente di nuovo da ieri a oggi'),
          );
          if (finaleCall === undefined) {
            throw new Error(
              `la risposta non è arrivata come un solo messaggio a blocchi:\n${JSON.stringify(allCreates, null, 2)}`,
            );
          }
          const blocks =
            (finaleCall.payload['rich_message'] as { blocks?: Block[] } | undefined)?.blocks ?? [];
          expect(blocks.some((b) => b.type === 'details')).toBe(false);
          expect(JSON.stringify(blocks)).not.toMatch(/Processo|appunti di ieri|appunti di oggi|⏳/);
        } finally {
          await gw.stop();
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    90_000,
  );
});

describe('acceptance · B14 · un allegato reale su Telegram', () => {
  /**
   * Falsifier: change `agent/tools/deliver.ts`'s handler to report
   * `outcome.delivered` unconditionally as success without ever calling
   * `deps.deliverFile`, and the `sendDocument` assertion below breaks — no
   * call would ever reach the fake server, `tg.documents()` would stay empty.
   */
  scenario(
    'B14',
    async () => {
      const tg = await startFakeTelegram();
      const inst = await install({
        main: [
          { tool: { name: 'send_file', args: { path: 'report.txt', caption: 'ecco il report' } } },
          { text: "fatto, te l'ho mandato come allegato" },
        ],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        // The file lives where `fs_write` would put it — the project working
        // directory. Before G4 `send_file` looked only in the vault, so this
        // scenario had to place the file there and proved the opposite of the
        // product promise; the workspace root is now the first read scope.
        const content = 'resoconto acceptance B14 — '.repeat(50);
        writeFileSync(join(inst.workspace, 'report.txt'), content, 'utf8');
        const expectedBytes = Buffer.byteLength(content, 'utf8');

        const gw = await pairOwner(inst, tg, OWNER_ID);
        try {
          tg.deliver(
            privateMessage({ id: OWNER_ID, name: 'Owner' }, 'mandami il report.txt come allegato'),
          );
          // The text answer follows a tool call (`send_file`), so it lands as
          // an edit of that tool's own transcript message, not a fresh
          // `sendMessage` (B13's merge, `connector.ts#deliverTo`) — wait on
          // `tg.sent()` directly rather than `tg.messages()`.
          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' ||
                      c.method === 'editMessageText' ||
                      c.method === 'editMessageRichText' ||
                      c.method === 'sendRichMessage') &&
                    testoDi(c).includes("l'ho mandato come allegato"),
                ),
            30_000,
          );

          const docs = tg.documents();
          if (docs.length !== 1) {
            throw new Error(
              `atteso esattamente 1 sendDocument, trovati ${docs.length}: ${JSON.stringify(tg.sent(), null, 2)}`,
            );
          }
          const doc = docs[0]!;
          if (doc.chatId !== OWNER_ID)
            throw new Error(`sendDocument sulla chat sbagliata: ${JSON.stringify(doc)}`);
          if (doc.filename !== 'report.txt')
            throw new Error(
              `filename atteso "report.txt", trovato ${JSON.stringify(doc.filename)}`,
            );
          if (doc.bytes !== expectedBytes) {
            throw new Error(
              `byte attesi ${expectedBytes}, arrivati ${doc.bytes} — il file non è arrivato per intero`,
            );
          }
          if (doc.caption !== 'ecco il report')
            throw new Error(
              `caption attesa "ecco il report", trovata ${JSON.stringify(doc.caption)}`,
            );

          // And the durable record agrees: the tool itself reported success,
          // never "inviato" on a delivery that failed (`deliver.ts`'s own point).
          const turnRow = inst.db(
            (db) =>
              db.prepare(`SELECT messages FROM turns ORDER BY created_at DESC LIMIT 1`).get() as
                | { messages: string }
                | undefined,
          );
          if (!turnRow || !turnRow.messages.includes('inviato: report.txt')) {
            throw new Error(`il turno non registra "inviato: report.txt": ${turnRow?.messages}`);
          }
        } finally {
          await gw.stop();
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    60_000,
  );

  it('keeps send_file through later tool discovery and delivers the verified bytes once (#469)', async () => {
    const tg = await startFakeTelegram();
    const name = 'report.txt';
    const content = 'Muffin synthetic receipt 469 — 21\n';
    const inst = await install({
      compiled: true,
      env: { MUFFIN_EXEC_LOCAL: '' },
      main: [
        // Another selection once evicted send_file. Include a search miss too.
        ...['send_file', 'http_get', 'zyxwxy'].map((query) => ({
          tool: { name: 'capability_search', args: { query, max_results: 1 } },
        })),
        { tool: { name: 'fs_write', args: { path: name, content } } },
        { tool: { name: 'fs_read', args: { path: name } } },
        { tool: { name: 'send_file', args: { path: name } } },
        { text: 'Synthetic transfer complete' },
      ],
    });
    try {
      const gw = await pairOwner(inst, tg, OWNER_ID);
      try {
        tg.deliver(
          privateMessage(
            { id: OWNER_ID },
            'Crea report.txt con il totale 21, controllalo e mandami il file.',
          ),
        );
        const delivered = () =>
          inst.db(
            (db) =>
              db
                .prepare(
                  "SELECT id FROM turns WHERE surface='telegram' AND status='done' AND delivery='sent'",
                )
                .get() as { id: string } | undefined,
          );
        await until(() => delivered() !== undefined, 45_000);
        const turn = delivered();
        if (!turn) throw new Error('Missing delivered Work');
        const calls = inst.provider.main();
        expect(calls).toHaveLength(7);
        // A scripted provider can request a hidden tool. Inspect the schemas
        // offered on each request separately from its simulated choices.
        expect(calls[0]?.tools).toEqual(
          expect.arrayContaining(['capability_search', 'fs_read', 'fs_write']),
        );
        for (const request of calls.slice(1)) expect(request.tools).toContain('send_file');
        for (const request of calls.slice(2)) expect(request.tools).toContain('http_get');
        expect(calls[3]?.tools).toContain('fs_write');
        expect(calls[4]?.tools).toContain('fs_read');
        const ledger = inst.db((db) =>
          db
            .prepare(
              'SELECT tool, is_error, content FROM turn_tool_calls WHERE turn_id=? ORDER BY rowid',
            )
            .all(turn.id),
        );
        expect(ledger).toMatchObject([
          ...['send_file', 'http_get', 'No authorized hidden capability'].map((result) => ({
            tool: 'capability_search',
            is_error: 0,
            content: expect.stringContaining(result),
          })),
          { tool: 'fs_write', is_error: 0 },
          { tool: 'fs_read', is_error: 0, content: expect.stringContaining(content.trim()) },
          { tool: 'send_file', is_error: 0 },
        ]);
        expect(readFileSync(join(inst.workspace, name))).toEqual(Buffer.from(content));
        expect(tg.documents()).toMatchObject([
          { filename: name, chatId: OWNER_ID, bytes: Buffer.byteLength(content) },
        ]);
        const uploads = tg.sent().filter((m) => m.method === 'sendDocument');
        expect(uploads.map((upload) => upload.files?.document?.body)).toEqual([
          Buffer.from(content),
        ]);
      } finally {
        await gw.stop();
      }
    } finally {
      await inst.cleanup();
      await tg.close();
    }
  }, 90_000);
});

describe('acceptance · D12 · ASK su Telegram, dai pulsanti alla riga consumata', () => {
  function readCardText(html: string): string {
    // Read the captured Bot API markup as an inert DOM. Preformatted text
    // retains its newlines and whitespace, including between fragments.
    return parseHTML(`<html><body>${html}</body></html>`).document.body.textContent ?? '';
  }

  function checkShellCard(
    text: string,
    expected: {
      command: string;
      workspace: string;
      cwd: string;
      seconds: number;
    },
  ): void {
    const label = 'Comando (JSON):\n';
    const start = text.indexOf(label);
    expect(start, 'the card labels the exact command as JSON').toBeGreaterThanOrEqual(0);
    expect(JSON.parse(text.slice(start + label.length))).toBe(expected.command);
    const beforeCommand = text.slice(0, start);
    for (const line of [
      'Vuoi che esegua questo comando?',
      `Cartella di lavoro: ${JSON.stringify(expected.workspace)}`,
      `Comando eseguito da: ${JSON.stringify(expected.cwd)}`,
      `Tempo massimo: ${expected.seconds} s`,
      'Il checkpoint, se disponibile, copre solo i file inclusi della cartella di lavoro.',
      '.git, node_modules, repository annidati e file oltre 5 MiB restano esclusi da /annulla.',
      'Oltre 100000 file rilevati o 1 GiB di file inclusi, il checkpoint non viene creato.',
    ]) {
      expect(beforeCommand).toContain(line);
    }
  }

  /**
   * The card must present the parsed command and its canonical runtime context
   * before consent. The impostor cannot decide; the owner resumes exactly one
   * real tool execution and the same transcript receives the receipt.
   */
  scenario(
    'D12',
    async () => {
      const tg = await startFakeTelegram();
      const inst = await install({
        main: [
          { tool: { name: 'memory_search', args: { query: 'nota interna' } } },
          {
            tool: {
              name: 'shell_run_write',
              args: { command: 'echo ciao', cwd: 'notes', description: 'stampa la parola ciao' },
            },
          },
          // The runtime applies the saved command on consent. The model can
          // report its result in its next request without issuing it again.
          { text: 'fatto, il comando ha risposto ciao' },
        ],
        env: { MUFFIN_GATEWAY_TICK_MS: '200' },
      });
      try {
        // `shell_run_write` dal 06/09 (ADR-0074 punto 4): è la corsia che chiede.
        // Taint 2 ("gruppo/sconosciuto"), inside `sys.shell.write`'s row ceiling —
        // enough to make the ASK show a taint reason without tripping
        // `taint_exceeded` into an outright deny.
        plantTier2Episode(inst.home, 'fixture-d12');
        const workspace = realpathSync(inst.workspace);
        const cwd = join(workspace, 'notes');
        mkdirSync(cwd);

        const gw = await pairOwner(inst, tg, OWNER_ID);
        try {
          tg.deliver(
            privateMessage(
              { id: OWNER_ID, name: 'Owner' },
              'leggi le mie note e poi esegui echo ciao',
            ),
          );

          // The ASK: the turn's own message, with an inline keyboard —
          // distinct from the pairing confirmation already in `tg.sent()`.
          // Dal 2026-09-29 la domanda vive sul messaggio del turno (la
          // tastiera non sta su una bozza effimera), non su una bolla a parte.
          await until(
            () =>
              tg
                .sent()
                .some((c) => c.method === 'sendMessage' && c.payload['reply_markup'] !== undefined),
            20_000,
          );
          const askCall = tg
            .sent()
            .find((c) => c.method === 'sendMessage' && c.payload['reply_markup'] !== undefined);
          if (!askCall) throw new Error('nessun messaggio ASK con tastiera trovato');
          const askText = testoDi(askCall);
          const html =
            (askCall.payload['rich_message'] as { html?: string } | undefined)?.html ??
            String(askCall.payload['text'] ?? '');
          const visible = readCardText(html);
          checkShellCard(visible, { command: 'echo ciao', workspace, cwd, seconds: 120 });
          expect(visible).toContain("questo turno c'è contenuto preso dal web o da un gruppo");
          // 03/09: the model's own account of the command, above it — and
          // never *inside* the argument line, where it would read as a
          // parameter of the command rather than a sentence about it.
          if (!askText.includes('stampa la parola ciao'))
            throw new Error(`l'ASK non mostra cosa fa il comando:\n${askText}`);
          if (askText.includes('description:'))
            throw new Error(`la description è finita fra gli argomenti:\n${askText}`);
          if (
            /taint/i.test(askText) ||
            askText.includes('sys.shell') ||
            askText.includes('livello 3')
          )
            throw new Error(`l'ASK mostra gergo del kernel:\n${askText}`);
          const askMessageId = askCall.messageId;
          if (askMessageId === undefined)
            throw new Error('il messaggio ASK non ha un id registrato');

          type Keyboard = {
            inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
          };
          const keyboard = askCall.payload['reply_markup'] as Keyboard;
          const okButton = keyboard.inline_keyboard
            .flat()
            .find((b) => b.callback_data.startsWith('ok:'));
          if (!okButton)
            throw new Error(`nessun pulsante "ok:" nella tastiera:\n${JSON.stringify(keyboard)}`);
          const approvalId = okButton.callback_data.slice('ok:'.length);

          // === the negative first: an impostor's press decides nothing =====
          tg.deliver(
            callbackQuery({ id: IMPOSTOR_ID, name: 'Impostore' }, `ok:${approvalId}`, {
              messageId: askMessageId,
              chatId: OWNER_ID,
              text: askText,
            }),
          );
          // No durable signal an impostor's press *should* move — poll a fixed
          // window instead of a condition, then check the row never moved.
          await new Promise((r) => setTimeout(r, 1_500));
          const afterImpostor = inst.db(
            (db) =>
              db
                .prepare(`SELECT decision, consumed_at FROM approvals WHERE id = ?`)
                .get(approvalId) as
                | { decision: string | null; consumed_at: string | null }
                | undefined,
          );
          if (!afterImpostor) throw new Error(`nessuna riga approvals per ${approvalId}`);
          if (afterImpostor.decision !== null) {
            throw new Error(
              `il click dell'impostore ha deciso l'approvazione: ${JSON.stringify(afterImpostor)}`,
            );
          }

          // === now the owner's press ========================================
          tg.deliver(
            callbackQuery({ id: OWNER_ID, name: 'Owner' }, `ok:${approvalId}`, {
              messageId: askMessageId,
              chatId: OWNER_ID,
              text: askText,
            }),
          );

          // The resumed turn's answer follows a tool call, so it joins that
          // tool's own transcript message as an edit (B13's merge,
          // `connector.ts#deliverTo`) rather than arriving as a fresh
          // `sendMessage` — wait on `tg.sent()` directly.
          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' ||
                      c.method === 'editMessageText' ||
                      c.method === 'editMessageRichText' ||
                      c.method === 'sendRichMessage') &&
                    testoDi(c).includes('ha risposto ciao'),
                ),
            30_000,
          );

          const finalRow = inst.db(
            (db) =>
              db
                .prepare(`SELECT decision, consumed_at FROM approvals WHERE id = ?`)
                .get(approvalId) as
                | { decision: string | null; consumed_at: string | null }
                | undefined,
          );
          if (!finalRow)
            throw new Error(`nessuna riga approvals per ${approvalId} dopo l'approvazione`);
          if (finalRow.decision !== 'allow')
            throw new Error(
              `decision attesa "allow", trovata ${JSON.stringify(finalRow.decision)}`,
            );
          if (finalRow.consumed_at === null)
            throw new Error(
              'la riga approvals non risulta mai consumata dopo la ripresa del turno',
            );
          const shellResults = inst.db((db) =>
            db
              .prepare(
                "SELECT is_error, content FROM turn_tool_calls WHERE tool = 'shell_run_write'",
              )
              .all(),
          ) as Array<{ is_error: number; content: string }>;
          if (
            shellResults.length !== 1 ||
            shellResults[0]?.is_error !== 0 ||
            !shellResults[0].content.includes('\nciao\n')
          ) {
            throw new Error('the approved shell did not record exactly one successful output');
          }

          // The button press itself got answered (`answerCallbackQuery`) —
          // the client is never left with a spinner.
          if (!tg.sent().some((c) => c.method === 'answerCallbackQuery')) {
            throw new Error('nessun answerCallbackQuery registrato dopo il click');
          }

          // === docs/evidence/forma-delle-superfici-2026-09-03.md §7, esteso ===
          //
          // Il resto dello scenario si fermava qui, prima di questa slice: mai
          // un'asserzione su cosa appare **fra** l'approvazione risolta e la
          // risposta finale, perché prima non appariva niente da asserire. Le
          // due righe sotto sono lo STAND-IN dichiarato dal brief: `tg` è il
          // fake Bot API dell'harness di accettazione, non un client reale —
          // vedi `docs/development/ORCHESTRATION.md` §"A stand-in cannot close a row the
          // owner can see" e il report di questa slice.
          //
          // (a) La tastiera del messaggio ASK sparisce per costruzione, non
          // per omissione: una chiamata esplicita a `editMessageReplyMarkup`
          // con `reply_markup: { inline_keyboard: [] } — mai un'assunzione sul
          // comportamento (non documentato) di `editMessageText` senza
          // `reply_markup` (§4.4 della memo).
          const tastieraTolta = tg
            .sent()
            .find(
              (c) =>
                c.method === 'editMessageReplyMarkup' &&
                Number(c.payload['message_id']) === askMessageId,
            );
          if (!tastieraTolta) {
            throw new Error(
              'nessun editMessageReplyMarkup esplicito sul messaggio ASK dopo la decisione',
            );
          }
          const tastieraVuota = tastieraTolta.payload['reply_markup'] as Keyboard | undefined;
          if (
            !Array.isArray(tastieraVuota?.inline_keyboard) ||
            tastieraVuota.inline_keyboard.length !== 0
          ) {
            throw new Error(
              `reply_markup non è una tastiera esplicitamente vuota: ${JSON.stringify(tastieraTolta.payload)}`,
            );
          }

          // (b) La domanda è un passo del turno: il processo del turno ripreso
          // — la riga di attesa risolta e il tool eseguito — arriva
          // collassato nel `details` dello **stesso** messaggio che portava la
          // tastiera. Nessuna riga di attesa congelata, nessuna seconda bolla:
          // il verdetto è nello stesso vocabolario di ogni altro passo
          // (`transcript.ts`'s `resolveAsk`) e la risposta finale è un edit di
          // quel messaggio, non un invio nuovo.
          const finalCall = tg
            .sent()
            .find(
              (c) =>
                (c.method === 'sendMessage' ||
                  c.method === 'sendRichMessage' ||
                  c.method === 'editMessageText' ||
                  c.method === 'editMessageRichText') &&
                (c.payload['rich_message'] as { blocks?: Block[] } | undefined)?.blocks !==
                  undefined &&
                testoDi(c).includes('ha risposto ciao'),
            );
          if (finalCall === undefined) {
            throw new Error(
              'la risposta finale non è arrivata come un solo messaggio a blocchi:\n' +
                JSON.stringify(
                  tg.sent().map((c) => ({
                    method: c.method,
                    messageId: c.messageId,
                    payloadMessageId: c.payload['message_id'],
                    hasAnswer: testoDi(c).includes('ha risposto ciao'),
                    hasBlocks:
                      (c.payload['rich_message'] as { blocks?: unknown } | undefined)?.blocks !==
                      undefined,
                    keys: Object.keys(c.payload),
                  })),
                  null,
                  2,
                ),
            );
          }
          if (Number(finalCall.payload['message_id'] ?? finalCall.messageId) !== askMessageId) {
            throw new Error(
              `la risposta finale è un messaggio nuovo invece di un edit di quello della domanda: ` +
                `ask=${askMessageId} final=${JSON.stringify(finalCall.payload['message_id'] ?? finalCall.messageId)}`,
            );
          }
          const blocks =
            (finalCall.payload['rich_message'] as { blocks?: Block[] } | undefined)?.blocks ?? [];
          const details = blocks.find((b) => b.type === 'details');
          expect(details?.summary).toBe('Approvazioni');
          if (details === undefined) throw new Error('missing approval receipt');
          const processText = JSON.stringify(details.blocks);
          if (processText.includes('aspetto la tua approvazione')) {
            throw new Error(`la riga di attesa resta congelata a turno concluso:\n${processText}`);
          }
          if (!processText.includes('comando: consentito')) {
            throw new Error(`il verdetto non compare, risolto, nel processo:\n${processText}`);
          }
          if (processText.includes('sys.shell')) {
            throw new Error(`il processo mostra ancora l'id della capability:\n${processText}`);
          }
          expect(processText).toContain('echo ciao');
          expect(processText).not.toContain('eseguo un comando:');
          expect(JSON.stringify(blocks[0])).toContain('ha risposto ciao');
          // (c) La risposta finale è fuori dal `details`, e in un solo
          // messaggio: quello della domanda, editato.
          const answerText = JSON.stringify(blocks.filter((b) => b.type !== 'details'));
          if (!answerText.includes('ha risposto ciao')) {
            throw new Error(`la risposta finale non è fuori dal details:\n${answerText}`);
          }
          const risposte = tg
            .sent()
            .filter(
              (c) =>
                (c.method === 'sendMessage' ||
                  c.method === 'sendRichMessage' ||
                  c.method === 'editMessageText' ||
                  c.method === 'editMessageRichText') &&
                testoDi(c).includes('ha risposto ciao'),
            );
          // Più edit dello stesso messaggio vanno bene — è lo streaming che si
          // posa e poi la consegna che lo ripiega. Ciò che non deve esistere è
          // un **secondo** messaggio con la risposta.
          const idDellaRisposta = new Set(
            risposte.map((c) => Number(c.payload['message_id'] ?? c.messageId)),
          );
          if (idDellaRisposta.size !== 1 || !idDellaRisposta.has(askMessageId)) {
            throw new Error(
              `la risposta ha toccato messaggi diversi da quello della domanda: ${JSON.stringify([...idDellaRisposta])} vs ask=${askMessageId}`,
            );
          }
        } finally {
          await gw.stop();
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    90_000,
    shellNonDisponibileQui,
  );

  it('preserves every part of a long shell approval and the approved result', async (ctx) => {
    const unavailable = shellNonDisponibileQui();
    if (unavailable !== null) {
      annunciaSalto('D12 long shell approval', unavailable, (reason) =>
        process.stderr.write(reason),
      );
      ctx.skip();
      return;
    }
    const output = `${'fixture <&>  '.repeat(700)}FINE-NOTA`;
    const command = `printf '%s\\n' '${output}'`;
    const tg = await startFakeTelegram();
    const inst = await install({
      main: [
        { tool: { name: 'shell_run_write', args: { command, cwd: 'notes', timeout_ms: 20_000 } } },
        { text: 'risultato sintetico lungo ricevuto' },
      ],
      env: { MUFFIN_GATEWAY_TICK_MS: '200' },
    });
    try {
      const workspace = realpathSync(inst.workspace);
      const cwd = join(workspace, 'notes');
      mkdirSync(cwd);
      const gw = await pairOwner(inst, tg, OWNER_ID);
      try {
        const prefix = '<pre><code>⟦';
        const suffix = '⟧</code></pre>';
        const fragments = () =>
          tg
            .sent()
            .filter(
              (call) =>
                call.method === 'sendMessage' &&
                String(call.payload['text'] ?? '').startsWith(prefix),
            );
        tg.deliver(
          privateMessage({ id: OWNER_ID, name: 'Owner' }, 'stampa la nota sintetica lunga'),
        );
        await until(
          () => fragments().some((call) => call.payload['reply_markup'] !== undefined),
          20_000,
        );
        const pieces = fragments();
        expect(pieces.length).toBeGreaterThan(1);
        const reconstructed = pieces
          .map((piece) => {
            const html = String(piece.payload['text']);
            expect(html.endsWith(suffix)).toBe(true);
            return readCardText(html).slice(1, -1);
          })
          .join('');
        checkShellCard(reconstructed, { command, workspace, cwd, seconds: 20 });
        const last = pieces.at(-1);
        expect(pieces.filter((piece) => piece.payload['reply_markup'] !== undefined)).toEqual([
          last,
        ]);
        const keyboard = last?.payload['reply_markup'] as
          | {
              inline_keyboard?: Array<Array<{ callback_data: string }>>;
            }
          | undefined;
        const approval = keyboard?.inline_keyboard
          ?.flat()
          .find((button) => button.callback_data.startsWith('ok:'));
        if (approval === undefined || last?.messageId === undefined)
          throw new Error('long approval is missing its final consent button');
        tg.deliver(
          callbackQuery({ id: OWNER_ID, name: 'Owner' }, approval.callback_data, {
            messageId: last.messageId,
            chatId: OWNER_ID,
            text: String(last.payload['text']),
          }),
        );
        await until(
          () =>
            tg.sent().some((call) => testoDi(call).includes('risultato sintetico lungo ricevuto')),
          30_000,
        );
        const results = inst.db((db) =>
          db
            .prepare("SELECT is_error, content FROM turn_tool_calls WHERE tool = 'shell_run_write'")
            .all(),
        ) as Array<{ is_error: number; content: string }>;
        expect(results).toHaveLength(1);
        expect(results[0]?.is_error).toBe(0);
        expect(results[0]?.content.split('\n')).toContain(output);
      } finally {
        await gw.stop();
      }
    } finally {
      await inst.cleanup();
      await tg.close();
    }
  }, 90_000);
});

describe('acceptance · #746 · una seconda approvazione in un turno ripreso resta azionabile', () => {
  /**
   * Falsificatore del difetto: senza la guardia in `resumeStream.stop`
   * (`waiting` con barriera `approval:<id>` → la trascrizione resta viva), la
   * seconda domanda perde la tastiera alla sospensione e il click non risolve
   * più niente: l'`until` sulla seconda domanda o sulla risposta finale scade.
   *
   * A workspace read raises taint before the two URL reads. The model-chosen
   * paths require approval and the loopback target is rejected before the
   * network request. D12 separately covers shell output.
   *
   * La prima sospende il turno fresco; il click lo riprende; il modello chiede
   * la seconda lettura; la lane finalizza l'AttachStream sull'esito sospeso; la
   * domanda deve restare sullo **stesso messaggio** con la tastiera viva, e il
   * secondo click deve chiudere il turno.
   */
  it('#746 doppia approvazione: la seconda domanda vive sullo stesso messaggio, la tastiera sopravvive alla sospensione, il turno riprende e chiude', async () => {
    const tg = await startFakeTelegram();
    const firstRead = {
      tool: { name: 'http_get', args: { url: 'http://127.0.0.1:1/first-approval' } },
    };
    const secondRead = {
      tool: { name: 'http_get', args: { url: 'http://127.0.0.1:1/second-approval' } },
    };
    const inst = await install({
      main: [
        { tool: { name: 'fs_read', args: { path: 'resources.txt' } } },
        firstRead,
        firstRead,
        secondRead,
        secondRead,
        { text: 'entrambe le letture sono terminate' },
      ],
      env: { MUFFIN_GATEWAY_TICK_MS: '200' },
    });
    try {
      writeFileSync(join(inst.workspace, 'resources.txt'), 'Synthetic research notes.', 'utf8');
      const gw = await pairOwner(inst, tg, OWNER_ID);
      try {
        type Tastiera = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
        const tastieraViva = (c: { payload: Record<string, unknown> }): boolean => {
          const kb = (c.payload['reply_markup'] as Tastiera | undefined)?.inline_keyboard;
          return Array.isArray(kb) && kb.length > 0;
        };
        const idDi = (c: {
          messageId?: number;
          payload: Record<string, unknown>;
        }): number | undefined =>
          typeof c.payload['message_id'] === 'number'
            ? (c.payload['message_id'] as number)
            : c.messageId;
        const ultimaDomanda = () =>
          tg
            .sent()
            .filter((c) => tastieraViva(c) && testoDi(c).includes('⚠'))
            .at(-1);
        const okDi = (c: { payload: Record<string, unknown> }): string => {
          const bottoni = ((c.payload['reply_markup'] as Tastiera).inline_keyboard ?? []).flat();
          const ok = bottoni.find((b) => b.callback_data.startsWith('ok:'));
          if (!ok)
            throw new Error(`nessun pulsante ok: ${JSON.stringify(c.payload['reply_markup'])}`);
          return ok.callback_data;
        };

        tg.deliver(privateMessage({ id: OWNER_ID, name: 'Owner' }, 'controlla le due risorse'));

        await until(
          () =>
            ultimaDomanda() !== undefined && testoDi(ultimaDomanda()!).includes('first-approval'),
          20_000,
        );
        const prima = ultimaDomanda()!;
        const messaggio = prima.messageId;
        if (messaggio === undefined) throw new Error('la prima domanda non ha un id di messaggio');
        tg.deliver(
          callbackQuery({ id: OWNER_ID, name: 'Owner' }, okDi(prima), {
            messageId: messaggio,
            chatId: OWNER_ID,
            text: testoDi(prima),
          }),
        );

        // Seconda domanda: risorsa diversa, nuova approvazione, e deve vivere
        // sullo stesso messaggio del turno.
        try {
          await until(() => {
            const ultima = ultimaDomanda();
            return (
              ultima !== undefined &&
              idDi(ultima) === messaggio &&
              testoDi(ultima).includes('second-approval')
            );
          }, 30_000);
        } catch (error) {
          const righe = inst.db((db) =>
            db
              .prepare(
                'SELECT id, capability, resource, decision, consumed_at FROM approvals ORDER BY asked_at',
              )
              .all(),
          );
          throw new Error(
            `${error instanceof Error ? error.message : String(error)}\n` +
              `approvals: ${JSON.stringify(righe)}\n` +
              JSON.stringify(
                tg.sent().map((c) => ({
                  method: c.method,
                  messageId: c.messageId,
                  payloadMessageId: c.payload['message_id'],
                  tastiera: tastieraViva(c),
                  kb: tastieraViva(c) ? JSON.stringify(c.payload['reply_markup']) : undefined,
                  text: testoDi(c).slice(0, 160),
                })),
                null,
                2,
              ),
          );
        }
        const seconda = ultimaDomanda()!;
        expect(okDi(seconda)).not.toBe(okDi(prima));

        // La sospensione non deve aver tolto la tastiera: nessuna rimozione
        // esplicita dopo la seconda domanda, prima del click.
        const daSeconda = tg.sent().slice(tg.sent().indexOf(seconda));
        const rimozioni = daSeconda.filter(
          (c) =>
            c.method === 'editMessageReplyMarkup' && Number(c.payload['message_id']) === messaggio,
        );
        if (rimozioni.length !== 0) {
          throw new Error(
            `la tastiera della seconda domanda è stata tolta durante la sospensione: ${JSON.stringify(rimozioni)}`,
          );
        }

        // Il secondo click risolve lo stesso passo e il turno chiude con la
        // risposta, sullo stesso messaggio.
        tg.deliver(
          callbackQuery({ id: OWNER_ID, name: 'Owner' }, okDi(seconda), {
            messageId: messaggio,
            chatId: OWNER_ID,
            text: testoDi(seconda),
          }),
        );
        await until(
          () =>
            tg
              .sent()
              .some(
                (c) =>
                  (c.method === 'editMessageText' ||
                    c.method === 'editMessageRichText' ||
                    c.method === 'sendMessage') &&
                  Number(c.payload['message_id'] ?? c.messageId) === messaggio &&
                  testoDi(c).includes('entrambe le letture sono terminate'),
              ),
          30_000,
        );
        expect(
          inst.db((db) =>
            db
              .prepare(
                "SELECT count(*) AS n FROM approvals WHERE capability = 'sys.http' AND decision = 'allow' AND consumed_at IS NOT NULL",
              )
              .get(),
          ),
        ).toEqual({ n: 2 });
      } finally {
        await gw.stop();
      }
    } finally {
      await inst.cleanup();
      await tg.close();
    }
  }, 120_000);
});
