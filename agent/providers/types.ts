/**
 * The single internal shape for talking to a model.
 *
 * One interface, two implementations: `anthropic` native and `openai-compat`
 * (which covers Ollama, llama.cpp, vLLM, OpenRouter, DeepSeek and most of the
 * cloud). No framework — the whole field hand-rolls this, and an abstraction
 * layer would level everything down to the minimum common denominator exactly
 * where the differences matter: prompt caching, thinking budgets, long context.
 *
 * See docs/decisions/0008-provider-adapter-unico.md.
 */

import type { TrustTier } from '../../core/policy/types.js';
import type { ReasoningRequest, ReasoningResolution } from './reasoning.js';

export type Role = 'user' | 'assistant';

/**
 * `cache: 'stable'` marks the end of a cacheable prefix. Positional, not a
 * flag — and bounded: Anthropic and OpenRouter accept at most FOUR
 * `cache_control` blocks per request, and a fifth is a 400. Both adapters mark
 * every stable block they see, so whoever marks blocks is holding the budget.
 */
/**
 * A reasoning block, carried through untouched.
 *
 * Opaque on purpose — nothing above the adapter reads `signature` or `data`, and
 * nothing may rewrite them. The API rule is not advisory: *"Pass every
 * `thinking` block back to the API complete and unmodified, alongside the
 * `tool_use` block it accompanied"* … *"Required: within a tool-use turn, pass
 * thinking blocks back"* (Anthropic, "Thinking with tool use", read 2026-08-13).
 *
 * The asymmetry is why this is a type and not a comment. A **modified** block is
 * a loud 400. A **dropped** one is silent: the server *"may strip thinking blocks
 * that would create an invalid turn structure, or disable thinking when the
 * conversation history is incompatible with thinking being enabled"* — so the
 * only symptom of losing them is a slightly worse agent and a colder cache.
 *
 * `redacted_thinking` is the same rule with a different payload, and it is the
 * one a type filter loses first: the docs call out `block.type == "thinking"`
 * by name as the filter that "silently drops `redacted_thinking` blocks and
 * breaks the multi-turn protocol". Both live in one union so a `switch` has to
 * answer for both.
 */
export type ThinkingBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

/**
 * I formati che entrambi i provider accettano.
 *
 * Anthropic li elenca per nome — JPEG, PNG, GIF, WebP — e dice che le
 * animazioni non sono supportate: di una GIF si guarda il primo fotogramma
 * (docs Vision, letta il 28/08/2026). Il lato openai-compat li accetta dentro
 * un data URL, quindi l'insieme comune e' questo.
 *
 * Un'unione chiusa e non `string`: il media type finisce **sul filo**, e un
 * valore inventato diventa un 400 dal provider invece di un errore qui.
 */
export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

/**
 * Un'immagine dentro un messaggio.
 *
 * **Solo base64, mai un URL**, ed e' una scelta di sicurezza prima che di
 * formato. Entrambe le API accettano anche una sorgente `url`, ma quella fa
 * scaricare l'immagine **al provider**: sarebbe un'uscita di rete che il
 * kernel non vede e non puo' negare (`core/policy/decide.ts` gira su cio' che
 * fa Muffin, non su cio' che fa qualcun altro per conto suo), e un'immagine
 * privata dovrebbe essere pubblicamente raggiungibile per poter essere letta.
 * I byte di un'immagine arrivata su Telegram stanno gia' sul disco: mandarli
 * e' l'unica forma che non chiede a nessun altro di andarseli a prendere.
 *
 * `data` e' base64 **nudo**, senza il prefisso `data:`: e' cio' che vuole
 * Anthropic, mentre il lato openai-compat lo avvolge. Tenere la forma nuda e
 * avvolgere in un adattatore solo e' meglio del contrario — spacchettare un
 * data URL vuol dire parsarlo, e un parser in piu' e' un modo in piu' di
 * sbagliare.
 */
export type ImageBlock = { type: 'image'; mediaType: ImageMediaType; data: string };

