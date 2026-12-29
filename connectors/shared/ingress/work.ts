import {
  type AutomationRule,
  dispatchRuntimeEvent,
  type RuntimeEvent,
} from '../../../agent/automation.js';
import {
  askWhichContinuation,
  ContinuationGone,
  continueTurn,
  enqueueTurn,
  type LoopDeps,
  resolveContinuation,
  resolveFollowup,
  runTurn,
  type TurnDelta,
  type TurnEvent,
  type TurnInput,
  type TurnResult,
} from '../../../agent/loop.js';
import type { AudioBlock, ImageBlock } from '../../../agent/providers/types.js';
import type { TrustTier } from '../../../core/policy/types.js';
import type { SessionStore } from '../../../core/session/store.js';
import type { SurfaceIdentity } from '../../../core/surface/types.js';
import { LANE_TURNS, type ModelLane } from '../../../core/turns/model-lane.js';
import type { InboundEvent, IngressPort } from './types.js';

/**
 * Slice 14, the `work` stage: creating the turn and its durable record.
 *
 * This is the **only** place an inbound event reaches `runTurn`. Not a
 * stylistic preference — `docs/evidence/ingresso-unico-e-nucleo-2026-09-05.md`
 * §4 invariant 1 makes it load-bearing: the `surface` column this call writes
 * (`core/turns/store.ts`, `surface TEXT NOT NULL`) is a durable routing key,
 * read back after a restart by three independent maps in `cli/surface.ts` and
 * `agent/runtime.ts` (`doors`, `streams`, `approvers`). Before this slice each
 * connector wrote it as its own string literal (`surface: 'telegram'`,
 * `surface: 'discord'`) beside a second literal used to register the door, and
 * nothing made the two agree. Here it is `port.surface.id` — the same value
 * `cli/surface.ts` keys the maps with, because `INGRESS_PORTS` hands both
 * halves the one `IngressPort`.
 *
 * Everything a *platform* knows stays out: the live sinks arrive as plain
 * callbacks, the reply address arrives as the opaque record the port already
 * writes to the durable row, and the identity arrives already resolved by
 * `identify()` (§4 invariant 4 — one place decides a `sessionKey`).
 */

export type WorkDeps = {
  readonly loop: LoopDeps;
  /**
   * The same store `loop.sessions` names. Taken explicitly because the port
   * already had to resolve one for its own command stitching, and because a
   * second store here would open the exact gap `/new` closes: the command
   * archives the conversation the *next* turn reopens, so both must be the
   * same object.
   */
  readonly sessions: SessionStore;
  /**
   * La ModelLane dell'execution owner di questo processo (#533).
   *
   * Obbligatoria, per la stessa ragione per cui `TurnLane` e `Scheduler` la
   * pretendono: un turno in arrivo che non la prende è una chiamata al modello
   * fuori dalla corsia unica della Home — il terminale aspetterebbe Telegram
   * e Telegram non aspetterebbe nessuno, e la «singola ModelLane» sarebbe una
   * frase su due token diversi. Il processo che costruisce la porta passa la
   * sua: il gateway la sua condivisa, il REPL senza gateway la sua.
   */
  readonly lane: ModelLane;
  /**
   * Rules already resolved for this process/tenant.
   *
   * This is a narrow execution seam, NOT an implicit consumer of the SQLite
   * AutomationRuleStore. As of #851 the store persists definitions and the
   * compileStoredAutomationRule adapter exists, but production gateway/surface
   * call sites do not yet provide a host-owned action resolver and compiled
   * rules. Those persisted message.received definitions therefore do NOT run
   * on live ingress. Tests injecting rules here prove the seam only, not
   * a production-persisted automation feature. Missing rules keep the existing
   * zero-rule ingress path unchanged and must never be advertised as active.
   */
  readonly automationRules?: readonly AutomationRule<TurnResult>[] | undefined;
};

