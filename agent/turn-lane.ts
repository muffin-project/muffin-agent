import { stripDecisionMachinery } from '../core/decision-declaration.js';
import { isSoftwareUpdateSummary } from '../core/gateway/software-update.js';
import { EMPTY_BODY_FALLBACK } from '../core/scheduler/routine-judgment.js';
import type { RoutineReceipt } from '../core/scheduler/scheduler.js';
import { isOwnerActivityAutonomous } from '../core/turns/activity-allowance.js';
import type { LaneEvent, LaneRun } from '../core/turns/lane.js';
import {
  isSchedulerAutonomous,
  MAX_AUTONOMOUS_LEASES,
  type TurnRecord,
} from '../core/turns/store.js';
import { settleGroupText } from './group-intervention-settle.js';
import { settleInitiativeFinal } from './initiative-gate.js';
import { harnessMessage } from './loop/message-origin.js';
import { continueTurn, type LoopDeps, type ResumeStream, resumeTurn } from './loop.js';
import type { Message } from './providers/types.js';
import { recoveredText } from './recovered-text.js';

/**
 * The bridge from a row in `turns` to a real turn, and from a finished turn to
 * the surface that is owed the answer.
 *
 * `core/turns/lane.ts` decides *which* row and *when*; this decides what running
 * one means. The split is the same one `agent/scheduler-run.ts` has against
 * `core/scheduler/scheduler.ts`, and for the same reason: the lane must not
 * learn what a chat id is, and the loop must not learn what a lane is.
 *
 * ## The delivery seam, named (ADR-0047 §Reversibilità)
 *
 * `deliver` is where the second half of B2 attaches — *"un turno lungo torna
 * entro ~500 ms e consegna dopo"*. The address is already durable: the Telegram
 * connector has been writing `replyTo` onto the row since the record slice, with
 * a comment saying it was written for the day the lane delivers instead of the
 * connector. This is that day for a turn the lane resumed; the connector's own
 * in-band send is untouched, because `slice/superfici` is rewriting `Deliver`
 * and two slices editing one send is a merge war rather than a suture.
 *
 * The shape is deliberately **not** `Deliver` (`(channel, text)`): a turn's
 * address is an opaque record, not a channel string, and flattening it here
 * would force every surface to encode its shape into a string that something
 * else has to parse back. When `slice/superfici` lands its typed outcome, the
 * change here is the return type of this one function.
 */

/**
 * Where a resumed turn's answer goes. Throwing means the delivery failed, and
 * the failure is recorded on the row — never merged with how the *turn* ended,
 * which is a second question and never the same one.
 */
export type LaneDeliver = (
  turn: TurnRecord,
  text: string,
  recovered?: true,
) => Promise<void | 'possibly_sent' | 'deferred' | 'silent' | 'failure_recorded' | RoutineReceipt>;

/**
 * Opens a live sink for a row the lane is about to resume, addressed at its
 * own durable `replyTo` — the wiring
 * `docs/evidence/forma-delle-superfici-2026-09-03.md` §4.3 found missing.
 *
 * Returns `undefined` for a surface with nothing to attach (no connector for
 * `record.surface` came up in this process — a `NO_SURFACE` process, or a
 * turn addressed to a surface this boot never connected). `stop`, when given,
 * is awaited once execution ends, win or lose, exactly the way `runFresh` on
 * each surface already calls `presence.stop()`/`transcript.stop()` in its own
 * `finally` — a resumed turn owes its sink the same close.
 */
export type AttachStream = (
  record: TurnRecord,
) => (ResumeStream & { stop?: () => Promise<void> }) | undefined;

/**
 * A surface with nowhere to send. Used by a runtime that has no connector
 * attached: the turn still runs, still records, and the answer is reported as
 * undeliverable rather than silently dropped.
 */
export const NO_SURFACE: LaneDeliver = async (turn) => {
  throw new Error(`nessuna superficie cablata per ${turn.surface}`);
};

/**
 * The per-job spend counter behind an autonomous continuation grant.
 *
 * Read-only by construction: the lane never records spend, it only asks
 * whether the next lease may start. `BudgetEngine` implements both halves;
 * a fake with the same two methods is a valid counter in tests, the same
 * way `JobExec` is for the executor in `agent/scheduler-run.ts`.
 */