/**
 * Il tipo di un audio dentro un messaggio.
 *
 * Chiuso e corto come `ImageMediaType`, e per la stessa ragione: il formato
 * finisce **sul filo** (`input_audio.format`), e un valore inventato deve
 * diventare un errore qui invece di un 400 dal provider.
 *
 * Sono i quattro che Muffin puo' davvero produrre, non quelli che OpenRouter
 * elenca: una nota vocale di Telegram e' `audio/ogg` (Opus), un file musicale
 * inoltrato e' mp3 o m4a, e `audio/wav` e' cio' in cui ffmpeg converte quando
 * la trascrizione locale deve passare a `whisper-cli`.
 */
export type AudioMediaType = 'audio/ogg' | 'audio/mpeg' | 'audio/mp4' | 'audio/wav';

/**
 * Un audio dentro un messaggio — una nota vocale, quasi sempre.
 *
 * **Solo base64, mai un URL**, identico a `ImageBlock` e per la stessa ragione
 * di sicurezza: una sorgente `url` farebbe scaricare l'audio **al provider**,
 * cioe' un'uscita di rete che il kernel non vede e non puo' negare. Qui non e'
 * nemmeno una scelta nostra e basta — la documentazione OpenRouter (letta il
 * 28/08/2026) dice che per l'audio gli URL non sono proprio supportati.
 *
 * `data` e' base64 **nudo**: stessa forma di `ImageBlock`, avvolta da un
 * adattatore solo.
 *
 * Un blocco di questi esiste unicamente quando il modello a cui stiamo
 * parlando accetta audio in ingresso — la domanda la fa
 * `agent/providers/modalita.ts`, misurandola sul provider invece di indovinarla
 * da una lista scritta a mano. Se non lo accetta, l'audio non diventa mai un
 * blocco: diventa testo, trascritto in casa.
 */
export type AudioBlock = {
  type: 'audio';
  mediaType: AudioMediaType;
  data: string;
  /** Verified link identity. Internal only; the wire still uses the original bytes. */
  destination?: string;
};

export type ContentBlock =
  | { type: 'text'; text: string; cache?: 'stable' }
  | ImageBlock
  | AudioBlock
  | {
      type: 'tool_result';
      toolCallId: string;
      content: string;
      isError?: boolean;
      /** Durable harness link. Provider adapters only render the tool result. */
      deferredApprovalId?: string;
    }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: unknown;
      /** Checkpoint-only marker (#1315): an addressed group turn's
       * pre-verdict durable projection withheld `input` ({}), so a
       * resume must never execute this call as if {} were its args. */
      groupRedacted?: true;
    }
  | ThinkingBlock;

/** Opaque provider-owned continuation data; never rendered or interpreted by the loop. */
export type ProviderMessageMetadata = {
  reasoning?: { provider: string; details?: unknown; content?: unknown };
  /** Chain link that produced the message (ADR-0110); other links never receive its reasoning. */
  link?: string;
};

/**
 * Where a message's bytes came from — the internal provenance, never the wire.
 *
 * Provider `role` is NOT the source of truth for this distinction: a tool
 * result travels as `role: 'user'` on the Anthropic wire and as `role:
 * 'tool'` on the OpenAI-compatible one, while harness control travels as
 * `role: 'user'` on both. What a block IS is carried here; what the protocol
 * forces it to LOOK like is decided per provider by `agent/providers/compile.ts`.
 *
 * Absent means legacy or replayed evidence (owner/model words written before
 * this marker existed, or history lines rebuilt from the session file, which
 * stores no origin): durable work evidence, never harness control and never
 * the current owner input. That is the fail-safe direction — an old row can
 * neither steer the model as control nor impersonate fresh owner words.
 */
