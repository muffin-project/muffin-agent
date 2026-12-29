import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { UPDATE_SUMMARY_SURFACE } from '../gateway/software-update.js';
import { heldBy, type Liveness } from '../lock/durable.js';
import { holderLiveness, mintHolderId } from '../lock/incarnation.js';
import type { Principal, TrustTier } from '../policy/types.js';
import { type ProjectSelection, ProjectSelectionSchema } from '../projects/registry.js';
import { parseRoomSnapshot, type ReplyMeasure, type Room } from '../surface/room.js';
import { redactText } from '../tracing/redact.js';
import {
  type ActivityAllowance,
  type ActivityLimits,
  checkedAllowance,
  isOwnerActivityAutonomous,
  newActivityAllowance,
} from './activity-allowance.js';
import {
  type EffectMetadata,
  type EffectsFilter,
  type EffectsReport,
  readEffectIntents,
  readEffects,
} from './effects.js';
import { TURN_STORE_SCHEMA } from './schema.js';
import { decodeWaitFor, OWNER_REPLY_PREFIX } from './wait.js';

/**
 * Durable turn lifecycle, authority snapshot, and tool-effect journal.
 *
 * Session JSONL remains append-only conversation evidence; this mutable record
 * tracks execution and recovery. Provider checkpoint data is opaque to this
 * module. Fresh-install DDL lives in `schema.ts`; versioned upgrades belong to
 * `core/db/migrate.ts`.
 */
export type TurnStatus =
  | 'runnable'
  | 'running'
  | 'waiting'
  | 'interrupted'
  | 'done'
  | 'continuable';

/** How the turn itself ended. The `stopped` value of `TurnResult`, verbatim. */
export type TurnOutcome = 'answered' | 'cap' | 'budget' | 'aborted' | 'error' | 'ask';

export type HistoryTurnStop = 'error' | 'aborted' | 'interrupted' | 'continuable';

/**
 * How a *step* of a turn stopped — the outcomes above, plus the ones that are
 * not an ending at all.
 *
 * `suspended` is deliberately **not** a `TurnOutcome`: `turn_outcome` is the
 * column that says how the turn ended, and a suspended turn has not ended. It
 * has released the runtime and is owed a resume. Keeping the two unions apart
 * is what stops `finish` from ever writing an outcome for a turn that is coming
 * back.
 *
 * `continuable` joins it for the same reason: the execution lease ended on a
 * recoverable failure and the work is owed a new lease on explicit owner
 * continuation. Surfaces deliver its diagnostic text like any answer; the
 * lane never picks it up on its own.
 *
 * Declared here, in `core`, because it had grown **three** literal copies —
 * `TurnResult['stopped']`, `JobOutcome['stopped']` and this file's own
 * `TurnOutcome` — and the design that produced this table named the divergence
 * as this repo's typical defect (`docs/evidence/turno-sospendibile.md` §Domanda 6,
 * row 9). One reference each now; adding an arm reaches every consumer.
 */
export type TurnStopped = TurnOutcome | 'suspended' | 'continuable';

/**
 * How the *delivery* went, which is a second question and never the same one.
 *
 * `core/scheduler/scheduler.ts:166-171` already fixed this once, for jobs: a
 * failed delivery does not re-run the work, because that would double it. The
 * record keeps the two answers in two columns so nothing can merge them later
 * by accident.
 *
 * `null` means this surface delivers **in band** — the caller of `runTurn` has
 * the text in its hand and there is no separate step that can fail. A turn that
 * carries a `replyTo` is the other kind, and starts at `pending`.
 *
 * `'undeliverable'` (D2, judge round 2) is the fourth outcome: the turn ended
 * with an answer and the row carries **no** address at all — not a delivery
 * that was attempted and failed, but one that was never attemptable.
 * `agent/turn-lane.ts` already emitted a `LaneEvent.undeliverable` for this
 * case; the gap was that the event reached only the process's own stderr and
 * nothing wrote it onto the row, so a restart — or `doctor`, which opens its
 * own handle and never sees an in-memory event — had no way to learn it had
 * happened. `possibly_sent` is the deliberately terminal answer for a remote
 * effect whose response was lost: it is never silently converted back to a
 * retry. Additive: existing rows keep reading `pending` / `sent` / `failed:…`
 * exactly as before.
 */
export type DeliveryState =
  | 'pending'
  | 'sent'
  | 'possibly_sent'
  | 'undeliverable'
  | `failed:${string}`;

const SOFTWARE_UPDATE_DELIVERY = `
  status = 'done' AND delivery = 'pending' AND job_id IS NULL AND reply_to IS NOT NULL
  AND surface = @surface AND tenant = 'host'
  AND length(id) = 80 AND id LIKE 'software-update-%'
  AND json_extract(principal, '$.kind') = 'system' AND json_extract(principal, '$.source') = 'automation'`;

/**
 * Counter ownership across execution leases — the P0-B reset contract.
 *
 * - turn-cumulative (never reset, monotonic): `iterations`. No profile caps
 *   iterations, and cumulative numbering keeps `muffin.chat_call` spans
 *   unambiguous across leases.
 * - lease-local (profile-fresh at every grant): `recoveriesUsed`,
 *   `transportRetriesLeft`, `toolCallsMade`, `nudgedForCompletion`, `usage`,
 *   `spentUsd`, `activeModelMs`. The grant caller builds them; the store
 *   persists them. A new lease that inherited the old lease's spent recovery
 *   budget would start already-exhausted.
 * - derived-lifetime (folded, never written directly): `lifetime.*` — see
 *   the AUTHORITY note on `turn_leases`.
 * - durable-once (preserved verbatim): `contextBuilt`, taint, the pinned
 *   provider lease checkpoint, the tool WAL, approvals, replyTo and jobId.
 * - crash/wait budget (untouched by continuation): `resumes`.
 *   `MAX_RESUMES` bounds a resume loop that keeps killing the process
 *   (`spendeIlBudget`: attempts *in the presence of failures*). An
 *   owner-granted continuation is the opposite of a failure — explicit,
 *   authenticated, human-rate-limited — and resetting `resumes` there would
 *   erase crash evidence across continuations, the exact anti-pattern the
 *   suspend path was forbidden (`agent/loop/permissions.ts`). Granted
 *   leases are counted separately, in `lifetime.leases`.
 */
export type TurnCounters = {
  activityAllowance?: ActivityAllowance;
  iterations: number;
  recoveriesUsed: number;
  transportRetriesLeft: number;
  /**
   * Accepted `max_tokens` partial continuations in this lease (#615).
   *
   * The spent side of `MAX_TRUNCATION_CONTINUATIONS`: incremented once per
   * accepted prefix chunk, checkpointed with the chunk itself, so a crash
   * between two continuations resumes against the same total instead of
   * resetting it. Reset only by an explicit owner-granted new lease
   * (`buildFreshCounters`), which is human-rate-limited. Read defensively:
   * rows written before this field existed have no value for it.
   */
  truncationsUsed: number;
  toolCallsMade: number;
  nudgedForCompletion: boolean;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  spentUsd: number;
  /**
   * How many times this row has been picked back up.
   *
   * The bound on a resume loop, and it belongs in the record rather than in the
   * lane: a turn whose resume kills the process would otherwise be retried by
   * every boot for ever, and the process that dies is not the one that can
   * count. Counted in the JSON blob and not in a column because that is the
   * cheap direction (§T2, "blob JSON contro colonne": additive, low cost) —
   * and read defensively, since rows written before this field existed have no
   * value for it.
   */
  resumes: number;
  /**
   * Whether the deterministic preamble has already run for this row.
   *
   * The preamble is not idempotent: it writes the user episode, calls recall
   * and appends the user line to the session file. A resumed turn that ran it
   * again would duplicate the owner's words in memory and in the transcript,
   * and — worse — would *rebuild* the transcript from the session file,
   * throwing away the half-answered tool batch the crash left behind, which is
   * the one thing `reconcile` needs to repair anything.
   *
   * It is also what makes `enqueueTurn` legal: a connector writes a row whose
   * transcript is only the owner's words and returns in milliseconds, and this
   * flag is how the lane knows the expensive half is still owed. Read
   * defensively for the same reason `resumes` is — rows written by the slice
   * before this field have no value for it, and `undefined` must read as "not
   * built yet" rather than as `NaN`-shaped nonsense.
   */
  contextBuilt: boolean;
  /** Cumulative provider-invocation time spent by this turn's execution budget. */
  activeModelMs?: number;
  /**
   * Room snapshot resolved once at ingress (#1308), additive JSON beside
   * the other counters. A resume reads the audience from here instead
   * of recomputing it with today's pairing; read defensively through
   * `parseRoomSnapshot`, which can only narrow, never widen.
   */
  room?: Room;
  /** Anti-wall reply measurement for this turn's final text (#1308). */
  replyMeasure?: ReplyMeasure;
};

/**
 * The closed vocabulary of recoverable lease endings — the only classes that
 * may release a row as `continuable`.
 *
 * A durable carrier of "the lease ended, the work did not", and deliberately
 * not `TurnOutcome`: the outcome column says how the turn ended, and a
 * continuable turn has not ended. Anything not in this union (answered,
 * aborted, denied, spent, refused, non-retryable provider failure, uncertain
 * effect) stays terminal through `finish`.
 *
 * Rows written before 2026-09-28 may carry `model_first_activity_timeout`:
 * the 30s time-to-first-activity watchdog was removed (ADR-0092) and no
 * writer produces that class any more. Readers keep treating the stored
 * string opaquely — the union is the writers' vocabulary, not a guarantee
 * about history.
 */
export type ContinuableClass =
  | 'provider_empty'
  | 'truncated'
  | 'provider_transport'
  | 'model_stall'
  | 'model_deadline'
  | 'turn_deadline'
  | 'active_model_budget'
  | 'recovery_exhausted'
  | 'plan_open'
  | 'activity_budget';

/** Typed durable evidence carried by a `continuable` row. Never message content, never secrets. */
export type ContinuableReason = {
  class: ContinuableClass;
  /** Which lease ended (0-based). */
  lease: number;
  /** Granted plan rows still open behind a `plan_open` release: a count, never their text. */
  openSteps?: number;
  /** Consecutive failed attempts behind the release, when the class counts them. */
  attempts?: number;
  /** Provider request ids behind the release, for the OpenRouter dashboard. */
  requestIds?: string[];
  /** What the ended lease had completed. */
  completed?: { toolCalls: number };
  /**
   * Consecutive leases ended by a slow provider (`model_deadline`,
   * `model_stall`, `active_model_budget` — the last is how slow deaths read
   * under default budgets, where the 120s active budget binds first) with
   * zero new tool calls behind this release. Lets the next continuation
   * refuse a fourth doomed lease instead of inviting another "riprendi"
   * that burns context for nothing (#824 residue: measured 8 dead leases
   * in a row, 0 calls, on a slow free route).
   */
  deadStreak?: number;
  at: string;
};

/**
 * Lifetime audit across leases. `counters` (`TurnCounters`) is the CURRENT
 * lease's capacity and work-in-progress; this is what finished leases spent
 * and did.
 *
 * DERIVED, not independently mutable: folded from exactly one closed lease
 * at a time — at `grantContinuation` (previous lease) and at terminal
 * `finish`/`closeRow` (current lease, when it started) — in the same
 * transaction as the `turn_leases` row it summarizes. `recomputeLifetime`
 * re-derives it from those rows; on any inconsistency the rows win.
 *
 * `iterations` is intentionally absent: it stays cumulative on the lease
 * counters (no profile caps iterations, and monotonic numbering keeps
 * `muffin.chat_call` spans unambiguous across leases).
 */
export type LifetimeCounters = {
  /** Finished leases folded in so far. */
  leases: number;
  toolCallsMade: number;
  recoveriesUsed: number;
  transportRetriesUsed: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  spentUsd: number;
  activeModelMs: number;
};

export function zeroLifetime(): LifetimeCounters {
  return {
    leases: 0,
    toolCallsMade: 0,
    recoveriesUsed: 0,
    transportRetriesUsed: 0,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    spentUsd: 0,
    activeModelMs: 0,
  };
}

/**
 * Fold one closed lease into a lifetime rollup (P0-B authority).
 *
 * The single arithmetic both `grantContinuation` callers and terminal
 * `finish` share: `turns.lifetime` is always this function applied to the
 * previous value plus exactly one closed lease — never an independent
 * computation, so the stored fold and `recomputeLifetime` cannot disagree
 * by construction. (`iterations` stays out on both sides: cumulative on the
 * row, absent from the rollup.)
 */
export function foldLifetime(
  base: LifetimeCounters,
  closed: TurnCounters,
  transportUsed: number,
): LifetimeCounters {
  return {
    leases: base.leases + 1,
    toolCallsMade: base.toolCallsMade + closed.toolCallsMade,
    recoveriesUsed: base.recoveriesUsed + closed.recoveriesUsed,
    transportRetriesUsed: base.transportRetriesUsed + transportUsed,
    usage: {
      inputTokens: base.usage.inputTokens + closed.usage.inputTokens,
      outputTokens: base.usage.outputTokens + closed.usage.outputTokens,
      cacheReadTokens: base.usage.cacheReadTokens + closed.usage.cacheReadTokens,
      cacheWriteTokens: base.usage.cacheWriteTokens + closed.usage.cacheWriteTokens,
    },
    spentUsd: base.spentUsd + closed.spentUsd,
    activeModelMs: base.activeModelMs + (closed.activeModelMs ?? 0),
  };
}

/** Rows written before `lifetime` existed read as "no finished lease yet". */
function toLifetime(raw: string | null): LifetimeCounters {
  const base = zeroLifetime();
  if (raw === null) return base;
  try {
    const parsed = JSON.parse(raw) as Partial<LifetimeCounters>;
    return {
      leases: Number.isFinite(parsed.leases) ? (parsed.leases as number) : 0,
      toolCallsMade: Number.isFinite(parsed.toolCallsMade) ? (parsed.toolCallsMade as number) : 0,
      recoveriesUsed: Number.isFinite(parsed.recoveriesUsed)
        ? (parsed.recoveriesUsed as number)
        : 0,
      transportRetriesUsed: Number.isFinite(parsed.transportRetriesUsed)
        ? (parsed.transportRetriesUsed as number)
        : 0,
      usage: {
        inputTokens: Number.isFinite(parsed.usage?.inputTokens)
          ? (parsed.usage?.inputTokens as number)
          : 0,
        outputTokens: Number.isFinite(parsed.usage?.outputTokens)
          ? (parsed.usage?.outputTokens as number)
          : 0,
        cacheReadTokens: Number.isFinite(parsed.usage?.cacheReadTokens)
          ? (parsed.usage?.cacheReadTokens as number)
          : 0,
        cacheWriteTokens: Number.isFinite(parsed.usage?.cacheWriteTokens)
          ? (parsed.usage?.cacheWriteTokens as number)
          : 0,
      },
      spentUsd: Number.isFinite(parsed.spentUsd) ? (parsed.spentUsd as number) : 0,
      activeModelMs: Number.isFinite(parsed.activeModelMs)
        ? Math.max(0, parsed.activeModelMs as number)
        : 0,
    };
  } catch {
    return base;
  }
}

