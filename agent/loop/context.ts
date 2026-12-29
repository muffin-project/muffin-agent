import { roomPromptClass } from '../../core/surface/room.js';
import type { HistoryTurnStop } from '../../core/turns/store.js';
import {
  ambienteSection,
  conversationTimeZone,
  type IstanzaFacts,
  tenantClass,
} from '../context/assemble.js';
import type { ReinjectedHistory } from '../context/history-taint.js';
import type {
  AudioBlock,
  ContentBlock,
  ImageBlock,
  Message,
  MessageOrigin,
} from '../providers/types.js';
import { harnessMessage, inputMessage, provenanceMessage } from './message-origin.js';
import type { TurnInput } from './types.js';

/**
 * Context assembly for the loop, moved out of `agent/loop.ts` in pure form:
 * the first-message media/text ordering, the media extractors a resume
 * rebuilds `TurnInput`-shaped data from, and `buildContext` itself. See
 * `agent/loop.ts`'s own module docstring for what the loop is.
 */

/**
 * Il contenuto del primo messaggio utente: le immagini e poi il testo.
 *
 * L'ordine non è estetico. Le docs Vision di Anthropic lo dicono esplicitamente
 * («Claude works best when images come before text»), e non costa niente farlo
 * anche sull'altro adattatore.
 *
 * Una sola funzione perché i due punti che costruiscono questo messaggio —
 * `enqueueTurn` e `runTurn` — devono costruirlo **identico**: erano già due
 * copie della stessa riga, e una riga duplicata che cresce è una riga che
 * diverge.
 */
export function primoMessaggio(input: TurnInput): ContentBlock[] {
  return [...media(input), { type: 'text', text: input.text }];
}

/**
 * Ciò che viaggia **prima** del testo nel primo messaggio utente.
 *
 * Un posto solo che lo sappia. Quando c'erano solo le immagini la stessa riga
 * era già scritta in due punti, e il commento accanto diceva che una riga
 * duplicata che cresce è una riga che diverge — l'audio è esattamente la
 * crescita che quel commento prevedeva.
 */
export function media(input: {
  images?: ImageBlock[];
  audios?: AudioBlock[];
}): (ImageBlock | AudioBlock)[] {
  return [...(input.images ?? []), ...(input.audios ?? [])];
}

/**
 * Le immagini che l'owner ha mandato in questo turno, dal record.
 *
 * Tutte quelle nei messaggi utente e non solo l'ultimo: il testo prende
 * l'ultimo perche' una ripresa vuole *la domanda corrente*, mentre
 * un'immagine mandata due giri fa e' ancora la cosa di cui si sta parlando.
 */
export function userImages(messages: Message[]): ImageBlock[] {
  return messages
    .filter((m) => m.role === 'user')
    .flatMap((m) => m.content.filter((b): b is ImageBlock => b.type === 'image'));
}

/** Gemella di `userImages`, stessa ragione: una nota vocale di due giri fa è ancora la cosa di cui si parla. */
export function userAudios(messages: Message[]): AudioBlock[] {
  return messages
    .filter((m) => m.role === 'user')
    .flatMap((m) => m.content.filter((b): b is AudioBlock => b.type === 'audio'));
}

/**
 * Context assembly, outermost-stable first: identity, then tool definitions,
 * then recalled memory, then the message. Variable content never precedes
 * stable content, or the cache prefix is invalidated on every turn.
 *
 * Since Context P0 the assembly is typed BEFORE it is flattened: `assembleSemantic`
 * returns one section per provenance (memory, runtime facts, open work, owner
 * bytes, history replay, truncation notice) and `buildContext` flattens the
 * sections into the wire-neutral `Message[]` every existing caller reads.
 * Provider `role` is never the source of truth for what a section is — see
 * `MessageOrigin` and the per-provider compiler (`agent/providers/compile.ts`).
 */
