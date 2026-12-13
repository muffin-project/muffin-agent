import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A Telegram Bot API that costs nothing and answers from a script.
 *
 * The counterpart of `provider.ts`, and it exists for the same reason: the
 * real binary talks to Telegram over HTTP, so handing `TelegramConnector` a
 * hand-written `api` object would mean *not running the real binary* — which
 * is the whole point of this suite. `connectors/telegram/pairing-flow.test.ts`
 * does exactly that and proves the connector's logic; what it cannot show is
 * that `cli/surface.ts` wires that logic to anything. Until this file existed,
 * `report.ts` recorded the gap honestly under `NOT_PROVABLE_HERE.B16`:
 * *"nessun binario spawnabile contro un Bot API finto"*.
 *
 * The seam is the one Telegram itself documents. The Bot API server is
 * software you can run yourself — *"You can run it locally and send the
 * requests to your own server instead of `https://api.telegram.org`"*
 * (core.telegram.org/bots/api) — and the request shape does not change:
 * `<base>/bot<token>/METHOD`. So a scenario points a real installation at
 * this server with `muffin surface enable telegram --api-base <url>`, and
 * nothing in `connectors/` or `cli/` learns that it is being tested.
 *
 * What this buys, beyond determinism:
 *
 *  - **the request is evidence.** What Muffin *sent* to a chat — the HTML, the
 *    chat id, whether a draft or a final message — is a recorded object, not
 *    an interpretation of a log line.
 *  - **inbound is scriptable.** `deliver()` queues an update, and the next
 *    `getUpdates` long-poll returns it: a scenario can make a stranger write
 *    first, then the owner, and assert what each one got back.
 *
 * No scenario may ever reach `api.telegram.org`: the token here is fake and
 * the base URL is this server.
 */

export type FakeUpdate = Record<string, unknown>;

type SentFile = { filename: string; size: number; body: Buffer };

/** One outbound call the binary made, in order. */
type SentCall = {
  method: string;
  payload: Record<string, unknown>;
  /**
   * Only set for a `multipart/form-data` call (`sendDocument`, B14): the file
   * parts, keyed by their form field name (`document`). `size` is the real
   * byte length of the part body, not a string length — see `parseMultipart`.
   */
  files?: Record<string, SentFile>;
  /**
   * Only set for `sendMessage`/`sendMessageDraft` (D12, B13): the fresh id
   * this server invented for the message it just created. `editMessageText`/
   * `deleteMessage` need none — they already name the id they mean as
   * `payload['message_id']`, the same field a real Bot API call carries.
   */
  messageId?: number;
};