export type MessageOrigin =
  /** Loop-written lease control: recovery rungs, nudges, wake reports, error markers. */
  | 'harness'
  /** Bytes actually authored by the owner on a surface this turn (or the turn's opening line). */
  | 'owner'
  /** Content delivered by an external source, which cannot become owner speech during a wake or resume. */
  | 'external'
  /** Tool evidence: results, refusals, repairs of missing results. */
  | 'tool'
  /** Retrieved memory rendered for the prompt. */
  | 'memory'
  /** A dated outcome from the durable lifecycle in a private history projection. */
  | 'history-outcome'
  /** A calendar boundary derived from a retained history row. */
  | 'history-time'
  /** Per-turn runtime facts (clock, surface, model, instance). */
  | 'runtime'
  /** Open work/plan state reinjected for the turn. */
  | 'work'
  /**
   * An accepted prefix chunk of the CURRENT logical assistant answer,
   * interrupted by `max_tokens` (#615).
   *
   * Durable work evidence, never harness control and never legacy history:
   * it survives checkpoint/crash inside the lease and survives a granted
   * continuation to a new lease (the evidence split keeps everything but
   * `harness`). Replayed session history keeps its legacy absent origin on
   * purpose, so old assistant answers can never be mistaken for it — the
   * defect this marker exists to close.
   */
  | 'partial';

/** A fenced derivative for transcript projection, carrying its admission and tier. */
export type PrivateVoiceEvidence = {
  scope: string;
  text: string;
  tier: TrustTier;
};

export type Message = {
  role: Role;
  content: ContentBlock[];
  /** Checkpoint-only binding for the opening request or scoped historical evidence. */
  privateHistoryScope?: string;
  /** The opening request's binding at admission. Null records an unattested owner-session ingress. */
  privateHistoryAdmission?: string | null;
  /** Opening checkpoint metadata. Provider adapters must leave this off the wire. */
  privateVoiceEvidence?: PrivateVoiceEvidence;
  /** Internal route fingerprint of a locally transcribed note, never authority. */
  voiceTranscriptDestination?: string;
  providerMetadata?: ProviderMessageMetadata;
  /**
   * The provenance of this message's bytes (see `MessageOrigin`).
   *
   * The distinction is structural, not prose: on continuation to a new lease
   * the live transcript keeps evidence and drops harness control (preserved
   * in the per-lease audit instead), so an expired recovery directive cannot
   * silently constrain the next lease. Writers must use the single
   * constructors in `agent/loop/message-origin.ts` — a hand-built literal
   * without the marker misclassifies silently.
   *
   * Never sent on the wire: both adapters map messages to provider shapes
   * explicitly and ignore this field.
   */
  origin?: MessageOrigin;
  /** Redacted sender-authored input for permission checks. Kept in the checkpoint and omitted from provider requests. */
  authoredText?: string;
  /** Durable evidence for initial menu selection; omitted from provider requests. */
  hasVerifiedInputText?: true;
};

export type ToolSpec = {
  name: string;
  description: string;
  /**
   * JSON Schema — **what the model is told**, and nothing more.
   *
   * The sentence here used to read "validated before the kernel ever sees the
   * arguments". Both halves were false. Nothing in this repo validates against
   * this object: it is serialized into the request (`openai-compat.ts`,
   * `anthropic.ts`) and never read back. And the kernel *does* see the raw
   * arguments — `resourceFor` in `agent/loop.ts` reads
   * `args[decl.policyArgs[i]]` to build the decision's resource, before any
   * handler runs.
   *
   * What actually holds is two separate things:
   *
   *  - the kernel is defensive about what it reads. `resourceFor` accepts a
   *    value only when `typeof value === 'string'`, and a declared-but-absent
   *    resource becomes `{kind:'none'}` — which for a url capability is a
   *    refusal. Garbage from the model produces a no, never a yes;
   *  - each handler validates its own arguments with its own zod schema
   *    (`httpArgs`, `shellArgs`, `todoArgs`, …). That is the real gate.
   *
   * So this field is advertising and the zod schema is enforcement, they are
   * two copies of one intent, and nothing keeps them in agreement. A tool can
   * declare `required: ['url']` here and validate nothing there —
   * `agent/tools/schema-conformance.test.ts` is what makes that fail.
   *
   * The old sentence was worse than absent: it told the next reader that
   * validation was already handled somewhere, which is exactly how a handler
   * ships without any.
   */
  inputSchema: Record<string, unknown>;
};