export type SemanticSectionKey =
  | 'announcement'
  | 'history'
  | 'memory'
  | 'state'
  | 'runtime'
  | 'owner';

/**
 * One turn's context as typed sections, stable first, volatile last.
 *
 * The stable prefix itself (constitution/system prompt, tool schemas) lives
 * OUTSIDE this structure — `ChatCall.system` (boot-built, byte-identical per
 * tenant class) and `ChatCall.tools` — so every section here is volatile by
 * construction and the owner input is always last. A Context Receipt observer
 * (see `describeAssembly`) reads the sections, never the flattened array.
 */
export type SemanticContext = {
  /** History-truncation notice, or null when nothing was cut. Harness control, not owner words. */
  announcement: Message | null;
  /** Replayed session lines. Rebuilt from the session file, which stores no origin: legacy evidence. */
  history: Message[];
  /** Rendered recall, or null when recall returned nothing. */
  memory: Message | null;
  /**
   * Compiled current owner/self state (#1304), or null when nothing is
   * projected for this audience. Between memory and runtime: volatile, so
   * it never precedes stable content or history, and the owner input stays
   * last. Origin reuses `memory` — it is retrieved evidence with
   * provenance, and a new origin would touch every exhaustive switch.
   */
  state: Message | null;
  /** Per-turn facts: clock, surface, model, instance. Always present. */
  runtime: Message;
  /** The current owner input: surface bytes and media ONLY. Always last. */
  owner: Message;
};

export type SemanticArgs = {
  input: TurnInput;
  recalled: ContentBlock[];
  spoken: ReinjectedHistory;
  adesso: Date;
  modello: string;
  profilo: string;
  istanza: IstanzaFacts | undefined;
  timeZone: string | undefined;
  undoneTraceIds: ReadonlySet<string>;
  firstEncounter?: boolean;
  /** Host scheduler clock gate, resolved by the engine with pairing. */
  ownerClock?: boolean;
  /** Pre-rendered compiled state block from the engine, or null/absent. */
  stateBlock?: string | null;
  privateHistory?: {
    stops: ReadonlyMap<string, HistoryTurnStop>;
    scopes: ReadonlyMap<string, string>;
    sourceScope?: string | null | undefined;
  };
};

const HISTORY_STOP_LABELS: Record<HistoryTurnStop, string> = {
  error: 'errore',
  aborted: 'annullato',
  interrupted: 'interrotto',
  continuable: 'in pausa',
};

export function buildContext(
  input: TurnInput,
  recalled: ContentBlock[],
  /**
   * The session history inside the stepped window, already taint-accounted
   * by the caller. The projection can advance an overflowed window to its
   * first user request while keeping the caller's original policy ceiling.
   * See `agent/context/history-taint.ts`'s `reinjectedHistory`.
   */
  spoken: ReinjectedHistory,
  /**
   * Il momento del turno.
   *
   * Passato, non letto qui, per la stessa ragione di `open` e `spoken`: la
   * funzione compone e non decide, e un `new Date()` dentro renderebbe questa
   * funzione impossibile da provare — la data cambierebbe a ogni esecuzione del
   * test. Il chiamante ha già il suo orologio iniettabile (`deps.now`).
   */
  adesso: Date,
  /** Quale modello sta rispondendo, e con quale profilo. Vedi `ambienteSection`. */
  modello: string,
  profilo: string,
  /**
   * I fatti d'istanza di `docs/evidence/orizzonte-del-turno-2026-09-03.md`
   * Parte 0 — `undefined` quando `deps.istanza` non è cablato (test minimi,
   * `LoopDeps` di default). Letto qui e non ricalcolato: `deps.istanza()` in
   * `agent/runtime.ts` legge le stesse fonti di `sys_inspect`.
   */
  istanza: IstanzaFacts | undefined,
  /**
   * Il fuso dell'owner dal RoT sigillato (`deps.timeZone`). `undefined` solo
   * nei test minimi che non lo cablano — `ambienteSection` cade allora sul
   * fuso del processo, lo stesso comportamento di prima di questo campo.
   */
  timeZone: string | undefined,
  /**
   * D11's other half: the `traceId`s of turns whose effects `muffin undo`
   * has already put back — resolved once by the caller (`drive`), same
   * shape as `taintByTrace`/`historyTaint` immediately above it there.
   *
   * Read only against `m.role === 'assistant'`: the agent's own claim is
   * what can go stale, and marking a `user` line here would be marking the
   * owner's own words as something that needs correcting, which is the
   * wrong direction entirely.
   */
  undoneTraceIds: ReadonlySet<string>,
  firstEncounter = false,
  privateHistory?: SemanticArgs['privateHistory'],
  stateBlock?: string | null,
  ownerClock = false,
): Message[] {
  return flattenSemantic(
    assembleSemantic({
      input,
      recalled,
      spoken,
      adesso,
      modello,
      profilo,
      istanza,
      timeZone,
      undoneTraceIds,
      firstEncounter,
      ...(privateHistory === undefined ? {} : { privateHistory }),
      ...(stateBlock === undefined ? {} : { stateBlock }),
      ...(ownerClock ? { ownerClock } : {}),
    }),
  );
}