export type AutonomousBudget = {
  /** The job's own ceiling, or `null` when the owner set none (or the job is gone). */
  jobCap: (jobId: string) => number | null;
  /** What the job has spent this month — the counter `jobCap` gates. */
  jobMonthUsd: (jobId: string) => number;
  /**
   * The job's delivery policy (#598 silent-resume), or `null`/`undefined`
   * when the job is gone.
   *
   * Optional: absent means the lane falls back to the job row on the same
   * database (`TurnStore.jobDelivery`), which is what production and the
   * assembled proof share — so no rewiring is needed to stay silent. An
   * explicit reader, when given, wins (tests inject here rather than building
   * a jobs table). Either way, anything but an explicit `'silent'` delivers,
   * exactly as today.
   */
  jobDelivery?: ((jobId: string) => 'deliver' | 'silent' | null | undefined) | undefined;
};

/**
 * Whether a finished resumed turn must stay silent (#598 S4 across resume).
 *
 * True only for the one case the scheduler's own silent branch silences: a
 * job turn whose delivery policy is `silent` and whose lease ended
 * `answered`. Every other outcome — `ask` (needs-owner), `error`, `budget`,
 * `cap`, `aborted` — speaks with or without a policy, and every non-job turn
 * or unreadable policy delivers exactly as today. The policy read itself never
 * throws: an explicit `jobDelivery` reader that throws, and a missing jobs
 * row/table, both fall back to `deliver`.
 */
function isSilentResume(
  deps: LoopDeps,
  auto: AutonomousBudget | undefined,
  record: TurnRecord,
  stopped: string,
): boolean {
  if (stopped !== 'answered') return false;
  const jobId = record.jobId;
  if (jobId === null) return false;
  try {
    const explicit = auto?.jobDelivery?.(jobId);
    if (explicit === 'silent') return true;
    if (explicit === 'deliver') return false;
  } catch {
    return false;
  }
  try {
    return deps.turns.jobDelivery(jobId) === 'silent';
  } catch {
    return false;
  }
}

/**
 * Routine judgment on the lane path (#1311): a policy routine that
 * finishes here — resumed, continued, or recovered done-pending — settles
 * its deviation ledger against the gate persisted before the model ran,
 * exactly as the scheduler path does. Non-final endings (ask, aborted)
 * only get the unconditional ROUTINE_DECISION strip — no ledger row, no
 * delivered mark, until the true final outcome; suspended/continuable
 * never reach delivery at all. Without a persisted gate the store
 * settles candidate-null (no retroactive skip, fallback + ledger), and
 * even with no ledger wired a policy routine never goes silent here.
 * Non-job turns are untouched.
 */
async function settleLaneText(
  deps: LoopDeps,
  record: TurnRecord,
  text: string,
  stopped: string,
  deliverable = true,
): Promise<string> {
  // #1315: an addressed group turn settles through the intervention
  // judge here too — enqueued/resumed group turns reach delivery only
  // through this lane, and the verdict/DM journal must not depend on
  // which path happened to finish the turn.
  if (record.jobId === null) return settleGroupText(deps, record, text, stopped);
  // #1329: an initiative preparation settles through the one
  // revalidation gate on this path too — a resume is a new moment.
  // Ask/error/budget/cap finals are recorded silence; aborted/
  // suspended/continuable are still open and show nothing. Only a
  // revalidated share verdict delivers text, winner-only.
  if (deps.initiative !== undefined) {
    const channel = deps.jobs?.get(record.jobId)?.channel ?? record.surface;
    if (stopped === 'aborted' || stopped === 'suspended' || stopped === 'continuable') {
      const row = deps.initiative.getByJobId(record.jobId);
      if (row !== null && row.role === 'prepare') return '';
    } else {
      const initiativeText = settleInitiativeFinal(
        deps,
        record.jobId,
        channel,
        text,
        stopped === 'answered'
          ? 'answered'
          : stopped === 'budget'
            ? 'budget'
            : stopped === 'ask'
              ? 'ask'
              : 'error',
      );
      if (initiativeText !== null) return initiativeText;
    }
  }
  // A job is never judged by the group intervention judge and never
  // declares — but both machineries strip, wherever the job lands.
  if (
    stopped === 'ask' ||
    stopped === 'aborted' ||
    stopped === 'suspended' ||
    stopped === 'continuable'
  ) {
    return stripDecisionMachinery(text);
  }
  const settled = deps.routineJudgment?.settleByTurn({
    jobId: record.jobId,
    turnId: record.id,
    text,
    final: stopped === 'answered' ? 'answered' : stopped === 'budget' ? 'budget' : 'non_answer',
    deliverable,
    // The turn's own room snapshot can only narrow the gate, never widen it.
    ...(record.counters.room === undefined
      ? {}
      : { ownerPrivate: record.counters.room.audience.kind === 'owner-private' }),
  });
  if (settled !== undefined && settled !== null) return stripDecisionMachinery(settled);
  const body = stripDecisionMachinery(text);
  if (body !== '') return body;
  // Empty after stripping and nothing settled it: a policy routine
  // speaks the fallback instead of vanishing; a never/script job
  // keeps its legacy silence.
  try {
    const job = deps.jobs?.get(record.jobId);
    if (job?.kind === 'goal' && job.deviationPolicy !== 'never') return EMPTY_BODY_FALLBACK;
  } catch {
    /* unreadable job row: legacy silence stands */
  }
  return body;
}