/**
 * Legacy profile vocabulary. New callers should use `ReasoningRequest` from
 * `agent/providers/reasoning.ts`; this type remains because shipped profiles
 * and direct adapter callers still use `thinking`.
 */
type ThinkingMode = 'adaptive' | 'off';

/**
 * Spazio per il reasoning che chiediamo spento e non riusciamo a spegnere.
 *
 * `agent/profiles/consumer-local.json` dichiara `"thinking": "off"` proprio per
 * `*qwen3*`, e le sue stesse note dicono che l'adapter openai-compat non porta
 * quel comando: è un no-op **dichiarato** (ADR-0008), non nascosto. Quello che
 * non era stato tracciato è il prezzo, due livelli più in là.
 *
 * Misurato sull'installazione dell'owner il 27/08 con `qwen/qwen3.8-27b`:
 * l'estrazione con tetto 1500 tornava `stop=max_tokens` dopo **1502 token in
 * uscita** e `content` vuoto — il modello spendeva l'intero budget a ragionare
 * e non arrivava a scrivere un carattere di JSON. Stesso episodio, stesso
 * modello, tetto 8000: **un fatto estratto**. La risposta grezza del giudice
 * nel registro è `[vuota]` per la stessa ragione, con un tetto di 500.
 *
 * Alzare un tetto non è chiedere più token: `max_tokens` è un limite, non una
 * richiesta, quindi per un modello che non ragiona questo non costa niente. Per
 * uno che ragiona sostituisce «paghi 1502 token per NIENTE, a ogni giro, per
 * sempre» con «paghi e ottieni un fatto, e l'episodio smette di tornare».
 *
 * **Non va più via, e ora si sa per chi resta.** Da 27/08 l'adapter chiede
 * davvero di non ragionare (`reasoning: {effort:'none'}`) e le tre corsie
 * glielo chiedono — misurato sull'installazione viva, 204 token in uscita
 * contro 85 sullo stesso prompt. Ma lo chiede **solo dove l'endpoint capisce
 * il campo**: su Ollama, llama.cpp e vLLM — cioè proprio i server del profilo
 * `consumer-local` — un campo ignoto è un 400, quindi lì `off` è ancora un
 * no-op dichiarato e questo margine è l'unica cosa che tiene viva la corsia.
 *
 * Il prezzo di tenerlo è zero: `max_tokens` è un limite, non una richiesta.
 * Il prezzo di toglierlo sarebbe il 25/08 di nuovo, sulla prima macchina che
 * gira un modello che ragiona dietro un server che non sa spegnerlo.
 */
export const REASONING_HEADROOM = 6_000;