export type WorkRequest = {
  readonly projectSelection?: TurnInput['projectSelection'];
  /**
   * The identity the port already committed for this event (Telegram's
   * `bind`, `updates.ts`) — threaded in so the row this call writes is the row
   * the event already points at, never a second competing one
   * (`slice/inbound-unit`, ADR-0035 emendamento №6).
   */
  readonly workId: string;
  /** A verified direct reply to a delivered invitation for this Work. */
  readonly resumeInvitation?: { readonly leaseIndex: number; readonly authorize: () => boolean };
  /** `identify()`'s own answer, resolved once by the router. */
  readonly identity: SurfaceIdentity;
  readonly text: string;
  /**
   * What `text` carries beyond the sender's own tier, `contentTierOf` over the
   * event's parts. One number: `agent/loop.ts` reuses it for the row's
   * starting taint and for the episode/session writes of this same message
   * (DAY-1 requirement B16, ADR-0044 amendment).
   */
  readonly contentTaint: TrustTier;
  /**
   * Where the answer goes, on the record rather than only on this stack — the
   * port's own opaque address, unchanged, because the durable schema is
   * untouched by this slice (§4 invariant 2) and only the port can read it
   * back on the way out.
   */
  readonly replyTo: Record<string, unknown>;
  readonly signal: AbortSignal;
  readonly steer: () => string[];
  readonly images?: readonly ImageBlock[] | undefined;
  readonly audios?: readonly AudioBlock[] | undefined;
  readonly privateVoiceEvidence?: TurnInput['privateVoiceEvidence'];
  readonly voiceTranscriptDestination?: string | undefined;
  /** The sender spoke (own voice note, any route): room modality fact, #1319. */
  readonly voiceNote?: true | undefined;
  readonly onDelta?: ((delta: TurnDelta) => void) | undefined;
  readonly onProgress?: ((event: TurnEvent) => void) | undefined;
  /**
   * Accoda adesso, senza aspettare la corsia.
   *
   * La decisione è del chiamante perché non è una proprietà del lavoro: è una
   * proprietà del **processo**. Il gateway ha una `TurnLane` che batte e a cui
   * si può dare la spinta (`onWork`), quindi una riga `runnable` è lavoro che
   * qualcuno raccoglierà davvero; il REPL senza gateway non ha quella corsia —
   * accodare lì vorrebbe dire una risposta che non arriva mai — e continua a
   * fare la cosa di prima: aspettare. Il router legge `lane.busy()` una volta
   * sola, **prima** di aprire i sink vivi, e passa qui quella decisione: un
   * secondo controllo dentro `runWork` sarebbe una seconda verità sullo stesso
   * fatto, con una finestra fra le due.
   */
  readonly enqueueNow?: boolean | undefined;
};

/** Il lavoro è scritto e tocca alla corsia; nessuna consegna in banda è avvenuta. */
export type EnqueuedWork = { readonly kind: 'enqueued'; readonly workId: string };

export async function runWork(
  deps: WorkDeps,
  port: IngressPort,
  event: InboundEvent,
  req: WorkRequest,
): Promise<TurnResult | EnqueuedWork> {
  const runtimeEvent: RuntimeEvent = {
    occurrenceId: req.workId,
    kind: 'message.received',
    source: port.surface.id,
    observedAt: event.receivedAt.toISOString(),
    evidence: {
      eventId: event.eventId,
      compositionId: event.compositionId,
      text: req.text,
      principalKind: req.identity.principal.kind,
      tenant: req.identity.tenant,
      contentTaint: req.contentTaint,
    },
  };

  return dispatchRuntimeEvent(runtimeEvent, deps.automationRules ?? [], {
    mode: 'agent',
    run: () => runAgentWork(deps, port, event, req),
  });
}