/** True when the diary recorded this job's final as initiative silence. */
function isInitiativeSilence(deps: LoopDeps, record: TurnRecord): boolean {
  if (record.jobId === null || deps.initiative === undefined) return false;
  const row = deps.initiative.getByJobId(record.jobId);
  return row !== null && row.role === 'prepare' && row.verdict === 'silence';
}

/** Whether this ending closes the occurrence (ledger + delivered apply). */
function isFinalStop(stopped: string): boolean {
  return stopped === 'answered' || stopped === 'error' || stopped === 'cap' || stopped === 'budget';
}

export function makeLaneRunner(
  deps: LoopDeps,
  deliver: LaneDeliver = NO_SURFACE,
  /**
   * Told when a finished turn had an answer and no address. Handed in rather
   * than logged here, because the lane owns the event stream and this file owns
   * the loop — and a `console.error` in a library is a report nobody can route.
   */
  onUndeliverable: (event: Extract<LaneEvent, { kind: 'undeliverable' }>) => void = () => {},
  /**
   * Absent means what it always meant: a resumed turn produces no live
   * updates, only its final answer at `deliver`. Given, it is asked for a
   * sink *before* `resumeTurn` runs — on the row as it stands right now, not
   * after — because the row is exactly what a connector needs to know which
   * chat, which message, which surface to open a fresh stream against.
   */
  attachStream?: AttachStream,
  /**
   * The spend counter behind autonomous continuation grants (#598 S2), and
   * `undefined` when nobody wired one.
   *
   * Absent means the lane cannot verify a scheduler turn's per-job ceiling,
   * so it does not grant autonomous leases at all — fail closed, in the same
   * direction as `agent/scheduler-run.ts` refusing to start a capped job it
   * cannot meter. Production (`cli/gateway.ts`) wires the real ledger; a
   * lane that only ever resumes owner/interrupted work never notices.
   */
  auto?: AutonomousBudget,
): LaneRun {
  return async (turnId) => {
    const before = deps.turns.get(turnId);
    if (before?.status === 'done') {
      const ownerFinal =
        before.jobId === null && before.ownerQuestionFinal === true && before.replyTo !== null;
      const updateFinal = before.replyTo !== null && isSoftwareUpdateSummary(before);
      if (before.jobId === null && !ownerFinal && !updateFinal)
        return { refused: 'turn already finished' };
      if (before.delivery !== 'pending') return { refused: 'delivery already reconciled' };
      const stopped = before.outcome ?? 'error';
      try {
        let text: string;
        try {
          text = recoveredText(deps.sessions, before, { preserveEmptyAnswer: true });
        } catch (error) {
          if (!ownerFinal) throw error;
          // The connector may already have a frozen plan even if the session
          // transcript is unreadable. Give it the chance to reconcile it.
          text = 'Il turno è concluso, ma non ho potuto recuperare il testo della risposta.';
        }
        text = await settleLaneText(
          deps,
          before,
          text,
          stopped,
          !isSilentResume(deps, auto, before, stopped),
        );
        // A marked final always reaches the connector's journal, even when
        // there is no recovered text. Only the connector knows if a plan exists.
        if (!ownerFinal && text.trim() === '') mark(deps, turnId, null);
        else await sendAndRecord(deps, before, text, true, isFinalStop(stopped));
      } catch (error) {
        mark(deps, turnId, `failed:${error instanceof Error ? error.message : String(error)}`);
      }
      return { stopped };
    }
    const stream = before === null ? undefined : attachStream?.(before);
    let outcome: Awaited<ReturnType<typeof resumeTurn>>;
    try {
      if (
        before !== null &&
        before.status === 'continuable' &&
        (isSchedulerAutonomous(before) || isOwnerActivityAutonomous(before))
      ) {
        return await runAutonomous(
          deps,
          before,
          (record, text, stopped) =>
            sendAndRecord(deps, record, text, undefined, isFinalStop(stopped)),
          onUndeliverable,
          auto,
          stream,
        );
      }
      outcome = await resumeTurn(deps, turnId, stream);
    } finally {
      // Closed here and not inside `resumeTurn`: the sink is this file's own
      // dependency, and a stream left open past its turn is a message that
      // never gets its last, disciplined edit — the same promise `runFresh`
      // keeps on each surface with its own `finally`.
      try {
        await stream?.stop?.();
      } catch {
        /* the turn's own outcome already stands; a sink failing to close does not change it */
      }
    }
    if ('why' in outcome) {
      /**
       * A refused resume still owes the owner a sentence.
       *
       * `resumeTurn` has already closed the row and written the reason into its
       * transcript, so the turn has not vanished — but a Telegram message that
       * got no answer looks identical to one that is still being worked on. If
       * there is an address, the reason goes there.
       */
      const record = deps.turns.get(turnId);
      // `claimed` is not a refusal this process owns: another process
      // holds the turn and its final settles the diary and the
      // delivery. The loser delivers nothing — the claimed detail
      // would land as a duplicate diagnostic next to the winner's
      // real final — and marks nothing: `mark(turnId, null)` closes
      // a still-pending delivery as "no separate reply", reconciling
      // the winner's share away undelivered. Same rule the
      // autonomous grant race already keeps in `runAutonomous`.
      if (outcome.why === 'claimed') return { refused: outcome.detail };
      // #1329: a refused resume of an initiative preparation is
      // recorded silence and never delivers the refusal detail —
      // unsolicited diagnostics are exactly what the gate exists to
      // prevent, with or without a reply address.
      if (
        record !== null &&
        record.jobId !== null &&
        deps.initiative?.getByJobId(record.jobId)?.role === 'prepare'
      ) {
        const channel = deps.jobs?.get(record.jobId)?.channel ?? record.surface;
        settleInitiativeFinal(deps, record.jobId, channel, '', 'error');
        if (record.replyTo != null) mark(deps, turnId, null);
        return { refused: outcome.detail };
      }
      if (record?.replyTo != null) {
        const detail =
          record.status === 'done'
            ? await settleLaneText(deps, record, outcome.detail, record.outcome ?? 'error')
            : record.jobId !== null
              ? stripDecisionMachinery(outcome.detail)
              : outcome.detail;
        if (detail === '' && isInitiativeSilence(deps, record)) {
          mark(deps, turnId, null);
        } else {
          await sendAndRecord(
            deps,
            record,
            detail,
            undefined,
            record.status === 'done' && isFinalStop(record.outcome ?? 'error'),
          );
        }
      }
      return { refused: outcome.detail };
    }

    // A suspended turn has not produced anything to deliver, and saying so with
    // an empty message would be worse than saying nothing: the owner would read
    // it as an answer. It comes back on its own.
    if (outcome.stopped === 'suspended') return { stopped: outcome.stopped };

    const record = deps.turns.get(turnId);
    const finalText =
      record === null
        ? outcome.text
        : await settleLaneText(
            deps,
            record,
            outcome.text,
            outcome.stopped,
            !isSilentResume(deps, auto, record, outcome.stopped),
          );
    // A silent-policy job turn that answered stays silent here too, leaving
    // `delivery` pending so the next scheduler tick flows into the existing S4
    // silent branch (settle with receipt, no conversational message). Only
    // `answered` silences — needs-owner/error/budget still speak — and the
    // default (no job, `deliver` policy, unreadable row) sends as today.
    if (
      record !== null &&
      finalText !== '' &&
      isSilentResume(deps, auto, record, outcome.stopped)
    ) {
      return { stopped: outcome.stopped };
    }
    if (record?.replyTo != null && finalText !== '') {
      await sendAndRecord(deps, record, finalText, undefined, isFinalStop(outcome.stopped));
      return { stopped: outcome.stopped };
    }
    // #1315 silence verdict: nothing goes to the room, and that is a
    // completed delivery decision, not a pending one — close the row
    // (null = no separate reply to send) and record group_delivered=0.
    if (record !== null && finalText === '' && isInitiativeSilence(deps, record)) {
      // Recorded initiative silence is a completed delivery decision:
      // close the row instead of leaving it pending for a recovery
      // path to resurrect the non-share text.
      mark(deps, turnId, null);
      return { stopped: outcome.stopped };
    }
    if (
      record !== null &&
      finalText === '' &&
      outcome.stopped === 'answered' &&
      deps.groupIntervention?.get(record.id)?.verdict === 'silence'
    ) {
      try {
        deps.groupIntervention.markGroupDelivered(record.id, false);
      } catch {
        /* bookkeeping may not undo a chosen silence */
      }
      mark(deps, turnId, null);
      return { stopped: outcome.stopped };
    }
    /**
     * An answer with nowhere to go is **reported**, not dropped.
     *
     * A row with no address normally means the caller of `runTurn` was holding
     * the text itself — in band, no second step that can fail. But a turn the
     * *lane* finished has no such caller by construction, so here the same
     * absence means the opposite: somebody enqueued or suspended work without
     * saying where the answer goes, and the honest move is to say so rather
     * than to return quietly as if there had been nothing to deliver.
     *
     * D2 (judge round 2): the event alone reached only this process's stderr —
     * `cli/gateway.ts` was the one place that read it, and nothing else did.
     * The row is what survives the process: writing `undeliverable` on it is
     * what lets a restart, `doctor`, or the next boot's health check see that
     * this turn's answer never had anywhere to go, the same way `delivered`
     * already records `sent` and `failed:…`. Wrapped for the same measured
     * reason `sendAndRecord`'s own write is: a bookkeeping write must not turn
     * a turn that already produced its answer into an unhandled rejection.
     */
    if (record !== null && finalText !== '') {
      onUndeliverable({
        kind: 'undeliverable',
        turnId,
        surface: record.surface,
        text: finalText,
      });
      try {
        deps.turns.delivered(turnId, 'undeliverable');
        if (isFinalStop(outcome.stopped)) {
          deps.routineJudgment?.markDeliveredForTurn(turnId, false);
        }
      } catch {
        /* the answer was already produced; a bookkeeping write may not undo that */
      }
    }
    return { stopped: outcome.stopped };
  };

  /**
   * Send, then write how it went — and let neither of the two failures become
   * the other.
   *
   * A send that throws leaves `failed:…` on the row and rethrows nothing: the
   * turn is over and re-running it would repeat its tool calls, which is the
   * duplication the whole record exists to prevent. `Scheduler.run` learned the
   * same thing for jobs — *"a delivery failure does not re-run the job"*.
   *
   * The bookkeeping write is wrapped for the measured reason `recordDelivery` in
   * the Telegram connector is: a write against a database closed under a long
   * turn threw from a floating promise and took the gateway down with it.
   */
  async function sendAndRecord(
    d: LoopDeps,
    record: TurnRecord,
    text: string,
    recovered?: true,
    routineFinal = false,
  ): Promise<void> {
    // The routine ledger's `delivered` is written here, after the real
    // attempt resolves — never at settle time. Only a final outcome
    // marks it: an ask/aborted text going out closes nothing.
    const markRoutine = (delivered: boolean): void => {
      if (!routineFinal || record.jobId === null) return;
      try {
        d.routineJudgment?.markDeliveredForTurn(record.id, delivered);
      } catch {
        /* bookkeeping may not undo a delivery that already happened */
      }
    };
    // #1315: the group ledger's delivery fact, same discipline — only
    // after the real attempt resolves; a no-op for non-group turns.
    const markGroup = (delivered: boolean): void => {
      try {
        d.groupIntervention?.markGroupDelivered(record.id, delivered);
      } catch {
        /* bookkeeping may not undo a delivery that already happened */
      }
    };
    try {
      const outcome = await deliver(record, text, recovered);
      if (typeof outcome === 'object') {
        const receipt = outcome.commitReceipt();
        if (receipt !== undefined) {
          if (receipt.delivered) markRoutine(true);
          else if (receipt.status !== 'possibly_sent' && receipt.status !== 'deferred') {
            markRoutine(false);
          }
        }
        return;
      }
      if (outcome === 'deferred') return; // unresolved: delivered stays null
      if (outcome === 'silent' || outcome === 'failure_recorded') {
        markRoutine(false);
        markGroup(false);
        return;
      }
      mark(d, record.id, outcome === 'possibly_sent' ? 'possibly_sent' : 'sent');
      if (outcome !== 'possibly_sent') {
        markRoutine(true);
        markGroup(true);
      }
    } catch (error) {
      mark(d, record.id, `failed:${error instanceof Error ? error.message : String(error)}`);
      markRoutine(false);
      markGroup(false);
    }
  }

  function mark(
    d: LoopDeps,
    turnId: string,
    state: 'sent' | 'possibly_sent' | `failed:${string}` | null,
  ): void {
    try {
      d.turns.delivered(turnId, state);
    } catch {
      /* a bookkeeping write may not undo a delivery that already happened */
    }
  }
}