export type ChatCall = {
  model: string;
  system: ContentBlock[];
  messages: Message[];
  /** Advisory progress for a cold ChatGPT model catalog lookup. */
  onChatGPTCatalog?: (checking: boolean) => void;
  tools?: ToolSpec[];
  /**
   * `'auto'` is the default: the model may answer in prose or call a tool.
   * `'none'` exposes the schemas but forbids calls.
   * `'required'` forces one tool call at the wire — escalation only, never the
   * default: on a turn that legitimately needs no tool it manufactures an
   * action the model never chose. The only writer is the loop's recovery
   * cascade (`requireTool` rung, ADR-0082), one attempt, then back to `auto`.
   */
  toolChoice?: 'auto' | 'none' | 'required';
  maxOutputTokens: number;
  /**
   * Optional because "do not send it" is a value the caller must be able to say.
   * On Opus 4.7 and later — Opus 5, Sonnet 5, Fable 5 — `temperature`, `top_p`
   * and `top_k` were removed, and any non-default value is a 400 (migration
   * guide, read 2026-08-13). Absent means the model's own default, and it is
   * the only shape those models accept.
   */
  temperature?: number;
  /** Experimental eval-only sampling override; absent on all production calls. */
  sampling?: {
    temperature?: number;
    topP?: number;
    topK?: number;
    minP?: number;
    presencePenalty?: number;
    repetitionPenalty?: number;
  };
  /** Canonical provider-agnostic reasoning intent. */
  reasoning?: ReasoningRequest;
  /** @deprecated Compatibility input; adapters normalize it into `reasoning`. */
  thinking?: ThinkingMode;
  /**
   * Quale conversazione è questa — un'identità opaca, non un'istruzione.
   *
   * Esiste perché una cache di prompt vive **dal lato del provider**, e un
   * gateway che smista fra provider diversi la manca per costruzione. Misurato
   * il 28/08/2026 sulle tracce: dentro un turno la cache prendeva il 54%, fra
   * due turni consecutivi a trenta secondi di distanza lo **0%**, due volte di
   * fila, con 8907 e 8964 token in ingresso. `qwen/qwen3.8-27b` su OpenRouter
   * ha **dodici** provider a monte e undici sanno cachare: dodici cache, tutte
   * fredde a turno.
   *
   * OpenRouter instrada già in modo *sticky* per far prendere la cache, ma la
   * chiave la deriva «dall'hash del primo messaggio di sistema e del primo
   * messaggio non-di-sistema» (loro documentazione, letta il 28/08/2026). Il
   * primo non-di-sistema di Muffin è il recall, che **cambia a ogni turno**:
   * chiave nuova, provider nuovo, cache fredda. È la terza delle quattro cause
   * di miss che quella pagina elenca — «un blocco iniziale che continua a
   * cambiare» — e ci cadiamo per come è costruito `buildContext`.
   *
   * Dichiarato qui in termini di dominio e non come `session_id`: il campo del
   * fornitore lo sceglie l'adapter, che è l'unico posto che sa con chi sta
   * parlando. Un adapter che non ha un concetto di conversazione lo ignora, e
   * non deve fingere di averlo.
   */
  conversation?: string;
  /**
   * Spend attribution, and nothing else: the scheduled job whose turn caused
   * this call, when one did.
   *
   * It never reaches the wire — every adapter builds its request body field by
   * field (`openai-compat.ts`, `anthropic.ts`), so an unknown field here is
   * dropped, not serialized. Its one reader is the light lane
   * (`agent/providers/light-lane.ts`), which copies it into the spend row so a
   * job's own ceiling counts the reranker calls its turns cause (DAY-1 E1,
   * `core/budget/budget.ts`'s `jobMonthUsd`). Absent on every main-lane call:
   * the loop bills those itself, with `input.jobId`, at the call site.
   */
  jobId?: string;
  /**
   * Upstream providers this attempt must NOT use, when the transport is a
   * router that exposes one.
   *
   * Written by the loop only after a provider-empty response: the upstream that
   * just answered nothing (`ChatResult.upstream`) is named here so the re-drive
   * can land on a different machine instead of the same one. Domain wording,
   * not `provider.ignore`: the adapter decides whether its endpoint speaks it,
   * and an endpoint with no router ignores the field entirely.
   */
  providerIgnore?: readonly string[];
  stream: boolean;
  signal?: AbortSignal;
  /** Revalidate a Work's authority immediately before dispatch to any provider route. */
  beforeDispatch?: () => void;
  /** Admit a pending continuation at the guarded inference transport boundary. */
  admitDispatch?: () => void;
  /** Refresh a caller's monotonic deadline before the light lane starts or retries a request. */
  deadlineExpired?: () => boolean;
};

export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'error';

