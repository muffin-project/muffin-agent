import type { Message, ReactionTypeEmoji, Update, User } from '@grammyjs/types';
import { causaDiRete } from '../../core/net/causa.js';
import { sleep } from '../../core/net/sleep.js';
import { isDirectChat } from './negoziazione.js';
import { type OutboundRich, richFitsHard } from './rich.js';

/**
 * The Bot API, over `fetch`, with no library between.
 *
 * `@grammyjs/types` is a type-only import — zero runtime bytes, zero
 * dependencies of its own, generated from the official schema and published
 * within days of each Bot API release. What it does *not* give is runtime
 * safety: a field the type calls required can still arrive missing, so
 * everything that matters is read defensively at the edge (see `connector.ts`),
 * not trusted because a `.d.ts` said so.
 *
 * Rate limits, from Telegram's own FAQ: about one message per second to a single
 * chat, about twenty per minute to a group, about thirty per second overall. A
 * single owner and a few group chats do not approach any of them, so there is no
 * queue here — one retry after the `retry_after` the server names, and nothing
 * more. The previous system built a queue and a cooldown map, then removed both
 * because they caused more failures than the rate limit did.
 */

export class TelegramError extends Error {
  constructor(
    readonly status: number,
    readonly description: string,
    /** Seconds Telegram asked us to wait. Present on 429, sometimes on 5xx. */
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${status}: ${description}`);
    this.name = 'TelegramError';
  }
}

/** Local refusal before fetch. No request reached the transport. */
export class TelegramAttemptExpired extends Error {}

type BotResponse<T> =
  | { ok: true; result: T }
  | { ok: false; description: string; error_code?: number; parameters?: { retry_after?: number } };

async function readBotResponse<T>(response: Response, effect: boolean): Promise<BotResponse<T>> {
  if (effect && response.status >= 500) {
    throw new TelegramError(0, `Telegram HTTP ${response.status}: effect not confirmed`);
  }
  try {
    return (await response.json()) as BotResponse<T>;
  } catch {
    // Headers without readable Bot API JSON cannot attest an effect.
    throw new TelegramError(0, 'risposta Telegram non leggibile');
  }
}

function attestEffect<T>(
  response: Response,
  body: BotResponse<T>,
  validReceipt: (result: T) => boolean,
  strict = false,
): void {
  if (
    body?.ok === true &&
    response.ok &&
    body.result != null &&
    validReceipt(body.result) &&
    (!strict || (!('error_code' in body) && !('parameters' in body)))
  )
    return;
  if (
    body?.ok !== false ||
    response.status < 400 ||
    typeof body.description !== 'string' ||
    (response.status === 429 && body.error_code !== 429)
  )
    throw new TelegramError(0, 'risposta Telegram non valida');

  if (strict) {
    const retryAfter = body.parameters?.retry_after;
    if (
      body.error_code !== response.status ||
      'result' in body ||
      body.description.trim() === '' ||
      (body.parameters !== undefined &&
        (body.parameters === null ||
          typeof body.parameters !== 'object' ||
          Array.isArray(body.parameters))) ||
      (retryAfter !== undefined &&
        (!Number.isSafeInteger(retryAfter) ||
          retryAfter < 0 ||
          retryAfter > MAX_JOURNALED_RETRY_SECONDS))
    )
      throw new TelegramError(0, 'risposta Telegram non valida');
  }
}

// The journal adds one second before sleeping. Reject a delay that Node's
// timer would overflow and schedule at once.
const MAX_JOURNALED_RETRY_SECONDS = Math.floor(2_147_483_647 / 1000) - 1;

/** Check the identity of a receipt for a message sent to a bound private address. */
export function matchesPrivateMessageReceipt(
  result: unknown,
  chatId: number,
  threadId?: number,
): result is { message_id: number } {
  if (typeof result !== 'object' || result === null) return false;
  const message = result as Partial<Message>;
  return (
    typeof message.message_id === 'number' &&
    Number.isSafeInteger(message.message_id) &&
    message.message_id > 0 &&
    message.chat?.id === chatId &&
    message.chat.type === 'private' &&
    message.message_thread_id === threadId &&
    (message.is_topic_message === undefined ||
      message.is_topic_message === (threadId !== undefined))
  );
}

/** Long polling holds the connection open; the timeout has to outlast it. */
const POLL_SECONDS = 50;
const REQUEST_TIMEOUT_MS = (POLL_SECONDS + 15) * 1000;

/**
 * Un pulsante sotto un messaggio.
 *
 * `callback_data` sta in **64 byte** (docs lette il 28/08/2026) e torna
 * verbatim dentro il `callback_query`: è l'unico posto dove far viaggiare
 * l'identità della domanda, perché il messaggio a cui il pulsante è attaccato
 * può essere modificato, e il testo non è un identificatore.
 *
 * `style` è opzionale e vale quello che sembra: `danger` rosso, `success`
 * verde, `primary`. Un "rifiuta" e un "consenti" che si somigliano sono un
 * pulsante premuto per sbaglio.
 */
export type CallbackButton = {
  text: string;
  callback_data: string;
  style?: 'danger' | 'success' | 'primary';
};
export type InlineButton =
  | CallbackButton
  | {
      /** Official provider pages only; callers pass catalog literals, never model text. */
      text: string;
      url: string;
    };

export type SendOptions = {
  replyTo?: number;
  /** Off by default: an agent quoting a link should not turn it into a card. */
  preview?: boolean;
  /**
   * Una tastiera sotto il messaggio: righe di pulsanti.
   *
   * Esiste per una cosa sola, ed è la ragione per cui non è generica: una
   * domanda di approvazione a cui l'owner risponde da dove sta leggendo. Senza,
   * su Telegram il kernel poteva solo dire «qui non posso chiedertelo» — cioè
   * niente di ciò che chiede conferma era usabile dal telefono.
   */
  keyboard?: InlineButton[][];
  /**
   * Il topic del forum in cui deve comparire il messaggio.
   *
   * Serve **esplicito** e su ogni pezzo: `reply_parameters` porta nel topic
   * solo il messaggio che cita, quindi senza questo campo una risposta lunga
   * si spaccava a metà — la prima parte nel topic, le altre in *General*.
   */
  threadId?: number;
  /** The delivery journal owns every attempt; do not retry a 429 in transport. */
  singleAttempt?: boolean;
  /** Read-only activity presentation requires an addressed receipt for its journal. */
  requirePrivateReceipt?: boolean;
  /**
   * `disable_notification`: the message arrives without sound or vibration
   * (Bot API `sendMessage`). For what is not the answer itself — a queue
   * confirmation, a conversational preamble — so only the final answer, an
   * approval card and an explicit command reply ring the phone (ADR-0118, U5).
   * Absent means the platform default: it rings.
   */
  silent?: boolean;
};

type EditOptions = Pick<SendOptions, 'keyboard' | 'singleAttempt'>;

/**
 * Draft-preview options, Bot API 10.3.
 *
 * `canStop` shows the owner Telegram's own Stop-generation control on the
 * draft; pressing it arrives as a `stopped_message_generation` update, which
 * the connector routes as a structural abort — never as injected text
 * (`connector.ts`). Absent (the default) means no control, exactly as
 * before: previews stay previews.
 *
 * `keepOnStop` is left false by every caller: on stop the draft vanishes and
 * the turn's own aborted outcome ("Interrotto.") is the durable record. A
 * kept-around partial draft plus a final message would read as two answers.
 */
export type DraftOptions = {
  canStop?: boolean;
  keepOnStop?: boolean;
};

/**
 * The subset of `TelegramApi` every caller actually uses — extracted so a
 * test can hand `presence.ts`/`connector.ts` a fake that records calls and
 * timing (DAY-1 requirement B11) without instantiating the real class, which `private
 * readonly token` would otherwise make impossible: TypeScript's structural
 * typing treats private members as nominal, so a plain object literal can
 * never satisfy `TelegramApi` itself, only an interface like this one.
 */
export interface TelegramApiLike {
  readonly canAttemptRoutine?: (() => boolean) | undefined;
  call<T>(
    method: string,
    payload?: Record<string, unknown>,
    attempt?: number,
    signal?: AbortSignal,
  ): Promise<T>;
  upload<T>(
    method: string,
    body: FormData,
    validReceipt?: (result: unknown) => boolean,
  ): Promise<T>;
  getMe(): Promise<User>;
  setMessageReaction?(
    chatId: number,
    messageId: number,
    emoji: ReactionTypeEmoji['emoji'],
    signal?: AbortSignal,
  ): Promise<boolean>;
  getUpdates(offset: number, allowed?: string[], signal?: AbortSignal): Promise<Update[]>;
  sendMessage(chatId: number, html: string, options?: SendOptions): Promise<Message>;
  /**
   * Bot API 10.1+. Rich and legacy are SEPARATE delivery modes with separate
   * limits (32768 chars / 500 blocks vs 4096 chars): this method takes ONLY
   * the rich payload, never `text` alongside it — Telegram requires exactly
   * one, and the type makes passing both unrepresentable.
   */
  sendRichMessage(chatId: number, rich: OutboundRich, options?: SendOptions): Promise<Message>;
  editMessageText(
    chatId: number,
    messageId: number,
    html: string,
    options?: EditOptions,
  ): Promise<Message | boolean>;
  /**
   * Bot API 10.1+: `editMessageText` with `rich_message` instead of `text`.
   * Same exclusivity as the send pair: rich OR text, never both.
   */
  editMessageRichText(
    chatId: number,
    messageId: number,
    rich: OutboundRich,
    options?: EditOptions,
  ): Promise<Message | boolean>;
  editMessageReplyMarkup(
    chatId: number,
    messageId: number,
    keyboard?: InlineButton[][],
  ): Promise<Message | boolean>;
  deleteMessage(chatId: number, messageId: number): Promise<boolean>;
  sendChatAction(chatId: number, action?: string, threadId?: number): Promise<boolean>;
  sendMessageDraft(
    chatId: number,
    draftId: number,
    text: string,
    options?: DraftOptions,
  ): Promise<boolean>;
  /**
   * Bot API 10.1+ (draft), 10.3 (`can_stop`/`keep_on_stop`): the rich
   * preview. Ephemeral like its legacy sibling — never durable delivery,
   * never a second answer next to the final.
   */
  sendRichMessageDraft(
    chatId: number,
    draftId: number,
    rich: OutboundRich,
    options?: DraftOptions,
  ): Promise<boolean>;
  fileUrl(fileId: string): Promise<string>;
  setMyCommands(
    commands: { command: string; description: string }[],
    privateChatId?: number,
  ): Promise<boolean>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean>;
  getChatMember(chatId: number, userId: number): Promise<{ status: string; is_member?: boolean }>;
  leaveChat(chatId: number): Promise<boolean>;
}

export class TelegramApi implements TelegramApiLike {
  constructor(
    private readonly token: string,
    private readonly baseUrl = 'https://api.telegram.org',
    private readonly authorizePrivateChat?: (chatId: number) => boolean,
    readonly canAttemptRoutine?: () => boolean,
  ) {}

  private checkPrivateDestination(value: unknown): boolean {
    const chatId = typeof value === 'string' ? Number(value) : value;
    if (
      this.authorizePrivateChat === undefined ||
      typeof chatId !== 'number' ||
      !Number.isSafeInteger(chatId) ||
      !isDirectChat(chatId)
    )
      return false;

    let authorized = false;
    try {
      authorized = this.authorizePrivateChat(chatId);
    } catch {
      // A binding that cannot be read cannot authorize another write.
    }
    if (!authorized) throw new TelegramError(403, 'local owner binding refused this private chat');
    return true;
  }

  /**
   * One call, one retry on a 429 or a 5xx.
   *
   * The retry honours `retry_after` when Telegram sends it, because guessing a
   * backoff against a server that just told you the number is how a soft limit
   * becomes a hard one.
   *
   * `signal` is what lets `getUpdates`' long poll actually be cut short —
   * `stop()` in `connector.ts` aborts it instead of waiting out the up-to-65s
   * `REQUEST_TIMEOUT_MS` this same call already carries.
   */
  async call<T>(
    method: string,
    payload: Record<string, unknown> = {},
    attempt = 0,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.request<T>(method, payload, true, attempt, signal);
  }

  /**
   * Never retry an ambiguous user-visible effect. The Bot API exposes no client
   * idempotency token, so a transport failure or a 5xx after acceptance could
   * turn a retry into a second visible message.
   */
  private effect<T>(
    method: string,
    payload: Record<string, unknown>,
    singleAttempt = false,
    validReceipt?: (result: unknown) => boolean,
  ): Promise<T> {
    return this.request<T>(
      method,
      payload,
      false,
      0,
      undefined,
      singleAttempt || validReceipt !== undefined,
      validReceipt,
    );
  }

  private async request<T>(
    method: string,
    payload: Record<string, unknown>,
    retryAmbiguous: boolean,
    attempt: number,
    signal?: AbortSignal,
    singleAttempt = false,
    validReceipt?: (result: unknown) => boolean,
  ): Promise<T> {
    // Re-read the binding for every request, including retries after an await.
    const verifiedPrivateChat = this.checkPrivateDestination(payload['chat_id']);
    // Checking a live binding can block on disk even after the journal claim.
    if (!retryAmbiguous && this.canAttemptRoutine?.() === false) throw new TelegramAttemptExpired();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        ...(singleAttempt || verifiedPrivateChat ? { redirect: 'error' as const } : {}),
        signal:
          signal === undefined
            ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            : AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    } catch (error) {
      // A deliberate stop, not a network failure: retrying it (or wrapping it
      // as a `TelegramError` for the caller to log as a fault) would be lying
      // about what just happened. `connector.ts` already knows *why* — it is
      // the one that aborted — so the raw error goes back to it unwrapped.
      if (signal?.aborted === true) throw error;
      // Reads retry one network failure. User-visible effects deliberately do
      // not: after an unreadable response the remote side may have accepted
      // the request, and a second send can become a second visible message.
      if (retryAmbiguous && attempt === 0) {
        await sleep(1000);
        return this.request<T>(method, payload, retryAmbiguous, 1, signal);
      }
      // Mai `.message`, e non per prudenza astratta: l'URL su cui questa
      // `fetch` e' appena fallita porta il bot token nel path (Telegram, a
      // differenza di Discord, lo mette li' — vedi l'intestazione di questo
      // file). La prova del 17/08 aveva concluso che `.message` non portava
      // mai l'URL; il 30/08, ripetuta includendo il caso malformato, ha dato
      // l'URL intero dentro `.message` su questo stesso Node.
      //
      // `causaDiRete` dice la classe **e** il codice (`ECONNRESET`,
      // `ENOTFOUND`) accettando solo campi di una forma che un URL non puo'
      // avere. Il solo `.name` aveva prodotto 3187 righe `Telegram 0:
      // TypeError` nell'arco di vita di un gateway, senza mai dire cosa fosse
      // rotto — ne' se valesse la pena preoccuparsi.
      throw new TelegramError(0, causaDiRete(error));
    }

