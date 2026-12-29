import type Database from 'better-sqlite3';
import { DateTime } from 'luxon';
import type { QuietHours } from './proactivity.js';
import { RoutineJudgmentStore } from './routine-judgment.js';

/**
 * Temporal anchors (#1311): wake / evening / estimated-sleep occurrences,
 * emitted deterministically on the scheduler's existing tick — the same
 * passenger pattern as commitments and trace retention. No model is ever
 * called here; this is layer 1 (sensors), and consumers (sleep →
 * consolidation, wake → the morning brief's day) react to recorded
 * occurrences. One anchor per kind per local date, idempotent by primary
 * key, so two processes or a restart cannot emit it twice.
 *
 * Sources, in authority order: an observed first owner message after the
 * night beats the intuited circadian window; the circadian window beats
 * quiet-hours edges; quiet hours are the declared fallback. Catch-up is
 * explicit: a sleep anchor hours stale is recorded `missed`, never
 * recovered at noon; wake/evening recover within a bounded window.
 */

export type AnchorKind = 'wake' | 'evening' | 'sleep';
export type AnchorSource = 'observed' | 'circadian' | 'quiet_hours' | 'owner_time';
export type Anchor = {
  kind: AnchorKind;
  localDate: string;
  timezone: string;
  source: AnchorSource;
  status: 'emitted' | 'missed';
  scheduledFor: string;
  emittedAt: string;
};

export type AnchorInputs = {
  now: Date;
  timezone: string;
  quietHours: QuietHours;
  /** Tonight's intuited sleep window, when the circadian producer has one. */
  sleepWindow: { start: Date; end: Date } | null;
  /** Last tier-0 owner message instant, when known. */
  lastOwnerMessageAt: Date | null;
  /**
   * Recent tier-0 owner message instants (last ~24h), when known. Wake
   * observation needs the FIRST message of the morning, which the last
   * message alone cannot prove; without this list the last message is
   * the only observation candidate.
   */
  ownerMessageTimes?: readonly Date[] | undefined;
  /** Owner-declared evening time HH:MM; default quiet-start minus 2h. */
  eveningAt?: string | undefined;
};

/**
 * The anchor window: how long after its scheduled moment an anchor
 * occurrence is still itself. Past it the anchor is `missed`, a wake
 * defer retry is stale, and an observed wake no longer proves the
 * owner is awake (`ownerAwake` expires with the window).
 */
export const WAKE_CATCHUP_MS = 4 * 60 * 60 * 1000;
const EVENING_CATCHUP_MS = 4 * 60 * 60 * 1000;
const SLEEP_CATCHUP_MS = 2 * 60 * 60 * 1000;

function localDateOf(at: Date, timezone: string): string {
  return DateTime.fromJSDate(at, { zone: timezone }).toFormat('yyyy-MM-dd');
}

function atLocalTime(date: string, hhmm: string, timezone: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  return DateTime.fromFormat(date, 'yyyy-MM-dd', { zone: timezone })
    .set({ hour: h ?? 0, minute: m ?? 0, second: 0, millisecond: 0 })
    .toJSDate();
}