/** Sections in wire-neutral order: stable first, owner input last. */
export function flattenSemantic(ctx: SemanticContext): Message[] {
  return [
    ...(ctx.announcement === null ? [] : [ctx.announcement]),
    ...ctx.history,
    ...(ctx.memory === null ? [] : [ctx.memory]),
    ...(ctx.state === null ? [] : [ctx.state]),
    ctx.runtime,
    ctx.owner,
  ];
}

/**
 * One turn's context as typed sections.
 *
 * Same inputs as `buildContext` (which delegates here and flattens): the
 * split is the invariant. Memory and runtime facts each ride in their own
 * message with their own provenance, and the current owner input carries ONLY
 * surface bytes and media — never `role: 'user'` as a sack for everything the
 * loop knows.
 *
 * **The plan is absent on purpose.** It used to ride here on every turn of a
 * session with an open row; that pushed a work board into casual messages in
 * the same thread (measured on the owner's Telegram DM: four recent `pending`
 * rows from a video task showed up on every unrelated "hey"). The plan is now
 * read on demand through the `todo` tool, and the taint it carries rides on
 * that tool result (`agent/tools/todo.ts`), so a tainted row still cannot be
 * acted on as if it were clean.
 */
export function assembleSemantic(args: SemanticArgs): SemanticContext {
  const { input, recalled, spoken, adesso, modello, profilo, istanza, timeZone, undoneTraceIds } =
    args;
  const firstEncounter = args.firstEncounter ?? false;
  const { kept, dropped } = spoken;
  const firstRequest = dropped === 0 ? 0 : kept.findIndex((message) => message.role === 'user');
  const retained = firstRequest < 0 ? [] : kept.slice(firstRequest);

  // A REPL session used all afternoon would otherwise grow until the provider
  // refuses the request — and then refuse it again on every following turn,
  // because the next turn reads the same oversized history. The session was
  // permanently dead and the only cure was guessing `/new`.
  //
  // The cut is at the front and it is announced, so the model knows there is a
  // before rather than believing the conversation started here. Recall is what
  // brings back the parts that mattered, which is the whole reason it exists.
  //
  // The notice is loop-written, not owner-authored: it goes out marked
  // harness, so a continuation to a new lease archives it instead of replaying
  // a stale line, and no synthetic line ever reads as the owner's words.
  //
  // It carries NO count. It is the first message of the request, so any byte
  // that changes between turns changes the prefix for everything after it; a
  // number that grew by two every turn was exactly that. The text is constant.
  const announcement: Message | null =
    dropped > 0
      ? harnessMessage('user', [
          {
            type: 'text',
            text: '[Messaggi precedenti di questa sessione non sono nel contesto. Se ti serve qualcosa di prima, cercalo in memoria invece di indovinare.]',
          },
        ])
      : null;
  /**
   * Da dove viene questa riga, quando non viene da qui.
   *
   * Finché ogni finestra veniva da una porta sola, `{role, content}` nudo era
   * giusto: non c'era niente da distinguere. Da ADR-0056 la conversazione
   * dell'owner attraversa le porte, e una riga senza marca è una riga di cui
   * il modello non sa se è stata detta a voce al telefono o scritta in un
   * terminale — la stessa classe di errore che `describeEpisodeSource` chiude
   * per la memoria, spostata dalla memoria al contesto.
   *
   * Marcata **solo** quando la superficie è diversa da quella del turno: una
   * marca che compare ovunque smette di essere letta, ed è la regola che
   * `core/memory/recall.ts` porta già scritta per `temporalLabel`. Una riga
   * vecchia senza `surface` non viene marcata: dire `[undefined]` sarebbe
   * peggio del silenzio.
   *
   * Replayed lines keep their legacy (absent) origin on purpose: the session
   * file stores no provenance, so reconstructing one here would be guessing.
   * Absent reads as durable evidence — never harness control, never the
   * current owner input — which is exactly what a replayed line is.
   */
  const history: Message[] = [];
  const classe =
    input.room === undefined
      ? tenantClass(input.principal, input.tenant)
      : roomPromptClass(input.room);
  const historyZone = conversationTimeZone(classe, timeZone);
  const dayFormat = new Intl.DateTimeFormat('it-IT', {
    timeZone: historyZone,
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const timeFormat = new Intl.DateTimeFormat('it-IT', {
    timeZone: historyZone,
    hour: '2-digit',
    minute: '2-digit',
  });
  const datedDays = new Set<string>();
  for (const m of retained) {
    const privateHistoryScope =
      m.traceId === undefined ? undefined : args.privateHistory?.scopes.get(m.traceId);
    // Keep calendar evidence on the same admission as its source request.
    // Legacy owner text can still be read without deriving new private metadata.
    if (
      m.role === 'user' &&
      (classe === 'group' ||
        (privateHistoryScope !== undefined && m.privateHistoryScope === privateHistoryScope))
    ) {
      const timestamp = new Date(m.createdAt);
      if (Number.isFinite(timestamp.getTime())) {
        const day = dayFormat.format(timestamp);
        if (!datedDays.has(day)) {
          history.push({
            ...provenanceMessage('user', 'history-time', [
              {
                type: 'text',
                text: `[Data della conversazione: ${day}, ${timeFormat.format(timestamp)}.]`,
              },
            ]),
            ...(privateHistoryScope === undefined ? {} : { privateHistoryScope }),
          });
          datedDays.add(day);
        }
      }
    }
    const altrove = m.surface !== undefined && m.surface !== '' && m.surface !== input.surface;
    const testo = altrove ? `[${m.surface}] ${m.content}` : m.content;
    /**
     * D11: la stessa riga che «ho scritto nota.md» smette di leggersi come
     * corrente dopo un `muffin undo` di quel turno. Non riscritta e non
     * tolta — è ancora ciò che il modello ha detto — ma marcata *qui*, alla
     * lettura, così una sessione che ha già scritto la riga su disco (JSONL,
     * append-only) non deve mai essere toccata per restare vera.
     */
    const disfatto =
      m.role === 'assistant' && m.traceId !== undefined && undoneTraceIds.has(m.traceId);
    history.push({
      role: m.role as 'user' | 'assistant',
      ...(privateHistoryScope === undefined ? {} : { privateHistoryScope }),
      ...(m.voiceTranscriptDestination === undefined
        ? {}
        : { voiceTranscriptDestination: m.voiceTranscriptDestination }),
      ...(m.role === 'assistant' && m.providerMetadata?.reasoning !== undefined
        ? { providerMetadata: m.providerMetadata }
        : {}),
      content: [
        {
          type: 'text' as const,
          text: disfatto
            ? `${testo}\n[quel turno è stato disfatto con \`muffin undo\`: i file che dice di aver toccato sono tornati com'erano prima. Non trattarla come stato attuale del disco.]`
            : testo,
        },
      ],
    });
    // The durable lifecycle supplies a fixed label. Provider diagnostics and
    // tool results have separate recovery records and stay out of this notice.
    const stop =
      m.role === 'user' && m.traceId !== undefined && typeof m.privateHistoryScope === 'string'
        ? args.privateHistory?.stops.get(m.traceId)
        : undefined;
    if (stop !== undefined && privateHistoryScope !== undefined) {
      const timestamp = new Date(m.createdAt);
      const when = Number.isFinite(timestamp.getTime()) ? ` (${timestamp.toISOString()})` : '';
      history.push({
        ...provenanceMessage('user', 'history-outcome', [
          {
            type: 'text',
            text: `[Esito del turno${when}: ${HISTORY_STOP_LABELS[stop]}.]`,
          },
        ]),
        privateHistoryScope,
      });
    }
  }
  /**
   * Che momento è, e dove stai parlando. Vedi `ambienteSection`: senza,
   * chiedere l'ora faceva partire una richiesta di permesso per `sys.shell`.
   */
  const ambiente = ambienteSection({
    adesso,
    surface: input.surface,
    classe,
    tenant: input.tenant,
    model: modello,
    profilo,
    ...(istanza ? { istanza } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(firstEncounter ? { firstEncounter } : {}),
    ...(input.room === undefined ? {} : { room: input.room }),
    ...(args.ownerClock === true ? { ownerClock: true } : {}),
    // #1315: the declaration contract rides only an addressed,
    // non-job group turn — the same facts `isAddressedGroupTurn`
    // checks on the record at settle time. A routine delivered to a
    // group and a system wake in a group room never declare.
    ...(input.jobId === undefined &&
    input.surface === 'telegram' &&
    input.tenant.startsWith('group:telegram:') &&
    input.room?.audience.kind === 'group' &&
    (input.principal.kind === 'member' || input.principal.kind === 'owner')
      ? { groupIntervention: true }
      : {}),
  });

  // Recalled memory rides in the same turn as the message it is context for, not
  // as a separate user turn the model might answer — but in its OWN message,
  // marked as retrieved evidence. It is already fenced and framed as
  // low-authority context (renderForPrompt); the marker is what keeps the
  // fencing structural instead of prose the model must notice.
  const memory: Message | null =
    recalled.length > 0 ? provenanceMessage('user', 'memory', [...recalled]) : null;
  if (memory !== null && typeof args.privateHistory?.sourceScope === 'string') {
    memory.privateHistoryScope = args.privateHistory.sourceScope;
  }

  const state: Message | null =
    args.stateBlock != null && args.stateBlock !== ''
      ? provenanceMessage('user', 'memory', [{ type: 'text', text: args.stateBlock }])
      : null;
  if (state !== null && typeof args.privateHistory?.sourceScope === 'string') {
    state.privateHistoryScope = args.privateHistory.sourceScope;
  }

  const runtime = provenanceMessage('user', 'runtime', [{ type: 'text' as const, text: ambiente }]);

  // Le immagini stanno **qui**, non nel record.
  //
  // `drive` svuota `messages` e lo ricostruisce da questa funzione a ogni
  // giro: cio' che sta nel record e' cio' che e' successo, cio' che sta qui
  // e' cio' che il modello vede. Metterle solo nel record — che e' quello
  // che avevo fatto — le faceva sparire in silenzio, e il modello
  // rispondeva «non vedo nessuna immagine» a una domanda su una foto che
  // era arrivata davvero. Misurato contro il modello vero il 28/08/2026.
  //
  // Subito prima del testo, dopo il ricordato e il piano: le docs di
  // entrambi i provider raccomandano immagine-poi-testo, e questa e'
  // l'unica posizione che lo rispetta senza separare la domanda dal suo
  // contesto.
  //
  // Only the submitted bytes enter this section; keep their source marker
  // across fresh runs and recovery without granting external content authority.
  const owner = inputMessage(
    [...media(input), { type: 'text', text: input.text }],
    input.inputOrigin ?? 'owner',
    input.authoredText,
    input.hasVerifiedInputText,
    input.voiceTranscriptDestination,
  );
  if (args.privateHistory?.sourceScope !== undefined) {
    owner.privateHistoryAdmission = args.privateHistory.sourceScope;
  }

  return { announcement, history, memory, state, runtime, owner };
}

/**
 * What a Context Receipt observer can see of one assembly — and nothing else.
 *
 * Pure shaping over the sections: per-section source (`origin`), a fixed
 * inclusion reason, block count and byte/char sizes, and the stability class.
 * No raw text, no memory content, no owner words, no paths, no secrets cross
 * this boundary by construction: sizes are measured, never retained.
 *
 * Deliberately NOT the full Context Receipt (`agent/context/receipt.ts`,
 * #592): that module owns the turn-wide rollup (taint, strategies,
 * tool accounting, redaction counts) and recomputes nothing. This is the
 * assembly half of its future input — sections this function built, described
 * where they were built, so no second reader can disagree about what was
 * selected.
 */
export type AssemblySectionDescriptor = {
  key: SemanticSectionKey;
  origin: MessageOrigin | 'legacy';
  /** Why this section entered, fixed vocabulary. */
  reason:
    | 'history-truncated-notice'
    | 'session-replay'
    | 'recall-rendered'
    | 'state-compiled'
    | 'turn-facts'
    | 'surface-input';
  /** Every section here is volatile: the stable prefix lives outside this structure. */
  stability: 'stable' | 'volatile';
  blocks: number;
  bytes: number;
  chars: number;
};

const SECTION_REASON: Record<SemanticSectionKey, AssemblySectionDescriptor['reason']> = {
  announcement: 'history-truncated-notice',
  history: 'session-replay',
  memory: 'recall-rendered',
  state: 'state-compiled',
  runtime: 'turn-facts',
  owner: 'surface-input',
};

function measureBlocks(content: ContentBlock[]): { blocks: number; bytes: number; chars: number } {
  let bytes = 0;
  let chars = 0;
  for (const b of content) {
    if (b.type === 'text') {
      bytes += Buffer.byteLength(b.text, 'utf8');
      chars += [...b.text].length;
    } else if (b.type === 'image' || b.type === 'audio') {
      // Base64 payload size, never the payload: enough to weigh the section.
      chars += b.data.length;
      bytes += b.data.length;
    }
    // tool_use / tool_result / thinking carry identity, not bulk: counted as blocks only.
  }
  return { blocks: content.length, bytes, chars };
}

export function describeAssembly(ctx: SemanticContext): AssemblySectionDescriptor[] {
  const sections: { key: SemanticSectionKey; message: Message }[] = [
    ...(ctx.announcement === null
      ? []
      : [{ key: 'announcement' as const, message: ctx.announcement }]),
    ...ctx.history.map((message) => ({ key: 'history' as const, message })),
    ...(ctx.memory === null ? [] : [{ key: 'memory' as const, message: ctx.memory }]),
    ...(ctx.state === null ? [] : [{ key: 'state' as const, message: ctx.state }]),
    { key: 'runtime' as const, message: ctx.runtime },
    { key: 'owner' as const, message: ctx.owner },
  ];
  return sections.map(({ key, message }) => {
    const { blocks, bytes, chars } = measureBlocks(message.content);
    return {
      key,
      origin: message.origin ?? 'legacy',
      reason: SECTION_REASON[key],
      stability: 'volatile' as const,
      blocks,
      bytes,
      chars,
    };
  });
}