    const body = await readBotResponse<T>(response, !retryAmbiguous);
    if (!retryAmbiguous) {
      attestEffect(
        response,
        body,
        validReceipt ??
          ((result) =>
            (method !== 'sendMessage' && method !== 'sendRichMessage') ||
            (typeof result === 'object' &&
              result !== null &&
              'message_id' in result &&
              typeof result.message_id === 'number' &&
              Number.isInteger(result.message_id))),
        validReceipt !== undefined,
      );
    }

    if (body.ok) return body.result;

    const retryAfter = body.parameters?.retry_after;
    if (!singleAttempt && attempt === 0 && (response.status === 429 || response.status >= 500)) {
      // Plus a second: `retry_after` is when the window opens, not when it is
      // safe to be inside it.
      await sleep((retryAfter ?? 1) * 1000 + 1000);
      return this.request<T>(method, payload, retryAmbiguous, 1);
    }
    throw new TelegramError(response.status, body.description, retryAfter);
  }

  /**
   * A multipart call, for the methods that carry bytes.
   *
   * Separate from `call` rather than a branch inside it: the body is a
   * `FormData`, the content-type is set by the runtime and must *not* be
   * supplied by hand (the boundary parameter goes with it), and there is no JSON
   * to serialise. Two small functions beat one with a mode flag.
   *
   * No retry. A failed upload should be retried by whoever knows what the file
   * was, and re-sending several megabytes on a guess is not a decision this
   * layer gets to make.
   */
  async upload<T>(
    method: string,
    body: FormData,
    validReceipt?: (result: unknown) => boolean,
  ): Promise<T> {
    const verifiedPrivateChat = this.checkPrivateDestination(body.get('chat_id'));
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        body,
        ...(verifiedPrivateChat || validReceipt !== undefined
          ? { redirect: 'error' as const }
          : {}),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      // Same reasoning as `call`'s catch: this URL carries the token too.
      throw new TelegramError(0, causaDiRete(error));
    }
    const payload = await readBotResponse<T>(response, validReceipt !== undefined);
    if (validReceipt !== undefined) attestEffect(response, payload, validReceipt, true);
    if (!payload.ok) {
      const retryAfter = validReceipt === undefined ? undefined : payload.parameters?.retry_after;
      throw new TelegramError(response.status, payload.description, retryAfter);
    }
    return payload.result;
  }

  /** Who we are. Called once at startup, so a bad token fails at boot and not mid-conversation. */
  getMe(): Promise<User> {
    return this.call<User>('getMe');
  }

  setMessageReaction(
    chatId: number,
    messageId: number,
    emoji: ReactionTypeEmoji['emoji'],
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.request<boolean>(
      'setMessageReaction',
      { chat_id: chatId, message_id: messageId, reaction: [{ type: 'emoji', emoji }] },
      false,
      0,
      signal,
      true,
    );
  }

  /**
   * Long polling. Returns when there is something, or when the poll expires.
   *
   * `allowed_updates` is explicit: asking only for what is handled means an
   * update type added by a future Bot API version does not silently arrive and
   * fall through the connector's `else`.
   */
  getUpdates(
    offset: number,
    // `callback_query` è nell'elenco perché senza non arriva: `allowed_updates`
    // è esplicito di proposito (vedi sopra), quindi un tipo che non si nomina
    // non viene mai consegnato — e un pulsante che nessuno riceve è un pulsante
    // che gira per sempre.
    //
    // `stopped_message_generation` (Bot API 10.3) per la stessa ragione: senza,
    // il controllo Stop dell'owner non arriva mai e un turno non fermabile è
    // un turno che si può fermare solo con `/stop` digitato.
    allowed: string[] = [
      'message',
      'edited_message',
      'callback_query',
      'my_chat_member',
      'stopped_message_generation',
    ],
    // Il gancio che rende il long poll interrompibile davvero: senza, uno
    // `stop()` durante l'attesa non poteva far altro che aspettare fino a
    // `REQUEST_TIMEOUT_MS` — e il database, chiuso nel frattempo, riceveva la
    // scrittura di una risposta arrivata da un processo che si considerava già
    // fermo.
    signal?: AbortSignal,
  ): Promise<Update[]> {
    return this.call<Update[]>(
      'getUpdates',
      {
        offset,
        timeout: POLL_SECONDS,
        allowed_updates: allowed,
      },
      0,
      signal,
    );
  }

  sendMessage(chatId: number, html: string, options: SendOptions = {}): Promise<Message> {
    return this.effect<Message>(
      'sendMessage',
      {
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: options.preview !== true },
        ...(options.silent === true ? { disable_notification: true } : {}),
        ...(options.threadId === undefined ? {} : { message_thread_id: options.threadId }),
        ...(options.replyTo ? { reply_parameters: { message_id: options.replyTo } } : {}),
        ...(options.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : {}),
      },
      options.singleAttempt,
      options.requirePrivateReceipt
        ? (result) => matchesPrivateMessageReceipt(result, chatId, options.threadId)
        : undefined,
    );
  }

  /**
   * La risposta obbligatoria a un pulsante premuto.
   *
   * Non è cortesia: finché non arriva, il client mostra il pulsante che gira.
   * Va mandata **sempre**, anche quando la risposta è «questa domanda era già
   * chiusa» — soprattutto allora, perché è il caso in cui l'owner ha premuto
   * due volte e sta guardando per capire se ha funzionato.
   *
   * `text` sta in 200 caratteri (docs lette il 28/08/2026).
   */
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    return this.call<boolean>('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text === undefined ? {} : { text: text.slice(0, 200) }),
    });
  }

  editMessageText(
    chatId: number,
    messageId: number,
    html: string,
    options: EditOptions = {},
  ): Promise<Message | boolean> {
    return this.effect<Message | boolean>(
      'editMessageText',
      {
        chat_id: chatId,
        message_id: messageId,
        text: html,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        // La tastiera si ripassa esplicita finché è viva: la pagina ufficiale
        // non promette cosa succede alla tastiera esistente quando `reply_markup`
        // è omesso (§4.4 dell'evidenza 03/09), e un edit del processo non deve
        // poterla far sparire per omissione.
        ...(options.keyboard === undefined
          ? {}
          : { reply_markup: { inline_keyboard: options.keyboard } }),
      },
      options.singleAttempt,
    );
  }

  /**
   * The rich edit, Bot API 10.1+: converts or refreshes a message's content
   * to rich blocks. `effect()`, like its legacy sibling — and like it, a
   * 400 «message is not modified» on an identical edit is a delivery, not a
   * failure (handled in `delivery.ts`, not here).
   */
  editMessageRichText(
    chatId: number,
    messageId: number,
    rich: OutboundRich,
    options: EditOptions = {},
  ): Promise<Message | boolean> {
    this.assertRichFits(rich);
    return this.effect<Message | boolean>(
      'editMessageText',
      {
        chat_id: chatId,
        message_id: messageId,
        rich_message: rich,
        ...(options.keyboard === undefined
          ? {}
          : { reply_markup: { inline_keyboard: options.keyboard } }),
      },
      options.singleAttempt,
    );
  }

  /**
   * Client-side protocol guard: an oversized rich payload is rejected here,
   * deterministically, without touching the network — shaped as the same
   * 400-class `TelegramError` a server refusal produces, so `delivery.ts`
   * routes it through the same legacy-chunks fallback instead of learning a
   * second failure taxonomy.
   */
  private assertRichFits(rich: OutboundRich): void {
    const why = richFitsHard(rich);
    if (why !== null) throw new TelegramError(400, `Bad Request: ${why}`);
  }

  /**
   * Toglie la tastiera da un messaggio, per costruzione — non per omissione.
   *
   * La pagina ufficiale di `editMessageText`
   * (`https://core.telegram.org/bots/api#editmessagetext`, letta il
   * 03/09/2026) elenca `reply_markup` come parametro opzionale ma non dice
   * cosa succede alla tastiera esistente quando viene omesso, e l'esistenza
   * stessa di `editMessageReplyMarkup` come metodo a parte è il segnale più
   * forte disponibile che «un edit cambia solo i campi che passi», non «un
   * edit senza `reply_markup` la cancella»
   * (`docs/evidence/forma-delle-superfici-2026-09-03.md` §4.4). Un metodo
   * dedicato invece di un parametro opzionale su `editMessageText`, perché il
   * chiamante che sta solo chiudendo una domanda non deve anche ricomporre il
   * testo per toglierle i pulsanti.
   */
  editMessageReplyMarkup(
    chatId: number,
    messageId: number,
    keyboard: InlineButton[][] = [],
  ): Promise<Message | boolean> {
    return this.effect<Message | boolean>('editMessageReplyMarkup', {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: keyboard },
    });
  }

  /**
   * Removes a message this bot sent — `progress.ts`'s way of making the status
   * line disappear once a turn ends, rather than leaving it orphaned above the
   * real answer. `effect()`, not `call()`: on an ambiguous transport failure a
   * blind retry could hit a message that *did* delete, and the 400 Telegram
   * gives back ("message to delete not found") is indistinguishable from any
   * other rejection here — either way `progress.ts` swallows it, because a
   * leftover status line is cosmetic, never a lost or duplicated answer.
   */
  deleteMessage(chatId: number, messageId: number): Promise<boolean> {
    return this.effect<boolean>('deleteMessage', { chat_id: chatId, message_id: messageId });
  }

  /**
   * The "typing…" indicator. Self-cancels after about five seconds, so it is
   * repeated rather than set once — this is a heartbeat, not a state.
   */
  /**
   * Che rapporto ha questa persona con questa chat.
   *
   * `status` è l'unica cosa che si legge: `member`, `administrator`,
   * `creator`, `restricted`, `left`, `kicked`. Serve a una domanda sola —
   * «il mio umano è in questa stanza?» — e non va usata per decidere *chi
   * è* qualcuno: l'identità la decide `identify`, e un ruolo di gruppo non è
   * un'identità (ADR-0065).
   */
  getChatMember(chatId: number, userId: number): Promise<{ status: string; is_member?: boolean }> {
    return this.call<{ status: string; is_member?: boolean }>('getChatMember', {
      chat_id: chatId,
      user_id: userId,
    });
  }

  /** Esce dalla chat. Vedi `connectors/telegram/invito.ts` per quando. */
  leaveChat(chatId: number): Promise<boolean> {
    return this.call<boolean>('leaveChat', { chat_id: chatId });
  }

  sendChatAction(chatId: number, action = 'typing', threadId?: number): Promise<boolean> {
    // Senza `message_thread_id` il «sta scrivendo…» compare in *General*
    // mentre la persona sta guardando il suo topic: il segnale c'è ed è
    // invisibile a chi aspetta, che è peggio del segnale assente.
    return this.call<boolean>('sendChatAction', {
      chat_id: chatId,
      action,
      ...(threadId === undefined ? {} : { message_thread_id: threadId }),
    });
  }

  /**
   * The ephemeral draft bubble — DAY-1 requirement B11. Bot API 9.3 (2025-12-31,
   * business bots only), opened to every bot in 9.5 (2026-03-01) —
   * verified against the official changelog and reference,
   * platform.claude's Context7 mirror of core.telegram.org/bots/api,
   * 2026-08-16. Private chats only (`chat_id` is documented as "the target
   * **private** chat"; there is no declared group behaviour to name, so
   * none is claimed here). `draft_id` is **required and must be non-zero**
   * — the parameter this method was missing before this slice, silently:
   * every call landed a 400 that `presence.ts`'s `safely()` wrapper
   * swallowed, so the keepalive this method backs had never actually
   * refreshed anything in production. Reuse the same `draftId` across calls
   * that update one ongoing preview; a fresh one per turn is `presence.ts`'s
   * job, not this method's.
   *
   * The doc calls the preview "a temporary 30-second preview" without
   * stating whether a repeat call *resets* that window — but repeat calls
   * are the method's own stated purpose ("stream a partial message... while
   * being generated"), so a preview that could not outlive 30 seconds
   * regardless of how often it is refreshed would make the method useless
   * for exactly the case it says it is for. Not asserted as fact — only
   * `presence.ts`'s own choice to call this at least once a second either
   * way, comfortably inside any reading of "30 seconds," is asserted.
   */
  sendMessageDraft(
    chatId: number,
    draftId: number,
    text: string,
    options: DraftOptions = {},
  ): Promise<boolean> {
    return this.call<boolean>('sendMessageDraft', {
      chat_id: chatId,
      draft_id: draftId,
      text,
      parse_mode: 'HTML',
      ...(options.canStop === true ? { can_stop: true } : {}),
      ...(options.keepOnStop === true ? { keep_on_stop: true } : {}),
    });
  }

  /**
   * The rich preview, Bot API 10.1+ (10.3 for the stop control). Same
   * ephemerality contract as `sendMessageDraft`: a temporary preview the
   * final `sendRichMessage` must persist, never delivery itself.
   *
   * `call()`, not `effect()`, like its legacy sibling: a redelivered preview
   * under the same `draft_id` replaces rather than duplicates.
   */
  sendRichMessageDraft(
    chatId: number,
    draftId: number,
    rich: OutboundRich,
    options: DraftOptions = {},
  ): Promise<boolean> {
    this.assertRichFits(rich);
    return this.call<boolean>('sendRichMessageDraft', {
      chat_id: chatId,
      draft_id: draftId,
      rich_message: rich,
      ...(options.canStop === true ? { can_stop: true } : {}),
      ...(options.keepOnStop === true ? { keep_on_stop: true } : {}),
    });
  }

  /**
   * The rich final, Bot API 10.1+. `effect()`, like `sendMessage`: on an
   * ambiguous transport failure a blind retry could become a second visible
   * message, so there is exactly one attempt and the delivery WAL
   * (`delivery.ts`) owns what uncertainty means.
   */
  sendRichMessage(chatId: number, rich: OutboundRich, options: SendOptions = {}): Promise<Message> {
    this.assertRichFits(rich);
    return this.effect<Message>(
      'sendRichMessage',
      {
        chat_id: chatId,
        rich_message: rich,
        ...(options.silent === true ? { disable_notification: true } : {}),
        ...(options.threadId === undefined ? {} : { message_thread_id: options.threadId }),
        ...(options.replyTo ? { reply_parameters: { message_id: options.replyTo } } : {}),
        ...(options.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : {}),
      },
      options.singleAttempt,
    );
  }

  /**
   * Resolves a file id to a download URL.
   *
   * The path is valid for about an hour, so it is never stored: callers ask
   * again. Anything beyond 20 MB cannot be downloaded through the public Bot
   * API at all, whatever the path says.
   */
  /**
   * Pubblica i comandi nel menu del bot.
   *
   * Non è un file: è un metodo dell'API (`setMyCommands`, docs lette il
   * 28/08/2026), e vincola i nomi a 1-32 caratteri di sole minuscole inglesi,
   * cifre e underscore — i nostri otto passano. La descrizione arriva a 256.
   *
   * `BotCommandScopeAllPrivateChats` e non il default: questi comandi toccano
   * la config e il conto dell'owner, quindi in un gruppo non devono nemmeno
   * comparire nel menu. Chi li chiama viene comunque ricontrollato — un menu
   * è un suggerimento, non un permesso.
   */
  setMyCommands(
    commands: { command: string; description: string }[],
    privateChatId?: number,
  ): Promise<boolean> {
    return this.call<boolean>('setMyCommands', {
      commands,
      scope:
        privateChatId === undefined
          ? { type: 'all_private_chats' }
          : { type: 'chat', chat_id: privateChatId },
    });
  }

  async fileUrl(fileId: string): Promise<string> {
    const file = await this.call<{ file_path?: string }>('getFile', { file_id: fileId });
    if (!file.file_path) throw new TelegramError(0, `no file_path for ${fileId}`);
    return `${this.baseUrl}/file/bot${this.token}/${file.file_path}`;
  }
}
