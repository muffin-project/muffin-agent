import { isSoftwareUpdateSummary } from '../../core/gateway/software-update.js';
import { speakerAttributedContent } from '../../core/memory/authorship.js';
import { recall, renderForPrompt } from '../../core/memory/recall.js';
import { recallTaintOrigin, recallUntrustedTaint } from '../../core/memory/recall-taint.js';
import { memoryWriteCapability, replyCapability } from '../../core/policy/doors.js';
import type { CapabilityId, Decision, DecisionRequest } from '../../core/policy/types.js';
import { PROJECT_UNAVAILABLE } from '../../core/projects/registry.js';
import type { SessionRef } from '../../core/session/store.js';
import { compileStateBlock } from '../../core/state/compile.js';
import { projectState } from '../../core/state/project.js';
import { resolveTurnRoom, roomPromptClass } from '../../core/surface/room.js';
import type { SpanHandle } from '../../core/tracing/types.js';
import { ATTR } from '../../core/tracing/types.js';
import type { TurnRecord } from '../../core/turns/store.js';
import {
  approvalFootnote,
  decodeWaitFor,
  satisfied,
  type WakeReason,
  wakeReport,
} from '../../core/turns/wait.js';
import {
  CAPABILITY_DISCOVERY_GUIDANCE,
  CAPABILITY_SEARCH_TOOL_NAME,
  createCapabilityExposure,
  DEFAULT_CORE_TOOL_NAMES,
  preloadCapabilitiesForTask,
  SessionToolMenus,
} from '../capability-exposure.js';
import { visibleTools } from '../context/assemble.js';
import { historyTaint, reinjectedHistory } from '../context/history-taint.js';
import { DEFAULT_EXECUTION } from '../profiles/profile.js';
import {
  ActivityAllowanceError,
  activityProvider,
  withActivityAllowance,
  withoutActivityAllowance,
} from '../providers/activity-allowance.js';
import { ReasoningConfigurationError } from '../providers/reasoning.js';
import { type ContentBlock, type Message, ProviderError } from '../providers/types.js';
import { memoryProposeCapability } from '../tools/memory-propose.js';
import { OPEN_VIEW_TOOL_NAME } from '../tools/open-view.js';
import { WORK_MESSAGE_TOOL_NAME } from '../tools/work-message.js';
import { buildContext, primoMessaggio, userAudios, userImages } from './context.js';
import { hasLegacyContinuationDescriptions } from './continuation-descriptions.js';
import {
  announceEnd,
  checkpoint,
  closeRecord,
  finish,
  reconcile,
  releaseContinuable,
  type TurnScope,
} from './durability.js';
import { ExecutionBudget } from './execution-budget.js';
import { harnessMessage, inputMessage, provenanceMessage } from './message-origin.js';
import { makeSnapshot } from './permissions.js';
import {
  allowsSharedConversationMemory,
  openingPrivateHistoryAdmission,
  sessionHistoryForOwner,
  visiblePrivateHistoryScope,
  voiceSessionBinding,
} from './private-history.js';
import { providerMessages } from './provider-checkpoint.js';
import { markProviderErrorReplyForRecovery, providerErrorReply } from './provider-error-reply.js';
import { type RoundScope, runRounds } from './round.js';
import {
  ownerClockApplies,
  recentEventsBlock,
  routineCreationBlock,
  routineMayRecallOwnerMemory,
  routineTimeZone,
  stateAudience,
} from './routine-context.js';
import { TurnRun } from './run-state.js';
import { echoContentFor } from './sensitive-echo.js';
import { trimHistoryToTokenBudget } from './turn-timing.js';
import {
  assertNever,
  HISTORY_CUT_STEP,
  type LoopDeps,
  MAX_HISTORY_TURNS,
  MAX_TRANSPORT_RETRIES,
  type ToolContext,
  type TurnDelta,
  type TurnEvent,
  type TurnInput,
  type TurnResult,
} from './types.js';
import { workMessagesAvailable } from './work-message.js';

/** Stable checkpoint marker for the isolated Work format. */
export const PROJECT_CONTEXT_NOTE =
  'This project Work uses isolated task context. If project guidance is needed, ask the owner for a relevant excerpt from AGENTS.md or CLAUDE.md.';

/**
 * The engine of a turn: the deterministic pre-loop, and the round loop it hands
 * off to.
 *
 * Slices 2-8 took the pieces out one at a time — the stream, the context, the
 * permission snapshot, `runTool`, the mutable state, the durable writes, the
 * paid path — and each left the same residue behind in `agent/loop.ts`: the
 * *preamble*. That is what lives here. Nothing is generated before this file is
 * done deciding: the permission snapshot, the turn class, the four kernel
 * doors, which tools this principal may even see, the recall and its inherited
 * taint, the plan and the history and the ceilings they raise, and the context
 * itself. Then one `runRounds`, inside the `try` whose `catch` is the only
 * place a turn that *threw* still closes its row and announces its end.
 *
 * The half that is not here is the way in: `enqueueTurn`, `runTurn`,
 * `resumeTurn` and the funnel `drive()` live in `agent/loop/entry.ts`, and
 * `guidaIlTurno` is never called from anywhere else. `agent/loop.ts` is now a
 * barrel over the two.
 */

/**
 * `DriveOptions` — estratto perché adesso lo condividono due funzioni: il
 * guardiano (`drive`) e il motore (`guidaIlTurno`). Vedi il commento su
 * `drive` per il perché di questa separazione (ADR-0054 §2, emendamento
 * 03/09c — l'imbuto).
 */