type StoredTurnCounters = TurnCounters & { ownerQuestionFinal?: true };

/**
 * Counters as they come off disk, with the fields a row may predate filled in.
 *
 * A `JSON.parse(...) as TurnCounters` is a claim, not a check, and the one
 * field this slice added would arrive as `undefined` on any row written by the
 * slice before it — then `resumes + 1` is `NaN`, `NaN >= MAX` is false, and the
 * bound above silently stops bounding. One place normalises, so no consumer has
 * to remember.
 */
function toCounters(raw: string): StoredTurnCounters {
  const {
    ownerQuestionFinal,
    room: rawRoom,
    replyMeasure: rawMeasure,
    ...parsed
  } = JSON.parse(raw) as StoredTurnCounters;
  const room = parseRoomSnapshot(rawRoom);
  const replyMeasure =
    typeof rawMeasure === 'object' &&
    rawMeasure !== null &&
    typeof rawMeasure.chars === 'number' &&
    typeof rawMeasure.roomId === 'string'
      ? rawMeasure
      : undefined;
  return {
    ...parsed,
    ...(room === null ? {} : { room }),
    ...(replyMeasure === undefined ? {} : { replyMeasure }),
    ...(ownerQuestionFinal === true ? { ownerQuestionFinal } : {}),
    ...(parsed.activityAllowance !== undefined
      ? { activityAllowance: checkedAllowance(parsed.activityAllowance) }
      : {}),
    truncationsUsed: Number.isFinite(parsed.truncationsUsed)
      ? (parsed.truncationsUsed as number)
      : 0,
    resumes: Number.isFinite(parsed.resumes) ? parsed.resumes : 0,
    contextBuilt: parsed.contextBuilt === true,
    ...(Number.isFinite(parsed.activeModelMs)
      ? { activeModelMs: Math.max(0, parsed.activeModelMs as number) }
      : {}),
  };
}

export type TurnRecord = {
  id: string;
  principal: Principal;
  tenant: string;
  surface: string;
  sessionId: string;
  /** Canonical semantic text of the ingress; null only for legacy/non-text rows. */
  inputText: string | null;
  projectSelection?: ProjectSelection;
  /**
   * State owned by the provider execution lease. The semantic turn record
   * carries identity, authority and lifecycle; the provider payload is kept
   * opaque here and interpreted only at the provider boundary. `model` stays
   * pinned for compatibility with the current continuation contract.
   *
   * The on-disk `model`/`messages` columns predate this boundary and remain
   * unchanged for now; `toRecord` is the single compatibility projection.
   */
  providerLease: { model: string; checkpoint: unknown };
  /**
   * The turn's taint, as a column and never derived.
   *
   * The threat model scopes taint to the turn and raises it monotonically
   * (`docs/history/rebuild-2026/03-threat-model.md`). Today it lives in the closure of
   * `makeSnapshot` (`agent/loop.ts`) and is recoverable from nothing else — so
   * a resume that rebuilt it from the principal would restart at tier 0 a turn
   * that had already read the web, which is the fetch-then-act pattern the
   * kernel exists to close, reopened by a new door.
   */
  taint: TrustTier;
  counters: TurnCounters;
  /** Opaque to the loop: each surface owns the shape and validates its own. */
  replyTo: Record<string, unknown> | null;
  /**
   * Il job schedulato di cui questo turno è un'occorrenza, o `null`.
   *
   * Sta **sulla riga** e non solo nel `TurnInput`, e la ragione è misurata:
   * `drive` non riceve il `TurnInput` originale — lo *ricostruisce* dal record
   * (`agent/loop.ts`, `guidaIlTurno`), quindi qualunque cosa passata solo a
   * `runTurn` sparisce fra le due funzioni senza un errore. È già successo per
   * le immagini e per l'audio; qui sarebbe sparita l'attribuzione della spesa,
   * e un tetto per-job che legge un contatore fermo a zero è un tetto che non
   * scatta mai.
   *
   * Ed è anche ciò che la fa sopravvivere a una ripresa: un turno di job che
   * si sospende su `wait` viene ripreso dalla lane in un altro processo, e la
   * spesa di quella metà deve contare per lo stesso job.
   */
  jobId: string | null;
  status: TurnStatus;
  wakeAt: string | null;
  waitFor: string | null;
  /** A committed owner question opted this Work into journaled final recovery. */
  ownerQuestionFinal?: true;
  /** Older continuation questions included descriptions without recording their provenance. */
  continuationQuestion?: 'legacy' | 'ids';
  claimedBy: number | null;
  claimedAt: string | null;
  /**
   * The fencing token this claim was minted with — `null` on a row nobody
   * currently holds. The same mechanism as `core/lock/durable.ts`'s
   * `holder_id`, one table over: `claim()` mints a fresh, random one on every
   * successful claim, first or stolen alike, and `checkpoint`/`finish`/
   * `suspend` must be given it back. A write whose token does not match the
   * row's current one changes zero rows — the caller has lost the claim and
   * must stop, not overwrite whatever the new holder is doing (P19's second
   * finding: these three writes used to be guarded on `id` alone).
   */
  claimToken: string | null;
  outcome: TurnOutcome | null;
  delivery: DeliveryState | null;
  /**
   * Which execution lease this row is on (0-based; the first lease is 0).
   * A new lease is minted only by `grantContinuation`, never by a crash
   * resume — `resumes` keeps counting those, this counts owner-granted ones.
   */
  leaseIndex: number;
  /** Typed reason while `status` is `continuable`; `null` otherwise. */
  continuableReason: ContinuableReason | null;
  /** What finished leases spent and did — folded at grant and at terminal finish, never reset. */
  lifetime: LifetimeCounters;
  createdAt: string;
  updatedAt: string;
};

/**
 * A tool call that started and never recorded an outcome.
 *
 * The pair of rows is what separates *done* from *maybe done*, which today
 * cannot be separated at all: the loop appends the result **after** the handler
 * returns (`agent/loop.ts`), so an invocation that started and died leaves no
 * trace whatsoever.
 *
 * `rerunnable` is copied from the capability declaration **at the time of the
 * call**, not looked up later: what the code says six months from now is not
 * what was true when the effect may have landed.
 */
export type UncertainCall = {
  callId: string;
  tool: string;
  capability: string;
  rerunnable: boolean;
  startedAt: string;
};

/**
 * A turn that finished and whose answer cannot be shown to have arrived.
 *
 * Deliberately not folded into `InterruptedTurn`: an interrupted turn is one
 * whose *process* died, and this is one whose *delivery* did — the same
 * separation `TurnOutcome` and `DeliveryState` keep in two columns. A turn can
 * be both, and reporting it once under the wrong heading loses the half the
 * owner can act on.
 *
 * A different question from `TurnHealth.undeliverable` below, and the two are
 * not merged: this is a turn that **had** an address and the delivery either
 * never settled (`pending`), was attempted and refused (`failed:<why>`), or
 * crossed the remote boundary without a readable response (`possibly_sent`) —
 * `TurnHealth.undeliverable` is a turn that had **no** address at all, so
 * there was never a delivery to attempt or fail. Same family of fact
 * (`DeliveryState`), two different rows it can be true of.
 */
export type UndeliveredTurn = {
  id: string;
  surface: string;
  tenant: string;
  startedAt: string;
  /** `pending`, `failed:<why>`, or terminal uncertainty after a remote effect. */
  delivery: DeliveryState;
};

/**
 * What `doctor` and the boot sequence ask about the table.
 *
 * Two different questions, kept apart because their remedies are: an
 * *interrupted* turn is a thing that already went wrong and may have left
 * effects, a *waiting* one is a promise that only comes true if some process is
 * running the lane.
 */
export type TurnHealth = {
  total: number;
  waiting: { count: number; oldestWakeAt: string | null };
  /**
   * Turns whose lease ended recoverably and nobody continued yet (P0-B).
   * Unwindowed like `waiting`: a continuable row is owed work, however old —
   * the resolver's own TTL decides eligibility, not this inventory.
   *
   * `expired` splits the ones the resolver's TTL no longer reaches (only
   * `muffin resume <id>` can continue them); `null` when the caller gave no
   * `continuableSince`, so a caller that does not ask never reads a made-up
   * zero.
   */
  continuable: { count: number; oldest: string | null; expired: number | null };
  /**
   * Turns that finished with an answer and no address to send it to (D2,
   * judge round 2). Counted the same way `waiting` is — unwindowed, because a
   * reply stranded last week is exactly as owed as one from ten minutes ago —
   * and named next to it for the same reason: both are promises the row keeps
   * that only a human reading `doctor` can now close.
   */
  undeliverable: { count: number };
  interrupted: InterruptedTurn[];
};

/** An interrupted turn, with everything needed to say what may have happened. */
export type InterruptedTurn = {
  id: string;
  surface: string;
  tenant: string;
  sessionId: string;
  model: string;
  startedAt: string;
  /** Its own delivery state, so "answered but never sent" stays visible. */
  delivery: DeliveryState | null;
  uncertain: UncertainCall[];
};

/** One finished execution lease, as `turn_leases` reads back. */
export type LeaseAuditRow = {
  turnId: string;
  leaseIndex: number;
  startedAt: string;
  endedAt: string | null;
  /** ContinuableClass while the turn went continuable, TurnOutcome on terminal finish. */
  outcome: string | null;
  /** Harness control archived off the live transcript at grant time. */
  harnessMessages: unknown[];
  /** Counters as the lease left them. */
  counters: TurnCounters | null;
  /** Transport retries this lease spent. */
  transportUsed: number | null;
  /** Transport allowance the lease started with (from the live counters at open). */
  transportAllowance: number | null;
  delivery: DeliveryState | null;
};

/**
 * Same speaker, by identity fields rather than JSON bytes: `owner` by
 * connector+external id, `member` additionally by tenant, `system` by source.
 * Key order in the stored JSON must never split one speaker in two.
 */
function sameSpeaker(a: Principal, b: Principal): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'owner' && b.kind === 'owner')
    return a.connector === b.connector && a.externalId === b.externalId;
  if (a.kind === 'member' && b.kind === 'member')
    return (
      a.connector === b.connector && a.externalId === b.externalId && a.tenantId === b.tenantId
    );
  return a.kind === 'system' && b.kind === 'system' && a.source === b.source;
}

function matchesSpeaker(stored: string, principal: Principal): boolean {
  try {
    return sameSpeaker(JSON.parse(stored) as Principal, principal);
  } catch {
    return false;
  }
}

function isLegacyContinuationQuestion(candidates: string | null | undefined): boolean {
  // Legacy writers persisted an array of descriptions. Current writers persist { ids }.
  return candidates?.trimStart().startsWith('[') === true;
}

/**
 * Il valore di `model` per un turno che non ha un modello.
 *
 * Un job `script` scrive una riga in `turns` come qualsiasi altro lavoro —
 * è ciò che gli dà identità durevole ed esattamente-una-volta — ma non c'è
 * nessuna inferenza da riprendere. Serve un discriminante *nominato*, e non
 * un confronto di stringhe sparso: `agent/loop.ts` lo legge per rifiutarsi di
 * riprendere attraverso il modello un turno che il modello non ha mai visto,
 * e senza questa costante quel rifiuto sarebbe una stringa scritta due volte
 * in due file che possono divergere.
 */
export const SCRIPT_MODEL = '(script: nessun modello)';

/**
 * Il valore di `model` per un giro di job che si è fermato sul proprio tetto.
 *
 * Stessa famiglia di `SCRIPT_MODEL` e stessa ragione: la riga in `turns` esiste
 * — è ciò che rende il rifiuto durevole e leggibile invece che un messaggio
 * volato via — ma **il modello non l'ha mai vista**, quindi non c'è nessuna
 * inferenza da riprendere. Un discriminante nominato e non una stringa sparsa,
 * perché `agent/loop.ts` lo legge per rifiutarsi di riprendere col modello un
 * turno nato proprio dal non volerlo chiamare: riprenderlo significherebbe
 * spendere esattamente i soldi che il tetto ha appena rifiutato di spendere.
 */
export const CAPPED_MODEL = '(tetto per-job: nessun modello)';

type NewTurnFields = {
  /** The trace id of the turn's root span: one identity, so "why" is a join. */
  id: string;
  principal: Principal;
  tenant: string;
  surface: string;
  sessionId: string;
  /** Provider-independent ingress text, stored with the turn before projections run. */
  inputText?: string | undefined;
  projectSelection?: ProjectSelection | undefined;
  taint: TrustTier;
  counters: TurnCounters;
  replyTo?: Record<string, unknown> | undefined;
  /** See `TurnRecord.jobId`. Absent on every turn that is not a job's fire. */
  jobId?: string | undefined;
};

/**
 * New writes should use `providerLease`, keeping execution state grouped and
 * opaque. The flat shape remains accepted as a narrow migration adapter for
 * existing connectors and test fixtures; TurnStore normalizes it immediately.
 */
export type NewTurn = NewTurnFields & {
  providerLease?: { model: string; checkpoint: unknown };
  /** @deprecated Use `providerLease` for new writes. */
  model?: string;
  /** @deprecated Use `providerLease.checkpoint` for new writes. */
  messages?: unknown;
};

/**
 * A turn untouched for this long is gone, whatever its pid says.
 *
 * The same reasoning as `core/scheduler/sendlock.ts`, and the same number: a
 * turn is a handful of model calls, so an hour of silence is not a slow turn.
 * The backstop matters because pids are reused within hours, so a dead holder
 * can read as alive — `heldBy` collapses free, dead and stale to one answer and
 * is reused here rather than re-derived, because two places that judge liveness
 * differently disagree exactly around a crash.
 */
export const TURN_STALE_AFTER_MS = 60 * 60 * 1000;

/**
 * How many execution leases a scheduler-bound turn may burn without an owner
 * message before it stops being lane-pickable (#598 S2).
 *
 * Three, and it is a P0 autonomy policy rather than an invariant: a recurrence
 * that always lands `continuable` must not spend for ever with no owner
 * decision, so the lease that is still continuable past this count stays
 * owner-continuable (`muffin resume` / "riprendi") instead of resuming on its
 * own. Counts grants (`lease_index`), not crashes (`resumes` guards those):
 * a scheduler turn never receives owner grants, so on these rows the two
 * cannot diverge. Reversible; every lease inside it still runs under the
 * profile and budget ceilings.
 */
export const MAX_AUTONOMOUS_LEASES = 3;

/**
 * Whether this row may resume without a new owner message (#598 S2).
 *
 * The single predicate behind the autonomous due-inclusion in `due()`: only
 * a turn bound to a scheduled job (`job_id` set) running as the scheduler
 * principal (`{ kind: 'system', source: 'scheduler' }`). Owner, member,
 * consolidation and ratchet rows never satisfy this scheduler predicate.
 * Owner activity renewal uses its own durable allowance predicate.
 * Lives here, next to `due()`, so the SQL below and the lane-side
 * double-check cannot drift apart.
 */
