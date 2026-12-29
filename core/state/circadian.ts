import type { StateStore } from './store.js';

/**
 * Circadian estimate: the owner's usual sleep window, intuited from when
 * they actually write — never observed, never said, and marked `intuited`
 * on the assertion so projection and render can never present it as fact.
 *
 * Method, deliberately small and falsifiable: over the last 14 days of
 * tier-0 owner messages, take the largest recurring gap in local
 * time-of-day. If the data is thin (few days, few samples) or the gap is
 * implausible as sleep (under 4h or over 12h), the answer is null — no
 * assertion is better than a confident invention. A deterministic producer
 * writes the next window into `state_assertions` with the sample episodes
 * as provenance; `valid_to` ends it on its own if the owner disappears.
 */

export type CircadianSample = { id: number; createdAt: string };
export type SleepWindow = { start: Date; end: Date; sampleIds: number[] };

const MIN_DAYS = 5;
const MIN_SAMPLES = 20;
const MIN_GAP_MINUTES = 4 * 60;
const MAX_GAP_MINUTES = 12 * 60;

function localParts(
  date: Date,
  timeZone: string,
): { y: number; m: number; d: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    y: get('year'),
    m: get('month'),
    d: get('day'),
    minute: get('hour') * 60 + get('minute'),
  };
}

/** Instant of a local wall-clock minute on a local date, via offset iteration (DST-safe enough). */
function zonedMinuteToUtc(y: number, m: number, d: number, minute: number, timeZone: string): Date {
  const dayOffset = Math.floor(minute / 1440);
  const minuteOfDay = minute - dayOffset * 1440;
  let guess = Date.UTC(y, m - 1, d + dayOffset, Math.floor(minuteOfDay / 60), minuteOfDay % 60);
  for (let i = 0; i < 3; i++) {
    const local = localParts(new Date(guess), timeZone);
    const localAsUtc = Date.UTC(
      local.y,
      local.m - 1,
      local.d,
      Math.floor(local.minute / 60),
      local.minute % 60,
    );
    const targetAsUtc = Date.UTC(
      y,
      m - 1,
      d + dayOffset,
      Math.floor(minuteOfDay / 60),
      minuteOfDay % 60,
    );
    const delta = targetAsUtc - localAsUtc;
    if (delta === 0) break;
    guess += delta;
  }
  return new Date(guess);
}

export function estimateSleepWindow(
  samples: readonly CircadianSample[],
  now: Date,
  timeZone: string,
): SleepWindow | null {
  const cutoff = now.getTime() - 14 * 24 * 60 * 60 * 1000;
  const usable = samples.filter((s) => {
    const t = Date.parse(s.createdAt);
    return Number.isFinite(t) && t >= cutoff && t <= now.getTime();
  });
  if (usable.length < MIN_SAMPLES) return null;

  const days = new Map<string, number>();
  const minutes: number[] = [];
  for (const s of usable) {
    const local = localParts(new Date(s.createdAt), timeZone);
    const key = `${local.y}-${local.m}-${local.d}`;
    days.set(key, (days.get(key) ?? 0) + 1);
    minutes.push(local.minute);
  }
  const activeDays = [...days.values()].filter((n) => n >= 3).length;
  if (activeDays < MIN_DAYS) return null;

  const sorted = [...new Set(minutes)].sort((a, b) => a - b);
  let best: { startMinute: number; gap: number } | null = null;
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i] ?? 0;
    const next = sorted[(i + 1) % sorted.length] ?? start;
    const gap = (next - start + 1440) % 1440;
    if (best === null || gap > best.gap) best = { startMinute: start, gap };
  }
  if (best === null || best.gap < MIN_GAP_MINUTES || best.gap > MAX_GAP_MINUTES) return null;

  // The next window: today's occurrence if it has not ended, else tomorrow's.
  const today = localParts(now, timeZone);
  let start = zonedMinuteToUtc(today.y, today.m, today.d, best.startMinute, timeZone);
  let end = new Date(start.getTime() + best.gap * 60_000);
  if (end.getTime() <= now.getTime()) {
    start = zonedMinuteToUtc(today.y, today.m, today.d + 1, best.startMinute, timeZone);
    end = new Date(start.getTime() + best.gap * 60_000);
  }
  return { start, end, sampleIds: usable.slice(-40).map((s) => s.id) };
}

/**
 * Writes tonight's estimated window as an intuited activity assertion.
 * Idempotent per window through `assertState`'s duplicate rule. Returns the
 * outcome kind, or null when the data does not support an estimate.
 */
export function produceCircadianAssertion(
  store: StateStore,
  tenantId: string,
  now: Date,
  timeZone: string,
): 'inserted' | 'duplicate' | 'conflict' | null {
  const since = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000).toISOString();
  const samples = store.recentUserEpisodes(tenantId, since);
  const window = estimateSleepWindow(samples, now, timeZone);
  if (window === null) return null;
  const outcome = store.assertState(
    {
      tenantId,
      subject: 'owner',
      dimension: 'activity',
      value: { label: 'sleeping', detail: 'sonno stimato dal ritmo dei messaggi' },
      sourceKind: 'intuited',
      sourceEpisodeIds: window.sampleIds,
      assertedBy: 'circadian',
      trustTier: 0,
      validFrom: window.start.toISOString(),
      validTo: window.end.toISOString(),
    },
    now,
  );
  return outcome.kind;
}
