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
  return {
    date,
    start: firstInstantOfDay(local),
    end: firstInstantOfDay(local.plus({ days: 1 })),
  };
}