export function isSchedulerAutonomous(record: Pick<TurnRecord, 'principal' | 'jobId'>): boolean {
  return (
    record.jobId !== null &&
    record.principal.kind === 'system' &&
    record.principal.source === 'scheduler'
  );
}

type Row = {
  id: string;
  principal: string;
  tenant: string;
  surface: string;
  session_id: string;
  input_text: string | null;
  project_selection?: string | null;
  model: string;
  messages: string;
  taint: number;
  counters: string;
  reply_to: string | null;
  job_id: string | null;
  status: string;
  wake_at: string | null;
  wait_for: string | null;
  claimed_by: number | null;
  claimed_at: string | null;
  claim_token: string | null;
  turn_outcome: string | null;
  delivery: string | null;
  lease_index: number | null;
  continuable_reason: string | null;
  continuation_candidates?: string | null;
  lifetime: string | null;
  created_at: string;
  updated_at: string;
};

function toRecord(row: Row): TurnRecord {
  const { ownerQuestionFinal, ...counters } = toCounters(row.counters);
  let continuableReason: ContinuableReason | null = null;
  if (row.continuable_reason !== null) {
    try {
      continuableReason = JSON.parse(row.continuable_reason) as ContinuableReason;
    } catch {
      continuableReason = null;
    }
  }
  return {
    id: row.id,
    principal: JSON.parse(row.principal) as Principal,
    tenant: row.tenant,
    surface: row.surface,
    sessionId: row.session_id,
    inputText: row.input_text ?? null,
    ...(row.project_selection == null
      ? {}
      : { projectSelection: ProjectSelectionSchema.parse(JSON.parse(row.project_selection)) }),
    providerLease: { model: row.model, checkpoint: JSON.parse(row.messages) as unknown },
    taint: row.taint as TrustTier,
    counters,
    replyTo: row.reply_to === null ? null : (JSON.parse(row.reply_to) as Record<string, unknown>),
    jobId: row.job_id ?? null,
    status: row.status as TurnStatus,
    wakeAt: row.wake_at,
    waitFor: row.wait_for,
    ...(ownerQuestionFinal === true ? { ownerQuestionFinal } : {}),
    ...(row.continuation_candidates == null
      ? {}
      : {
          continuationQuestion: isLegacyContinuationQuestion(row.continuation_candidates)
            ? 'legacy'
            : 'ids',
        }),
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    claimToken: row.claim_token,
    outcome: row.turn_outcome as TurnOutcome | null,
    delivery: row.delivery as DeliveryState | null,
    leaseIndex: Number.isFinite(row.lease_index) ? (row.lease_index as number) : 0,
    continuableReason,
    lifetime: toLifetime(row.lifetime),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Arguments are stored as a digest, never verbatim.
 *
 * The question a resume asks is *"is this the same call I already made"*, and a
 * hash answers it. Keeping the arguments would put every shell command and
 * every URL a turn touched into a second place that has to be redacted — and
 * `core/tracing/redact.ts` exists because that problem is real. The tool's
 * *result* is stored, because a resume that cannot replay a recorded outcome
 * has to call the handler again; that is the same content the session JSONL
 * already holds verbatim, in the same home, so it is not a new exposure.
 */
function argsDigest(args: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(args ?? null))
    .digest('hex')
    .slice(0, 16);
}

/**
 * L'unico posto in cui i messaggi di un turno diventano righe di database.
 *
 * Quattro istruzioni scrivono `turns.messages` — l'insert, i due checkpoint e
 * la chiusura — e prima di questa funzione ognuna faceva il proprio
 * `JSON.stringify`. Quattro copie della stessa decisione sono quattro posti in
 * cui la quinta nascerà senza la difesa: è la ragione per cui il floor sta qui
 * e non nei chiamanti, la stessa che mette `redactText` dentro `addEpisode`
 * invece che nei suoi quattro.
 *
 * **Si redige il JSON già serializzato, di proposito.** Un `ContentBlock` ha
 * più forme (testo, immagine, risultato di tool, pensiero) e camminarle a mano
 * vorrebbe dire aggiornare questa funzione ogni volta che ne nasce una — cioè
 * dimenticarsene. Il marcatore è `«redacted:N»`: nessuna virgoletta, nessun
 * backslash, niente che sia speciale dentro una stringa JSON, quindi la
 * sostituzione non può produrre JSON invalido. Non è un'assunzione:
 * `store.test.ts` lo rilegge con `JSON.parse` dopo aver piantato una chiave.
 */
function serializzaCheckpoint(checkpoint: unknown): string {
  return redactText(JSON.stringify(checkpoint));
}

// GLOB is case-sensitive and, unlike LIKE, treats the underscore literally.
const OWNER_REPLY_GLOB = `'${OWNER_REPLY_PREFIX}*'`;
const CAN_WAKE_WAITING = `(
  wait_for IS NULL OR wait_for NOT GLOB ${OWNER_REPLY_GLOB} OR wake_at <= @now
)`;

/**
 * The lane's pickup query, with a legacy fallback for read-only diagnosis.
 *
 * The full predicate names `job_id`/`lease_index` (migrations 6/8); a
 * read-only handle over a pre-migration table (`doctor` on an old home)
 * cannot prepare it. The fallback is the three-producer query from before
 * #598 S2 — and it loses nothing: those tables' `status` CHECK forbids
 * `'continuable'` outright, so no row the fourth arm could return exists
 * there. Writable callers migrate before constructing the store (see the
 * constructor), so production never takes this road.
 *
 * The fourth arm is the autonomous one (#598 S2): a `continuable` turn bound
 * to a scheduled job and running as the scheduler principal resumes without
 * an owner message, through `grantContinuation` — never `claim` — on the
 * lane's next beat. The predicate is `isSchedulerAutonomous`, spelled in SQL
 * so `ORDER BY`/`LIMIT` still mean what they say; the lane re-checks the
 * same helper in JS before granting. The fifth arm admits owner activities
 * only with a valid remaining durable allowance and a recoverable reason.
 * Legacy owner work still requires explicit continuation, as does a scheduler row past
 * `MAX_AUTONOMOUS_LEASES` (the literal `3` in the query is that constant; a
 * dedicated test pins the parity).
 */
function prepareDue(db: Database.Database): Database.Statement {
  try {
    return db.prepare(
      `SELECT * FROM turns
       WHERE status IN ('runnable','interrupted')
          OR (status = 'waiting' AND wake_at IS NOT NULL AND wake_at <= @now)
          OR (status = 'continuable' AND job_id IS NOT NULL
              AND json_extract(principal, '$.kind') = 'system'
              AND json_extract(principal, '$.source') = 'scheduler'
              AND lease_index < 3)
          OR (status = 'continuable' AND json_extract(principal, '$.kind') = 'owner'
              AND json_extract(continuable_reason, '$.class') IN ('provider_empty','truncated','provider_transport','model_stall','model_deadline','turn_deadline','active_model_budget','recovery_exhausted','plan_open')
              AND json_type(counters, '$.activityAllowance.maxModelCalls') = 'integer'
              AND json_extract(counters, '$.activityAllowance.maxModelCalls') >= 1
              AND json_extract(counters, '$.activityAllowance.maxModelCalls') <= 9007199254740991
              AND json_type(counters, '$.activityAllowance.maxToolCalls') = 'integer'
              AND json_extract(counters, '$.activityAllowance.maxToolCalls') >= 1
              AND json_extract(counters, '$.activityAllowance.maxToolCalls') <= 9007199254740991
              AND json_type(counters, '$.activityAllowance.maxAutomaticContinuations') = 'integer'
              AND json_extract(counters, '$.activityAllowance.maxAutomaticContinuations') >= 0
              AND json_extract(counters, '$.activityAllowance.maxAutomaticContinuations') <= 9007199254740991
              AND json_type(counters, '$.activityAllowance.modelCallsUsed') = 'integer'
              AND json_extract(counters, '$.activityAllowance.modelCallsUsed') >= 0
              AND json_extract(counters, '$.activityAllowance.modelCallsUsed') <= 9007199254740991
              AND json_type(counters, '$.activityAllowance.toolCallsUsed') = 'integer'
              AND json_extract(counters, '$.activityAllowance.toolCallsUsed') >= 0
              AND json_extract(counters, '$.activityAllowance.toolCallsUsed') <= 9007199254740991
              AND json_type(counters, '$.activityAllowance.automaticContinuationsUsed') = 'integer'
              AND json_extract(counters, '$.activityAllowance.automaticContinuationsUsed') >= 0
              AND json_extract(counters, '$.activityAllowance.automaticContinuationsUsed') <= 9007199254740991
              AND json_extract(counters, '$.activityAllowance.modelCallsUsed') < json_extract(counters, '$.activityAllowance.maxModelCalls')
              AND json_extract(counters, '$.activityAllowance.toolCallsUsed') < json_extract(counters, '$.activityAllowance.maxToolCalls')
              AND json_extract(counters, '$.activityAllowance.automaticContinuationsUsed') < json_extract(counters, '$.activityAllowance.maxAutomaticContinuations'))
       ORDER BY updated_at LIMIT @limit`,
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('no such column')) {
      return db.prepare(
        `SELECT * FROM turns
         WHERE status IN ('runnable','interrupted')
            OR (status = 'waiting' AND wake_at IS NOT NULL AND wake_at <= @now)
         ORDER BY updated_at LIMIT @limit`,
      );
    }
    throw error;
  }
}

export class TurnStore {
  private readonly insertStmt: Database.Statement | null;
  private readonly getStmt: Database.Statement;
  private readonly latestActiveOfSessionStmt: Database.Statement;
  private readonly checkpointStmt: Database.Statement;
  private readonly deliveryStmt: Database.Statement;
  private readonly intentStmt: Database.Statement;
  private readonly outcomeStmt: Database.Statement;
  private readonly taintStmt: Database.Statement;
  private readonly staleStmt: Database.Statement;
  private readonly interruptStmt: Database.Statement;
  private readonly openCallsStmt: Database.Statement;
  private readonly interruptedStmt: Database.Statement;
  private readonly undeliveredStmt: Database.Statement;
  private readonly countStmt: Database.Statement;
  private readonly waitingStmt: Database.Statement;
  private readonly claimStmt: Database.Statement;
  private readonly reassignUnstartedModelStmt: Database.Statement;
  private readonly suspendStmt: Database.Statement;
  private readonly dueStmt: Database.Statement;
  private readonly armedStmt: Database.Statement;
  private readonly wakeStmt: Database.Statement;
  private readonly ownerQuestionsStmt: Database.Statement;
  private readonly answerOwnerQuestionStmt: Database.Statement;
  private pendingOwnerQuestionFinalStmt?: Database.Statement;
  private pendingSoftwareUpdateStmt?: Database.Statement;
  private claimSoftwareUpdateStmt?: Database.Statement;
  private readonly suspendedCountStmt: Database.Statement;
  private readonly outcomesStmt: Database.Statement;
  private readonly undeliverableCountStmt: Database.Statement;
  private readonly markUndoneStmt: Database.Statement;
  private readonly continuableCountStmt: Database.Statement;
  /**
   * P0-B statements, prepared lazily on first use rather than in the
   * constructor: they name `turn_leases` and the new `turns` columns, which
   * do not exist on a pre-migration database — and a genuinely read-only
   * handle (`{ readOnly: true }`, e.g. `doctor`) must open such a database
   * without tripping over a `prepare` that throws on a missing table. Any
   * caller that reaches these on a handle that cannot see them fails loudly
   * here instead of halfway through a write.
   */
  private leaseAreaCache?: {
    finish: Database.Statement;
    release: Database.Statement;
    grant: Database.Statement;
    open: Database.Statement;
    openRow: Database.Statement;
    close: Database.Statement;
    leases: Database.Statement;
    continuable: Database.Statement;
    continuableExpired: Database.Statement;
    setCandidates: Database.Statement;
    latestQuestion: Database.Statement;
  };

  constructor(
    private readonly db: Database.Database,
    private readonly clock: () => Date = () => new Date(),
    /**
     * Injected so a test can exercise dead, live and reused holders. The
     * default asks the holder's incarnation, then its pid (ADR-0094).
     */
    private readonly alive: Liveness = holderLiveness(db),
    /**
     * Read-only consumers (`doctor`, boot probes) never trigger schema writes.
     * Writable callers must run the central `migrate()` lifecycle before
     * constructing the store; this constructor only creates fresh-install DDL.
     */
    private readonly options: { readOnly?: boolean; artifactWorkspace?: () => string | null } = {},
  ) {
    // Migrations are owned by `core/db/migrate.ts`; the store constructor only
    // applies idempotent fresh-install DDL on writable handles.
    if (options.readOnly !== true) {
      db.exec(TURN_STORE_SCHEMA);
    }
    // `CREATE INDEX IF NOT EXISTS` in `TURN_STORE_SCHEMA` non basta per un database che
    // ha gia' la tabella e non la colonna: l'indice sopra nomina `started_at`,
    // che esiste da sempre, quindi qui non serve un secondo `ensureIndex`.
    // `@status` and a nullable `@pid`, where both used to be the literal
    // `'running'` and this process: a connector that creates the row and
    // returns (B2) writes a turn nobody is executing yet, and a row claimed by
    // a pid that is not running it would be reclaimed as *interrupted* the
    // moment that pid dies — reporting a crash for work that had not started.
    // `@claimToken` travels with `@pid`: a row created already `running` (a
    // fresh `runTurn`) needs a token from the start, exactly as much as one
    // `claim()` hands the lane later — see `insert`.
    this.insertStmt =
      options.readOnly === true
        ? null
        : db.prepare(
            `INSERT INTO turns (id, principal, tenant, surface, session_id, input_text, project_selection, artifact_workspace, model, messages, taint, counters,
                          reply_to, job_id, status, claimed_by, claimed_at, claim_token, delivery, created_at, updated_at)
       VALUES (@id, @principal, @tenant, @surface, @sessionId, @inputText, @projectSelection, @artifactWorkspace, @model, @messages, @taint, @counters,
               @replyTo, @jobId, @status, @pid, @claimedAt, @claimToken, @delivery, @now, @now)`,
          );
    this.getStmt = db.prepare(`SELECT * FROM turns WHERE id = ?`);
    this.latestActiveOfSessionStmt = db.prepare(
      `SELECT * FROM turns
        WHERE session_id = ? AND status IN ('runnable','running','waiting','interrupted','continuable')
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    );
    // Fenced on `claim_token` (P19's second finding): a checkpoint from a
    // process that has been stolen from must change zero rows, not overwrite
    // whatever the new holder has already written. `changes` is read back by
    // `checkpoint()` below; `agent/loop.ts` stops the turn when it is 0.
    this.checkpointStmt = db.prepare(
      `UPDATE turns SET messages = @messages, taint = @taint, counters = @counters, updated_at = @now
       WHERE id = @id AND claim_token = @claimToken`,
    );
    // One write advances the state, and `claimed_by`/`claim_token` go with it:
    // a finished turn is nobody's, so the reclaim below can never see it as
    // abandoned, and no stale token can ever fence a write back in later.
    // Fenced the same way as `checkpoint` — see that statement's comment.
    // (Prepared in `leaseArea`, not here: it names the `lifetime` column.)
    this.deliveryStmt = db.prepare(
      `UPDATE turns SET delivery = @delivery, updated_at = @now WHERE id = @id`,
    );
    this.intentStmt = db.prepare(
      `INSERT INTO turn_tool_calls (turn_id, call_id, tool, capability, rerunnable, args_digest, started_at,
                                    effect_row, reversible, resource, decision)
       VALUES (@turnId, @callId, @tool, @capability, @rerunnable, @digest, @now,
               @effectRow, @reversible, @resource, @decision)
       ON CONFLICT(turn_id, call_id) DO NOTHING`,
    );
    this.outcomeStmt = db.prepare(
      `UPDATE turn_tool_calls SET ended_at = @now, content = @content, is_error = @isError, tier = @tier
       WHERE turn_id = @turnId AND call_id = @callId`,
    );
    // Deliberately *not* fenced on `claim_token`, unlike checkpoint/finish/
    // suspend above: taint must only ever rise, never be silently under-
    // reported, and a tool call this row's process actually made is true
    // regardless of who holds the claim by the time it returns. Fencing this
    // write would let a legitimate taint escalation from the losing side of a
    // steal go unrecorded on the winner's row — the unsafe direction. Intent
    // and outcome rows (`intentStmt`/`outcomeStmt`) are the same call: their
    // own `(turn_id, call_id)` key already scopes them to one specific call,
    // which is a different, already-adequate guard than "who currently owns
    // the row".
    this.taintStmt = db.prepare(
      `UPDATE turns SET taint = max(taint, @taint), updated_at = @now WHERE id = @id`,
    );
    this.staleStmt = db.prepare(
      `SELECT id, claimed_by AS pid, updated_at AS takenAt, claim_token AS holderId FROM turns WHERE status = 'running'`,
    );
    // Clears `claim_token` along with `claimed_by`: the row is nobody's now,
    // so no write fenced on the old token may land on it later either.
    this.interruptStmt = db.prepare(
      `UPDATE turns SET status = 'interrupted', claimed_by = NULL, claim_token = NULL, updated_at = @now
       WHERE id = @id AND status = 'running'`,
    );
    this.openCallsStmt = db.prepare(
      `SELECT call_id AS callId, tool, capability, rerunnable, started_at AS startedAt
       FROM turn_tool_calls WHERE turn_id = ? AND ended_at IS NULL ORDER BY started_at`,
    );
    // Both kinds in one query, and the `running` half is the load-bearing one:
    // a crash is not reported by the process that crashed, and `doctor` — the
    // command an owner runs *because* something feels wrong — does not build a
    // runtime, so it never reaches `reclaim`. Reading only already-marked rows
    // would make the diagnosis blind for exactly as long as nobody restarts.
    this.interruptedStmt = db.prepare(
      `SELECT id, surface, tenant, session_id AS sessionId, model, created_at AS startedAt, delivery,
              status, claimed_by AS pid, updated_at AS takenAt, claim_token AS holderId
       FROM turns WHERE status IN ('interrupted','running') AND updated_at >= @since
       ORDER BY updated_at DESC`,
    );
    /**
     * Turns that owed a delivery and cannot show one.
     *
     * Both halves matter and they are different failures. `failed:%` is a
     * delivery that was attempted and reported back — the surface said no.
     * `possibly_sent` is the safe terminal state for an effect whose response
     * was lost: it needs operator attention but must not become an automatic
     * retry. `pending` on a turn that is already `done` is worse: the work finished and
     * *nothing ever settled the delivery*, which is what a process dying between
     * the answer and the send looks like from the outside.
     *
     * `status = 'done'` excludes a turn that is still running, whose `pending`
     * is simply the truth for now.
     */
    this.undeliveredStmt = db.prepare(
      `SELECT id, surface, tenant, created_at AS startedAt, delivery
       FROM turns
       WHERE status = 'done' AND (delivery IN ('pending','possibly_sent') OR delivery LIKE 'failed:%')
         AND updated_at >= @since
       ORDER BY updated_at DESC`,
    );
    this.countStmt = db.prepare(`SELECT count(*) AS n FROM turns`);
    /**
     * Suspended turns, and the one that has been owed longest.
     *
     * `health` used to count only `interrupted`, so a turn suspended from the
     * REPL or from `muffin run` — neither of which owns a lane — sat at
     * `waiting` for ever and **nothing said so**. That is the failure this whole
     * inventory exists to stop shipping: a mechanism that works, a row that is
     * correct, and no path by which an owner ever learns the wake-up is owed to
     * a process that is not running.
     */
    this.waitingStmt = db.prepare(
      `SELECT count(*) AS n, min(wake_at) AS oldest FROM turns WHERE status = 'waiting'`,
    );

    /**
     * The claim, as one statement.
     *
     * `BEGIN IMMEDIATE` is what `core/lock/durable.ts` needed because its claim
     * is a *read* of the holder followed by a *write*. This one is not: a
     * single `UPDATE` with the old status in its `WHERE` is already atomic in
     * SQLite, so two processes racing for the same row produce one `changes: 1`
     * and one `changes: 0`. The guard on `status` is what makes it a claim
     * rather than an assignment — a row somebody is already running has left
     * the set and cannot be taken.
     *
     * `@token` is a fresh id `claim()` mints for every winning claim (first
     * claim or a steal after `reclaim()` alike) — the fencing token every
     * subsequent write on this row must carry back. Not read here, only
     * written: the atomicity that makes this claim safe is the `status IN
     * (...)` guard, exactly as before token existed.
     */
    /**
     * Prendere la riga, e **spegnere la barriera nello stesso atto**.
     *
     * `wake_at`/`wait_for` erano appiccicosi: nessuno li azzerava mai. Chi
     * riprende il turno li legge per sapere *se* e *perché* è tornato — una
     * riga che se li tiene per sempre racconterebbe «attesa finita» a ogni
     * ripresa successiva, compresa quella dopo un crash che con l'attesa non
     * c'entra niente.
     *
     * Azzerati qui e non prima perché `resumeTurn` legge la riga **e poi**
     * la reclama: la lettura vede ancora la barriera, la scrittura la chiude.
     * Una riga reclamata è `running`, e nessuna delle due query che leggono
     * queste colonne (`due`, `armed`, `health`) guarda righe che non siano
     * `waiting` — quindi qui non si toglie niente a nessuno.
     */
    this.claimStmt = db.prepare(
      `UPDATE turns SET status = 'running', claimed_by = @pid, claimed_at = @now, claim_token = @token,
                        wake_at = NULL, wait_for = NULL, updated_at = @now
       WHERE id = @id AND (status IN ('runnable','interrupted')
          OR (status = 'waiting' AND ${CAN_WAKE_WAITING}))`,
    );
    // A queued turn that has never built context has no model-produced state
    // to pin. Let the newly selected main model own it, but only while it is
    // still runnable and untouched; a competing claim or a started turn wins.
    this.reassignUnstartedModelStmt = db.prepare(
      `UPDATE turns SET model = @nextModel, updated_at = @now
       WHERE id = @id AND model = @expectedModel AND status = 'runnable'
         AND json_extract(counters, '$.contextBuilt') = 0`,
    );
    /**
     * The write that suspends, and it releases the claim in the same statement.
     *
     * Same shape as `finish`: **one write advances the state**, which is
     * ADR-0035's property (`markRan` the only writer of `next_fire_at`)
     * applied here. A suspended row must not keep a pid, or the next boot would
     * reclaim it as interrupted the moment that process exits — turning every
     * `wait` that outlives its process into a reported crash. `claim_token`
     * leaves with it, for the same reason `claimed_by` does: nobody holds a
     * `waiting` row, so no fenced write may land on it later either. Fenced on
     * the incoming token exactly as `checkpoint`/`finish` are — a suspend from
     * a process that has been stolen from must change zero rows, same as those
     * two (`status = 'running'` already guarded this; the token guards it
     * against the same holder's pid winning a *later*, unrelated claim too).
     */
    this.suspendStmt = db.prepare(
      `UPDATE turns SET status = 'waiting', wake_at = @wakeAt, wait_for = @waitFor,
                        messages = @messages, taint = @taint, counters = @counters,
                        delivery = CASE WHEN @ownerQuestion AND reply_to IS NOT NULL
                                        THEN coalesce(delivery, 'pending') ELSE delivery END,
                        claimed_by = NULL, claim_token = NULL, updated_at = @now
       WHERE id = @id AND status = 'running' AND claim_token = @claimToken`,
    );
    // The lane's pickup query — see `prepareDue` (module scope) for the
    // predicate and its legacy fallback.
    this.dueStmt = prepareDue(db);
    /** Only barriers evaluated by the lane; owner replies have their own ingress. */
    this.armedStmt = db.prepare(
      `SELECT * FROM turns WHERE status = 'waiting' AND wait_for NOT GLOB ${OWNER_REPLY_GLOB}
         AND (@since IS NULL OR (updated_at, id) > (@since, @id))
       ORDER BY updated_at, id LIMIT @limit`,
    );
    this.wakeStmt = db.prepare(
      `UPDATE turns SET status = 'runnable', updated_at = @now
       WHERE id = @id AND status = 'waiting' AND ${CAN_WAKE_WAITING}`,
    );
    this.ownerQuestionsStmt = db.prepare(
      `SELECT * FROM turns WHERE status = 'waiting' AND wait_for GLOB ${OWNER_REPLY_GLOB}
       ORDER BY updated_at, rowid LIMIT @limit`,
    );
    this.answerOwnerQuestionStmt = db.prepare(
      `UPDATE turns SET messages = @messages, status = 'runnable', wake_at = NULL, updated_at = @now
       WHERE id = @id AND status = 'waiting' AND wait_for = @barrier AND wake_at > @now`,
    );
    this.suspendedCountStmt = db.prepare(
      `SELECT count(*) AS n FROM turns WHERE tenant = @tenant AND status = 'waiting'`,
    );
    /** Recorded tool outcomes, for a resume that must replay instead of re-calling. */
    this.outcomesStmt = db.prepare(
      `SELECT call_id AS callId, content, is_error AS isError, tier
       FROM turn_tool_calls WHERE turn_id = ? AND ended_at IS NOT NULL`,
    );
    /** Turns whose answer has nowhere to go (D2) — read by `health`. */
    this.undeliverableCountStmt = db.prepare(
      `SELECT count(*) AS n FROM turns WHERE delivery = 'undeliverable'`,
    );
    // Guarded on `ended_at IS NOT NULL`: a call still open has no outcome to
    // mislabel yet, and `muffin undo` only ever names calls that finished
    // (the journal only records a snapshot for a capability that ran).
    this.markUndoneStmt = db.prepare(
      `UPDATE turn_tool_calls SET undone_at = @now
       WHERE turn_id = @turnId AND call_id = @callId AND ended_at IS NOT NULL`,
    );
    this.continuableCountStmt = db.prepare(
      `SELECT count(*) AS n, min(updated_at) AS oldest FROM turns WHERE status = 'continuable'`,
    );
  }

  /**
   * The P0-B statement group — see the field's own docstring for why this is
   * lazy rather than constructed.
   */
  private leaseArea(): {
    finish: Database.Statement;
    release: Database.Statement;
    grant: Database.Statement;
    open: Database.Statement;
    openRow: Database.Statement;
    close: Database.Statement;
    leases: Database.Statement;
    continuable: Database.Statement;
    continuableExpired: Database.Statement;
    setCandidates: Database.Statement;
    latestQuestion: Database.Statement;
  } {
    const hit = this.leaseAreaCache;
    if (hit !== undefined) return hit;
    const db = this.db;
    const built = {
      /**
       * The terminal write (see `finish`): sets `lifetime` alongside the
       * outcome because a terminal finish folds the current lease in the
       * same transaction. Lives in this lazy group — not the constructor —
       * because it names the `lifetime` column, which a pre-migration table
       * does not have; a read-only handle on such a table must still open.
       */
      finish: db.prepare(
        `UPDATE turns SET status = 'done', turn_outcome = @outcome, messages = @messages, taint = @taint,
                          counters = @counters, lifetime = @lifetime, claimed_by = NULL, claim_token = NULL, updated_at = @now
         WHERE id = @id AND claim_token = @claimToken`,
      ),
      /**
       * The write that ends a lease without ending the work (P0-B).
       *
       * Same fencing as `finish`/`suspend`, same claim release, one deliberate
       * difference: the row becomes `continuable` with a typed reason instead
       * of `done` with an outcome. Guarded on `running` so a `waiting` row
       * (barrier still pending) can never slide here, and a `done` row never
       * comes back. Folds the ended lease into `lifetime` in the same write
       * (see `releaseContinuable`).
       */
      release: db.prepare(
        `UPDATE turns SET status = 'continuable', turn_outcome = NULL, continuable_reason = @reason,
                          messages = @messages, taint = @taint, counters = @counters, lifetime = @lifetime,
                          claimed_by = NULL, claim_token = NULL, updated_at = @now
         WHERE id = @id AND status = 'running' AND claim_token = @claimToken`,
      ),
      /**
       * The claim half of `grantContinuation`, as one statement: only a
       * `continuable` row can be taken, and taking it clears the reason (the
       * row is work-in-progress again, not owed work). The full grant wraps
       * this with the counters reset and the lease-audit writes in one
       * transaction — see `grantContinuation`.
       */
      grant: db.prepare(
        `UPDATE turns SET status = 'running', claimed_by = @pid, claimed_at = @now, claim_token = @token,
                          messages = @messages, taint = @taint, counters = @counters,
                          lease_index = @leaseIndex, continuable_reason = NULL,
                          -- La consegna scalare descrive la RISPOSTA della lease
                          -- corrente: la lease nuova non ha ancora consegnato
                          -- nulla, e l'esito della precedente resta nella sua
                          -- riga di turn_leases. Senza questo azzeramento,
                          -- un crash fra la risposta della lease N+1 e la sua
                          -- consegna faceva leggere a recover il sent del
                          -- diagnostico della lease N e chiudeva senza mai
                          -- mandare la risposta (review 2026-09-28).
                          delivery = CASE
                             WHEN (job_id IS NOT NULL OR @ownerQuestionFinal) AND reply_to IS NOT NULL
                             THEN 'pending'
                            ELSE NULL
                          END,
                          updated_at = @now
         WHERE id = @id AND status = 'continuable'`,
      ),
      open: db.prepare(
        `INSERT OR IGNORE INTO turn_leases (turn_id, lease_index, started_at, transport_allowance) VALUES (@turnId, @leaseIndex, @now, @allowance)`,
      ),
      /** The open row a close needs: when the lease started, and with what transport allowance. */
      openRow: db.prepare(
        `SELECT started_at AS startedAt, transport_allowance AS allowance FROM turn_leases WHERE turn_id = ? AND lease_index = ?`,
      ),
      /**
       * Close (or backfill) one lease audit row. `INSERT ... ON CONFLICT DO
       * UPDATE` because the opener and the closer are different moments: a
       * grant opens the new lease, the next grant or the terminal finish
       * closes it — and lease 0, which no grant ever opened, is backfilled by
       * its first close with `started_at` falling back to the row's birth.
       */
      close: db.prepare(
        `INSERT INTO turn_leases (turn_id, lease_index, started_at, ended_at, outcome, harness_messages, counters, transport_used, delivery)
         VALUES (@turnId, @leaseIndex, @startedAt, @now, @outcome, @harness, @counters, @transportUsed, @delivery)
         ON CONFLICT(turn_id, lease_index) DO UPDATE SET
           ended_at = excluded.ended_at, outcome = excluded.outcome,
           harness_messages = excluded.harness_messages, counters = excluded.counters,
           transport_used = excluded.transport_used, delivery = excluded.delivery`,
      ),
      started: db.prepare(
        `SELECT started_at AS startedAt FROM turn_leases WHERE turn_id = ? AND lease_index = ?`,
      ),
      /** Eligible continuable rows for one conversation, newest first. Principal matched in JS. */
      continuable: db.prepare(
        `SELECT id, principal, updated_at FROM turns
         WHERE status = 'continuable' AND tenant = @tenant AND session_id = @session AND updated_at >= @since
         ORDER BY updated_at DESC`,
      ),
      /** Continuable rows the resolver's TTL no longer reaches — `doctor` names the split. */
      continuableExpired: db.prepare(
        `SELECT count(*) AS n FROM turns WHERE status = 'continuable' AND updated_at < @since`,
      ),
      leases: db.prepare(
        `SELECT turn_id AS turnId, lease_index AS leaseIndex, started_at AS startedAt, ended_at AS endedAt,
                outcome, harness_messages AS harnessMessages, counters, transport_used AS transportUsed,
                transport_allowance AS transportAllowance, delivery
         FROM turn_leases WHERE turn_id = ? ORDER BY lease_index`,
      ),
      /** The ambiguity question's candidate list — see `setContinuationCandidates`. */
      setCandidates: db.prepare(`UPDATE turns SET continuation_candidates = @json WHERE id = @id`),
      /**
       * The newest ambiguity question still in force for one conversation.
       * `created_at` is the question's birth, not `updated_at`: a later
       * `recover`/delivery touch must not extend its TTL.
       */
      latestQuestion: db.prepare(
        `SELECT principal, continuation_candidates AS candidates FROM turns
         WHERE tenant = @tenant AND session_id = @session
           AND continuation_candidates IS NOT NULL AND created_at >= @since
         ORDER BY created_at DESC, rowid DESC`,
      ),
    };
    this.leaseAreaCache = built;
    return built;
  }

  /**
   * The row exists before anything is generated, and this is the load-bearing
   * order: the caller must let a failure here stop the turn. A record that is
   * written *after* the model has been called is a record of something that
   * already happened, which is a log — the point of this one is that it exists
   * while the work is still owed.
   */
  create(spec: NewTurn, pid: number = process.pid): TurnRecord {
    return this.insert(spec, 'running', pid);
  }

  /** Recheck a fresh start after waiting for the writer. Refusal creates
   * neither a Work nor a lease. An existing Work belongs to recovery. */
  createIf(spec: NewTurn, admit: () => boolean): TurnRecord | null {
    return this.insert(spec, 'running', process.pid, admit);
  }

  /**
   * The same row, written by a caller that is **not** going to run it.
   *
   * This is B2's whole mechanism, and it is one word of SQL: a connector that
   * creates the record and returns leaves a `runnable` row, and the lane
   * executes it. `runTurn` staying synchronous was never the property anybody
   * wanted — the property was that the connector does not block, and a row
   * nobody claimed is how that is expressed durably instead of by dropping an
   * `await` and hoping (`docs/evidence/turno-sospendibile.md` §B2, the three
   * guarantees a bare `void runTurn(...)` breaks).
   *
   * `claimed_by` is NULL, deliberately: a pid on a row nobody is executing
   * would be reclaimed as *interrupted* the moment that process exited, which
   * is a crash report for work that had not started.
   */
  enqueue(spec: NewTurn): TurnRecord {
    return this.insert(spec, 'runnable', null);
  }

  private insert(spec: NewTurn, status: TurnStatus, pid: number | null): TurnRecord;
  private insert(
    spec: NewTurn,
    status: TurnStatus,
    pid: number,
    admit: () => boolean,
  ): TurnRecord | null;
  private insert(
    spec: NewTurn,
    status: TurnStatus,
    pid: number | null,
    admit?: () => boolean,
  ): TurnRecord | null {
    const now = this.clock().toISOString();
    const providerLease =
      spec.providerLease ??
      (typeof spec.model === 'string' && 'messages' in spec
        ? { model: spec.model, checkpoint: spec.messages }
        : undefined);
    if (providerLease === undefined)
      throw new Error('new turn requires an opaque providerLease checkpoint');
    // A row created already `running` needs a fencing token from the start,
    // for the same reason `claim()` mints one below: `checkpoint`, the very
    // first one, is only a few lines away. `enqueue` (pid `null`) gets none —
    // nobody holds the row yet, so there is nothing to fence.
    const token = pid === null ? null : mintHolderId(this.db, pid);
    const insertStmt = this.insertStmt;
    if (insertStmt === null) throw new Error('turn store is read-only');
    const tx = this.db.transaction(() => {
      const row = {
        id: spec.id,
        principal: JSON.stringify(spec.principal),
        tenant: spec.tenant,
        surface: spec.surface,
        sessionId: spec.sessionId,
        inputText: spec.inputText == null ? null : redactText(spec.inputText),
        projectSelection:
          spec.projectSelection === undefined ? null : JSON.stringify(spec.projectSelection),
        artifactWorkspace:
          spec.tenant === 'host' &&
          spec.surface === 'cli' &&
          spec.principal.kind === 'owner' &&
          spec.principal.connector === 'cli' &&
          spec.principal.externalId === 'local' &&
          spec.jobId === undefined &&
          spec.projectSelection === undefined
            ? (this.options.artifactWorkspace?.() ?? null)
            : null,
        model: providerLease.model,
        messages: serializzaCheckpoint(providerLease.checkpoint),
        taint: spec.taint,
        counters: JSON.stringify({ ...spec.counters, ownerQuestionFinal: undefined }),
        replyTo: spec.replyTo === undefined ? null : JSON.stringify(spec.replyTo),
        // `?? null` esplicito: better-sqlite3 rifiuta un parametro nominato
        // assente dall'oggetto, e `undefined` non è un valore che sa legare.
        jobId: spec.jobId ?? null,
        // The address and the delivery state travel together: a turn nobody has
        // to deliver to has no delivery that can fail.
        delivery: spec.replyTo === undefined ? null : 'pending',
        status,
        pid,
        claimedAt: pid === null ? null : now,
        claimToken: token,
        now,
      };
      if (admit && (this.getStmt.get(spec.id) !== undefined || !admit())) return false;
      insertStmt.run(row);
      // Lease 0 opens with the row: the close needs the start allowance, and
      // only the remainder is observable at close time — so the allowance is
      // recorded here, from these exact counters, never re-derived later.
      this.leaseArea().open.run({
        turnId: spec.id,
        leaseIndex: 0,
        now,
        allowance: spec.counters.transportRetriesLeft,
      });
      return true;
    });
    if (admit === undefined) tx();
    else {
      try {
        if (!tx.immediate()) return null;
      } catch (error) {
        // A writer timeout leaves no new Work. The same binding can retry
        // admission or expire on the next beat without reporting a job error.
        if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') return null;
        throw error;
      }
    }
    const created = this.get(spec.id);
    if (created === null) throw new Error(`turn ${spec.id} non scritto`);
    return created;
  }

  /**
   * Take a row that nobody is running, or say somebody else got there first.
   *
   * `null` is not an error: two lanes ticking over one database is the normal
   * case this exists for (a REPL and a gateway both up for the seconds before
   * the REPL stands down), and the loser simply has nothing to do. What it must
   * never be is *both* — a turn executed twice re-runs its tool calls, which is
   * the effect duplication the whole record exists to prevent.
   *
   * A fresh `claimToken` is minted on every winning claim, exactly as
   * `core/lock/durable.ts`'s `holder_id` is on every `acquire` — first claim
   * or a steal via `reclaim()` alike. The caller must hold onto
   * `record.claimToken` and hand it back to `checkpoint`/`finish`/`suspend`;
   * `agent/loop.ts` is the one caller that does, threading it through `drive`.
   */
  claim(id: string, pid: number = process.pid, now: Date = this.clock()): TurnRecord | null {
    const at = now.toISOString();
    const token = mintHolderId(this.db, pid);
    if (this.claimStmt.run({ id, pid, token, now: at }).changes === 0) return null;
    return this.get(id);
  }

  /** Rebind only a queued row that has never entered the model context. */
  reassignUnstartedModel(id: string, expectedModel: string, nextModel: string): boolean {
    if (expectedModel === nextModel) return true;
    return (
      this.reassignUnstartedModelStmt.run({
        id,
        expectedModel,
        nextModel,
        now: this.clock().toISOString(),
      }).changes === 1
    );
  }

  /**
   * The turn released the runtime and is owed a wake-up.
   *
   * `wakeAt` is **not optional**, and that is a decision with a measured
   * precedent: a job with no stop condition keeps arriving, so the owner
   * notices it; a suspended turn with no deadline is *silent* — it holds a row
   * and its whole context and nothing ever says so
   * (`docs/evidence/turno-sospendibile.md` §Domanda 3). The deadline is the backstop
   * even when an event barrier is also armed: whichever comes first wins, and
   * neither can be absent.
   *
   * `claimToken` fences the write (P19's second finding): it must be the value
   * `claim()`/`create()` handed the caller. A `false` return already meant
   * "the write did not land" before fencing existed (the `status = 'running'`
   * guard); it now also covers "landed on the wrong holder's claim", and the
   * caller (`agent/loop.ts`) treats both identically — stop, do not pretend
   * the state was saved.
   */
  suspend(
    id: string,
    patch: {
      messages: unknown;
      taint: TrustTier;
      counters: TurnCounters;
      wakeAt: string;
      waitFor: string | null;
    },
    claimToken: string | null,
  ): boolean {
    const ownerQuestion = patch.waitFor?.startsWith(OWNER_REPLY_PREFIX) === true;
    if (ownerQuestion && decodeWaitFor(patch.waitFor)?.kind !== 'owner_reply') {
      throw new Error('invalid serialized owner reply barrier');
    }
    return this.db.transaction(
      () =>
        this.suspendStmt.run({
          id,
          messages: serializzaCheckpoint(patch.messages),
          taint: patch.taint,
          counters: JSON.stringify(this.preserveTurnMetadata(id, patch.counters, ownerQuestion)),
          wakeAt: patch.wakeAt,
          waitFor: patch.waitFor,
          ownerQuestion: Number(ownerQuestion),
          claimToken,
          now: this.clock().toISOString(),
        }).changes === 1,
    )();
  }

  /** Rows the lane may pick up now: enqueued, expired, left by a dead process,
   * or scheduler-bound continuable work owed an autonomous lease (#598 S2).
   *
   * Owner continuable work is included only when its persisted activity
   * allowance and release reason permit automatic renewal. Legacy owner
   * work still requires explicit continuation
   * (`grantContinuation`). The S2 exception is exactly `isSchedulerAutonomous`
   * rows under `MAX_AUTONOMOUS_LEASES` (see `dueStmt`): a fired job's session
   * has no owner conversing in it, so "wait for «riprendi»" there means wait
   * for ever.
   */
  due(now: Date = this.clock(), limit = 20): TurnRecord[] {
    return (this.dueStmt.all({ now: now.toISOString(), limit }) as Row[]).map(toRecord);
  }

  /**
   * End the execution lease, keep the work (P0-B).
   *
   * One transaction does four things, because a finished lease must never
   * exist in only some of them: transition running→continuable with the
   * typed reason, close the current lease audit row (outcome = the release
   * class, harness control archived off the live transcript), fold the ended
   * lease into `lifetime` via the shared `foldLifetime`, and release the
   * claim. A turn that stays continuable forever still has its finished
   * lease in the declared source of truth — `turn_leases` — with `lifetime`
   * matching `recomputeLifetime` from that moment on.
   *
   * The fold is derived inside, from the persisted previous lifetime plus
   * the exact counters archived here: callers supply no lifetime and no
   * previous-lease summary, so no API shape can land mismatched counters
   * and lifetime for one transition. Transport spent is allowance-minus-left
   * against the persisted open row (NULL when the lease predates audit
   * rows — the fold treats it as 0 rather than inventing a number).
   *
   * Guarded on `running`, so a `waiting` row (barrier still pending) can
   * never slide here, and a `done` row never comes back.
   */
  releaseContinuable(
    id: string,
    patch: {
      messages: unknown;
      harnessMessages?: unknown[];
      taint: TrustTier;
      counters: TurnCounters;
      reason: ContinuableReason;
    },
    claimToken: string | null,
  ): boolean {
    const at = this.clock().toISOString();
    let landed = 0;
    const tx = this.db.transaction(() => {
      const before = this.getStmt.get(id) as Row | undefined;
      if (before === undefined) return;
      const leaseIndex = Number.isFinite(before.lease_index) ? (before.lease_index as number) : 0;
      const open = this.leaseArea().openRow.get(id, leaseIndex) as
        | { startedAt: string; allowance: number | null }
        | undefined;
      const startedAt = open?.startedAt ?? before.created_at;
      const used =
        open?.allowance == null
          ? null
          : Math.max(0, open.allowance - patch.counters.transportRetriesLeft);
      const lifetime = JSON.stringify(
        foldLifetime(toLifetime(before.lifetime), patch.counters, used ?? 0),
      );
      const r = this.leaseArea().release.run({
        id,
        reason: JSON.stringify(patch.reason),
        messages: serializzaCheckpoint(patch.messages),
        taint: patch.taint,
        counters: JSON.stringify(this.preserveTurnMetadata(id, patch.counters)),
        lifetime,
        claimToken,
        now: at,
      });
      landed = r.changes;
      if (r.changes !== 1) return;
      this.leaseArea().close.run({
        turnId: id,
        leaseIndex,
        startedAt,
        now: at,
        outcome: patch.reason.class,
        harness: redactText(JSON.stringify(patch.harnessMessages ?? [])),
        counters: JSON.stringify(this.preserveTurnMetadata(id, patch.counters)),
        transportUsed: used,
        delivery: before.delivery,
      });
    });
    tx();
    return landed === 1;
  }

  /**
   * Mint the next execution lease on an explicit owner continuation (P0-B).
   *
   * One transaction claims the row (continuable→running, reason cleared) and
   * opens the new lease audit row with the fresh transport allowance. It
   * deliberately does NOT close the previous lease and does NOT touch
   * `lifetime`: the previous lease was already closed and folded at release
   * time, so a grant that also folded would count it twice. The caller
   * (`agent/loop/continuation.ts`) owns the reset contract — fresh
   * lease-local counters, evidence filtered, owner message appended — and
   * this method preserves durable activity consumption independently of the
   * caller's lease counters. An automatic grant consumes one renewal; only
   * an explicit trusted extension can change the ceiling. Returns `null`
   * when another process won the race, so two processes can never hold the
   * same continuation.
   */
  grantContinuation(
    id: string,
    patch: {
      messages: unknown;
      taint: TrustTier;
      counters: TurnCounters;
      newLeaseStartedAt: string;
      automatic?: boolean;
      activityExtension?: ActivityLimits;
      /** Recheck the prepared revision and authority with the writer lock held. */
      dispatchAdmission?: {
        expected: Pick<TurnRecord, 'leaseIndex' | 'updatedAt'>;
        authorize: () => boolean | void;
      };
    },
    pid: number = process.pid,
  ): TurnRecord | null {
    const at = this.clock().toISOString();
    const admission = patch.dispatchAdmission;
    const token = admission === undefined ? mintHolderId(this.db, pid) : undefined;
    let record: TurnRecord | null = null;
    const tx = this.db.transaction(() => {
      const before = this.getStmt.get(id) as Row | undefined;
      if (before === undefined || before.status !== 'continuable') return;
      if (admission !== undefined) {
        if (
          (before.lease_index ?? 0) !== admission.expected.leaseIndex ||
          before.updated_at !== admission.expected.updatedAt
        )
          return;
      }
      let allowance = toCounters(before.counters).activityAllowance;
      if (patch.automatic === true) {
        if (
          allowance === undefined ||
          patch.activityExtension !== undefined ||
          !isOwnerActivityAutonomous(toRecord(before))
        )
          return;
        allowance = {
          ...allowance,
          automaticContinuationsUsed: allowance.automaticContinuationsUsed + 1,
        };
      }
      if (patch.activityExtension !== undefined) {
        const extension = newActivityAllowance(patch.activityExtension);
        const used = allowance ?? extension;
        allowance = checkedAllowance({
          ...used,
          maxModelCalls: used.modelCallsUsed + extension.maxModelCalls,
          maxToolCalls: used.toolCallsUsed + extension.maxToolCalls,
          maxAutomaticContinuations:
            used.automaticContinuationsUsed + extension.maxAutomaticContinuations,
        });
      }
      const counters = this.preserveTurnMetadata(id, patch.counters);
      if (allowance !== undefined) counters.activityAllowance = allowance;
      const leaseIndex =
        (Number.isFinite(before.lease_index) ? (before.lease_index as number) : 0) + 1;
      if (admission?.authorize() === false) return;
      const r = this.leaseArea().grant.run({
        id,
        pid,
        token: token ?? mintHolderId(this.db, pid),
        now: at,
        messages: serializzaCheckpoint(patch.messages),
        taint: patch.taint,
        counters: JSON.stringify(counters),
        ownerQuestionFinal: Number(counters.ownerQuestionFinal === true),
        leaseIndex,
      });
      if (r.changes !== 1) return;
      this.leaseArea().open.run({
        turnId: id,
        leaseIndex,
        now: patch.newLeaseStartedAt,
        allowance: patch.counters.transportRetriesLeft,
      });
      record = this.get(id);
    });
    if (admission === undefined) tx();
    else tx.immediate();
    return record;
  }

  /** Open a lease audit row without closing anything (used only by tests/seeds). */
  openLease(turnId: string, leaseIndex: number, startedAt: string, allowance: number | null): void {
    this.leaseArea().open.run({ turnId, leaseIndex, now: startedAt, allowance });
  }

  /** When a lease audit row started, if it was ever opened. */
  leaseStartedAt(turnId: string, leaseIndex: number): string | null {
    const row = this.leaseArea().openRow.get(turnId, leaseIndex) as
      | { startedAt: string; allowance: number | null }
      | undefined;
    return row?.startedAt ?? null;
  }

  /** Finished-lease audit for one turn, oldest first. */
  leasesFor(turnId: string): LeaseAuditRow[] {
    const rows = this.leaseArea().leases.all(turnId) as {
      turnId: string;
      leaseIndex: number;
      startedAt: string;
      endedAt: string | null;
      outcome: string | null;
      harnessMessages: string | null;
      counters: string | null;
      transportUsed: number | null;
      transportAllowance: number | null;
      delivery: string | null;
    }[];
    return rows.map((r) => ({
      turnId: r.turnId,
      leaseIndex: r.leaseIndex,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      outcome: r.outcome,
      harnessMessages:
        r.harnessMessages === null ? [] : (JSON.parse(r.harnessMessages) as unknown[]),
      counters: r.counters === null ? null : toCounters(r.counters),
      transportUsed: r.transportUsed,
      transportAllowance: r.transportAllowance,
      delivery: r.delivery as DeliveryState | null,
    }));
  }

  /**
   * Re-derive the lifetime fold from the lease audit rows (P0-B authority
   * proof).
   *
   * `turns.lifetime` is a derived cache, not a second truth: this function
   * recomputes exactly what `grantContinuation` and terminal `finish` fold
   * in, from the same rows. Tests assert stored equals recomputed after
   * every lifecycle; on any inconsistency these rows win and this function
   * is the repair.
   */
  recomputeLifetime(turnId: string): LifetimeCounters {
    const folded = zeroLifetime();
    for (const lease of this.leasesFor(turnId)) {
      if (lease.endedAt === null) continue;
      folded.leases += 1;
      folded.toolCallsMade += lease.counters?.toolCallsMade ?? 0;
      folded.recoveriesUsed += lease.counters?.recoveriesUsed ?? 0;
      folded.transportRetriesUsed += lease.transportUsed ?? 0;
      folded.usage.inputTokens += lease.counters?.usage.inputTokens ?? 0;
      folded.usage.outputTokens += lease.counters?.usage.outputTokens ?? 0;
      folded.usage.cacheReadTokens += lease.counters?.usage.cacheReadTokens ?? 0;
      folded.usage.cacheWriteTokens += lease.counters?.usage.cacheWriteTokens ?? 0;
      folded.spentUsd += lease.counters?.spentUsd ?? 0;
      folded.activeModelMs += lease.counters?.activeModelMs ?? 0;
    }
    return folded;
  }

  /**
   * Eligible continuable rows for one conversation, newest first (P0-B).
   *
   * The conversational resolver (`agent/loop/continuation.ts`) decides on
   * these; the principal is matched in JS on identity fields rather than raw
   * JSON equality, so key order can never split one speaker in two.
   */
  continuableFor(
    sessionId: string,
    principal: Principal,
    since: string,
    tenant: string,
  ): { id: string; updatedAt: string }[] {
    const rows = this.leaseArea().continuable.all({ session: sessionId, since, tenant }) as {
      id: string;
      principal: string;
      updated_at: string;
    }[];
    return rows
      .filter((row) => matchesSpeaker(row.principal, principal))
      .map(({ id, updated_at: updatedAt }) => ({ id, updatedAt }));
  }

  /** A frozen choice still belongs to this speaker, including after it has completed. */
  ownsContinuationChoice(
    id: string,
    sessionId: string,
    principal: Principal,
    tenant: string,
  ): boolean {
    const row = this.getStmt.get(id) as Row | undefined;
    return (
      row?.session_id === sessionId &&
      row.tenant === tenant &&
      matchesSpeaker(row.principal, principal)
    );
  }

  /**
   * Persist the ordered candidates an ambiguity question offered.
   *
   * Written on the *question* turn (the one `askWhichContinuation` creates and
   * finishes immediately), never on the continuable work: the question is
   * transient UI state, and a later `riprendi` simply writes a newer question
   * that shadows this one by `created_at`.
   *
   * Durable on purpose. The RAM map this replaces (`pendingBySession`) made
   * "reply with the number" fail whenever the gateway restarted between the
   * question and the answer, and the owner restarts his often.
   */
  setContinuationCandidates(turnId: string, ids: readonly string[]): void {
    this.leaseArea().setCandidates.run({ id: turnId, json: JSON.stringify({ ids }) });
  }

  /**
   * The newest ambiguity question still within `since` for one conversation,
   * with its frozen candidate list, or `null` when none is in force.
   *
   * Re-read from the database at answer time, so the mapping survives a restart
   * (or a second process over the same home) and cannot drift with the live
   * `continuableFor` set between question and answer.
   */
  latestContinuationQuestion(
    sessionId: string,
    since: string,
    principal: Principal,
    tenant: string,
  ): readonly (string | undefined)[] | null {
    const rows = this.leaseArea().latestQuestion.iterate({
      session: sessionId,
      since,
      tenant,
    }) as Iterable<{
      principal: string;
      candidates: string;
    }>;
    let row: { candidates: string } | undefined;
    for (const candidate of rows) {
      if (!matchesSpeaker(candidate.principal, principal)) continue;
      row = candidate;
      break;
    }
    if (row === undefined) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.candidates);
    } catch {
      return null;
    }
    const legacy = Array.isArray(parsed);
    const values: unknown = legacy ? parsed : (parsed as { ids?: unknown } | null)?.ids;
    if (!Array.isArray(values)) return null;
    // Keep the original positions, including any invalid entry in an old list.
    return values.map((value) => {
      const id: unknown = legacy ? (value as { id?: unknown } | null)?.id : value;
      return typeof id === 'string' ? id : undefined;
    });
  }

  armed(limit = 50, after?: Pick<TurnRecord, 'updatedAt' | 'id'>): TurnRecord[] {
    const rows = this.armedStmt.all({
      limit,
      since: after?.updatedAt ?? null,
      id: after?.id ?? null,
    }) as Row[];
    return rows.map(toRecord);
  }

  /** Waiting question rows only; delivery and ingress routing remain surface concerns. */
  ownerQuestions(limit = 50): TurnRecord[] {
    return (this.ownerQuestionsStmt.all({ limit }) as Row[]).map(toRecord);
  }

  /** Delivery-only pickup. Without a committed question marker, even a pending owner final is historic to this path. */
  pendingOwnerQuestionFinal(): TurnRecord | null {
    this.pendingOwnerQuestionFinalStmt ??= this.db.prepare(
      `SELECT * FROM turns
       WHERE status = 'done' AND delivery = 'pending' AND job_id IS NULL AND reply_to IS NOT NULL
         AND json_type(counters, '$.ownerQuestionFinal') = 'true'
       ORDER BY updated_at, rowid LIMIT 1`,
    );
    const row = this.pendingOwnerQuestionFinalStmt.get() as Row | undefined;
    return row === undefined ? null : toRecord(row);
  }

  pendingSoftwareUpdateDelivery(): TurnRecord | null {
    this.pendingSoftwareUpdateStmt ??= this.db.prepare(
      `SELECT * FROM turns WHERE ${SOFTWARE_UPDATE_DELIVERY}
       ORDER BY updated_at, rowid LIMIT 1`,
    );
    const row = this.pendingSoftwareUpdateStmt.get({ surface: UPDATE_SUMMARY_SURFACE }) as
      | Row
      | undefined;
    return row === undefined ? null : toRecord(row);
  }

  /** Until the terminal or Discord acknowledges the entire answer, a crash
   * leaves this Work uncertain and ineligible for automatic replay. The
   * winner gets the update time for a conditional release before output. */
  claimRoutineDelivery(id: string, jobId: string, channel: string): string | null {
    const claim = this.db.prepare(`
      UPDATE turns SET delivery = 'possibly_sent', updated_at = @now
      WHERE id = @id AND job_id = @jobId AND status = 'done'
        AND turn_outcome = 'answered' AND delivery = 'pending'
        AND surface = @channel AND json_extract(reply_to, '$.channel') = @channel
        AND (@channel IN ('cli', 'discord') OR @channel GLOB 'discord:*')
        AND EXISTS (
          SELECT 1 FROM job_fires f JOIN jobs j ON j.id = f.job_id
          WHERE f.turn_id = @id AND f.job_id = @jobId AND f.silent = 0
            AND j.channel = @channel AND j.kind = 'goal' AND j.once_per_local_day = 1
            AND j.run_once = 0 AND j.delivery = 'deliver'
        )`);
    const now = this.clock().toISOString();
    return claim.run({ id, jobId, channel, now }).changes === 1 ? now : null;
  }

  /** After this before-send fence, a crash cannot authorize replay of a possible delivery. */
  claimSoftwareUpdateDelivery(id: string, channel: 'telegram' | 'discord'): boolean {
    this.claimSoftwareUpdateStmt ??= this.db.prepare(
      `UPDATE turns SET delivery = 'possibly_sent', updated_at = @now,
                        reply_to = json_set(reply_to, '$.channel', @channel)
       WHERE id = @id AND ${SOFTWARE_UPDATE_DELIVERY}`,
    );
    return (
      this.claimSoftwareUpdateStmt.run({
        id,
        surface: UPDATE_SUMMARY_SURFACE,
        channel,
        now: this.clock().toISOString(),
      }).changes === 1
    );
  }

  /**
   * Bind a surface-verified reply to the exact stored barrier. The callback
   * must consume the ingress synchronously on this SQLite connection, throwing
   * if it cannot; a thrown error rolls back both writes.
   *
   * Keep `wait_for` until claim so this still counts as resuming from a wait.
   * A runnable owner reply with no `wake_at` means answered, not timed out.
   */
  answerOwnerQuestion(
    turnId: string,
    barrier: string,
    messages: unknown,
    consumeIngress: () => void,
    now?: Date,
  ): boolean {
    if (decodeWaitFor(barrier)?.kind !== 'owner_reply') return false;
    const checkpoint = serializzaCheckpoint(messages);
    return this.db
      .transaction(() => {
        const result = this.answerOwnerQuestionStmt.run({
          id: turnId,
          barrier,
          messages: checkpoint,
          now: (now ?? this.clock()).toISOString(),
        });
        if (result.changes !== 1) return false;
        consumeIngress();
        return true;
      })
      .immediate();
  }

  /**
   * Wake a satisfied event barrier or an expired wait. Before its deadline an
   * owner reply barrier can only be released by `answerOwnerQuestion`.
   *
   * Guarded on `waiting` so an event arriving twice, or arriving for a turn the
   * deadline already woke, cannot move a row that has left the waiting set.
   */
  wake(id: string, now: Date = this.clock()): boolean {
    return this.wakeStmt.run({ id, now: now.toISOString() }).changes === 1;
  }

  /**
   * How many turns this tenant is holding suspended.
   *
   * The ceiling `wait` is refused above. Without one, a model that likes
   * waiting produces rows without a bottom and nobody reads a table
   * (`docs/evidence/turno-sospendibile.md` §Domanda 3, third stop condition).
   */
  countSuspended(tenant: string): number {
    return (this.suspendedCountStmt.get({ tenant }) as { n: number }).n;
  }

  /**
   * The tool calls this turn already has an answer for.
   *
   * The half of the two-phase record that a resume *replays* instead of
   * re-running — Temporal's property in our own words: "When a Workflow calls
   * an Activity … During replay, that result is reused, not recomputed."
   */
  recordedOutcomes(
    turnId: string,
  ): Map<string, { content: string; isError: boolean; tier: TrustTier | null }> {
    const rows = this.outcomesStmt.all(turnId) as {
      callId: string;
      content: string | null;
      isError: number | null;
      tier: number | null;
    }[];
    return new Map(
      rows.map((r) => [
        r.callId,
        {
          content: r.content ?? '',
          isError: r.isError === 1,
          tier: (r.tier as TrustTier | null) ?? null,
        },
      ]),
    );
  }

  get(id: string): TurnRecord | null {
    const row = this.getStmt.get(id) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  /**
   * The job's delivery policy for a lane-resumed turn (#598 silent-resume).
   *
   * Read-only (`SELECT`), never a write: the lane consults the same `jobs`
   * row the scheduler's S4 silent branch already reads, on the same database
   * handle that backs both stores in production and in tests. A per-turn row
   * never overrides it — there is no per-turn delivery column (issue #844
   * owns that coordination, so this stays a job-level read).
   *
   * Fail-open toward speaking: a missing job, a missing table/column, or any
   * value that is not exactly `'silent'` reads `'deliver'` — the default that
   * keeps every legacy row and every existing test byte-for-byte as today.
   * Only an explicit `'silent'` silences, and only for `answered` (the lane
   * decides that half; see `agent/turn-lane.ts`).
   */
  jobDelivery(jobId: string): 'deliver' | 'silent' {
    try {
      const row = this.db.prepare(`SELECT delivery FROM jobs WHERE id = ?`).get(jobId) as
        | { delivery: string | null }
        | undefined;
      return row?.delivery === 'silent' ? 'silent' : 'deliver';
    } catch {
      // No jobs table (a turns-only handle), a pre-S4 database without the
      // column, or any other read failure: speak, as today.
      return 'deliver';
    }
  }

  /** Latest unfinished Work in this session. */
  latestActiveOfSession(sessionId: string): TurnRecord | null {
    const row = this.latestActiveOfSessionStmt.get(sessionId) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  /**
   * The taint each of these rows is at, keyed by id — which is also `traceId`
   * (`NewTurn.id`'s own docstring: "one identity, so 'why' is a join").
   *
   * One query for the whole set, never one per row: `agent/context/
   * history-taint.ts` calls this with every `traceId` a turn is about to
   * reinject from `SessionStore` (ADR-0044 §Revisione), which on a long
   * session is dozens of rows for one context build. Not a prepared statement
   * in the constructor like the rest of this class — the placeholder count
   * varies with the caller's set, and `better-sqlite3` has no bind-an-array
   * primitive — but this runs once per turn's context assembly, not once per
   * row, so preparing it fresh here costs nothing a hot loop would notice.
   */
  taintForIds(ids: readonly string[]): Map<string, TrustTier> {
    const out = new Map<string, TrustTier>();
    const unique = [...new Set(ids)];
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT id, taint FROM turns WHERE id IN (${placeholders})`)
      .all(...unique) as { id: string; taint: number }[];
    for (const row of rows) out.set(row.id, row.taint as TrustTier);
    return out;
  }

  /** Resolve the current stopped or paused state of requests retained in this conversation. */
  historyStopsForIds(
    tenant: string,
    sessionId: string,
    ids: readonly string[],
  ): Map<string, HistoryTurnStop> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT id, CASE WHEN status IN ('interrupted', 'continuable') THEN status ELSE turn_outcome END AS stop
         FROM turns WHERE tenant = ? AND session_id = ? AND id IN (${placeholders})
           AND (status IN ('interrupted', 'continuable') OR (status = 'done' AND turn_outcome IN ('error', 'aborted')))`,
      )
      .all(tenant, sessionId, ...unique) as { id: string; stop: HistoryTurnStop }[];
    return new Map(rows.map(({ id, stop }) => [id, stop]));
  }

  /** Find old ambiguity answers in the retained history window without exposing their descriptions. */
  legacyContinuationQuestionIds(
    tenant: string,
    sessionId: string,
    ids: readonly string[],
  ): Set<string> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Set();
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT id, continuation_candidates FROM turns WHERE tenant = ? AND session_id = ?
           AND continuation_candidates IS NOT NULL AND id IN (${placeholders})`,
      )
      .all(tenant, sessionId, ...unique) as { id: string; continuation_candidates: string }[];
    return new Set(
      rows
        .filter((row) => isLegacyContinuationQuestion(row.continuation_candidates))
        .map((row) => row.id),
    );
  }

  /** Reservations are fenced and persisted before a model request or tool starts. */
  reserveActivity(id: string, claimToken: string, resource: 'model' | 'tool'): boolean {
    return this.db.transaction(() => {
      const row = this.getStmt.get(id) as Row | undefined;
      if (row === undefined || row.status !== 'running' || row.claim_token !== claimToken)
        return false;
      const counters = toCounters(row.counters);
      const a = counters.activityAllowance;
      if (a === undefined) return true;
      const used = resource === 'model' ? 'modelCallsUsed' : 'toolCallsUsed';
      const ceiling = resource === 'model' ? 'maxModelCalls' : 'maxToolCalls';
      if (a[used] >= a[ceiling]) return false;
      counters.activityAllowance = { ...a, [used]: a[used] + 1 };
      return (
        this.db
          .prepare(
            "UPDATE turns SET counters = ? WHERE id = ? AND status = 'running' AND claim_token = ?",
          )
          .run(JSON.stringify(counters), id, claimToken).changes === 1
      );
    })();
  }

  activityAllowance(id: string): ActivityAllowance | null {
    const row = this.getStmt.get(id) as Row | undefined;
    return row === undefined ? null : (toCounters(row.counters).activityAllowance ?? null);
  }

  // `counters` is an additive JSON checkpoint; historical rows have no marker.
  // As with the activity allowance, execution checkpoints cannot supply or clear it.
  private preserveTurnMetadata(
    id: string,
    counters: TurnCounters,
    ownerQuestion = false,
  ): StoredTurnCounters {
    const {
      activityAllowance: _allowance,
      ownerQuestionFinal: _question,
      ...rest
    } = counters as StoredTurnCounters;
    const row = this.getStmt.get(id) as Row | undefined;
    const stored = row === undefined ? undefined : toCounters(row.counters);
    return {
      ...rest,
      // The room snapshot is ingress truth: execution checkpoints cannot
      // supply or clear it, exactly like the activity allowance.
      ...(stored?.room !== undefined ? { room: stored.room } : {}),
      ...(rest.replyMeasure === undefined && stored?.replyMeasure !== undefined
        ? { replyMeasure: stored.replyMeasure }
        : {}),
      ...(stored?.activityAllowance !== undefined
        ? { activityAllowance: stored.activityAllowance }
        : {}),
      ...(ownerQuestion || stored?.ownerQuestionFinal === true ? { ownerQuestionFinal: true } : {}),
    };
  }

  /**
   * The state at a suspension point: transcript, taint and counters together.
   *
   * Fenced on `claimToken` (P19's second finding) and now returns whether it
   * landed: `false` means this process's claim is gone — someone else's write
   * is on the row now — and the caller must stop rather than keep checkpointing
   * (and eventually finishing) a turn it no longer owns. `agent/loop.ts` is the
   * one caller; every one of its three call sites checks the return.
   */
  checkpoint(
    id: string,
    patch: { messages: unknown; taint: TrustTier; counters: TurnCounters },
    claimToken: string | null,
  ): boolean {
    return this.db.transaction(
      () =>
        this.checkpointStmt.run({
          id,
          messages: serializzaCheckpoint(patch.messages),
          taint: patch.taint,
          counters: JSON.stringify(this.preserveTurnMetadata(id, patch.counters)),
          claimToken,
          now: this.clock().toISOString(),
        }).changes === 1,
    )();
  }

  /**
   * The single write that ends a turn — and it says nothing about delivery.
   *
   * ADR-0035 keeps a killed gateway from losing work by making `markRan` the
   * only writer of `next_fire_at`. This is the same property on this table: one
   * write moves the status, so a second writer added later cannot advance a
   * turn past an outcome nobody recorded.
   *
   * Fenced on `claimToken`, same as `checkpoint`, and for the same reason: a
   * `finish` from the losing side of a steal must not overwrite whatever the
   * new holder has already recorded. Returns whether the write landed.
   *
   * P0-B: when the finished lease started executing (`contextBuilt`), the
   * same transaction also closes its lease audit row and folds it into
   * `lifetime` — derived inside from the row plus the exact counters
   * archived here, never from caller-supplied summaries. Rows that never
   * ran keep whatever lifetime they have: folding zeros would mint a
   * phantom lease.
   */
  finish(
    id: string,
    end: {
      outcome: TurnOutcome;
      messages: unknown;
      harnessMessages?: unknown[];
      taint: TrustTier;
      counters: TurnCounters;
    },
    claimToken: string | null,
  ): boolean {
    const at = this.clock().toISOString();
    let landed = 0;
    const tx = this.db.transaction(() => {
      const before = this.getStmt.get(id) as Row | undefined;
      if (before === undefined) return;
      const started = end.counters.contextBuilt;
      const leaseIndex = Number.isFinite(before.lease_index) ? (before.lease_index as number) : 0;
      const open =
        started === true
          ? (this.leaseArea().openRow.get(id, leaseIndex) as
              | { startedAt: string; allowance: number | null }
              | undefined)
          : undefined;
      const used =
        open?.allowance == null
          ? null
          : Math.max(0, open.allowance - end.counters.transportRetriesLeft);
      const lifetime =
        started === true
          ? JSON.stringify(foldLifetime(toLifetime(before.lifetime), end.counters, used ?? 0))
          : (before.lifetime ?? null);
      const r = this.leaseArea().finish.run({
        id,
        outcome: end.outcome,
        messages: serializzaCheckpoint(end.messages),
        taint: end.taint,
        counters: JSON.stringify(this.preserveTurnMetadata(id, end.counters)),
        lifetime,
        claimToken,
        now: at,
      });
      landed = r.changes;
      if (r.changes !== 1 || started !== true) return;
      this.leaseArea().close.run({
        turnId: id,
        leaseIndex,
        startedAt: open?.startedAt ?? before.created_at,
        now: at,
        outcome: end.outcome,
        harness: redactText(JSON.stringify(end.harnessMessages ?? [])),
        counters: JSON.stringify(this.preserveTurnMetadata(id, end.counters)),
        transportUsed: used,
        delivery: before.delivery,
      });
    });
    tx();
    return landed === 1;
  }

  /** The delivery outcome. Null means there is no separate reply to send. */
  delivered(id: string, delivery: DeliveryState | null): void {
    this.deliveryStmt.run({ id, delivery, now: this.clock().toISOString() });
  }

  /**
   * "I am about to call this handler." Written before the effect can land.
   *
   * **`effect` è obbligatorio, non opzionale** (D15), e per la stessa ragione
   * per cui `tier` lo è diventato su `endToolCall`: un campo che si può
   * omettere scrive un `NULL` silenzioso, e nessuno se ne accorge finché
   * l'owner non chiede «cosa hai fatto oggi» e riceve una riga che non sa
   * dirlo. Un chiamante che non lo passa non compila.
   *
   * Nullable **dentro**, invece, e la differenza conta: una chiamata la cui
   * capability non è dichiarata (un tool MCP che sparisce fra la
   * registrazione e la chiamata) scrive `null` — «non registrato» — e il
   * lettore lo dice a parole. Ciò che il tipo vieta è dimenticare la domanda,
   * non rispondere «non lo so» quando è la verità.
   */
  startToolCall(
    turnId: string,
    call: {
      callId: string;
      tool: string;
      capability: string;
      rerunnable: boolean;
      args: unknown;
      effect: EffectMetadata;
    },
  ): boolean {
    return (
      this.intentStmt.run({
        turnId,
        callId: call.callId,
        tool: call.tool,
        capability: call.capability,
        rerunnable: call.rerunnable ? 1 : 0,
        digest: argsDigest(call.args),
        now: this.clock().toISOString(),
        effectRow: call.effect.row,
        reversible: call.effect.reversible,
        resource: call.effect.resource,
        decision: call.effect.decision,
      }).changes === 1
    );
  }

  effectIntents(turnId: string): ReturnType<typeof readEffectIntents> {
    return readEffectIntents(this.db, turnId);
  }

  /**
   * Il registro degli effetti (D15), letto dall'unica query che lo sa leggere.
   *
   * Delega a `readEffects` invece di preparare uno statement proprio: la CLI
   * (`muffin effects`) e il tool `sys_effects` devono dare la stessa risposta,
   * e due query sono due risposte che divergono il giorno che una cambia —
   * la stessa regola che `sys_inspect` si è data («legge dalle stesse fonti
   * autorevoli») e che `orientamento-report.ts` già segue.
   */
  effects(filter: EffectsFilter): EffectsReport {
    return readEffects(this.db, filter);
  }

  /**
   * Quante volte questo turno ha **gia** fatto questa identica chiamata, con
   * esito buono.
   *
   * Non tiene stato nuovo: legge le righe che il turno scrive comunque, con la
   * stessa `argsDigest` che le ha scritte — quindi il confronto non puo
   * divergere dalla scrittura, e non c'e una seconda nozione di «identica».
   *
   * **Durevole, e per questo sopravvive al resume.** Un contatore in memoria
   * attorno all'invocazione si azzererebbe alla ripresa, e un turno che si
   * sospende in mezzo al proprio giro a vuoto ricomincerebbe a contare da capo
   * — cioe proprio il caso in cui il giro a vuoto e piu lungo.
   *
   * Solo le chiamate **finite bene**: una fallita e ripetuta e un'altra classe
   * di guasto — vedi `identicalFailuresDone` qui sotto, che la copre.
   *
   * Quel taglio di portata risaliva al corpus dogfood del 30/08/2026 (10
   * errori in tutto lo store, zero ripetuti) ed e stato riverificato il
   * 04/09/2026 su uno snapshot dal vivo: nel frattempo il corpus e cresciuto
   * e una coppia e comparsa (`fs_read` sullo stesso path, stesso errore «no
   * such file», sei minuti e tre altre chiamate di distanza). Il buco era
   * reale; non lo si vede piu perche `identicalFailuresDone` adesso lo copre.
   */
  identicalCallsDone(turnId: string, tool: string, args: unknown): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM turn_tool_calls
         WHERE turn_id = ? AND tool = ? AND args_digest = ?
           AND ended_at IS NOT NULL AND is_error = 0`,
      )
      .get(turnId, tool, argsDigest(args)) as { n: number };
    return row.n;
  }

  /**
   * Quante volte questo turno ha **gia** fatto questa identica chiamata, con
   * lo stesso esito **cattivo**.
   *
   * La meta gemella di `identicalCallsDone`, con due differenze deliberate.
   *
   * **Nessun gate su `progress: 'idempotent_read'`.** Quel campo esiste per
   * distinguere, sul successo, una capability per cui rifare la stessa
   * chiamata e informazione ripetuta (`fs_read`) da una per cui e effetto o
   * tempo che passa (`fs_write`, `sys.wait` — vedi `core/policy/types.ts`).
   * Sul fallimento quella distinzione non si applica: un effetto fallito non
   * e mai atterrato, e un'attesa fallita non ha mai fatto passare il tempo
   * che l'avrebbe resa progresso. Un fallimento identico e privo di
   * progresso qualunque sia la capability, quindi qui non serve — e non
   * sarebbe corretto ereditare — l'opt-in che serve al caso riuscito.
   *
   * **Confronta anche il contenuto, non solo tool+argomenti.** Due chiamate
   * con lo stesso `args_digest` possono fallire per muri diversi — un
   * timeout e un permesso negato hanno la stessa chiamata e risposte
   * diverse, e la seconda e informazione nuova, non un giro a vuoto. Senza
   * questo confronto il rilevatore avviserebbe anche li, insegnando al
   * modello a ignorare l'avviso — il guasto che questo repo nomina per
   * primo. Il confronto usa `content` cosi come e gia scritto da
   * `endToolCall` (redatto a monte in `agent/loop.ts`): nessuna seconda
   * nozione di «stesso errore», nessuna colonna nuova.
   *
   * Stesso motivo di durevolezza di `identicalCallsDone`: legge le righe che
   * il turno scrive comunque, quindi sopravvive alla ripresa senza un
   * contatore in memoria che si azzererebbe a meta del giro a vuoto.
   */
  identicalFailuresDone(turnId: string, tool: string, args: unknown, content: string): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM turn_tool_calls
         WHERE turn_id = ? AND tool = ? AND args_digest = ? AND content = ?
           AND ended_at IS NOT NULL AND is_error = 1`,
      )
      .get(turnId, tool, argsDigest(args), content) as { n: number };
    return row.n;
  }

  /**
   * "It came back, and here is what it said." Written with the turn's taint in
   * one transaction, because a tier-3 result raises the taint of the turn and
   * the two facts must not be able to land separately: a crash between them
   * would leave a record that had read the web at a tier that says it had not.
   *
   * `tier` is mandatory in this signature — audit P05 (BLOCKER): it used to be
   * optional, so an omitted argument wrote a silent `NULL` and skipped the
   * taint bump below with no error anywhere. `ToolOutcome.tier` was already
   * required upstream (ADR-0044), but the guarantee lived in the caller, not
   * in this method's type — exactly the gap named by the owner directive
   * "repair at the root": stop at the level where the defect stops being
   * representable, and "the type permits the wrong state" is one of those
   * levels. That rule was dropped from `ORCHESTRATION.md` by the 2026-08-19
   * documentation refactor and has no current home; it is still readable with
   * `git show 451cd916:docs/development/ORCHESTRATION.md`.
   * Every real caller already passes it (`agent/loop.ts`'s success and
   * throw paths both do); a future one that does not now fails `tsc` instead
   * of shipping an underestimated taint.
   */
  endToolCall(
    turnId: string,
    callId: string,
    result: { content: string; isError: boolean; tier: TrustTier },
  ): void {
    const now = this.clock().toISOString();
    const write = this.db.transaction(() => {
      this.outcomeStmt.run({
        turnId,
        callId,
        content: result.content,
        isError: result.isError ? 1 : 0,
        tier: result.tier,
        now,
      });
      this.taintStmt.run({ id: turnId, taint: result.tier, now });
    });
    write();
  }

  /**
   * D11's other half: `muffin undo` put these calls' files back, so the
   * history they are recorded in must stop reading as current.
   *
   * `content` is left exactly as the tool wrote it — the row is not a lie,
   * it is a **stale** truth, the same distinction `episodes.superseded_at`
   * and `facts.expired_at` already make in `core/memory`. Only `undone_at`
   * changes; a reader (`buildContext`, `recordedOutcomes`) decides what that
   * means for presentation, this method only says when it happened.
   *
   * The caller (`cli/undo.ts`) passes exactly the `callId`s the restore
   * actually put back — never "every call this turn made" — so a partial
   * restore marks only its own partial truth.
   */
  markUndone(turnId: string, callIds: readonly string[]): void {
    const now = this.clock().toISOString();
    const run = this.db.transaction(() => {
      for (const callId of new Set(callIds)) this.markUndoneStmt.run({ turnId, callId, now });
    });
    run();
  }

  /**
   * Which of these turns (named by `traceId`, the same identity `taintForIds`
   * resolves) have at least one call `muffin undo` has put back.
   *
   * One query for the whole reinjected window, same shape as `taintForIds`
   * right below — a long session can hand this dozens of `traceId`s, and this
   * is read on every turn `buildContext` assembles, not once at boot.
   */
  undoneTraceIds(traceIds: readonly string[]): Set<string> {
    const unique = [...new Set(traceIds)];
    if (unique.length === 0) return new Set();
    const placeholders = unique.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT DISTINCT turn_id AS turnId FROM turn_tool_calls
         WHERE turn_id IN (${placeholders}) AND undone_at IS NOT NULL`,
      )
      .all(...unique) as { turnId: string }[];
    return new Set(rows.map((r) => r.turnId));
  }

  /**
   * Rows claimed by a process that is gone, marked as what they are.
   *
   * Odysseus does the same thing at start-up and for the same reason
   * (`docs/evidence/runtime-di-processo-nei-peer.md`): a row left `running` by
   * a dead process is `aborted`, not `error` — the task is not to blame for an
   * infrastructure event. The status change is guarded on `status = 'running'`
   * and only rows this call actually changed are returned, so two processes
   * booting at the same moment report each interrupted turn exactly once
   * instead of both announcing it.
   *
   * It marks; it does not resume. The lane (`core/turns/lane.ts`) is what picks
   * an `interrupted` row back up, and the split is deliberate: marking happens
   * at boot in every process that opens the home, resuming happens in the one
   * process that owns the lane. Merging them would resume a turn inside
   * `buildRuntime`, i.e. inside `muffin doctor`.
   */
  reclaim(now: Date = this.clock()): InterruptedTurn[] {
    const nowMs = now.getTime();
    const at = now.toISOString();
    const candidates = this.staleStmt.all() as {
      id: string;
      pid: number | null;
      takenAt: string | null;
      holderId: string | null;
    }[];
    const out: InterruptedTurn[] = [];
    for (const row of candidates) {
      if (heldBy(row, nowMs, TURN_STALE_AFTER_MS, this.alive) !== null) continue;
      if (this.interruptStmt.run({ id: row.id, now: at }).changes === 0) continue;
      const record = this.get(row.id);
      if (record === null) continue;
      out.push({
        id: record.id,
        surface: record.surface,
        tenant: record.tenant,
        sessionId: record.sessionId,
        model: record.providerLease.model,
        startedAt: record.createdAt,
        delivery: record.delivery,
        uncertain: this.uncertainCalls(record.id),
      });
    }
    return out;
  }

  /**
   * Answers "did the thing I was told was sent actually go out".
   *
   * The reader for DAY-1 requirement B8. Before this, a job whose delivery failed was
   * indistinguishable from one that arrived: `markRan` advanced the schedule
   * either way and the only trace was a line on stderr that nobody was
   * necessarily reading. The scheduler now settles every fire onto the turn's
   * row, and this is the query that reads it back.
   *
   * Bounded by a window for the same reason `health` is: rows are never deleted
   * (§I-8), so without one a failure from last month sits next to this
   * morning's for ever.
   */
  undelivered(options: { now?: Date; windowMs?: number } = {}): UndeliveredTurn[] {
    const now = options.now ?? this.clock();
    const windowMs = options.windowMs ?? DOCTOR_WINDOW_MS;
    const since = new Date(now.getTime() - windowMs).toISOString();
    return (
      this.undeliveredStmt.all({ since }) as {
        id: string;
        surface: string;
        tenant: string;
        startedAt: string;
        delivery: string;
      }[]
    ).map((r) => ({ ...r, delivery: r.delivery as DeliveryState }));
  }

  /** Tool calls with an intent row and no outcome row — the "maybe done" set. */
  uncertainCalls(turnId: string): UncertainCall[] {
    const rows = this.openCallsStmt.all(turnId) as {
      callId: string;
      tool: string;
      capability: string;
      rerunnable: number;
      startedAt: string;
    }[];
    return rows.map((r) => ({ ...r, rerunnable: r.rerunnable === 1 }));
  }

  /**
   * What `doctor` asks: is anything writing these rows, and did anything die
   * holding one. Both halves matter — a table that stays empty while turns are
   * happening is this repo's signature defect, not a healthy install.
   *
   * A turn counts as interrupted here if it is *marked* interrupted or if it
   * says `running` and nobody live is holding it — one liveness rule, the same
   * `heldBy` the reclaim uses, so the two can never answer differently. This
   * one only reads: marking is `reclaim`'s job and stays with the process that
   * announces it.
   *
   * `windowMs` bounds the noise, and the bound belongs here rather than in the
   * table: rows are never deleted (§I-8), so without a window a crash from last
   * month would sit in `doctor` for ever, next to one from ten minutes ago that
   * actually wants looking at.
   */
  health(options: { now?: Date; windowMs?: number; continuableSince?: string } = {}): TurnHealth {
    const now = options.now ?? this.clock();
    const since =
      options.windowMs === undefined
        ? ''
        : new Date(now.getTime() - options.windowMs).toISOString();
    const total = (this.countStmt.get() as { n: number }).n;
    const rows = this.interruptedStmt.all({ since }) as {
      id: string;
      surface: string;
      tenant: string;
      sessionId: string;
      model: string;
      startedAt: string;
      delivery: string | null;
      status: string;
      pid: number | null;
      takenAt: string | null;
      holderId: string | null;
    }[];
    const abandoned = rows.filter(
      (r) =>
        r.status === 'interrupted' ||
        heldBy(r, now.getTime(), TURN_STALE_AFTER_MS, this.alive) === null,
    );
    const waiting = this.waitingStmt.get() as { n: number; oldest: string | null };
    const continuable = this.continuableCountStmt.get() as { n: number; oldest: string | null };
    const continuableExpired =
      options.continuableSince === undefined
        ? null
        : (
            this.leaseArea().continuableExpired.get({ since: options.continuableSince }) as {
              n: number;
            }
          ).n;
    const undeliverable = this.undeliverableCountStmt.get() as { n: number };
    return {
      total,
      // Not windowed, unlike `interrupted`: a crash from last month is old news,
      // but a turn still suspended from last month is a turn still owed — the
      // window would hide exactly the worst case.
      waiting: { count: waiting.n, oldestWakeAt: waiting.oldest },
      // Same reasoning: a lease that ended recoverably last month is still
      // continuable work until the owner says otherwise or the resolver TTL
      // excludes it.
      continuable: {
        count: continuable.n,
        oldest: continuable.oldest,
        expired: continuableExpired,
      },
      // Same reasoning, same absence of a window: a reply nobody could send
      // last month is still a reply nobody sent.
      undeliverable: { count: undeliverable.n },
      interrupted: abandoned.map((r) => ({
        id: r.id,
        surface: r.surface,
        tenant: r.tenant,
        sessionId: r.sessionId,
        model: r.model,
        startedAt: r.startedAt,
        delivery: r.delivery as DeliveryState | null,
        uncertain: this.uncertainCalls(r.id),
      })),
    };
  }
}

/**
 * One wording for an interrupted turn, used by every surface that reports one.
 *
 * Shared rather than written twice: `buildRuntime` says it at boot and `doctor`
 * says it on demand, and two places describing the same row in different words
 * is how an owner ends up believing they are two different problems.
 *
 * It says what happened and what is *unknown*, and never guesses which. The
 * last clause is the one that matters — a call that is not declared re-runnable
 * may have sent the message, and no record on this side can settle it.
 */
export function describeInterrupted(turn: InterruptedTurn): string {
  const when = turn.startedAt.slice(0, 16).replace('T', ' ');
  const head = `turno ${turn.id.slice(0, 12)} su ${turn.surface} (${when}): il processo che lo eseguiva non c'è più`;
  if (turn.uncertain.length === 0) {
    return `${head} — nessuna tool call era in corso, quindi non ha lasciato effetti a metà`;
  }
  const names = turn.uncertain.map((c) => c.tool).join(', ');
  const risky = turn.uncertain.filter((c) => !c.rerunnable);
  if (risky.length === 0) {
    return `${head} — ${turn.uncertain.length} tool call senza esito (${names}), tutte dichiarate ri-eseguibili`;
  }
  return (
    `${head} — ${risky.length} tool call può essere partita e non risulta conclusa ` +
    `(${risky.map((c) => c.tool).join(', ')}), e non è dichiarata ri-eseguibile: non è possibile sapere se ha avuto effetto`
  );
}

