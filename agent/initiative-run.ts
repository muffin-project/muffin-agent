import { civilDay } from '../core/calendar/civil-day.js';
import { type Anchor, WAKE_CATCHUP_MS } from '../core/scheduler/anchors.js';
import { commitmentAnchor, resolveLineage } from '../core/scheduler/commitments.js';
import {
  type InitiativeKind,
  type InitiativeSignal,
  InitiativeStore,
  initiativeContract,
  initiativeRails,
  WAKE_BRIEF_ACK,
} from '../core/scheduler/initiative.js';
import type { Job } from '../core/scheduler/jobs.js';
import type { Deliver } from '../core/scheduler/scheduler.js';
import { resolveRoutineRoom } from '../core/surface/room.js';
import { deviationCandidate } from './initiative-gate.js';
import type { Runtime } from './runtime.js';
import { composeBriefBlock } from './scheduler-run.js';

/**
 * Wiring for anchor initiative (#1329), called from the anchor lane's
 * consumer hook beside sleep→consolidation, and re-called by the
 * anchor tick for retryable defer rows. Sensors are deterministic
 * reads (armed routines, dated commitments, the state candidate); the
 * only model call is the turn the scheduler already runs — the pulled
 * morning brief, or one preparation one-shot. No polling: this runs
 * once per emitted anchor, plus deterministic re-evaluation of a
 * deferred anchor on the tick that already exists. Claim-first in
 * the diary; claim+job and claim+pull are single transactions.
 */

function ownerPrivate(runtime: Runtime, channel: string): boolean {
  return (
    resolveRoutineRoom({
      channel,
      tenant: 'host',
      sessionKey: '',
      owner: runtime.deps.workMessageOwner?.() ?? null,
    }).audience.kind === 'owner-private'
  );
}

/** The owner-armed morning brief whose occurrence belongs to today. */
function armedBrief(runtime: Runtime, now: Date): Extract<Job, { kind: 'goal' }> | null {
  const candidates = runtime.jobs
    .list()
    .filter(
      (job): job is Extract<Job, { kind: 'goal' }> =>
        job.kind === 'goal' &&
        job.routineFamily === 'morning_brief' &&
        job.origin.tenant === 'host' &&
        job.origin.principal === 'owner' &&
        job.tier <= 1 &&
        ownerPrivate(runtime, job.channel),
    )
    .filter((job) => {
      const day = civilDay(now.getTime(), job.timezone);
      const fire = job.nextFireAt.getTime();
      return fire >= day.start.toMillis() && fire < day.end.toMillis();
    })
    .sort((a, b) => a.nextFireAt.getTime() - b.nextFireAt.getTime());
  return candidates[0] ?? null;
}

type WindowSignal = InitiativeSignal & { text: string };

/**
 * Concrete commitments in the anchor's window: due later today at
 * wake, due tomorrow in the evening. Overdue rows belong to the
 * commitments lane, which already speaks for them — never twice.
 * Every candidate is returned; eligibility filtering (tier, lineage,
 * dedup) is the caller's, so a tainted head cannot block a clean
 * signal behind it.
 */
function windowSignals(runtime: Runtime, kind: InitiativeKind, now: Date): WindowSignal[] {
  const tz = runtime.quietHours.timezone;
  const today = civilDay(now.getTime(), tz);
  const windowStart = kind === 'wake' ? now : today.end.toJSDate();
  const windowEnd =
    kind === 'wake' ? today.end.toJSDate() : civilDay(today.end.toMillis(), tz).end.toJSDate();
  return runtime.deps.todos
    .dueCommitments('host', windowEnd)
    .filter(
      (c) => c.dueAt.getTime() > windowStart.getTime() && c.dueAt.getTime() <= windowEnd.getTime(),
    )
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
    .map((c) => ({
      id: commitmentAnchor(c),
      tier: c.tier,
      dueAt: c.dueAt,
      text: c.text,
      lineage: resolveLineage(
        runtime.deps.turns,
        runtime.deps.memory?.store,
        'host',
        c.armedTurnId ?? null,
        c.text,
      ),
    }));
}

