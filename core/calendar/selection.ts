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

export const calendarId = z
  .string()
  .max(254)
  .regex(/^[a-z0-9_+.%#-]+@[a-z0-9.-]+$/i);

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

export function selectCalendar(home: string, id: string, timeZone: string): void {
  const revision = randomUUID();
  const selection = selectionSchema.parse({ schemaVersion: 1, revision, calendarId: id, timeZone });
  if (!ensurePrivateDir(home)) throw new Error('Invalid Muffin Home');
  const temporary = join(home, `.${FILE}.${revision}`);
  try {
    writeFileSync(temporary, JSON.stringify(selection), { mode: 0o600, flag: 'wx' });
    // Selection is local and synchronous. Rename is its only publication point.
    renameSync(temporary, join(home, FILE));
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function disconnectCalendar(home: string): void {
  rmSync(join(home, FILE), { force: true });
}