export type FakeTelegram = {
  /** `https://127.0.0.1:<port>` — what `--api-base` is given. */
  url: string;
  /** Queue an inbound update; the next `getUpdates` returns it. */
  deliver(update: FakeUpdate): void;
  /**
   * Fa cadere il long poll come cade davvero: la connessione accettata e poi
   * distrutta: la classe di guasto che il gateway dell'owner ha incontrato 3187
   * volte fra il 29 e il 30/08. Non un 500 — un 500 e' una risposta, e la classe
   * da riprodurre e' quella in cui risposta non ce n'e'.
   */
  rompi(): void;
  /** E torna a rispondere. */
  ripara(): void;
  /**
   * Fa tardare la stretta di mano.
   *
   * Serve a coprire la finestra fra «il connettore e' partito» e «Telegram ha
   * risposto», che sulla rete vera arriva a due minuti (65s di timeout piu' un
   * ritentativo) ed e' larga esattamente quando la rete e' lenta — cioe' quando
   * l'owner corre `doctor`. Senza una manopola, un test puo' solo sperare di
   * infilarsi in una finestra di millisecondi.
   */
  ritardaGetMe(ms: number): void;
  /** Every outbound call, in order. */
  sent(): SentCall[];
  /** Only `sendMessage`, the ones a person would actually read. */
  messages(): Array<{ chatId: number; text: string }>;
  /** Only `sendDocument` (B14) — the file, its byte length, and where it went. */
  documents(): Array<{ chatId: number; filename: string; bytes: number; caption?: string }>;
  /**
   * Scripts `getChatMember`'s answer for one (chatId, userId) pair — F4's own
   * use (`connectors/telegram/invito.ts`): the owner marked `'left'` in the
   * group Muffin was just added to. Unset pairs answer `'member'`, the
   * harmless default that keeps every scenario that never calls this from
   * accidentally tripping the exit flow.
   */
  setChatMember(chatId: number, userId: number, status: string): void;
  /**
   * The `allowed_updates` array the most recent `getUpdates` call actually
   * carried on the wire — F4's own use: proving `my_chat_member` is really
   * requested, not merely declared as a client-side default that a future
   * edit could drop without any test noticing (`connectors/telegram/
   * dove-e-il-mio-umano.test.ts`'s own "il pezzo senza cui tutto il resto e'
   * codice morto").
   */
  lastAllowedUpdates(): string[] | undefined;
  /**
   * Registers bytes this server hands back for `fileId` — the two-step dance
   * `connectors/telegram/api.ts#fileUrl` and
   * `connectors/telegram/media.ts#downloadToVault` actually do against the
   * real Bot API: `getFile` resolves a `file_path`, then a plain GET on
   * `/file/bot<token>/<file_path>` returns the bytes. Issue #361 is exactly
   * the absence of this: without it `getFile` fell through to the generic
   * `ok(true)` branch below and every download failed, which is why B10
   * (images) and C8 (voice notes) had no acceptance scenario before this
   * slice.
   */
  plantFile(fileId: string, filePath: string, bytes: Buffer): void;
  /**
   * Makes the next call to `method` answer once with a real Telegram
   * rejection (`{ok:false, description}` at `status`) instead of succeeding —
   * B10's error half. Distinct from `rompi()`, which drops the connection
   * with no response at all: this is a response Telegram itself would send,
   * the class `TelegramError`/`deliverTelegram`
   * (`connectors/telegram/delivery.ts`) actually branch on. Consumed on
   * first use — every later call to the same method answers normally again,
   * exactly like a transient rejection would.
   */
  guasta(method: string, status: number, description: string): void;
  respondOnce(method: string, status: number, body: unknown): void;
  /** Observe one raw method after receipt of its request, before any response. */
  beforeNextResponse(method: string, observe: () => void): void;
  /** Accept one message and leave its HTTP response unreadable until the client exits. */
  withholdNextSendResponse(): void;
  /** Accept one message, then return a readable 502 instead of its receipt. */
  failNextAcceptedSendResponse(): void;
  close(): Promise<void>;
};

/**
 * The one place a `multipart/form-data` body (`sendDocument`, B14) gets read.
 *
 * Minimal on purpose — this is a test double for one real caller
 * (`connectors/telegram/media.ts#sendDocument`, built with the platform's own
 * `FormData`/`Blob`), not a general-purpose multipart library: it knows the
 * shape that caller produces (plain string fields, at most one file field per
 * call) and nothing else. `raw` must be the exact bytes the request carried —
 * concatenated `Buffer`s, never `toString()`'d first, or a binary file part
 * would already be corrupted before this ever runs.
 */
function parseMultipart(
  raw: Buffer,
  contentType: string,
): { fields: Record<string, string>; files: Record<string, SentFile> } {
  const fields: Record<string, string> = {};
  const files: Record<string, SentFile> = {};
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) return { fields, files };
  const delimiter = Buffer.from(`--${boundary}`);

  let start = raw.indexOf(delimiter);
  while (start !== -1) {
    const next = raw.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break; // the closing `--boundary--` ends the walk, not a part of its own
    let partStart = start + delimiter.length;
    if (raw[partStart] === 0x0d && raw[partStart + 1] === 0x0a) partStart += 2; // the CRLF right after the marker
    let partEnd = next;
    if (raw[partEnd - 2] === 0x0d && raw[partEnd - 1] === 0x0a) partEnd -= 2; // the CRLF right before the next marker
    if (partEnd > partStart) {
      const part = raw.subarray(partStart, partEnd);
      const headerEnd = part.indexOf('\r\n\r\n');
      if (headerEnd !== -1) {
        const headerText = part.subarray(0, headerEnd).toString('utf8');
        const body = part.subarray(headerEnd + 4);
        const name = /name="([^"]*)"/.exec(headerText)?.[1];
        const filename = /filename="([^"]*)"/.exec(headerText)?.[1];
        if (name !== undefined) {
          if (filename !== undefined) files[name] = { filename, size: body.length, body };
          else fields[name] = body.toString('utf8');
        }
      }
    }
    start = next;
  }
  return { fields, files };
}