export type DriveOptions = {
  signal?: AbortSignal | undefined;
  projectIsCurrent?: () => boolean;
  admitContinuation?: TurnScope['admitContinuation'];
  resumed?: boolean;
  wokenFromWait?: boolean;
  /**
   * Owner-granted continuation to a new execution lease (P0-B), as opposed
   * to a crash/wait resume of the current one. Repair (`reconcile`) still
   * applies — the transcript may end mid-batch — but the crash-recovery
   * budget does not move (`TurnRun.continued`, `MAX_RESUMES` untouched).
   * Set only by `continueTurn`. An explicit project note stages the grant
   * in memory until the guarded inference dispatch.
   */
  continued?: boolean;
  /** La barriera com'era prima del claim: vedi `resumeTurn`. */
  waitForAtWake?: string | null;
  /**
   * La scadenza com'era prima del claim, per la stessa ragione: il claim
   * spegne entrambe, e senza di lei il referto non può distinguere una
   * scadenza osservata da un risveglio da risposta (#762).
   */
  wakeAtAtWake?: string | null;
  /** The ref the caller already opened. Absent on a resume — see `input.session`. */
  session?: SessionRef | undefined;
  /**
   * The caller's `TurnInput.replyChannel`.
   *
   * Not persisted on `TurnRecord` as its own column — by design, per
   * `ToolContext.replyChannel`'s own docstring — but `runFresh` on both
   * surfaces already writes it *inside* `replyTo` (`{ chatId, messageId,
   * channel }`), so `resumeTurn` derives it from there rather than needing
   * a caller with a live stack. `runTurn` still passes its own live value
   * directly for a fresh turn; a resume reads the durable copy. `string |
   * undefined`, matching `TurnInput`'s own field exactly — `null` is
   * `ToolContext`'s vocabulary, applied once, where `toolContext` is built
   * below.
   */
  replyChannel?: string | undefined;
  /**
   * The surface's own live sink, when one is attached.
   *
   * Always present on a fresh turn (`runTurn`'s caller holds the surface
   * directly). On a resume it is present only when the caller of
   * `resumeTurn` built one — see `ResumeStream` and
   * `docs/evidence/forma-delle-superfici-2026-09-03.md` §4.3: a process
   * that picks a suspended turn back up (the gateway's lane) is not the
   * one that *received* the previous attempt's `onDelta`, but it can be
   * the one that opens a fresh sink addressed at the durable `replyTo` —
   * which is exactly what `agent/turn-lane.ts`'s `makeLaneRunner` now does
   * for Telegram. Still absent for a caller with no surface to attach (a
   * headless retry, a test), and that absence is silence, not a gap the
   * owner notices, because there was nothing streaming before either.
   */
  onDelta?: ((delta: TurnDelta) => void) | undefined;
  /** Same story as `onDelta`, immediately above. See `TurnInput.onProgress`. */
  onProgress?: ((event: TurnEvent) => void) | undefined;
  /**
   * Vivo solo su un turno fresco — a differenza di `onDelta`/`onProgress`
   * qui sopra, questo non ha un indirizzo durevole da cui ricostruirsi su
   * una ripresa: chi riprende un turno non ha la chat che lo corregge, solo
   * l'indirizzo dove mandare la risposta.
   */
  steer?: (() => string[]) | undefined;
  /**
   * Fresh turns only. A resumed job does not need it: `jobId` on the record
   * is enough to keep the minimal prefix. A future subagent sets it here.
   */
  promptMode?: 'interactive' | 'minimal';
};

/**
 * The engine, over a row that is already claimed.
 *
 * One body for a fresh turn and for a resumed one, because two would drift and
 * the resumed one is the one nobody watches. What differs is only the *start
 * state*: a fresh turn assembles its context here, a resumed one restores it
 * from the record and repairs whatever the crash left half-said.
 *
 * Non si chiama mai direttamente: si entra da `drive`, che è l'imbuto — vedi
 * il suo commento in `agent/loop/entry.ts`.
 */
/**
 * One `SessionToolMenus` per session store, created on first use. Keyed on the
 * store the loop already holds so no wiring changes: every `drive` over the
 * same sessions sees the same menus, and a test harness with its own store gets
 * its own.
 */
const toolMenusByStore = new WeakMap<object, SessionToolMenus>();
function toolMenusFor(deps: LoopDeps): SessionToolMenus {
  const existing = toolMenusByStore.get(deps.sessions);
  if (existing !== undefined) return existing;
  const fresh = new SessionToolMenus();
  toolMenusByStore.set(deps.sessions, fresh);
  return fresh;
}

export async function guidaIlTurno(
  deps: LoopDeps,
  record: TurnRecord,
  turn: SpanHandle,
  options: DriveOptions,
  recupero: string[],
): Promise<TurnResult> {
  if (isSoftwareUpdateSummary(record)) {
    const summaryDeps: LoopDeps = {
      ...deps,
      tools: [],
      memory: undefined,
      sendWorkMessage: undefined,
      sendInterimMessage: undefined,
      istanza: undefined,
      eventSignals: undefined,
      onTurnEnd: undefined,
      minimalPrompt:
        'You are Muffin writing a brief update note for its owner. Summarize only the supplied release evidence in plain language. An item without clear evidence is unknown. Use no tools and do not invent features.',
    };
    return runClaimedTurn(
      summaryDeps,
      record,
      turn,
      { ...options, promptMode: 'minimal' },
      recupero,
    );
  }
  if (record.counters.activityAllowance === undefined)
    return runClaimedTurn(deps, record, turn, options, recupero);
  const scoped = {
    ...deps,
    provider: activityProvider(deps.provider),
    ...(deps.onTurnEnd === undefined
      ? {}
      : {
          onTurnEnd: (info: Parameters<NonNullable<LoopDeps['onTurnEnd']>>[0]) =>
            withoutActivityAllowance(() => deps.onTurnEnd?.(info)),
        }),
  };
  return withActivityAllowance(
    { turns: deps.turns, turnId: record.id, claimToken: record.claimToken },
    () => runClaimedTurn(scoped, record, turn, options, recupero),
  );
}

