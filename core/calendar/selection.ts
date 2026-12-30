import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir } from '../config/private-fs.js';

const FILE = 'calendar-agenda.json';

/**
 * A selected calendar is either an explicit owned-calendar ID or Google's
 * `primary` alias, written only by the one-tap connect after consent (the
 * granted scope cannot list calendars, and `primary` is how Google names
 * the consenting account's own calendar). The terminal `select` command
 * still requires an explicit ID.
 */
export const calendarId = z.union([
  z.literal('primary'),
  z
    .string()
    .max(254)
    .regex(/^[a-z0-9_+.%#-]+@[a-z0-9.-]+$/i),
]);

export function canonicalCalendarZone(zone: string): string | null {
  if (!/^[a-zA-Z][a-zA-Z0-9_+/-]{0,79}$/.test(zone)) return null;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export const calendarZone = z.string().refine((zone) => canonicalCalendarZone(zone) !== null);

const selectionSchema = z
  .object({
    schemaVersion: z.literal(1),
    revision: z.uuid(),
    calendarId,
    timeZone: calendarZone,
  })
  .strict();

export type CalendarSelection = z.infer<typeof selectionSchema>;

export function loadCalendarSelection(home: string): CalendarSelection | null {
  let fd: number;
  try {
    fd = openSync(
      join(home, FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024) throw new Error('Invalid calendar selection');
    return selectionSchema.parse(JSON.parse(readFileSync(fd, 'utf8')));
  } finally {
    closeSync(fd);
  }
}

function writeSelection(home: string, selection: CalendarSelection): CalendarSelection {
  if (!ensurePrivateDir(home)) throw new Error('Invalid Muffin Home');
  // Unique per attempt, never derived from the revision alone: a restore
  // rewrites a prior revision, so a stale temporary from an earlier
  // attempt with that same revision must not block it with `wx`.
  const temporary = join(home, `.${FILE}.${selection.revision}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(selection), { mode: 0o600, flag: 'wx' });
    // Selection is local and synchronous. Rename is its only publication point.
    renameSync(temporary, join(home, FILE));
  } finally {
    rmSync(temporary, { force: true });
  }
  return selection;
}

export function selectCalendar(home: string, id: string, timeZone: string): CalendarSelection {
  const revision = randomUUID();
  return writeSelection(
    home,
    selectionSchema.parse({ schemaVersion: 1, revision, calendarId: id, timeZone }),
  );
}

/**
 * Put a prior selection back exactly as it was, revision included, when a
 * connect that replaced it fails before its session is saved: a failure
 * keeps the old selection, it does not mint a lookalike with a new
 * revision that would orphan a session bound to the old one.
 */
export function restoreCalendarSelection(
  home: string,
  selection: CalendarSelection,
): CalendarSelection {
  return writeSelection(home, selectionSchema.parse(selection));
}

export function disconnectCalendar(home: string): void {
  rmSync(join(home, FILE), { force: true });
}