/**
 * `getUpdates` is a **long poll**: the real server holds the connection open
 * for `timeout` seconds when it has nothing. Answering instantly with `[]`
 * would turn the connector's poll loop into a busy loop and burn a CI runner,
 * so this holds too — but only briefly, and it returns the moment something is
 * queued. Short enough that a scenario never waits on it, long enough that
 * nothing spins.
 */
const HOLD_MS = 150;
const HOLD_STEP_MS = 10;

function richTextPlain(t: unknown): string {
  if (typeof t === 'string') return t;
  // Un RichText può essere un array di stringhe/entità: il testo è la
  // concatenazione, e per un'entità il campo `text` porta il contenuto.
  if (Array.isArray(t)) return t.map(richTextPlain).join('');
  if (t === null || typeof t !== 'object') return '';
  const o = t as { text?: unknown };
  return richTextPlain(o.text);
}

function testoDaBlocchi(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const blockText = (b: unknown): string => {
    if (b === null || typeof b !== 'object') return '';
    const o = b as { text?: unknown; summary?: unknown; blocks?: unknown[] };
    const parts: string[] = [];
    if (o.summary !== undefined) parts.push(richTextPlain(o.summary));
    if (o.text !== undefined) parts.push(richTextPlain(o.text));
    if (Array.isArray(o.blocks)) parts.push(o.blocks.map(blockText).join('\n'));
    return parts.join('\n');
  };
  return blocks.map(blockText).join('\n');
}

