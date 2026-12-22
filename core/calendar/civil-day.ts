import { DateTime } from 'luxon';

// Midnight itself may be skipped or repeated. Always take the first instant.
function firstInstantOfDay(date: DateTime): DateTime {
  const alternatives = date.startOf('day').getPossibleOffsets();
  return alternatives.reduce((first, time) => (time.toMillis() < first.toMillis() ? time : first));
}

/** The zoned calendar date and its half-open interval, shared by agenda and jobs. */
export function civilDay(now: number, zone: string) {
  const local = DateTime.fromMillis(now, { zone });
  const date = local.toISODate();
  if (date === null) throw new Error('Invalid calendar day');
  // Adding a day at the caller's wall time can skip tomorrow entirely
  // when its last hour does not exist (e.g. Nuuk at 23:30).
  const start = firstInstantOfDay(local);
  return {
    date,
    start,
    end: firstInstantOfDay(start.plus({ days: 1 })),
  };
}