function shiftHhmm(hhmm: string, deltaMinutes: number): string {
  const [h, m] = hhmm.split(':').map(Number);
  const total = ((((h ?? 0) * 60 + (m ?? 0) + deltaMinutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

type Planned = {
  kind: AnchorKind;
  localDate: string;
  source: AnchorSource;
  scheduledFor: Date;
  catchupMs: number;
};

/**
 * Which anchors are due at `now`, before dedup. Pure and falsifiable:
 * observed beats intuited, a recent owner message suppresses sleep,
 * and nothing is planned before its moment.
 *
 * Yesterday is planned beside today: a sleep anchor at 23:30 that no
 * tick saw before midnight is still yesterday's occurrence at 00:30,
 * inside its catch-up — not silently replaced by tonight's. The same
 * holds for a wake/evening missed across midnight. Dedup by
 * (kind, local_date) makes re-planning yesterday harmless; a stale one
 * is recorded `missed` once, never recovered late. A sleep scheduled
 * after midnight belongs to the night that started the day before, so
 * its local date is the previous day — otherwise tonight's 23:30 sleep
 * would collide with last night's 00:30 on the same primary key.
 */
export function planAnchors(input: AnchorInputs): Planned[] {
  const { now, timezone, quietHours, sleepWindow } = input;
  const today = localDateOf(now, timezone);
  const yesterday = DateTime.fromFormat(today, 'yyyy-MM-dd', { zone: timezone })
    .minus({ days: 1 })
    .toFormat('yyyy-MM-dd');
  const planned: Planned[] = [];
  const messageTimes = [
    ...(input.ownerMessageTimes ?? []),
    ...(input.lastOwnerMessageAt !== null ? [input.lastOwnerMessageAt] : []),
  ]
    .filter((t) => t.getTime() <= now.getTime())
    .sort((a, b) => a.getTime() - b.getTime());
  const lastOwnerMessageAt = messageTimes.at(-1) ?? null;
  const recentOwner =
    lastOwnerMessageAt !== null && now.getTime() - lastOwnerMessageAt.getTime() < 30 * 60 * 1000;

  for (const date of [yesterday, today]) {
    // Wake: the first owner message in the morning window wins. The
    // window opens two hours before the expected wake (circadian window
    // end when it lands on this date, else quiet-hours end) — an early
    // riser is observed, a 03:00 night-owl message inside quiet hours
    // is not a wake — and closes at noon: a first message in the
    // afternoon does not retroactively become this morning's wake.
    const circadianWake =
      sleepWindow !== null && localDateOf(sleepWindow.end, timezone) === date
        ? sleepWindow.end
        : null;
    const expectedWake = circadianWake ?? atLocalTime(date, quietHours.to, timezone);
    const morningOpen = Math.max(
      atLocalTime(date, '03:00', timezone).getTime(),
      expectedWake.getTime() - 2 * 60 * 60 * 1000,
    );
    const morningClose = atLocalTime(date, '12:00', timezone).getTime();
    const wakeObserved =
      messageTimes.find(
        (t) =>
          localDateOf(t, timezone) === date &&
          t.getTime() >= morningOpen &&
          t.getTime() < morningClose,
      ) ?? null;
    const wakeAt = wakeObserved ?? expectedWake;
    if (now.getTime() >= wakeAt.getTime()) {
      planned.push({
        kind: 'wake',
        localDate: date,
        // Source names the branch that actually produced the instant.
        source:
          wakeObserved !== null ? 'observed' : circadianWake !== null ? 'circadian' : 'quiet_hours',
        scheduledFor: wakeAt,
        catchupMs: WAKE_CATCHUP_MS,
      });
    }

    // Evening: owner time when declared, else quiet-start minus two hours.
    // The weakest anchor, and named as such by its source.
    const eveningHhmm = input.eveningAt ?? shiftHhmm(quietHours.from, -120);
    const eveningAt = atLocalTime(date, eveningHhmm, timezone);
    if (now.getTime() >= eveningAt.getTime()) {
      planned.push({
        kind: 'evening',
        localDate: date,
        source: input.eveningAt !== undefined ? 'owner_time' : 'quiet_hours',
        scheduledFor: eveningAt,
        catchupMs: EVENING_CATCHUP_MS,
      });
    }

    // Sleep: circadian start when it belongs to this night, else
    // quiet-start. A circadian start after midnight (00:30) belongs to
    // the previous date's night; a quiet-start after midnight likewise.
    // Never while the owner is demonstrably awake (message in the last
    // 30 minutes) — observed beats intuited, always. Suppression only
    // delays planning; the next tick after the owner goes quiet plans
    // it inside its catch-up.
    if (!recentOwner) {
      const circadianSleep =
        sleepWindow !== null && nightDateOf(sleepWindow.start, timezone) === date
          ? sleepWindow.start
          : null;
      const quietSleep = atLocalTime(date, quietHours.from, timezone);
      const sleepAt =
        circadianSleep ??
        (nightDateOf(quietSleep, timezone) === date
          ? quietSleep
          : atLocalTime(
              DateTime.fromFormat(date, 'yyyy-MM-dd', { zone: timezone })
                .plus({ days: 1 })
                .toFormat('yyyy-MM-dd'),
              quietHours.from,
              timezone,
            ));
      if (now.getTime() >= sleepAt.getTime()) {
        planned.push({
          kind: 'sleep',
          localDate: date,
          source: circadianSleep !== null ? 'circadian' : 'quiet_hours',
          scheduledFor: sleepAt,
          catchupMs: SLEEP_CATCHUP_MS,
        });
      }
    }
  }
  return planned;
}

/** The night a sleep instant belongs to: after midnight = yesterday's night. */
function nightDateOf(at: Date, timezone: string): string {
  const local = DateTime.fromJSDate(at, { zone: timezone });
  return (local.hour < 12 ? local.minus({ days: 1 }) : local).toFormat('yyyy-MM-dd');
}

export class AnchorStore {
  constructor(
    private readonly db: Database.Database,
    private readonly clock: () => Date = () => new Date(),
  ) {
    // Same schema home as the deviation ledger.
    new RoutineJudgmentStore(db, clock);
  }

  /** Insert-or-ignore by (kind, local_date): true only for the emitter. */
  emit(anchor: Omit<Anchor, 'emittedAt'>): boolean {
    const info = this.db
      .prepare(
        `INSERT INTO routine_anchors
           (kind, local_date, tenant_id, timezone, source, status, scheduled_for, emitted_at)
         VALUES (?, ?, 'host', ?, ?, ?, ?, ?)
         ON CONFLICT(kind, local_date, tenant_id) DO NOTHING`,
      )
      .run(
        anchor.kind,
        anchor.localDate,
        anchor.timezone,
        anchor.source,
        anchor.status,
        anchor.scheduledFor,
        this.clock().toISOString(),
      );
    return info.changes > 0;
  }

  listRecent(limit = 20): Anchor[] {
    const rows = this.db
      .prepare(`SELECT * FROM routine_anchors ORDER BY emitted_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      kind: r['kind'] as AnchorKind,
      localDate: String(r['local_date']),
      timezone: String(r['timezone']),
      source: r['source'] as AnchorSource,
      status: r['status'] === 'missed' ? 'missed' : 'emitted',
      scheduledFor: String(r['scheduled_for']),
      emittedAt: String(r['emitted_at']),
    }));
  }
}

export type AnchorLaneDeps = {
  store: AnchorStore;
  inputs: (now: Date) => AnchorInputs;
  /** Consumer hook, called only for anchors this tick actually emitted. */
  onAnchor?: ((anchor: Anchor) => void) | undefined;
  /** Every-tick hook, before planning: retryable work (initiative defers). */
  onTick?: ((now: Date) => void) | undefined;
};

/**
 * The tick passenger. Deterministic, synchronous, no model: plan, dedup
 * by primary key, record stale ones as missed, notify consumers.
 * Silenced by handover/pause exactly like commitments, because
 * `Scheduler.tick` only calls it after those checks.
 */
export class AnchorLane {
  constructor(private readonly deps: AnchorLaneDeps) {}

  tick(now: Date): Anchor[] {
    try {
      this.deps.onTick?.(now);
    } catch {
      // Retryable work never breaks the tick that carries it.
    }
    const emitted: Anchor[] = [];
    let inputs: AnchorInputs;
    try {
      inputs = this.deps.inputs(now);
    } catch {
      return emitted; // a broken sensor read must not take the tick down
    }
    for (const plan of planAnchors(inputs)) {
      const stale = now.getTime() - plan.scheduledFor.getTime() > plan.catchupMs;
      const anchor: Anchor = {
        kind: plan.kind,
        localDate: plan.localDate,
        timezone: inputs.timezone,
        source: plan.source,
        status: stale ? 'missed' : 'emitted',
        scheduledFor: plan.scheduledFor.toISOString(),
        emittedAt: now.toISOString(),
      };
      let inserted = false;
      try {
        inserted = this.deps.store.emit(anchor);
      } catch {
        inserted = false;
      }
      if (inserted && anchor.status === 'emitted') {
        emitted.push(anchor);
        try {
          this.deps.onAnchor?.(anchor);
        } catch {
          // A consumer failure never un-emits the anchor or breaks the tick.
        }
      }
    }
    return emitted;
  }
}