type Usage = {
  inputTokens: number;
  outputTokens: number;
  /** Provider-reported reasoning subset of output tokens, when available. */
  reasoningTokens?: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type ChatResult = {
  text: string | null;
  /** Arguments already parsed: a tool call that will not parse is an error here, not downstream. */
  toolCalls: { id: string; name: string; args: unknown }[];
  /**
   * The raw wire finish reason (`finish_reason` / `stop_reason`), verbatim and
   * unmapped — for telemetry and failure classification, never for display.
   *
   * `stopReason` below is the mapped vocabulary the loop routes on; when a
   * provider returns a reason nobody mapped (or none at all) the mapped value
   * says `error` while the *wire* value is the only evidence of what actually
   * arrived. Recorded on the `muffin.chat_call` span; the owner never reads it.
   */
  finishReason?: string | null;
  /**
   * The reasoning blocks this response opened with, in the order received.
   *
   * Separate from `text` and `toolCalls` because those are *normalised* — text
   * joined and trimmed, arguments parsed — and these must survive the trip
   * byte-identical. The loop's only job is to put them back at the head of the
   * assistant turn it echoes; it must not read, merge or reformat them.
   *
   * Optional, and an adapter that has nothing to carry says so with `[]` rather
   * than by omission — see the openai-compat adapter, where the gap is real and
   * currently inert.
   */
  thinking?: ThinkingBlock[];
  stopReason: StopReason;
  usage: Usage;
  model: string;
  /** Milliseconds from dispatch to the first nonblank text delta, when observed on the wire. */
  firstTextMs?: number;
  /** Provider request/generation id, when the upstream returns one. */
  requestId?: string;
  /**
   * Chi ha risposto davvero, quando fra noi e il modello c'è uno smistatore.
   *
   * `model` dice *quale modello*; questo dice *su quale macchina*, ed è una
   * differenza che si vede solo in bolletta e nella cache. `qwen/qwen3.8-27b`
   * su OpenRouter ha dodici provider a monte, con prezzi diversi, quantizzazioni
   * diverse (fp8, bf16) e **cache separate**. Senza questo campo, «perché la
   * cache non prende» non è una domanda a cui si possa rispondere: si vede lo
   * zero e non si vede che la richiesta è finita altrove.
   *
   * Assente quando non c'è nessuno smistatore — un Ollama locale è la macchina,
   * e dirlo due volte non aggiunge niente.
   */
  upstream?: string;
  /** Opaque provider metadata needed when the next request continues reasoning. */
  providerMetadata?: ProviderMessageMetadata;
  /**
   * The provider-chain link that served this call (ADR-0110). Set only by the
   * chain, and read by billing: a fallback served by a metered endpoint must
   * be priced as that endpoint, not as the lane's first connection.
   */
  route?: ChatRoute;
};

export type ChatRoute = {
  kind: 'anthropic' | 'openai-compat' | 'openai-chatgpt';
  baseUrl?: string;
  /** The model the link was asked for (its configured slug). */
  model: string;
  /** Owner-facing name of the link, secret-free. */
  label: string;
  /** Position in the chain, 0 = the lane's own connection. */
  index: number;
};

/**
 * One increment of a streamed response, on the wire between an adapter and the
 * loop. Five kinds, matching what the two adapters can actually produce:
 *
 * - `text_delta` / `thinking_delta` — a fragment of prose. The loop buffers
 *   these; see `agent/loop.ts` for why they never reach a surface directly.
 * - `tool_call_delta` — a fragment of one tool call's JSON arguments, keyed by
 *   `index` because both wire formats interleave several calls by position,
 *   not by id (the id itself only arrives on the first fragment for that
 *   index — see each adapter's `chatStream`).
 * - `usage` — partial token counts, when the wire reports them before `done`.
 *   `Partial<Usage>` because neither adapter's mid-stream usage is complete
 *   (Anthropic's `message_delta` has only `output_tokens`; OpenAI's mid-stream
 *   chunks have none at all — see `stream_options.include_usage`).
 * - `done` — always last, always exactly once, and it carries the *same*
 *   `ChatResult` `chat()` would have returned for an identical, non-streamed
 *   call. This is the whole contract: streaming is a side-channel of deltas
 *   riding alongside the ordinary computation, not a second way of arriving
 *   at an answer. A consumer that ignores every event but `done` gets exactly
 *   today's behaviour.
 */
export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argsDelta?: string }
  | { type: 'usage'; usage: Partial<Usage> }
  | { type: 'done'; result: ChatResult };