async function runAgentWork(
  deps: WorkDeps,
  port: IngressPort,
  event: InboundEvent,
  req: WorkRequest,
): Promise<TurnResult | EnqueuedWork> {
  // Preserve the transport's attribution before composing or redacting text.
  const authoredParts = event.parts.filter(
    (part) => part.source === 'author' || part.source === 'caption',
  );
  const authoredText = authoredParts.map((part) => part.text).join('\n');
  const hasVerifiedInputText = authoredParts.some(
    (part) => part.verifiedSenderText === true && part.text.trim() !== '',
  );
  const transcriptBinding =
    req.voiceTranscriptDestination === undefined
      ? {}
      : { voiceTranscriptDestination: req.voiceTranscriptDestination };
  const selection = {
    turns: deps.loop.turns,
    principal: req.identity.principal,
    tenant: req.identity.tenant,
    sessionId: req.identity.sessionKey,
    text: req.text,
    hasAttachment:
      req.images !== undefined ||
      req.audios !== undefined ||
      req.voiceTranscriptDestination !== undefined,
  };
  /**
   * L'accodamento va deciso **prima** di aspettare la corsia, o non è un
   * accodamento: la corsia occupata è proprio la condizione che qui non deve
   * bloccare il drain. Le due letture (`resolveContinuation`, `resolveFollowup`)
   * sono le stesse che il ramo sincrono rifà sotto la corsia: qui servono solo
   * a non accodare un messaggio che appartiene a un turno già aperto.
   */
  if (req.enqueueNow === true && req.resumeInvitation === undefined) {
    const selectionAt = { ...selection, nowMs: Date.now() };
    const match =
      req.projectSelection !== undefined
        ? { kind: 'none' as const }
        : resolveContinuation(selectionAt);
    const follow =
      req.projectSelection === undefined && match.kind === 'none'
        ? resolveFollowup(selectionAt)
        : null;
    if (match.kind === 'none' && follow === null && deps.loop.turns.get(req.workId) === null) {
      const session = deps.sessions.open(req.identity.sessionKey);
      enqueueTurn(deps.loop, {
        principal: req.identity.principal,
        tenant: req.identity.tenant,
        room: req.identity.room,
        surface: port.surface.id,
        session,
        text: req.text,
        ...(req.projectSelection === undefined ? {} : { projectSelection: req.projectSelection }),
        authoredText,
        hasVerifiedInputText,
        contentTaint: req.contentTaint,
        ...(req.images === undefined ? {} : { images: [...req.images] }),
        ...(req.audios === undefined ? {} : { audios: [...req.audios] }),
        ...(req.voiceNote === undefined ? {} : { voiceNote: true as const }),
        ...transcriptBinding,
        ...(req.privateVoiceEvidence === undefined
          ? {}
          : { privateVoiceEvidence: req.privateVoiceEvidence }),
        id: req.workId,
        replyTo: req.replyTo,
      });
      return { kind: 'enqueued', workId: req.workId };
    }
  }
  /**
   * La corsia prima della riga, come i turni inoltrati dal terminale
   * (`core/gateway/forward.ts`): niente parte finché non la teniamo, quindi
   * due stanze diverse (o il terminale e Telegram) non chiamano mai il
   * modello insieme sulla stessa Home.
   *
   * Attesa pollata e non rifiuto: un aggiornamento rifiutato andrebbe
   * riaccodato da qualche parte, e quel «da qualche parte» è una seconda
   * coda accanto a quella che la lane già possiede. Se il segnale scatta
   * mentre si aspetta, si procede comunque verso `runTurn`, che con un
   * segnale abortito torna subito `aborted` senza chiamare il modello.
   */
  while (!req.signal.aborted && deps.lane.take(LANE_TURNS) !== null) {
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    // P0-B: an event naming previous work continues it instead of duplicating
    // it. The claim may already have bound this event to the continuable row;
    // either way the decision is re-derived here from the shared resolver —
    // the bind is an identity, never an execution order.
    const session = deps.sessions.open(req.identity.sessionKey);
    const selectionAt = { ...selection, nowMs: Date.now() };
    const match =
      req.resumeInvitation !== undefined
        ? { kind: 'single' as const, turnId: req.workId }
        : req.projectSelection !== undefined
          ? { kind: 'none' as const }
          : resolveContinuation(selectionAt);
    if (match.kind === 'ambiguous') {
      return askWhichContinuation(
        {
          turns: deps.loop.turns,
          sessions: deps.sessions,
          model: deps.loop.model,
          workMessageOwner: deps.loop.workMessageOwner,
        },
        {
          // The row the ambiguity question writes is the id this event already
          // carries: composition, delivery and recovery point at it, so it
          // must exist.
          workId: req.workId,
          principal: req.identity.principal,
          tenant: req.identity.tenant,
          surface: port.surface.id,
          session,
          text: req.text,
          replyTo: req.replyTo,
          room: req.identity.room,
          candidateIds: match.candidateIds,
        },
      );
    }
    const follow =
      req.projectSelection === undefined && match.kind === 'none'
        ? resolveFollowup(selectionAt)
        : null;
    const target = match.kind === 'single' ? match.turnId : follow?.turnId;
    if (target !== undefined) {
      const row = deps.loop.turns.get(target);
      // Bound to a row that is no longer continuable (completed or claimed
      // elsewhere since the bind): never recompute under a foreign identity —
      // defer and let `recover` resolve against the durable row.
      if (row === null || row.status !== 'continuable') throw new ContinuationGone(req.workId);
      const continued = await continueTurn(deps.loop, target, {
        message: {
          role: 'user',
          content: [
            { type: 'text', text: req.resumeInvitation === undefined ? req.text : authoredText },
          ],
        },
        ...(req.resumeInvitation === undefined ? {} : { resumeInvitation: req.resumeInvitation }),
        session,
        viewer: {
          principal: req.identity.principal,
          tenant: req.identity.tenant,
          surface: port.surface.id,
          replyTo: req.replyTo,
        },
        signal: req.signal,
        steer: req.steer,
        replyChannel: event.address.channel,
        ...(req.onDelta === undefined ? {} : { onDelta: req.onDelta }),
        ...(req.onProgress === undefined ? {} : { onProgress: req.onProgress }),
      });
      // Lost the grant race after the re-check (narrow, but real under two
      // overlapping drains): same road as above — defer, never recompute.
      if (
        'why' in continued &&
        continued.why !== 'dead_route' &&
        continued.why !== 'project_unavailable'
      )
        throw new ContinuationGone(req.workId);
      if ('why' in continued) {
        // The loop refused a fourth doomed lease on a route that has not
        // answered three times with no new work. That refusal IS the answer
        // to this "riprendi": deliver it on the continuable row instead of
        // deferring into another silent wait. No lease started, no model
        // call spent, the row stays continuable for a later retry.
        return {
          text: continued.detail,
          iterations: 0,
          traceId: target,
          turnId: target,
          stopped: 'continuable' as const,
          reason: continued.why,
          taint: row.taint,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      return continued;
    }
    // The bind committed an identity that already has a row, yet the
    // re-derivation no longer names it as a continuation (the invitation
    // window or the ambiguity-question TTL closed while this event waited
    // for the lane). `runTurn` would `INSERT` under that id and die on the
    // primary key; the durable row wins, and `recover` resolves this event
    // against it — the same road as a vanished continuation target.
    if (deps.loop.turns.get(req.workId) !== null) throw new ContinuationGone(req.workId);
    return await runTurn(deps.loop, {
      signal: req.signal,
      steer: req.steer,
      principal: req.identity.principal,
      tenant: req.identity.tenant,
      room: req.identity.room,
      // §4 invariant 1: the durable routing key, and the one place it is
      // written. `port.surface.id` rather than a literal, so it cannot disagree
      // with the key the door was registered under.
      surface: port.surface.id,
      // La chiave viene da `identify` (`core/surface/types.ts`) e non da un
      // letterale: per l'owner è `owner`, la stessa che apre il terminale, così
      // una conversazione sola attraversa le due porte (ADR-0056, il failure del
      // 03/09 «non sembra lo stesso muffin»); per un gruppo è la stanza — due
      // stanze non condividono mai una sessione, e l'owner che parla *dentro* un
      // gruppo è un `member` di quel tenant.
      session,
      text: req.text,
      ...(req.projectSelection === undefined ? {} : { projectSelection: req.projectSelection }),
      authoredText,
      hasVerifiedInputText,
      // I byte dell'immagine viaggiano nello stesso messaggio della domanda. Non
      // serve alzare niente a mano: il turno parte già a `max(tierOf(principal),
      // contentTaint)` per la riga qui sotto, e l'immagine è contenuto dello
      // stesso mittente — un'immagine inoltrata eredita il tier del testo che la
      // accompagna.
      ...(req.images === undefined ? {} : { images: [...req.images] }),
      // Solo quando il modello ascolta davvero: `decidiVoce` ha già fatto quella
      // domanda al provider, e se la risposta era no qui non arriva niente — la
      // nota vocale è già diventata testo dentro la riga d'arrivo, recintata
      // come dati.
      ...(req.audios === undefined ? {} : { audios: [...req.audios] }),
      ...(req.voiceNote === undefined ? {} : { voiceNote: true as const }),
      ...transcriptBinding,
      ...(req.privateVoiceEvidence === undefined
        ? {}
        : { privateVoiceEvidence: req.privateVoiceEvidence }),
      contentTaint: req.contentTaint,
      id: req.workId,
      replyTo: req.replyTo,
      // The registry address for *this* conversation — always fully qualified,
      // even for the owner's own private chat: a mid-turn tool addressing a
      // follow-up delivery needs the exact room the turn came from, not the
      // surface's default.
      replyChannel: event.address.channel,
      ...(req.onDelta === undefined ? {} : { onDelta: req.onDelta }),
      ...(req.onProgress === undefined ? {} : { onProgress: req.onProgress }),
    });
  } finally {
    deps.lane.release(LANE_TURNS);
  }
}