async function runClaimedTurn(
  deps: LoopDeps,
  record: TurnRecord,
  turn: SpanHandle,
  options: DriveOptions,
  /** Ciò che è già uscito dalla porta di steer e non ha trovato una riga (vedi `drive`). */
  recupero: string[],
): Promise<TurnResult> {
  const contextStartedAt = Date.now();
  const now = deps.now ?? (() => new Date());
  const messages = providerMessages(record);
  const persistedInput = messages.find(
    (message) =>
      message.role === 'user' && (message.origin === 'owner' || message.origin === 'external'),
  );
  const sourceHistoryScope = openingPrivateHistoryAdmission(messages);
  const input: TurnInput = {
    principal: record.principal,
    tenant: record.tenant,
    surface: record.surface,
    /**
     * The caller's own ref when there is one, reopened from the id when there
     * is not — and **never** rebuilt by hand.
     *
     * A `SessionRef` is `{ id, file }` and only `SessionStore.open` knows the
     * second half. This line used to be `{ id: record.sessionId } as
     * SessionRef`: a cast, which is a claim and not a check, and the claim was
     * false — every `sessions.append` in the turn then wrote to `undefined` and
     * threw. A resume has no caller holding a ref, so it derives one; a fresh
     * turn passes the ref it already opened, which is the stronger of the two
     * because it cannot disagree with the caller about where the transcript is.
     */
    session: options.session ?? deps.sessions.open(record.sessionId),
    text: record.inputText ?? lastUserText(messages),
    // Older checkpoints did not separate the sender's words from context.
    authoredText:
      typeof persistedInput?.authoredText === 'string' ? persistedInput.authoredText : '',
    hasVerifiedInputText: persistedInput?.hasVerifiedInputText === true,
    // Event wakes run as `system:automation`, but their input contains matched
    // external data. Preserve the marker; legacy automation rows fail closed
    // as external rather than acquiring owner provenance on recovery.
    inputOrigin:
      persistedInput?.origin === 'external' ||
      (record.principal.kind === 'system' && record.principal.source === 'automation')
        ? 'external'
        : 'owner',
    // Riprese **dal record**, esattamente come il testo qui sopra, e per la
    // stessa ragione: `drive` non riceve il `TurnInput` originale — lo
    // ricostruisce — quindi tutto cio' che il modello deve vedere deve essere
    // passato dal record. Metterle solo nel `TurnInput` di `runTurn` le faceva
    // sparire fra le due funzioni, senza errori: il modello rispondeva «non
    // vedo nessuna immagine» a una domanda su una foto arrivata davvero
    // (misurato contro il modello vero il 28/08/2026). Passare dal record e'
    // anche cio' che fa sopravvivere l'immagine a una ripresa dopo un crash.
    ...(userImages(messages).length > 0 ? { images: userImages(messages) } : {}),
    // Stessa strada delle immagini, e non per simmetria: e' la riga che quel
    // commento qui sopra dice di non dimenticare. Un audio passato solo nel
    // `TurnInput` di `runTurn` sparirebbe fra le due funzioni senza un errore,
    // e il modello risponderebbe a una nota vocale che non ha mai sentito.
    ...(userAudios(messages).length > 0 ? { audios: userAudios(messages) } : {}),
    ...(persistedInput?.voiceTranscriptDestination === undefined
      ? {}
      : { voiceTranscriptDestination: persistedInput.voiceTranscriptDestination }),
    ...(options.signal ? { signal: options.signal } : {}),
    // **Dal record**, come il testo e le immagini qui sopra, e non dal
    // `TurnInput` di `runTurn`: `drive` ricostruisce l'input, quindi un
    // `jobId` passato solo là sparirebbe qui in silenzio — e le righe di
    // `spend` di questo turno non apparterrebbero a nessun job. È il guasto
    // che il test «la spesa di un giro di job finisce nel registro attribuita
    // a QUEL job» ha misurato prima che questa riga esistesse; passare dal
    // record è anche ciò che fa sopravvivere l'attribuzione a una ripresa.
    ...(record.jobId === null ? {} : { jobId: record.jobId }),
    // A job stays minimal across a resume, because the record still has
    // `jobId` and this object is rebuilt from the record, not from the
    // caller's TurnInput. A fresh non-job turn opts in through DriveOptions.
    promptMode:
      record.jobId !== null || options.promptMode === 'minimal' ? 'minimal' : 'interactive',
    ...(record.replyTo === null ? {} : { replyTo: record.replyTo }),
    ...(options.replyChannel !== undefined ? { replyChannel: options.replyChannel } : {}),
    ...(options.onDelta ? { onDelta: options.onDelta } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(options.steer ? { steer: options.steer } : {}),
    // Room snapshot from the record (#1308): a resume never recomputes
    // the audience with today's pairing. The snapshot is trusted only
    // when it still names this tenant/session; otherwise a conservative
    // room is resolved from the record fields.
    room: (() => {
      let owner = null;
      try {
        owner = deps.workMessageOwner?.() ?? null;
      } catch {
        owner = null;
      }
      const fallback = () =>
        resolveTurnRoom({
          principal: record.principal,
          tenant: record.tenant,
          surface: record.surface,
          sessionKey: record.sessionId,
          replyTo: record.replyTo ?? undefined,
          jobId: record.jobId ?? undefined,
          owner,
        });
      const snap = record.counters.room;
      if (
        snap !== undefined &&
        snap.tenant === record.tenant &&
        snap.sessionKey === record.sessionId &&
        // A legacy snapshot written by the old host-widening fallback
        // cannot keep a system/agent turn owner-private when its
        // recorded destination does not prove owner.
        (snap.audience.kind !== 'owner-private' ||
          record.principal.kind === 'owner' ||
          fallback().audience.kind === 'owner-private')
      )
        return snap;
      return fallback();
    })(),
  };

  // ---- Pre-loop: deterministic, no model call. ------------------------------
  // Permissions, taint and *which context this turn gets* are resolved before
  // anything is generated, so none of them can depend on what the model just
  // said. The class is a pure function of the principal and the tenant the
  // gateway already resolved — the same two values the kernel decides on.
  //
  // The taint comes from the **record**, not from the principal: see
  // `resumeTurn` §2. On a fresh turn the two agree by construction, which is
  // exactly why deriving it looked safe for as long as nothing resumed.
  const snapshot = makeSnapshot(deps.decide, input.principal, input.tenant, record.taint);
  const inputOrigin = input.inputOrigin ?? 'owner';
  snapshot.recordInput(input.authoredText ?? '', undefined, inputOrigin);
  const turnClass = roomPromptClass(input.room!);
  const shareConversationMemory = allowsSharedConversationMemory(
    deps,
    input,
    messages,
    sourceHistoryScope,
  );

  /**
   * The two doors the turn walks through without a tool — the reply and the
   * episode — asked of the kernel the same way a tool call is (ADR-0055).
   *
   * Same span name and attributes as `runTool`'s decision below, so a trace
   * reader sees one vocabulary: `muffin.policy_decision` with the capability,
   * the taint it was decided at, and the effect. The shipped floor answers
   * `allow` on both rows at every taint, and the memoised `check` makes the
   * per-round question free; what this buys is a decision that *exists* — a
   * sealed policy.json that tightens the row is obeyed, and the eval seam can
   * put a sink scene on a capability production really declares.
   */
  const door = (capability: CapabilityId, resource: DecisionRequest['resource']): Decision => {
    const span = deps.tracer.start(
      'muffin.policy_decision',
      { [ATTR.capability]: capability, [ATTR.taint]: snapshot.currentTaint() },
      turn,
    );
    const decision = snapshot.check(capability, resource, {});
    span.setAttributes({
      [ATTR.policyEffect]: decision.effect,
      ...(decision.effect === 'deny' ? { [ATTR.policyDenyCode]: decision.code } : {}),
    });
    span.end();
    return decision;
  };
  /**
   * Open, or the refusal that closed it — a `switch` over the closed union,
   * with `assertNever` in `default`, exactly like `runTool`'s.
   *
   * Anything but `allow` is a no: neither `draft` nor `ask` has a meaning on
   * these two rows (see `doors.ts`), so both refuse. What the `switch` buys
   * over `decision.effect !== 'allow'` is the fifth verdict: an inequality
   * treats a variant nobody wrote a branch for as a refusal and carries on,
   * which is the same silent fall-through — one sign flipped — that let
   * `draft` run as an implicit allow for a year. Here it breaks the build the
   * day the union grows, and throws if a value ever reaches it having
   * bypassed the type checker.
   */
  const doorRefusal = (decision: Decision): Exclude<Decision, { effect: 'allow' }> | undefined => {
    switch (decision.effect) {
      case 'allow':
        return undefined;
      case 'deny':
      case 'ask':
      case 'draft':
        return decision;
      default:
        return assertNever(decision);
    }
  };
  /** What a refusal is called on a span: the deny code when there is one, the verdict otherwise. */
  const refusalLabel = (refusal: Exclude<Decision, { effect: 'allow' }>): string =>
    refusal.effect === 'deny' ? refusal.code : refusal.effect;
  /**
   * May this turn write an episode into its tenant's memory right now?
   *
   * The refusal is counted on the turn, not swallowed: an episode that was
   * not written is a fact about this turn a reader of the trace must be able
   * to see.
   */
  const memoryDoorOpen = (): boolean => {
    if (!shareConversationMemory) return false;
    const refusal = doorRefusal(
      door(memoryWriteCapability.id, { kind: 'tenant', value: input.tenant }),
    );
    if (refusal === undefined) return true;
    turn.setAttributes({ 'muffin.memory.write_refused': refusalLabel(refusal) });
    return false;
  };

  /**
   * Tutto cio' che cambia dentro questo turno, in un oggetto solo.
   *
   * Era una dozzina di `let` tenuti insieme dalla chiusura di questa funzione;
   * e' un oggetto perche' le prossime fette portano `checkpoint`/`suspendHere`
   * e il corpo di giro **fuori** da qui, e una chiusura non attraversa un
   * confine di modulo — una firma a dieci parametri si', ed e' il posto dove
   * si scambia un contatore con un altro senza che niente diventi rosso.
   *
   * Le garanzie (`resumes` in sola lettura, `counters()` che copia,
   * `contextBuilt` che viene dai contatori e non dallo status) stanno su
   * `agent/loop/run-state.ts`, dove il test gemello le misura.
   */
  const run = new TurnRun(record, {
    resumed: options.resumed === true,
    wokenFromWait: options.wokenFromWait === true,
    continued: options.continued === true,
  });
  const executionConfig = deps.profile.execution ?? DEFAULT_EXECUTION;
  const execution = new ExecutionBudget(
    record.counters.activityAllowance === undefined
      ? executionConfig
      : { ...executionConfig, turnWallDeadlineMs: null, activeModelBudgetMs: null },
    Date.now,
    {
      initialActiveModelMs: run.activeModelMs,
      onActiveModelMs: (activeModelMs) => {
        run.activeModelMs = activeModelMs;
      },
    },
  );
  // Messaging requires a bound owner DM and prompt reply authority.
  const canWorkMessage =
    workMessagesAvailable(deps, input) &&
    snapshot.check(replyCapability.id, { kind: 'none' }, {}).effect === 'allow';
  const reactionTool =
    deps.reactionToolFor !== undefined &&
    input.promptMode === 'interactive' &&
    snapshot.check(replyCapability.id, { kind: 'none' }, {}).effect === 'allow'
      ? deps.reactionToolFor(record)
      : undefined;
  // Project and execute against the same per-turn catalogue.
  const turnDeps =
    reactionTool === undefined ? deps : { ...deps, tools: [...deps.tools, reactionTool] };
  const principalVisibleTools = visibleTools(
    turnDeps.tools,
    input.principal,
    deps.capabilities,
    deps.grants?.get(input.tenant),
    input.room,
  ).filter(
    (tool) =>
      (tool.spec.name !== WORK_MESSAGE_TOOL_NAME || canWorkMessage) &&
      (tool.capability !== memoryProposeCapability.id || shareConversationMemory),
  );
  // Use the same kernel for categorical denials before preload, search or
  // flat projection. The placeholder request only classifies eligibility.
  // Keep it outside the execution snapshot's cache so real calls are checked
  // with their own arguments, resource and current taint.
  const catalogueDecision = (capability: CapabilityId): Decision =>
    deps.decide({
      principal: input.principal,
      tenant: input.tenant,
      capability,
      resource: { kind: 'none' },
      args: {},
      taint: snapshot.currentTaint(),
    });
  const eligibleTools = principalVisibleTools.filter((tool) => {
    if (tool.spec.name === OPEN_VIEW_TOOL_NAME && !canWorkMessage) return false;
    const decision = catalogueDecision(tool.capability);
    return (
      decision.effect !== 'deny' ||
      ![
        'principal_forbidden',
        'rot_violation',
        'safe_mode',
        'no_capability',
        'tenant_mismatch',
      ].includes(decision.code)
    );
  });
  const discoveryTool = eligibleTools.find(
    (tool) => tool.spec.name === CAPABILITY_SEARCH_TOOL_NAME,
  );
  const wakeBarrier =
    options.wokenFromWait === true ? decodeWaitFor(options.waitForAtWake ?? record.waitFor) : null;
  // After an approval, the model may need to reissue a call discovered in
  // the suspended turn. The last wait can be for a process, and a claimed
  // wake that crashed can have no barrier left. Use the durable transcript
  // and the current eligible catalogue, including only tools this turn used.
  const resumingApproval =
    options.resumed === true &&
    (wakeBarrier?.kind === 'approval' || deps.approvals?.decidedUnconsumed(record.id) === true);
  const resumedToolNames = resumingApproval
    ? run.messages.flatMap((message) =>
        message.role === 'assistant'
          ? message.content.filter((block) => block.type === 'tool_use').map((call) => call.name)
          : [],
      )
    : [];
  const toolMenu = toolMenusFor(deps).for(input.session.id);
  const initialTools: string[] = [...DEFAULT_CORE_TOOL_NAMES];
  // Keep verified short follow-ups independent of discovery keywords.
  // Older checkpoints without an attestation use the ordinary catalogue.
  if (
    input.principal.kind === 'owner' &&
    turnClass === 'owner' &&
    inputOrigin === 'owner' &&
    input.hasVerifiedInputText === true
  ) {
    initialTools.push('fs_edit');
  }
  const capabilityExposure = createCapabilityExposure({
    eligible: eligibleTools,
    sessionMenu: toolMenu,
    coreNames: [
      ...(canWorkMessage ? [WORK_MESSAGE_TOOL_NAME] : []),
      ...(reactionTool === undefined ? [] : [reactionTool.spec.name]),
      ...initialTools,
      ...resumedToolNames,
    ],
    ...(discoveryTool === undefined
      ? {}
      : {
          discoveryTool,
          // Discovery is a context operation with no resource derived from its
          // arguments. It must be callable for a partial menu to be useful.
          canDiscover: () => catalogueDecision(discoveryTool.capability).effect === 'allow',
        }),
  });
  // Prioritize an authored link without treating forwards or quotations as
  // owner instructions. The actual URL is authorized in the ordinary call.
  const linkReader =
    input.principal.kind === 'owner' &&
    input.inputOrigin !== 'external' &&
    input.text.includes('://') &&
    speakerAttributedContent(input.text)
      .match(/\bhttps?:\/\/[^\s<>"'`]+/gi)
      ?.some((url) => URL.canParse(url) || URL.canParse(url.replace(/[),.!?;]+$/, '')))
      ? eligibleTools.find((tool) => tool.spec.name === 'http_get')
      : undefined;
  // The URL capability rejects a missing resource. That synthetic probe
  // distinguishes availability (e.g. safe mode) from the eventual URL check.
  const readerDecision = linkReader && catalogueDecision(linkReader.capability);
  const firstName =
    readerDecision?.effect === 'deny' && readerDecision.code !== 'resource_denied'
      ? undefined
      : linkReader?.spec.name;
  const preloaded = capabilityExposure.pressured
    ? preloadCapabilitiesForTask(capabilityExposure, input.text, 2, firstName)
    : null;
  const exposed = capabilityExposure.exposed;
  const initialProjection = capabilityExposure.snapshot();
  turn.setAttributes({
    'muffin.context.class': turnClass,
    'muffin.context.tools_exposed': exposed.length,
    'muffin.context.tools_hidden': initialProjection.hiddenCount,
    'muffin.context.capability_discovery': initialProjection.pressured,
    'muffin.context.tools_preloaded': preloaded?.loaded.length ?? 0,
  });

  /**
   * What every handler is told about the turn it is running in — built once,
   * because the barrier has to be the same object across the whole turn.
   *
   * Declared **here**, above every use, and not next to the closures at the
   * bottom of this function: `const` is not hoisted the way a `function`
   * declaration is, so a copy sitting after the loop would sit in its temporal
   * dead zone for the entire turn and throw `ReferenceError` on the first tool
   * call. The build said so; the runtime would have said so on message one.
   */
  const toolContext: ToolContext = {
    tenant: input.tenant,
    principal: input.principal,
    room: input.room,
    turnId: record.id,
    // The job, when this turn is one of its fires: a handler that pays for a
    // model call on the job's behalf (the reranker behind `memory_search` /
    // `memory_why`) has to be able to say so, or the per-job ceiling never
    // counts it.
    ...(input.jobId === undefined ? {} : { jobId: input.jobId }),
    sessionId: input.session.id,
    shareConversationMemory,
    runtimeInfo: deps.runtimeInfo,
    reportActivity: (ids) => {
      input.onProgress?.({ type: 'activity_overview', ids });
    },
    capabilityExposure: capabilityExposure.snapshot,
    taint: () => snapshot.currentTaint(),
    intrinsicTaint: () => snapshot.intrinsicTaint(),
    suspend: (spec) => {
      run.barrier = spec;
    },
    ...(capabilityExposure.discovery === undefined
      ? {}
      : { capabilityDiscovery: capabilityExposure.discovery }),
    durability: {
      failure: () => run.durabilityFailure,
      fail: (reason) => {
        run.durabilityFailure ??= reason;
      },
    },
    // `input.replyChannel` threaded through, per `ToolContext.replyChannel`'s
    // own docstring: the one field `send_file` (DAY-1 requirement B14) reads, absent
    // everywhere else.
    replyChannel: input.replyChannel ?? null,
  };

  /**
   * The live half of the echo protection: whatever this lease reads from a
   * secret-flavoured name is collected so the answering round can scrub it.
   *
   * *When*, not *what*: the classification is the single shared predicate in
   * `agent/loop/sensitive-echo.ts` (also read by the durable rehydration), so
   * the two can never disagree. A repaired call reads a resource exactly like
   * a fresh one does, so a repair must feed the same sink.
   */
  const noteSensitiveResourceEcho = (
    call: { name: string; args: unknown },
    outcome: ContentBlock,
  ): void => {
    const echo = echoContentFor(call.name, call.args, outcome);
    if (echo !== undefined) run.sensitiveResourceEchoes.push(echo);
  };

  /**
   * Ciò che le scritture durevoli e il corpo del giro leggevano per chiusura,
   * in un valore solo.
   *
   * `checkpoint`, `suspendHere`, `reconcile`, `closeRecord`, `announceEnd` e
   * `finish` vivono in `agent/loop/durability.ts`; `runRounds` e `recover` in
   * `agent/loop/round.ts`. Nessuno dei due vede più questa funzione: ricevono
   * questo oggetto. Nulla qui è copiato — `run` è lo stesso `TurnRun` che il
   * corpo del giro muta, `recupero` lo stesso array che `drive` svuota —
   * perché il punto è che le due metà restino la stessa cosa.
   *
   * Un oggetto solo, non due: `RoundScope` **estende** `TurnScope` con i sette
   * binding che il pre-loop risolve e che solo il giro legge, così la porta di
   * risposta che il giro chiede e la riga che `finish` scrive non possono
   * guardare due copie diverse dello stesso turno.
   */
  const scope: RoundScope = {
    deps: turnDeps,
    record,
    turn,
    input,
    run,
    snapshot,
    recupero,
    exposed,
    toolContext,
    noteSensitiveResourceEcho,
    turnClass,
    now,
    door,
    doorRefusal,
    refusalLabel,
    memoryDoorOpen,
    execution,
    toolMenu,
    projectIsCurrent: options.projectIsCurrent,
    admitContinuation: options.admitContinuation,
    sourceHistoryScope,
  };

  if (options.projectIsCurrent?.() === false)
    return finish(scope, 'error', PROJECT_UNAVAILABLE, 'project_unavailable');

  // A never-started queued turn can move to a new model. A transcript cannot.
  // Check the snapshot before recall, session projection or provider dispatch.
  const transcriptDestination = persistedInput?.voiceTranscriptDestination;
  if (
    transcriptDestination !== undefined &&
    transcriptDestination !== deps.voiceTranscriptDestination
  ) {
    return finish(
      scope,
      'error',
      'La destinazione è cambiata. Ho conservato il vocale senza inviare la trascrizione al nuovo modello.',
      'voice_destination_changed',
    );
  }

  if (!run.contextBuilt && record.projectSelection !== undefined) {
    run.messages.length = 0;
    run.messages.push(
      provenanceMessage('user', 'work', [{ type: 'text', text: PROJECT_CONTEXT_NOTE }]),
    );
    run.messages.push(
      inputMessage(
        primoMessaggio(input),
        inputOrigin,
        input.authoredText,
        input.hasVerifiedInputText,
        input.voiceTranscriptDestination,
      ),
    );
    run.contextBuilt = true;
    if (!checkpoint(scope)) return finish(scope, 'error', '');
  } else if (!run.contextBuilt) {
    /**
     * La finestra di history, letta **prima** del recall e non dopo.
     *
     * La finestra a gradini governa il soffitto di taint e le esclusioni dal
     * recall. `buildContext` allinea la sola proiezione alla prima richiesta
     * rimasta. Le risposte scartate per allineare il taglio restano escluse
     * dal recall e contribuiscono al soffitto esistente.
     */
    const currentHistoryScope = visiblePrivateHistoryScope(deps, input, sourceHistoryScope);
    const privateHistory = sessionHistoryForOwner(
      deps.sessions.read(input.session),
      currentHistoryScope,
      deps.voiceTranscriptDestination,
    );
    // Another binding's previously admitted history can also enter through
    // tenant recall. Unattested turns never write those shared episodes.
    const mayRecallHistory =
      // Automatic recall may use a separate embedding provider. The voice
      // destination does not authorize sending a transcript to that service.
      transcriptDestination === undefined &&
      !privateHistory.hasForeignBinding &&
      (sourceHistoryScope === undefined || sourceHistoryScope === currentHistoryScope);
    const spoken = reinjectedHistory(
      sourceHistoryScope === null ? [] : privateHistory.visible,
      MAX_HISTORY_TURNS,
      HISTORY_CUT_STEP,
    );
    const legacyQuestions = deps.turns.legacyContinuationQuestionIds(
      input.tenant,
      input.session.id,
      spoken.kept.flatMap((message) =>
        message.role === 'assistant' && message.traceId !== undefined ? [message.traceId] : [],
      ),
    );
    spoken.kept = spoken.kept.filter(
      (message) =>
        message.role !== 'assistant' ||
        (!legacyQuestions.has(message.traceId ?? '') &&
          !hasLegacyContinuationDescriptions(message.content)),
    );
    /**
     * I turni gia nel contesto: quelli della finestra, piu **questo**.
     *
     * `record.id` e nell elenco perche gli episodi di questo turno sono gia
     * scritti quando il recall gira — quello dell owner un attimo fa, e al
     * resume anche quello dell agente. Ripescarli sarebbe far rileggere al
     * modello cio che ha appena detto come se qualcun altro l avesse
     * confermato.
     */
    const traceIdsInWindow = spoken.kept
      .map((m) => m.traceId)
      .filter((id): id is string => id !== undefined);
    const turniInContesto = [record.id, ...traceIdsInWindow];

    // Evidence first: what was said is recorded before anything is generated, so
    // a crash mid-turn cannot lose the input that caused it.
    let currentEpisodeId: number | undefined;
    if (deps.memory && memoryDoorOpen()) {
      currentEpisodeId = deps.memory.store.addTurnIngressOnce({
        tenantId: input.tenant,
        connector: input.surface,
        threadKey: input.session.id,
        role: 'user',
        kind: 'message',
        content: input.text,
        // `record.taint`, not `initialTaint(input)`: the `input` in scope
        // here is `drive`'s own reconstruction from `record` a few dozen
        // lines up, which has no `contentTaint` to read (resume has none to
        // reconstruct, so it is not carried). `record.taint` is the value
        // `enqueueTurn`/`runTurn` already computed with `initialTaint` at
        // creation — a forwarded message's episode is the exact "enters
        // memory at the owner's tier" step the audit named (DAY-1 requirement B16), and
        // this is the row this slice exists to stop writing at tier 0 for
        // content nobody at tier 0 actually said.
        trustTier: record.taint,
        createdAt: now().toISOString(),
        // Il turno che l ha prodotto — lo stesso valore che la history porta
        // come `traceId`, cosi "l ho gia davanti" e un confronto di identita e
        // non di testo.
        turnId: record.id,
      });
    }

    // Recall is deterministic and happens before the model sees anything. Its
    // taint is folded into the snapshot here, which is what closes the
    // remember-then-act path: a fact a stranger planted months ago raises the
    // taint of this turn exactly as if they had just spoken.
    const recalled: ContentBlock[] = [];
    const timeZone = routineTimeZone(deps, input);
    const creation = routineCreationBlock(deps, input);
    if (creation !== null) recalled.push(creation);
    // Both local recall ranking and the transcript must know which effects undo put back.
    const undoneTraceIds = deps.turns.undoneTraceIds(traceIdsInWindow);
    if (deps.memory && mayRecallHistory && routineMayRecallOwnerMemory(deps, input)) {
      const recallSpan = deps.tracer.start(
        'muffin.tool_call',
        { [ATTR.operationName]: 'memory.recall' },
        turn,
      );
      try {
        // Automatic recall is text and vector retrieval only. The model
        // reranker stays on the deliberate `memory_search` path: in front of
        // every owner turn it was most of the time before the first answer on
        // the installed gateway (#942) — a light-lane model call per message,
        // greetings included — and the paired replay showed no ranking gain
        // worth that wait. Read at call time, so a hot-swapped reranker is
        // still excluded here.
        const { reranker: _deliberateOnly, ...automaticRecall } = deps.memory.recall;
        const priorUserIndex = spoken.kept.findLastIndex((message) => message.role === 'user');
        const priorUser = spoken.kept[priorUserIndex];
        const priorId = priorUser?.traceId;
        // A late correction can share the turn ID of a reply that preceded it.
        const priorReply =
          currentHistoryScope !== undefined &&
          priorId !== undefined &&
          priorId !== record.id &&
          privateHistory.scopes.get(priorId) === currentHistoryScope &&
          !undoneTraceIds.has(priorId) &&
          record.taint === 0 &&
          priorUser?.tier === 0
            ? spoken.kept
                .slice(priorUserIndex + 1)
                .findLast(
                  (message) =>
                    message.traceId === priorId &&
                    message.role === 'assistant' &&
                    message.interim === undefined &&
                    message.tier === 0,
                )
            : undefined;
        const result = await recall(automaticRecall, input.tenant, input.text, {
          // Record audience gated against the room before ranking: a
          // host-tenant turn bound for a group destination recalls
          // public records only, never owner-private history. The one
          // exception is D3, ratified before this gate: an owner
          // routine on an unrecognised connector (room unknown,
          // destination not provably others — routineMayRecallOwnerMemory
          // already decided that above) keeps the recall it always had.
          roomAudience:
            input.room!.audience.kind === 'unknown' && input.tenant === 'host'
              ? { kind: 'owner-private' }
              : input.room!.audience,
          excludeTurnIds: turniInContesto,
          // This text can rank existing local matches only, under the same history scope.
          ...(priorUser && priorReply
            ? {
                localEpisodeContext: `${priorUser.content.slice(0, 400)} ${priorReply.content.slice(0, 400)}`,
              }
            : {}),
          // Tenuto accanto al lineage e non sostituito da lui: e la garanzia
          // che non dipende dalla colonna nuova, quindi vale anche su una
          // riga che il lineage non ce l ha.
          ...(currentEpisodeId !== undefined ? { excludeEpisodeId: currentEpisodeId } : {}),
        });
        // Only untrusted memories (group/web/tool) raise the *policy* taint
        // of this turn, and they do it with `raiseCeiling`: a greeting that
        // fishes out a year-old web note is not a summary of that page, and
        // must not stamp its own reply as tier 3. `raiseTaint` stays for
        // what *this* turn itself observes (a tool result, a group message).
        // Owner and known-contact memories do not, by themselves, paint the
        // turn as "contenuto esterno (web o tool)".
        const inherited = recallUntrustedTaint(result);
        const origin = recallTaintOrigin(result);
        if (inherited > 0) snapshot.raiseCeiling(inherited, origin ?? 'un ricordo non fidato');
        recallSpan.setAttributes({
          'muffin.memory.items': result.items.length,
          'muffin.memory.strategies': result.strategies.join(','),
          [ATTR.taint]: inherited,
        });
        const rendered = renderForPrompt(result);
        if (rendered !== '') recalled.push({ type: 'text', text: rendered });
        // Una routine all'owner riceve anche gli eventi importanti recenti, che il
        // recall (guidato dal testo del compito) non può vedere. Vedi routine-context.ts.
        const events = await recentEventsBlock(deps, input, now(), timeZone);
        if (events !== null) recalled.push(events);
        recallSpan.end();
      } catch (error) {
        // Recall is an improvement, not a precondition: a turn without memory is
        // worse, a turn that refuses to start is broken.
        recallSpan.end({ error });
      }
    }

    /**
     * The session transcript, and the taint that comes with it — `raiseCeiling`
     * before the rows reach the transcript, because the whole property is that
     * the turn is *decided* at the tier of everything in its context (ADR-0044
     * §Revisione, "la history non lava la provenienza"; a DAY-1 readiness
     * invariant).
     *
     * The policy ceiling covers the full stepped window, including leading
     * reply fragments withheld by `buildContext`. `taintForIds` resolves
     * every `traceId` in that window in one query.
     *
     * `raiseCeiling`, same reasoning as the plan above, and the exact gap the
     * 17/08 revision's own "Cosa NON copre" named and left open: without it, a
     * clean turn two messages after a `fs_read` was still marked as tainted as
     * the read that never aged out of the window, because every turn's own
     * reply re-entered as new history at the tier it had merely *inherited*.
     * The 17/08 fix stays — a turn sitting on tainted reinjected history still
     * cannot act as if it were clean, `currentTaint()` still says so to every
     * `check()` below — only the *stamp this turn leaves for the next one* no
     * longer inherits a tier this turn did not itself produce.
     */
    const taintByTrace = deps.turns.taintForIds(traceIdsInWindow);
    snapshot.raiseCeiling(
      historyTaint(spoken.kept, taintByTrace),
      'la conversazione precedente, riletta in questo turno',
    );

    const historyStops = deps.turns.historyStopsForIds(
      input.tenant,
      input.session.id,
      currentHistoryScope === undefined
        ? []
        : traceIdsInWindow.filter((id) => privateHistory.scopes.get(id) === currentHistoryScope),
    );

    // Compiled current state (#1304): deterministic local query, no model,
    // audience-filtered before render and fail-closed for routines whose
    // destination is not provably the owner. Degrades like recall — a state
    // failure must not stop the turn — and raises the taint ceiling by the
    // worst tier included, so state is never a provenance laundry. Project
    // turns never reach here (isolated context above).
    let stateBlock: string | null = null;
    if (deps.state !== undefined && mayRecallHistory && routineMayRecallOwnerMemory(deps, input)) {
      try {
        const audience = stateAudience(deps, input);
        if (audience.kind !== 'unknown') {
          const assertions =
            audience.kind === 'group'
              ? [
                  ...deps.state.activeAssertions(audience.tenantId),
                  ...deps.state.activeAssertions('host'),
                ]
              : deps.state.activeAssertions(audience.tenantId);
          const compiled = compileStateBlock(
            projectState(assertions, {
              now: now(),
              audience,
              shares: audience.kind === 'group' ? deps.state.sharesFor(audience.tenantId) : [],
            }),
            { now: now() },
          );
          stateBlock = compiled.text;
          if (compiled.maxTier > 0) {
            snapshot.raiseCeiling(compiled.maxTier, 'stato corrente da fonte non fidata');
          }
        }
      } catch {
        stateBlock = null;
      }
    }

    // History token budget (#1325), every turn alike — no special
    // paths: verbatim history is trimmed oldest-first to a declared
    // estimated-token ceiling (the 40-turn window had none and could
    // dominate the request; the recent-messages floor is the one
    // declared exception). Trimmed here, after taint/stops were
    // computed over the full window, so provenance ceilings do not
    // shrink with the prompt; compiled state above stays whole. The
    // trim updates `dropped` too, so a window that had dropped
    // nothing still gets buildContext's cut announcement and
    // first-user alignment when the budget cuts it.
    const trimmed = trimHistoryToTokenBudget(spoken);
    spoken.kept = trimmed.kept;
    spoken.dropped = trimmed.dropped;
    // Phase timing (#1325): where the pre-model seconds went, on the
    // turn span beside the model/tool spans that already existed.
    turn.setAttributes({
      'muffin.turn.context_ms': Date.now() - contextStartedAt,
      'muffin.turn.history_messages': spoken.kept.length,
    });
    // /debug facts (#1325): counts and booleans only, never content,
    // bound to this turn and noted only for the interactive owner
    // turns the meter records — a job must not pollute /debug.
    if (record.principal.kind === 'owner' && record.jobId === null)
      deps.turnTiming?.noteContext(record.id, {
        stateIncluded: stateBlock !== null && stateBlock !== '',
        toolsExposed: exposed.length,
      });
    run.messages.length = 0;
    const builtContext = buildContext(
      input,
      recalled,
      spoken,
      now(),
      deps.model,
      deps.profile.name,
      deps.istanza?.(),
      timeZone,
      undoneTraceIds,
      turnClass === 'owner' &&
        deps.memory !== undefined &&
        !deps.memory.store.hasActiveFacts(input.tenant) &&
        spoken.kept.length === 0,
      { stops: historyStops, scopes: privateHistory.scopes, sourceScope: sourceHistoryScope },
      stateBlock,
      ownerClockApplies(deps, input),
    );

    if (initialProjection.pressured) {
      // Local progressive discovery is not provider magic: the model must know
      // that the current schema menu is intentionally partial. Keep that fact
      // in volatile harness context (never owner words), immediately before
      // the real owner input so the under-cap stable prefix remains untouched.
      const ownerIndex = Math.max(0, builtContext.length - 1);
      builtContext.splice(
        ownerIndex,
        0,
        harnessMessage('user', [{ type: 'text', text: CAPABILITY_DISCOVERY_GUIDANCE }]),
      );
    }

    run.messages.push(...builtContext);

    // `record.taint`, the same substitution and for the same reason as the
    // episode write above: `initialTaint(input)` here would read `drive`'s
    // own reconstructed `input`, which never carries `contentTaint`.
    // `record.taint` is what `enqueueTurn`/`runTurn` already computed with
    // `initialTaint` at creation — never a literal 0 that would make a group
    // turn's own user line, or a forwarded message's (DAY-1 requirement B16), read as
    // clean once a later turn in the same conversation reinjects it
    // (`agent/context/history-taint.ts`, ADR-0044 §"la history non lava la
    // provenienza").
    const voiceEvidence = persistedInput?.privateVoiceEvidence;
    const recordingRoute = input.audios?.length === 1 ? input.audios[0]?.destination : undefined;
    const privateExcerpt =
      recordingRoute !== undefined &&
      recordingRoute === deps.voiceTranscriptDestination &&
      typeof sourceHistoryScope === 'string' &&
      voiceEvidence?.scope === sourceHistoryScope
        ? voiceEvidence
        : undefined;
    deps.sessions.appendTurnIngress(input.session, {
      role: 'user',
      content:
        privateExcerpt === undefined ? input.text : `${input.text}\n\n${privateExcerpt.text}`,
      surface: input.surface,
      createdAt: now().toISOString(),
      traceId: turn.traceId,
      tier:
        privateExcerpt !== undefined && privateExcerpt.tier > record.taint
          ? privateExcerpt.tier
          : record.taint,
      ...(sourceHistoryScope === undefined ? {} : { privateHistoryScope: sourceHistoryScope }),
      ...voiceSessionBinding(input),
    });
    // Marked before the first model call, so a crash inside recall replays the
    // preamble (one duplicated episode, absorbed by consolidation) while a
    // crash anywhere after it does not. The window is the microseconds between
    // two synchronous SQLite writes.
    run.contextBuilt = true;
    // Lost the claim before the turn even got going — reachable only if
    // `resumeTurn`'s own `claim()` won a row a steal then immediately took
    // back, a vanishingly narrow window. `finish` re-attempts its own fenced
    // write, finds the same fencing failure, and returns the honest
    // lost-claim result without pretending anything was said.
    if (!checkpoint(scope)) return finish(scope, 'error', '');
  } else if (options.resumed === true && options.admitContinuation === undefined) {
    // A resumed turn re-enters a transcript that a crash may have left with a
    // question and no answer. Repairing it is not optional: a `tool_use` block
    // without its `tool_result` is a malformed request, and the provider says
    // so on the very first call.
    const lostClaim = await reconcile(scope);
    if (lostClaim !== null) return lostClaim;
    if (options.wokenFromWait === true) {
      const waitFor = wakeBarrier;
      // Lo stesso giudizio che dà la lane quando sceglie chi svegliare, con lo
      // stesso registro sotto: senza `answered` una barriera d'approvazione
      // risulterebbe non soddisfatta qui, e il turno si risveglierebbe con
      // «non hai risposto» proprio nel momento in cui la risposta è arrivata.
      const aperta =
        waitFor !== null &&
        satisfied(waitFor, {
          ...(deps.approvals === undefined
            ? {}
            : { answered: (id: string) => deps.approvals?.answered(id) === true }),
        });
      // #762(a) — il referto afferma la scadenza solo se l'ha osservata. La
      // barriera dice *cosa* si aspettava, non *chi* ha svegliato: un click su
      // un'altra domanda sveglia la riga a prescindere, quindi una barriera
      // chiusa con la scadenza nel futuro è un risveglio da risposta — se il
      // registro mostra una risposta data — o un risveglio anticipato di cui
      // non si conosce la causa. Mai una scadenza non passata. La scadenza la
      // si legge dalla riga prima del claim (`wakeAtAtWake`, che il claim
      // spegne insieme alla barriera).
      const adesso = (deps.now ?? (() => new Date()))().getTime();
      const wakeAtRaw = options.wakeAtAtWake ?? record.wakeAt ?? null;
      const wakeAtMs = wakeAtRaw === null ? Number.NaN : Date.parse(wakeAtRaw);
      const scaduta = Number.isFinite(wakeAtMs) && (wakeAtMs as number) <= adesso;
      const rispostaNelRegistro = deps.approvals?.decidedUnconsumed(record.id) ?? false;
      // Core commits the owner's reply into the same checkpoint and clears
      // wake_at. A timeout leaves the deadline in place until the claim.
      const ownerReplied = waitFor?.kind === 'owner_reply' && options.wakeAtAtWake === null;
      const why: WakeReason =
        aperta || ownerReplied
          ? 'event'
          : scaduta
            ? 'timer'
            : rispostaNelRegistro
              ? 'answer'
              : 'early';
      turn.setAttributes({ 'muffin.turn.woken_by': why });
      // Harness control (a transition report for this resume), not owner
      // words: a continuation to a new lease archives it instead of replaying
      // it — the approved work it refers to already completed.
      const boundApproval =
        waitFor?.kind === 'approval' && deps.approvals?.get(waitFor.id)?.invocation != null;
      let testo = wakeReport(waitFor, why, boundApproval);
      // #762(b) — il trade è esplicito. Su una barriera d'approvazione la
      // guardia di ripresa e il referto parlano già di domande e risposte; su
      // un processo (o senza barriera) il modello riceveva solo il referto
      // dell'uscita, mentre la domanda aperta veniva ritirata e la decisione
      // presa restava non consumata. La nota nomina entrambi gli stati.
      if (waitFor?.kind !== 'approval') {
        const nota = approvalFootnote(
          deps.approvals?.open(record.id)?.capability ?? null,
          deps.approvals?.decidedUnconsumed(record.id, true) ?? false,
        );
        if (nota !== null) testo += `\n${nota}`;
      }
      run.messages.push(harnessMessage('user', [{ type: 'text', text: testo }]));
    }
  }

  try {
    return await runRounds(scope);
  } catch (error) {
    if (error instanceof ActivityAllowanceError)
      return releaseContinuable(scope, 'activity_budget', 0);
    if (error instanceof ProviderError || error instanceof ReasoningConfigurationError) {
      // Retry exhaustion is a yielded lease, not a connector exception — when
      // another attempt could still help. A retryable transport failure (or a
      // malformed-output cascade that spent itself in the loop) releases the
      // turn as continuable with the work intact and no session chatter: the
      // diagnostic is execution truth, delivered structurally, not a message
      // Muffin supposedly said. Only a non-retryable provider failure stays
      // terminal, on the pre-existing path below.
      if (error instanceof ProviderError && error.retryable) {
        return releaseContinuable(
          scope,
          error.source === 'output' ? 'recovery_exhausted' : 'provider_transport',
          error.source === 'output'
            ? scope.run.recoveriesUsed
            : MAX_TRANSPORT_RETRIES - scope.run.transportRetriesLeft,
        );
      }
      // Persist the terminal diagnostic before delivery so a failed send or
      // restart can recover this exact notice without invoking the provider.
      const text = providerErrorReply(error);
      scope.run.messages.push(markProviderErrorReplyForRecovery(text));
      return finish(scope, 'error', text, 'provider_error');
    }
    // `drive` owns the last part of this failure path: it drains pending
    // `/steer` corrections and may add diagnostics to the turn span. End the
    // span there, after those attributes have been recorded.
    // Same reason `announceEnd` is repeated here: a provider that exhausted its
    // retries never reaches `finish`, and a row left `running` by a turn that
    // is definitely over would be reclaimed as *interrupted* — "we do not know
    // whether it ran" — when we know exactly how it ended.
    closeRecord(scope, 'error');
    // A turn that threw still recorded the owner's words at the top of this
    // function, so they are still owed extraction. Announced here as well as in
    // `finish` because a provider that exhausted its retries never reaches
    // `finish` at all, and "the memory lane starts only when the model behaves"
    // is not a property anyone would have chosen.
    announceEnd(scope, 'error');
    throw error;
  } finally {
    execution.close();
  }
}

/** The words the turn was started with — the last thing the owner said. */

function lastUserText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'user') continue;
    const text = message.content
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (text !== '') return text;
  }
  return '';
}