/**
 * The stream itself broke — a reset connection, a chunk that failed its zod
 * schema, a stream that ended without the wire's own terminal event
 * (`message_stop` / `[DONE]`).
 *
 * Deliberately **not** a `ProviderError`: that type's `retryable` answers "is
 * this worth another attempt at the same request", and retrying the same
 * streamed request is exactly the wrong remedy for a broken *transport* — the
 * caller's answer is a single, one-time fallback to `chat()` (non-streaming),
 * per docs/status/day1/requirements-status.md B11. A distinct class is what lets the loop
 * tell "the SSE framing failed" apart from "the server said 429" without
 * inspecting a string.
 */
export class ProviderStreamError extends Error {
  constructor(
    message: string,
    /**
     * Did anything at all arrive before this broke? Distinguishes "the
     * request itself never became a stream" (treat like any other
     * transport failure — a 401 does not become fixable by trying without
     * `stream: true`) from "we were mid-stream and it died" (the one case
     * this type exists for). Adapters set it from their own first-event
     * bookkeeping; see `chatStream` in each.
     */
    readonly partial: boolean,
    // Native `Error.cause` (ES2022) rather than a parameter property of the
    // same name: `Error` already declares `cause`, and a parameter property
    // shadowing it needs `override` — reusing the built-in chain is simpler
    // than opting into that just to hold one field.
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ProviderStreamError';
  }
}

export interface Provider {
  readonly kind: 'anthropic' | 'openai-compat' | 'openai-chatgpt';
  chat(call: ChatCall): Promise<ChatResult>;
  /** `undefined` = this provider cannot say yet (e.g. a chain whose next link is not built). */
  resolveReasoning?(
    call: ChatCall,
  ): ReasoningResolution | undefined | Promise<ReasoningResolution | undefined>;
  /**
   * Optional: a provider that can stream implements this. Absent means "this
   * provider cannot stream" and the loop falls back to `chat()` unconditionally
   * — never a runtime error, because a provider that never implements this is
   * exactly as valid as one that does (ADR-0008: degrade declaredly).
   *
   * The final yielded event is always `{type:'done', result}`, and `result` is
   * byte-for-byte what `chat()` would have returned for the same `call` — see
   * `StreamEvent`. A caller that only wants the boundary the two share (the
   * loop, on a turn with no `onDelta` sink) can therefore keep calling `chat()`
   * and never construct this at all, which is why `chat()` stays the required
   * member and this the optional one.
   */
  chatStream?(call: ChatCall): AsyncIterable<StreamEvent>;
}

/**
 * Which side of the call produced the failure.
 *
 * Two families were travelling under one type and the loop could not tell them
 * apart: a 429 and "the model emitted arguments that will not parse" both
 * arrive as `retryable: true`, so unparseable JSON was answered with
 * exponential backoff. Waiting cannot improve output the model has already
 * produced — that one belongs to the profile's recovery cascade, where
 * `strictJson` is the step written for it.
 *
 * Defaults to `transport`, so every construction site that does not say
 * otherwise keeps the behaviour it had.
 */
export type ProviderErrorSource = 'transport' | 'output';
// Producibility is asymmetric on purpose: only the openai-compat adapter can
// emit 'output' today, because it is the only one that parses tool arguments
// from a string (the Anthropic SDK returns them structured — there is no
// JSON.parse to fail). Do not hunt for the missing Anthropic branch; it has
// nothing to mislabel.