/**
 * The grant message behind an autonomous lease (#598 S2).
 *
 * Harness-marked (`message-origin.ts`), never owner words: at the next
 * continuation `splitWorkEvidence` keeps it out of the new lease as control
 * (archived in `turn_leases`), and it is never replayed to the model as work
 * evidence. Names the lease so the transcript stays attributable.
 */
function autonomousGrantMessage(record: TurnRecord): Message {
  return harnessMessage('user', [
    {
      type: 'text',
      text:
        `Continuazione autonoma del turno ${record.id.slice(0, 12)} (lease ${record.leaseIndex + 1}, ` +
        `senza nuovo messaggio owner): la lease precedente è finita su una boundary recuperabile ` +
        `(${record.continuableReason?.class ?? 'motivo ignoto'}). ` +
        `Continua lo stesso lavoro dallo stato durevole, senza ripetere gli effetti già registrati.`,
    },
  ]);
}

/**
 * Continue scheduler work or an owner activity with remaining granted capacity
 * without a new owner message — the lane side of autonomous due-inclusion in
 * `core/turns/store.ts`.
 *
 * Same identity, same WAL, same loop: `continueTurn` mints the next lease
 * (fresh lease-local budgets via `buildFreshCounters`, harness control
 * archived off the transcript) and `drive` replays recorded tool outcomes
 * instead of re-calling them (`reconcile` + the `ON CONFLICT DO NOTHING`
 * intent row in `agent/loop/tool-call.ts`). No new primitive, no second
 * loop: an owner saying "riprendi" takes the identical path with their own
 * words as the grant message.
 *
 * Gates are fail-closed and precede the grant:
 *
 * 1. Owner activities use their durable remaining capacity/renewals. Scheduler
 *    work uses `MAX_AUTONOMOUS_LEASES` — a recurrence that always lands continuable
 *    must not spend for ever; past the count the row stays continuable for
 *    an explicit owner grant.
 * 2. The tenant/monthly budget (`budgetExhausted`) — granting a lease that
 *    could not call the model would burn a lease to immediately finish
 *    `budget`.
 * 3. The job's own ceiling — `jobCap`/`jobMonthUsd` re-checked per lease, the
 *    same "do not start" shape `agent/scheduler-run.ts` enforces at fire
 *    time. Unverifiable (no reader wired) means no grant.
 *
 * Owner capacity remains cumulative across leases. Legacy/scheduler profiles
 * retain their per-lease tool and execution ceilings. Individual call/stall
 * controls and the monthly seal live in the shared `drive` path.
 *
 * What it deliberately does not do:
 *
 * - consume approvals — an `ask` ending is delivered as the canonical
 *   question and stays open; #740 owns its resolution, and no threshold is
 *   encoded here;
 * - deliver while the work is still lane-owned — a lease that ends
 *   `suspended` or `continuable` again returns its stop without a message,
 *   the same silence the resumed path keeps for `suspended`. Delivering the
 *   "scrivi riprendi" diagnostic would page the owner for work that resumes
 *   on its own;
 * - grant activity authority to legacy owners, members, consolidation or ratchet
 *   rows — the caller requires scheduler eligibility or an already granted
 *   owner activity, and the store independently validates owner renewals.
 */