export async function startFakeTelegram(options?: {
  availableReactions?: ReadonlyArray<{ type: 'emoji'; emoji: string }>;
}): Promise<FakeTelegram> {
  const queue: FakeUpdate[] = [];
  const calls: SentCall[] = [];
  let guasto = false;
  let ritardoGetMe = 0;
  let nextUpdateId = 1;
  let nextMessageId = 1000;
  const chatMembers = new Map<string, string>();
  let ultimoAllowedUpdates: string[] | undefined;
  // B10: `getFile` resolves a `file_path` for a `file_id` the fake was told
  // about in advance — a scenario plants both together, the way a real photo
  // would already exist on Telegram's servers before `attachmentOf` ever
  // names its `file_id`.
  const filesById = new Map<string, { filePath: string; bytes: Buffer }>();
  // Keyed by `file_path`, not `file_id`: the download route only ever sees
  // the path (`/file/bot<token>/<file_path>`), the same asymmetry the real
  // Bot API has.
  const bytesByPath = new Map<string, Buffer>();
  // B10-errori: one planned rejection per method, consumed in call order.
  const guasti = new Map<string, Array<{ status: number; body: unknown }>>();
  const responseObservers = new Map<string, () => void>();
  let nextSendResponse: 'withhold' | 'fail' | undefined;

  const server: Server = createServer((req, res) => {
    // The file **download** route is not `<base>/bot<token>/METHOD` — it is
    // `<base>/file/bot<token>/<file_path>`, a plain GET with no JSON body, so
    // it is answered here, before the POST/JSON machinery below ever runs.
    // `fileUrl()` (`connectors/telegram/api.ts`) builds exactly this shape.
    if (req.method === 'GET' && (req.url ?? '').startsWith('/file/bot')) {
      const filePath = /^\/file\/bot[^/]+\/(.+)$/.exec(req.url ?? '')?.[1];
      const bytes = filePath ? bytesByPath.get(decodeURIComponent(filePath)) : undefined;
      if (!bytes) {
        // A real Bot API 404s a path nobody planted; matching that shape
        // means a scenario that forgets `plantFile` fails as a bad download,
        // not as a mysterious hang.
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not Found');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(bytes);
      return;
    }

    // `Buffer`s, not a string: `sendDocument` (B14) carries real file bytes in
    // a `multipart/form-data` body, and `body += chunk` (the old shape here)
    // ran every chunk through the default utf8 `toString()` on the way in —
    // silently corrupting anything that was not text before this function
    // ever saw it.
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      // `<base>/bot<token>/METHOD` — the shape is Telegram's, unchanged.
      const method = (req.url ?? '').split('/').pop() ?? '';
      const raw = Buffer.concat(chunks);
      const contentType = String(req.headers['content-type'] ?? '');
      let payload: Record<string, unknown> = {};
      let files: Record<string, SentFile> | undefined;
      if (contentType.toLowerCase().startsWith('multipart/form-data')) {
        const parsed = parseMultipart(raw, contentType);
        payload = parsed.fields;
        if (Object.keys(parsed.files).length > 0) files = parsed.files;
      } else {
        try {
          payload =
            raw.length > 0 ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
        } catch {
          payload = {};
        }
      }

      // Rich is the transport now; the acceptance scenarios assert on
      // legacy-shaped records. Normalize a rich call to its legacy twin so a
      // scenario reads `method` / `payload.text` / `payload.message_thread_id`
      // the same way whichever lane carried it. The HTTP method stays the real
      // one, so the transport itself is still exercised end to end.
      let recordedMethod = method;
      const richMessage =
        payload['rich_message'] !== null && typeof payload['rich_message'] === 'object'
          ? (payload['rich_message'] as { html?: unknown; blocks?: unknown })
          : undefined;
      if (typeof richMessage?.html === 'string') {
        // `<br>` è l'a-capo del rich HTML (i `\n` nudi collassano): per lo
        // scenario è testo visibile, cioè un newline come nel legacy.
        payload['text'] = richMessage.html.replace(/<br>/g, '\n');
      } else if (Array.isArray(richMessage?.blocks)) {
        // Un finale a blocchi si legge come un `sendMessage` col suo testo —
        // `payload.rich_message.blocks` resta comunque leggibile per gli
        // scenari che asseriscono la struttura.
        payload['text'] = testoDaBlocchi(richMessage.blocks);
      }
      // Rich is the transport; the scenarios assert legacy-shaped records.
      if (method === 'sendRichMessage') recordedMethod = 'sendMessage';
      if (method === 'sendRichMessageDraft') recordedMethod = 'sendMessageDraft';

      const ok = (result: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      };

      if (method === 'getMe') {
        const rispondi = (): void =>
          ok({ id: 42, is_bot: true, first_name: 'Muffin', username: 'muffin_test_bot' });
        if (ritardoGetMe > 0) setTimeout(rispondi, ritardoGetMe);
        else rispondi();
        return;
      }

      if (method === 'getFile') {
        // Real shape: `{ok:true, result:{file_id, file_unique_id, file_size, file_path}}`
        // on a known id, an ordinary Bot API rejection on an unknown one —
        // never a thrown error, so `TelegramApi.fileUrl`'s own `no file_path`
        // guard stays unreached unless a scenario genuinely never planted the
        // file it is asking for.
        const fileId = String(payload['file_id'] ?? '');
        const planted = filesById.get(fileId);
        if (!planted) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: false,
              description: `Bad Request: file not found (fake, file_id=${fileId})`,
            }),
          );
          return;
        }
        ok({
          file_id: fileId,
          file_unique_id: `u_${fileId}`,
          file_size: planted.bytes.length,
          file_path: planted.filePath,
        });
        return;
      }

      if (method === 'getUpdates') {
        // Registrato **prima** del ramo guasto/lungo-poll: e' il dato che F4
        // guarda per provare che `my_chat_member` e' davvero sul filo, non
        // solo nel default di `api.ts` — un long poll caduto o ancora in
        // attesa non deve nascondere cosa questa chiamata ha chiesto.
        const richiesti = payload['allowed_updates'];
        ultimoAllowedUpdates = Array.isArray(richiesti) ? richiesti.map(String) : undefined;
        if (guasto) {
          req.socket.destroy();
          return;
        }
        const start = Date.now();
        const drain = (): void => {
          // A poll from a killed gateway must leave the next update for its successor.
          if (res.destroyed) return;
          if (queue.length > 0) {
            const batch = queue
              .splice(0, queue.length)
              .map((u) => ({ update_id: nextUpdateId++, ...u }));
            ok(batch);
            return;
          }
          if (Date.now() - start >= HOLD_MS) {
            ok([]);
            return;
          }
          setTimeout(drain, HOLD_STEP_MS);
        };
        drain();
        return;
      }

      // Prima dell'inoltro generico qui sotto: senza un ramo suo, questa
      // chiamata cadeva in quello e rispondeva `ok(true)` — un booleano dove
      // il client vero (`connectors/telegram/api.ts#getChatMember`) legge
      // `{status}`, quindi `stato.status` era sempre `undefined` e
      // `gestisciInvito` decideva sempre "l'owner c'e'" per costruzione. F4
      // esiste per scriptare l'altra risposta.
      if (method === 'getChatMember') {
        const chatId = Number(payload['chat_id'] ?? 0);
        const userId = Number(payload['user_id'] ?? 0);
        const status = chatMembers.get(`${chatId}:${userId}`) ?? 'member';
        calls.push({ method, payload });
        ok({ status });
        return;
      }

      // `sendMessage`/`sendMessageDraft` *create* a message — the id is the
      // server's own invention, and this is the only place it is ever known.
      // `editMessageText`/`deleteMessage` *address* an existing one — the
      // caller already names it as `message_id` in the request payload
      // (`connectors/telegram/api.ts`), so it needs no manufacturing here; a
      // scenario reads it straight off `sent()[i].payload['message_id']`.
      const createdId =
        method === 'sendMessage' ||
        method === 'sendDocument' ||
        method === 'sendMessageDraft' ||
        method === 'sendRichMessage' ||
        method === 'sendRichMessageDraft'
          ? nextMessageId++
          : undefined;

      // Everything else is an outbound effect, and it is recorded before it is
      // answered: a scenario asserting "Muffin never sent this" needs the
      // record to exist even when the reply is uninteresting.
      calls.push({
        method: recordedMethod,
        payload,
        ...(files ? { files } : {}),
        ...(createdId !== undefined ? { messageId: createdId } : {}),
      });
      const observe = responseObservers.get(method);
      responseObservers.delete(method);
      observe?.();

      // B10-errori: a planned rejection wins over every effect branch below
      // (`sendMessage`, `editMessageText`, …). Placed after `calls.push`, on
      // purpose: a scenario asserting "Muffin tried to send this" needs the
      // record even for the attempt that got rejected.
      const guastoInCoda = guasti.get(recordedMethod)?.shift();
      if (guastoInCoda) {
        res.writeHead(guastoInCoda.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(guastoInCoda.body));
        return;
      }
      if (method === 'getChat') {
        ok({
          id: payload['chat_id'],
          type: 'private',
          available_reactions: options?.availableReactions,
        });
        return;
      }
      if (recordedMethod === 'sendMessage' && nextSendResponse !== undefined) {
        const fault = nextSendResponse;
        nextSendResponse = undefined;
        if (fault === 'fail') {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, description: 'Bad Gateway: receipt unavailable' }));
        }
        return;
      }

      if (method === 'sendDocument') {
        ok({
          message_id: createdId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(payload['chat_id']), type: 'private' },
          ...(payload['message_thread_id'] === undefined
            ? {}
            : { message_thread_id: Number(payload['message_thread_id']) }),
          document: { file_id: 'fixture-document', file_unique_id: 'fixture-document-unique' },
        });
        return;
      }

      if (
        method === 'sendMessage' ||
        method === 'editMessageText' ||
        method === 'sendMessageDraft' ||
        method === 'sendRichMessage' ||
        method === 'sendRichMessageDraft' ||
        method === 'editMessageRichText'
      ) {
        ok({
          // An edit echoes the id it was given; a create hands out the fresh one.
          message_id: createdId ?? Number(payload['message_id'] ?? 0),
          date: Math.floor(Date.now() / 1000),
          chat: { id: Number(payload['chat_id'] ?? 0), type: 'private' },
          ...(payload['message_thread_id'] === undefined
            ? {}
            : { message_thread_id: Number(payload['message_thread_id']), is_topic_message: true }),
          text: String(payload['text'] ?? ''),
          ...(payload['rich_message'] !== undefined
            ? { rich_message: payload['rich_message'] }
            : {}),
        });
        return;
      }
      // `sendChatAction` and anything else the connector reaches for.
      ok(true);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    deliver: (update) => {
      queue.push(update);
    },
    rompi: () => {
      guasto = true;
    },
    ripara: () => {
      guasto = false;
    },
    ritardaGetMe: (ms) => {
      ritardoGetMe = ms;
    },
    sent: () => calls.slice(),
    messages: () =>
      calls
        .filter((c) => c.method === 'sendMessage' || c.method === 'sendRichMessage')
        .map((c) => ({
          chatId: Number(c.payload['chat_id'] ?? 0),
          text: String(
            c.payload['text'] ??
              (c.payload['rich_message'] as { html?: string } | undefined)?.html?.replace(
                /<br>/g,
                '\n',
              ) ??
              testoDaBlocchi(
                (c.payload['rich_message'] as { blocks?: unknown[] } | undefined)?.blocks,
              ) ??
              '',
          ),
        })),
    documents: () =>
      calls
        .filter((c) => c.method === 'sendDocument')
        .map((c) => ({
          chatId: Number(c.payload['chat_id'] ?? 0),
          filename: c.files?.['document']?.filename ?? '',
          bytes: c.files?.['document']?.size ?? 0,
          ...(typeof c.payload['caption'] === 'string'
            ? { caption: c.payload['caption'] as string }
            : {}),
        })),
    setChatMember: (chatId, userId, status) => {
      chatMembers.set(`${chatId}:${userId}`, status);
    },
    lastAllowedUpdates: () => ultimoAllowedUpdates,
    plantFile: (fileId, filePath, bytes) => {
      filesById.set(fileId, { filePath, bytes });
      bytesByPath.set(filePath, bytes);
    },
    guasta: (method, status, description) => {
      const coda = guasti.get(method) ?? [];
      coda.push({ status, body: { ok: false, error_code: status, description } });
      guasti.set(method, coda);
    },
    respondOnce: (method, status, body) => {
      const coda = guasti.get(method) ?? [];
      coda.push({ status, body });
      guasti.set(method, coda);
    },
    beforeNextResponse: (method, observe) => {
      responseObservers.set(method, observe);
    },
    withholdNextSendResponse: () => {
      nextSendResponse = 'withhold';
    },
    failNextAcceptedSendResponse: () => {
      nextSendResponse = 'fail';
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** An inbound private message, the shape Telegram sends. */
export function privateMessage(from: { id: number; name?: string }, text: string): FakeUpdate {
  return {
    message: {
      message_id: Math.floor(Math.random() * 100_000),
      date: Math.floor(Date.now() / 1000),
      from: { id: from.id, is_bot: false, first_name: from.name ?? `u${from.id}` },
      chat: { id: from.id, type: 'private' },
      text,
    },
  };
}

/**
 * An inbound photo — the shape Telegram sends for `photo` (DAY-1 requirement
 * B10). Real messages carry several sizes, smallest first;
 * `connectors/telegram/media.ts#attachmentOf` always reads the *last* one as
 * "the largest Telegram kept", so a single entry already exercises that read
 * without needing to fabricate several.
 */
export function photoMessage(
  from: { id: number; name?: string },
  fileId: string,
  options: { caption?: string; bytes?: number } = {},
): FakeUpdate {
  return {
    message: {
      message_id: Math.floor(Math.random() * 100_000),
      date: Math.floor(Date.now() / 1000),
      from: { id: from.id, is_bot: false, first_name: from.name ?? `u${from.id}` },
      chat: { id: from.id, type: 'private' },
      ...(options.caption === undefined ? {} : { caption: options.caption }),
      photo: [
        {
          file_id: fileId,
          file_unique_id: `u_${fileId}`,
          width: 1280,
          height: 960,
          file_size: options.bytes ?? 45_000,
        },
      ],
    },
  };
}

/**
 * An inbound voice note — the shape Telegram sends for `voice` (C8).
 * `file_size` should be the real byte length of whatever was `plantFile`d
 * under `fileId`: `connectors/telegram/media.ts#attachmentOf` reads it
 * straight off the update, and `downloadToVault` checks the *real* download
 * against `MAX_DOWNLOAD_BYTES`, not this declared number, so a scenario that
 * lies here only fools the pre-download size guess, never the outcome.
 */
export function voiceMessage(
  from: { id: number; name?: string },
  fileId: string,
  options: { duration?: number; bytes?: number } = {},
): FakeUpdate {
  return {
    message: {
      message_id: Math.floor(Math.random() * 100_000),
      date: Math.floor(Date.now() / 1000),
      from: { id: from.id, is_bot: false, first_name: from.name ?? `u${from.id}` },
      chat: { id: from.id, type: 'private' },
      voice: {
        file_id: fileId,
        file_unique_id: `u_${fileId}`,
        duration: options.duration ?? 3,
        mime_type: 'audio/ogg',
        file_size: options.bytes ?? 20_000,
      },
    },
  };
}

/**
 * An inbound forwarded message — the shape Telegram sends when `forward_origin`
 * is on the wire (Bot API 9.x, B16). `connectors/telegram/connector.ts#describeForwardOrigin`
 * only reads `sender_user`, never trusts it for identity (ADR-0046 §1: a display
 * name is content, not identity) — so this helper's `originName` only ever has
 * to be *distinguishable* prose for the fenced `[inoltrato]` block, never a real
 * account.
 */
export function forwardedMessage(
  from: { id: number; name?: string },
  text: string,
  originName: string,
): FakeUpdate {
  return {
    message: {
      message_id: Math.floor(Math.random() * 100_000),
      date: Math.floor(Date.now() / 1000),
      from: { id: from.id, is_bot: false, first_name: from.name ?? `u${from.id}` },
      chat: { id: from.id, type: 'private' },
      text,
      forward_origin: {
        type: 'user',
        date: Math.floor(Date.now() / 1000),
        sender_user: { id: 555_000_000, is_bot: false, first_name: originName },
      },
    },
  };
}

/**
 * An inbound reply — the shape Telegram sends when `reply_to_message` is on
 * the wire (B16). `connectors/telegram/connector.ts#citazione` reads
 * `reply_to_message.from.id` to decide `da: 'muffin' | 'chi-scrive' | 'altri'`
 * — never the text, which is why `repliedTo.fromId` is the field that decides
 * the taint this scenario asserts on, not `repliedTo.text` alone.
 */
export function replyMessage(
  from: { id: number; name?: string },
  text: string,
  repliedTo: { messageId: number; fromId: number; fromName?: string; text: string },
): FakeUpdate {
  return {
    message: {
      message_id: Math.floor(Math.random() * 100_000),
      date: Math.floor(Date.now() / 1000),
      from: { id: from.id, is_bot: false, first_name: from.name ?? `u${from.id}` },
      chat: { id: from.id, type: 'private' },
      text,
      reply_to_message: {
        message_id: repliedTo.messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: from.id, type: 'private' },
        from: {
          id: repliedTo.fromId,
          is_bot: false,
          first_name: repliedTo.fromName ?? `u${repliedTo.fromId}`,
        },
        text: repliedTo.text,
      },
    },
  };
}