/**
 * The same two answers for a caller that has a database and no runtime —
 * `doctor` opens its own handle, the way it does for the gateway lock and the
 * consolidation register. `null` means the table is not there at all, which is
 * a different fact from "no turns yet".
 *
 * Read-only by construction: the store is opened with `{ readOnly: true }`,
 * so looking never migrates, backfills, or otherwise writes — on an old
 * database this reports zeros for the new shapes instead of rebuilding the
 * table as a side effect of a diagnosis.
 */
export function readTurnHealth(
  db: Database.Database,
  windowMs: number = DOCTOR_WINDOW_MS,
  continuableSince?: string,
): TurnHealth | null {
  try {
    db.prepare(`SELECT 1 FROM turns LIMIT 1`).get();
  } catch {
    return null;
  }
  return new TurnStore(db, () => new Date(), holderLiveness(db), { readOnly: true }).health({
    windowMs,
    ...(continuableSince === undefined ? {} : { continuableSince }),
  });
}

/**
 * `undelivered()`'s own half of the pair above — same shape, same reason:
 * `doctor` opens a read-only handle and has no runtime to hold a `TurnStore`.
 *
 * D3 (judge, PR #42): this method had zero callers and zero tests until
 * `cli/doctor.ts` read it here — B8's own guarantee ("un job che dice
 * «inviato» è arrivato") was checkable in principle and unchecked in
 * practice, the exact shape `AGENTS.md` names: a mechanism with a schema and
 * no caller.
 */
export function readUndelivered(
  db: Database.Database,
  windowMs: number = DOCTOR_WINDOW_MS,
): UndeliveredTurn[] | null {
  try {
    db.prepare(`SELECT 1 FROM turns LIMIT 1`).get();
  } catch {
    return null;
  }
  return new TurnStore(db, () => new Date(), holderLiveness(db), { readOnly: true }).undelivered({
    windowMs,
  });
}

/**
 * How far back a diagnosis looks for an interrupted turn.
 *
 * A day, because that is the horizon on which "something went wrong and I do
 * not know what" is still a live question for the owner. Older crashes stay in
 * the table — nothing is deleted — they simply stop being today's news.
 */
const DOCTOR_WINDOW_MS = 24 * 60 * 60 * 1000;