/** Carries what the recovery cascade needs to decide, instead of a bare string. */
export type ProviderErrorDetails = {
  /** An account quota that requires user action before another attempt. */
  quota?: 'chatgpt-plan';
  /** The provider confirmed that a fresh owner sign-in is required. */
  reauthentication?: 'chatgpt' | 'xai';
  /** The credential could not be obtained locally (missing, unreadable or not refreshable). */
  credentials?: 'unavailable';
  /** Account model metadata needed to apply an explicit reasoning request is unavailable. */
  reasoningCatalogUnavailable?: true;
  /**
   * The request never reached a response: DNS, refused or reset connection,
   * timeout before headers. Set only by adapters on their SDK's connection
   * error, so a local bug wrapped as a retryable error is not mistaken for an
   * outage (ADR-0110).
   */
  connection?: true;
  /**
   * Epoch ms at which the provider said the refused quota resets, when it said
   * so. Distinct from `retryAfterMs`: a plan reset can be days away, far past
   * any retry window, and only the provider chain (ADR-0110) acts on it.
   */
  retryAt?: number;
  /** Upstream generation/request id, when the provider exposed one. */
  requestId?: string;
  /** Concrete upstream that served the call (e.g. OpenRouter `provider`), when known. */
  upstream?: string;
  /** The provider's own model id echoed on the wire, when it differs from the request. */
  model?: string;
  /** Whether anything at all arrived before the failure (stream established). */
  receivedAnyEvent?: boolean;
  /** Bytes of model output received before the failure (text + tool-args fragments). */
  bytesReceived?: number;
};

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    readonly source: ProviderErrorSource = 'transport',
    /**
     * Milliseconds the provider asked us to wait (`Retry-After`), parsed and
     * capped by `parseRetryAfterMs` at the adapter boundary. `undefined`
     * means the provider declared no window and the retry owners fall back
     * to the blind backoff. Additive and optional: every existing
     * construction site keeps the behaviour it had.
     */
    readonly retryAfterMs?: number,
    /** The adapter saw a wire output limit while parsing a partial tool call. */
    readonly outputTruncated = false,
    /**
     * What the wire had already told us when the failure hit. Additive and
     * optional: every existing construction site keeps the behaviour it had.
     * Read by the loop's `muffin.chat_call` error attributes so a deadline
     * abort keeps the provider's share of the story instead of masking it
     * behind a bare `aborted`.
     */
    readonly details?: ProviderErrorDetails,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/**
 * Tetto della finestra dichiarata dal server: 600s, non la nostra.
 *
 * Preso da come Hermes ha chiuso lo stesso deadlock sugli account Anthropic
 * Tier 1 (il bucket si ricarica in ~171s; il loro cap precedente di 120s
 * rifaceva scattare il limite): sotto, si onora alla lettera; sopra, è un
 * valore patologico e lo si tronca invece di parcheggiare un turno per ore.
 * Il budget di muro del turno resta il limite esterno in entrambi i casi.
 */
export const MAX_RETRY_AFTER_MS = 600_000;

/**
 * `Retry-After` (`retry-after`, secondi, o `retry-after-ms`) in millisecondi,
 * o `undefined` quando il provider non dichiara nessuna finestra.
 *
 * Accetta la forma minima che gli header degli SDK espongono (`.get`), non
 * `Headers`: i test costruiscono risposte finte e non devono importare il
 * DOM per un numero. Una data HTTP non numerica che non si interpreta non
 * diventa zero — diventa assente, e la corsia usa il backoff.
 */
export function parseRetryAfterMs(
  headers: { get(name: string): string | null } | undefined | null,
): number | undefined {
  if (!headers) return undefined;
  const ms = headers.get('retry-after-ms');
  if (ms !== null) {
    const n = Number(ms);
    if (Number.isFinite(n) && n >= 0) return Math.min(Math.floor(n), MAX_RETRY_AFTER_MS);
    return undefined;
  }
  const raw = headers.get('retry-after');
  if (raw === null) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.floor(seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.min(Math.max(at - Date.now(), 0), MAX_RETRY_AFTER_MS);
  return undefined;
}