export function runInitiative(
  runtime: Runtime,
  anchor: Anchor,
  deliver: Deliver | undefined,
): void {
  if (anchor.kind !== 'wake' && anchor.kind !== 'evening') return;
  const kind: InitiativeKind = anchor.kind;
  const now = new Date(anchor.emittedAt);
  const anchorAt = new Date(anchor.scheduledFor);
  const store = runtime.deps.initiative ?? new InitiativeStore(runtime.db);
  try {
    // The wake window is the anchor window: a defer retry (or a late
    // emission) past it is stale recorded silence — no brief pull, no
    // ack, no preparation speaking for a morning that is over. The
    // anchor lane already marks such anchors missed; the retry path
    // re-enters here, so the guard lives here too.
    if (
      kind === 'wake' &&
      Number.isFinite(anchorAt.getTime()) &&
      now.getTime() - anchorAt.getTime() > WAKE_CATCHUP_MS
    ) {
      store.claim({
        kind,
        localDate: anchor.localDate,
        verdict: 'silence',
        reason: 'stale',
        signalIds: [],
        source: anchor.source,
        anchorAt,
      });
      return;
    }
    // Atomicity precondition: claim, job and pull commit together
    // only on one connection. A store wired elsewhere fails closed
    // as recorded silence rather than arming an orphan job.
    if (!store.usesDb(runtime.db)) {
      store.claim({
        kind,
        localDate: anchor.localDate,
        verdict: 'silence',
        reason: 'thrown',
        signalIds: [],
        source: anchor.source,
        anchorAt,
      });
      return;
    }

    const brief = kind === 'wake' ? armedBrief(runtime, now) : null;
    const channel = brief?.channel ?? runtime.defaultChannel();
    const priv = ownerPrivate(runtime, channel);
    const base = {
      kind,
      source: anchor.source,
      anchorAt,
      now,
      quietHours: runtime.quietHours,
      budgetExhausted: runtime.budget.exhausted(),
      ownerPrivate: priv,
      channel,
    };

    // Filter signals through the one gate: tier/lineage denies and
    // already-shared anchors are skipped per signal; a budget/quiet
    // defer is global and stops the evaluation as a retryable defer.
    let signal: WindowSignal | null = null;
    let sawTainted = false;
    if (brief === null) {
      for (const candidateSignal of windowSignals(runtime, kind, now)) {
        if (store.hasSharedSignal(candidateSignal.id)) continue;
        const rails = initiativeRails({
          ...base,
          trigger: {
            tier: candidateSignal.tier,
            kind: 'commitment_due',
            anchor: candidateSignal.id,
            lineage: candidateSignal.lineage,
          },
        });
        if (rails === null) {
          signal = candidateSignal;
          break;
        }
        if (rails.verdict === 'defer') {
          store.claim({
            kind,
            localDate: anchor.localDate,
            verdict: 'defer',
            reason: rails.reason,
            signalIds: [candidateSignal.id],
            source: anchor.source,
            anchorAt,
            retryAt: rails.retryAt,
          });
          return;
        }
        sawTainted = true;
      }
    }

    const rawCandidate = deviationCandidate(runtime.deps, 'adapt_or_skip', now);
    // Dedup/cooldown on candidate evidence too: signal ids that
    // already produced a share do not re-arm the next anchor.
    const candidate =
      rawCandidate === null
        ? null
        : {
            ...rawCandidate,
            signalIds: rawCandidate.signalIds.filter((id) => !store.hasSharedSignal(id)),
          };
    const liveCandidate = candidate !== null && candidate.signalIds.length > 0 ? candidate : null;
    const signalIds = [
      ...(signal === null ? [] : [signal.id]),
      ...(liveCandidate?.signalIds ?? []),
    ];

    if (brief !== null) {
      // Cooldown binds the brief too: the other anchor already spoke
      // today, so no pull-forward and no ack — the armed occurrence
      // keeps its own slot, and the silence is recorded.
      if (store.sharedToday(anchor.localDate, kind)) {
        store.claim({
          kind,
          localDate: anchor.localDate,
          verdict: 'silence',
          reason: 'cooldown',
          signalIds,
          source: anchor.source,
          anchorAt,
        });
        return;
      }
      const rails = initiativeRails({
        ...base,
        trigger: { tier: brief.tier, kind: 'fact_actionable', anchor: `brief:${brief.id}` },
      });
      if (rails !== null) {
        store.claim({
          kind,
          localDate: anchor.localDate,
          verdict: rails.verdict,
          reason: rails.reason,
          signalIds,
          source: anchor.source,
          anchorAt,
          retryAt: rails.retryAt,
        });
        return;
      }
      // Ack only a brief that will actually speak: not a
      // silent-delivery routine, and not one the deviation gate may
      // skip (skip-strength candidate under adapt_or_skip). The pull
      // itself still happens — the occurrence is the owner's, moved
      // to the wake anchor either way.
      const ackEligible =
        deliver !== undefined &&
        brief.delivery !== 'silent' &&
        !(
          brief.deviationPolicy === 'adapt_or_skip' &&
          liveCandidate !== null &&
          liveCandidate.strength === 'skip'
        );
      const pulled = store.claimBriefWithPull(
        {
          kind,
          localDate: anchor.localDate,
          reason: 'armed_routine',
          signalIds,
          jobId: brief.id,
          source: anchor.source,
          anchorAt,
          ackStatus: ackEligible ? null : 'skipped',
        },
        () => {
          // Already due: the occurrence fires on the next tick as
          // it stands; that is a landed pull, not a failed one.
          if (brief.nextFireAt.getTime() <= now.getTime()) return true;
          return runtime.jobs.pullForward(brief.id, brief.nextFireAt, now);
        },
      );
      if (!pulled) {
        // Either the day was already claimed (replay: do nothing) or
        // the pull CAS lost and the claim rolled back. Only the
        // second leaves no row — record a retryable defer so the
        // anchor tick re-evaluates against the moved cursor.
        if (store.get(kind, anchor.localDate) === null) {
          store.claim({
            kind,
            localDate: anchor.localDate,
            verdict: 'defer',
            reason: 'pull_failed',
            signalIds,
            source: anchor.source,
            anchorAt,
            retryAt: now,
          });
        }
        return;
      }
      if (!ackEligible || deliver === undefined) return;
      const recordAck = (status: 'sent' | 'deferred' | 'failed') => {
        try {
          store.settleAck(kind, anchor.localDate, status);
        } catch {
          /* a closed diary at shutdown may not undo the ack */
        }
      };
      void deliver(channel, WAKE_BRIEF_ACK)
        .then((outcome) => recordAck(outcome.delivered ? 'sent' : 'deferred'))
        .catch(() => recordAck('failed'));
      return;
    }

    if (signal === null && liveCandidate === null) {
      // A global defer (budget/quiet/privacy) outranks the silence:
      // the day is not burned while a rail that may lift is closed.
      const rails = initiativeRails({
        ...base,
        trigger: { tier: 0, kind: 'fact_actionable', anchor: `anchor:${kind}:${anchor.localDate}` },
      });
      if (rails !== null && rails.verdict === 'defer') {
        store.claim({
          kind,
          localDate: anchor.localDate,
          verdict: 'defer',
          reason: rails.reason,
          signalIds,
          source: anchor.source,
          anchorAt,
          retryAt: rails.retryAt,
        });
        return;
      }
      store.claim({
        kind,
        localDate: anchor.localDate,
        verdict: 'silence',
        reason: sawTainted ? 'tainted_signal' : 'no_sensor_event',
        signalIds,
        source: anchor.source,
        anchorAt,
      });
      return;
    }

    // Cooldown: the other anchor already spoke today.
    if (store.sharedToday(anchor.localDate, kind)) {
      store.claim({
        kind,
        localDate: anchor.localDate,
        verdict: 'silence',
        reason: 'cooldown',
        signalIds,
        source: anchor.source,
        anchorAt,
      });
      return;
    }

    // Candidate-only preparations still pass the global rails.
    if (signal === null) {
      const rails = initiativeRails({
        ...base,
        trigger: {
          tier: 0,
          kind: 'fact_actionable',
          anchor: liveCandidate?.signalIds[0] ?? `anchor:${kind}:${anchor.localDate}`,
        },
      });
      if (rails !== null) {
        store.claim({
          kind,
          localDate: anchor.localDate,
          verdict: rails.verdict,
          reason: rails.reason,
          signalIds,
          source: anchor.source,
          anchorAt,
          retryAt: rails.retryAt,
        });
        return;
      }
    }

    const fenced = composeBriefBlock([
      signal === null
        ? {
            source: 'commitments',
            ok: true,
            content: 'nessun impegno datato nella finestra',
            tier: 0 as const,
          }
        : {
            source: 'commitments',
            ok: true,
            content: `${signal.text} (scadenza ${signal.dueAt.toISOString()})`,
            tier: signal.tier,
          },
    ]);
    // Claim + job + attach, one transaction. A throw anywhere rolls
    // all three back; the catch below records the silence.
    store.claimPrepareWithJob(
      {
        kind,
        localDate: anchor.localDate,
        reason: signal === null ? 'state_deviation' : 'concrete_signal',
        signalIds,
        source: anchor.source,
        anchorAt,
      },
      () =>
        runtime.jobs.addOnce({
          goal:
            'Valuta se parlare per primo all’owner in questo momento, secondo il contratto qui sotto.' +
            initiativeContract(kind, liveCandidate) +
            fenced.text,
          channel,
          timezone: runtime.quietHours.timezone,
          origin: {
            tenant: 'host',
            surface: 'scheduler',
            principal: 'system',
            tier: signal?.tier ?? 0,
          },
        }).id,
    );
  } catch {
    // A broken sensor/job read must not take the tick down (anchor
    // lane discipline) — and must not vanish either: the silence is
    // recorded, unless a verdict already stands for the day.
    try {
      store.claim({
        kind,
        localDate: anchor.localDate,
        verdict: 'silence',
        reason: 'thrown',
        signalIds: [],
        source: anchor.source,
        anchorAt,
      });
    } catch {
      /* the diary itself is unreachable; nothing honest left to write */
    }
  }
}

/**
 * Re-evaluate due defer rows on the anchor tick: a defer is
 * retryable until its local date expires, then it closes as
 * recorded stale silence — yesterday evening never speaks this
 * morning. Deterministic sensor reads only, on the existing beat.
 */
export function retryDeferredInitiatives(
  runtime: Runtime,
  deliver: Deliver | undefined,
  now: Date,
): void {
  const store = runtime.deps.initiative ?? new InitiativeStore(runtime.db);
  let defers: ReturnType<InitiativeStore['dueDefers']>;
  try {
    defers = store.dueDefers(now);
  } catch {
    return;
  }
  const today = civilDay(now.getTime(), runtime.quietHours.timezone);
  const todayDate = today.start.toFormat('yyyy-MM-dd');
  for (const row of defers) {
    if (row.localDate !== todayDate) {
      store.expireDefer(row.kind, row.localDate);
      continue;
    }
    runInitiative(
      runtime,
      {
        kind: row.kind,
        localDate: row.localDate,
        timezone: runtime.quietHours.timezone,
        source: row.source ?? 'quiet_hours',
        status: 'emitted',
        scheduledFor: row.anchorAt ?? row.decidedAt,
        emittedAt: now.toISOString(),
      },
      deliver,
    );
  }
}