async function runAutonomous(
  deps: LoopDeps,
  record: TurnRecord,
  send: (record: TurnRecord, text: string, stopped: string) => Promise<void>,
  onUndeliverable: (event: Extract<LaneEvent, { kind: 'undeliverable' }>) => void,
  auto: AutonomousBudget | undefined,
  stream: (ResumeStream & { stop?: () => Promise<void> }) | undefined,
): Promise<Awaited<ReturnType<LaneRun>>> {
  const ownerActivity = isOwnerActivityAutonomous(record);
  if (!ownerActivity && record.leaseIndex >= MAX_AUTONOMOUS_LEASES) {
    return {
      refused:
        `il turno ${record.id.slice(0, 12)} ha già usato ${record.leaseIndex} lease e resta continuabile: ` +
        `non lo continuo da solo oltre il tetto. Riprendilo con un messaggio esplicito.`,
    };
  }
  if (deps.budgetExhausted(record.tenant)) {
    return {
      refused:
        `budget esaurito per ${record.tenant}: non apro una lease autonoma sul turno ${record.id.slice(0, 12)}. ` +
        `Resta continuabile finché il budget non lo permette.`,
    };
  }
  if (record.jobId !== null) {
    if (auto === undefined) {
      return {
        refused:
          `il turno ${record.id.slice(0, 12)} è il giro di un job ma il tetto per-job non è verificabile ` +
          `in questo processo: non lo continuo da solo. Resta continuabile.`,
      };
    }
    const cap = auto.jobCap(record.jobId);
    if (cap !== null && auto.jobMonthUsd(record.jobId) >= cap) {
      return {
        refused:
          `job "${record.jobId.slice(0, 8)}" fermato a lease autonoma: ha già speso ` +
          `$${auto.jobMonthUsd(record.jobId).toFixed(2)} questo mese, sul tetto per-job di $${cap}. ` +
          `Il lavoro resta continuabile nel turno ${record.id.slice(0, 12)}.`,
      };
    }
  }
  const channel = record.replyTo?.channel;
  const replyChannel = typeof channel === 'string' ? channel : undefined;
  const outcome = await continueTurn(deps, record.id, {
    message: autonomousGrantMessage(record),
    ...(ownerActivity ? { automatic: true } : {}),
    ...(stream?.signal ? { signal: stream.signal } : {}),
    ...(stream?.steer ? { steer: stream.steer } : {}),
    ...(stream?.onDelta ? { onDelta: stream.onDelta } : {}),
    ...(stream?.onProgress ? { onProgress: stream.onProgress } : {}),
    ...(replyChannel === undefined ? {} : { replyChannel }),
  });
  if ('why' in outcome) {
    // The grant raced (claimed elsewhere) or the row changed under the lane:
    // the row's own truth stands, nothing is delivered, the next beat retries.
    return { refused: outcome.detail };
  }
  // Still lane-owned: silence, like `suspended` on the resumed path — the
  // turn comes back on its own, and a message now would read as an answer.
  if (outcome.stopped === 'suspended' || outcome.stopped === 'continuable') {
    return { stopped: outcome.stopped };
  }
  const current = deps.turns.get(record.id);
  const finalText =
    current === null
      ? outcome.text
      : await settleLaneText(
          deps,
          current,
          outcome.text,
          outcome.stopped,
          !isSilentResume(deps, auto, current, outcome.stopped),
        );
  // A silent-policy turn stays silent across resume: no conversational
  // message here, `delivery` left pending, and the flow continues into the
  // existing S4 silent branch on the next tick (which settles the fire with
  // the silent receipt). Only `answered` silences — `ask` (needs-owner),
  // `error`, `budget` and every other outcome still speak with or without a
  // policy — and the default (`deliver`, no job, unreadable row) sends
  // byte-for-byte as today.
  if (
    current !== null &&
    finalText !== '' &&
    isSilentResume(deps, auto, current, outcome.stopped)
  ) {
    return { stopped: outcome.stopped };
  }
  if (current !== null && finalText === '' && isInitiativeSilence(deps, current)) {
    try {
      deps.turns.delivered(record.id, null);
    } catch {
      /* bookkeeping may not undo a chosen silence */
    }
    return { stopped: outcome.stopped };
  }
  if (current?.replyTo != null && finalText !== '') {
    await send(current, finalText, outcome.stopped);
    return { stopped: outcome.stopped };
  }
  if (current !== null && finalText !== '') {
    onUndeliverable({
      kind: 'undeliverable',
      turnId: record.id,
      surface: current.surface,
      text: finalText,
    });
    try {
      deps.turns.delivered(record.id, 'undeliverable');
      if (isFinalStop(outcome.stopped)) {
        deps.routineJudgment?.markDeliveredForTurn(record.id, false);
      }
    } catch {
      /* the answer was already produced; a bookkeeping write may not undo that */
    }
  }
  return { stopped: outcome.stopped };
}
