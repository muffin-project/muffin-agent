import { civilDay } from '../core/calendar/civil-day.js';
import type { Anchor } from '../core/scheduler/anchors.js';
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
import type { Runtime } from './runtime.js';
import { composeBriefBlock, deviationCandidate } from './scheduler-run.js';

/**
 * Wiring for anchor initiative (#1329), called from the anchor lane's
 * consumer hook beside sleep→consolidation. Sensors are deterministic
 * reads (armed routines, dated commitments, the state candidate); the
 * only model call is the turn the scheduler already runs — the pulled
 * morning brief, or one preparation one-shot. No polling: this runs
 * once per emitted anchor, claim-first in the diary.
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

/**
 * Earliest concrete commitment in the anchor's window: due later today
 * at wake, due tomorrow in the evening. Overdue rows belong to the
 * commitments lane, which already speaks for them — never twice.
 */
function windowSignal(
  runtime: Runtime,
  kind: InitiativeKind,
  now: Date,
): (InitiativeSignal & { text: string }) | null {
  const tz = runtime.quietHours.timezone;
  const today = civilDay(now.getTime(), tz);
  const windowStart = kind === 'wake' ? now : today.end.toJSDate();
  const windowEnd =
    kind === 'wake' ? today.end.toJSDate() : civilDay(today.end.toMillis(), tz).end.toJSDate();
  const due = runtime.deps.todos
    .dueCommitments('host', windowEnd)
    .filter(
      (c) => c.dueAt.getTime() > windowStart.getTime() && c.dueAt.getTime() <= windowEnd.getTime(),
    )
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
  const first = due[0];
  return first === undefined
    ? null
    : {
        id: `commitment:${first.sessionId}:${first.seq}`,
        tier: first.tier,
        dueAt: first.dueAt,
        text: first.text,
      };
}

export function runInitiative(
  runtime: Runtime,
  anchor: Anchor,
  deliver: Deliver | undefined,
): void {
  if (anchor.kind !== 'wake' && anchor.kind !== 'evening') return;
  const kind: InitiativeKind = anchor.kind;
  const now = new Date(anchor.emittedAt);
  const store = runtime.deps.initiative ?? new InitiativeStore(runtime.db);
  try {
    const brief = kind === 'wake' ? armedBrief(runtime, now) : null;
    const signal = windowSignal(runtime, kind, now);
    const candidate = deviationCandidate(runtime.deps, 'adapt_or_skip', now);
    const channel = brief?.channel ?? runtime.defaultChannel();
    const signalIds = [...(signal === null ? [] : [signal.id]), ...(candidate?.signalIds ?? [])];

    const blocked = initiativeRails({
      kind,
      source: anchor.source,
      now,
      quietHours: runtime.quietHours,
      budgetExhausted: runtime.budget.exhausted(),
      ownerPrivate: ownerPrivate(runtime, channel),
      signal,
      armedRoutine: brief !== null,
    });
    if (blocked !== null) {
      store.claim({
        kind,
        localDate: anchor.localDate,
        verdict: blocked.verdict,
        reason: blocked.reason,
        signalIds,
      });
      return;
    }

    if (brief !== null) {
      // The promise already exists and carries its own model judgment
      // (deviation contract): pull the real occurrence to the wake
      // anchor and ack now, before composition. Claim first — a replay
      // neither acks nor pulls twice.
      const claimed = store.claim({
        kind,
        localDate: anchor.localDate,
        verdict: 'share',
        reason: 'armed_routine',
        signalIds,
        jobId: brief.id,
      });
      if (!claimed) return;
      if (brief.nextFireAt.getTime() > now.getTime()) {
        runtime.jobs.pullForward(brief.id, brief.nextFireAt, now);
      }
      if (deliver === undefined) {
        store.settleAck(kind, anchor.localDate, 'skipped');
        return;
      }
      void deliver(channel, WAKE_BRIEF_ACK)
        .then((outcome) =>
          store.settleAck(kind, anchor.localDate, outcome.delivered ? 'sent' : 'deferred'),
        )
        .catch(() => store.settleAck(kind, anchor.localDate, 'failed'));
      return;
    }

    if (signal === null && candidate === null) {
      store.claim({
        kind,
        localDate: anchor.localDate,
        verdict: 'silence',
        reason: 'no_sensor_event',
        signalIds,
      });
      return;
    }

    const claimed = store.claim({
      kind,
      localDate: anchor.localDate,
      verdict: 'prepare',
      reason: signal === null ? 'state_deviation' : 'concrete_signal',
      signalIds,
    });
    if (!claimed) return;
    try {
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
      const job = runtime.jobs.addOnce({
        goal:
          'Valuta se parlare per primo all’owner in questo momento, secondo il contratto qui sotto.' +
          initiativeContract(kind, candidate) +
          fenced.text,
        channel,
        timezone: runtime.quietHours.timezone,
        origin: {
          tenant: 'host',
          surface: 'scheduler',
          principal: 'system',
          tier: signal?.tier ?? 0,
        },
      });
      store.attachJob(kind, anchor.localDate, job.id);
    } catch {
      store.closePrepare(kind, anchor.localDate, 'invalid_declaration');
    }
  } catch {
    // A broken sensor read must not take the tick down (anchor lane
    // discipline); the diary simply has no row for this anchor.
  }
}