/**
 * An inbound button press, the shape Telegram sends for `callback_query`
 * (D12 — the ASK's Consenti/Rifiuta buttons, `cli/surface.ts`'s
 * `approvatoreTelegram`). `message` must echo the id/chat of the real ASK
 * message this press is answering, the way a real Telegram client would —
 * `connectors/telegram/connector.ts#handleCallback` reads `message.chat.id`
 * and `message.message_id` to strike the confirmation onto that same bubble.
 *
 * Two shapes, because the ASK itself ships two ways. The transcript-hosted
 * question echoes back with `text`; the standalone fallback question goes out
 * rich-first (`connectors/telegram/approval.ts#approvatoreTelegram` via
 * `present()`), so its callback carries `rich_message` and **no** `text` —
 * the shape #759 taught `handleCallback` to read via `normalizeInboundRich`.
 * Pass `{ richBlocks }` (no `text` key at all) for that second shape; #783's
 * restart scenario drives one approval of each.
 */
export function callbackQuery(
  from: { id: number; name?: string },
  data: string,
  message:
    | { messageId: number; chatId: number; text: string }
    | { messageId: number; chatId: number; richBlocks: unknown[] },
): FakeUpdate {
  return {
    callback_query: {
      id: `cbq${Math.floor(Math.random() * 1_000_000)}`,
      from: { id: from.id, is_bot: false, first_name: from.name ?? `u${from.id}` },
      chat_instance: '1',
      data,
      message: {
        message_id: message.messageId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: message.chatId, type: 'private' },
        ...('text' in message
          ? { text: message.text }
          : { rich_message: { blocks: message.richBlocks } }),
      },
    },
  };
}
