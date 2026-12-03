import { debuglog } from 'node:util';
import { calendarAgendaStatus } from '../core/calendar/agenda.js';
import {
  connectCalendarOAuth,
  disconnectCalendarOAuth,
  selectCalendarForAgenda,
} from '../core/calendar/oauth.js';
import {
  calendarId,
  canonicalCalendarZone,
  loadCalendarSelection,
} from '../core/calendar/selection.js';
import { openConsentBrowser } from './browser.js';
import { promptLine } from './prompt.js';

export const CALENDAR_USAGE = `usage:
  muffin calendar select CALENDAR_ID --timezone IANA_ZONE
  muffin calendar connect [--confirm]
  muffin calendar status
  muffin calendar disconnect

Select an owned calendar and its time zone. Connect with the owner's Google
Desktop client in a browser on this host. Status checks local authorization.
`;

export async function cmdCalendar(home: string, args: string[]): Promise<number> {
  const [command, id, timezoneFlag, timezone] = args;
  if (args.length === 0 || (command === 'status' && args.length === 1)) {
    const { detail } = calendarAgendaStatus(home);
    process.stdout.write(`${detail}\n`);
    try {
      const selection = loadCalendarSelection(home);
      if (selection)
        process.stdout.write(`Selected calendar ${selection.calendarId} · ${selection.timeZone}\n`);
    } catch {
      // The diagnostic above already reports an invalid selection.
    }
    return 0;
  }
  if (command === 'connect' && (args.length === 1 || (args.length === 2 && id === '--confirm'))) {
    if (debuglog('child_process').enabled) {
      process.stderr.write(
        'Disable child-process debugging before opening Google Calendar consent.\n',
      );
      return 1;
    }
    const note =
      'Google will ask for read-only access to events on calendars you own. Muffin uses the selected calendar.';
    process.stdout.write(`${note}\n`);
    if (id !== '--confirm') {
      const answer = await promptLine('Continue in a browser on this host? [y/N] ');
      if (!answer || !/^(y|yes|s|si|sì)$/i.test(answer)) {
        process.stderr.write('Google Calendar consent cancelled.\n');
        return 1;
      }
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const result = await connectCalendarOAuth(
        home,
        openConsentBrowser,
        AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]),
      );
      if (result !== null) {
        process.stderr.write(`${result}\n`);
        return 1;
      }
      process.stdout.write(
        'Google Calendar authorization saved. Calendar access is checked on read.\n',
      );
      return 0;
    } finally {
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
  }
  try {
    if (command === 'select' && args.length === 4 && timezoneFlag === '--timezone') {
      const parsed = calendarId.safeParse(id);
      if (!parsed.success || !timezone || !canonicalCalendarZone(timezone)) {
        process.stderr.write(
          'Provide an explicit Google Calendar ID and a valid IANA time zone.\n',
        );
        return 78;
      }
      selectCalendarForAgenda(home, parsed.data, timezone);
      process.stdout.write(
        'Calendar selected locally. Access is checked when reading the agenda.\n',
      );
      return 0;
    }
    if (command === 'disconnect' && args.length === 1) {
      disconnectCalendarOAuth(home);
      process.stdout.write(
        'Calendar disconnected from this Muffin Home. Revoke the credential at Google to disable provider access.\n',
      );
      return 0;
    }
  } catch {
    process.stderr.write('Could not update the local calendar selection.\n');
    return 1;
  }
  process.stderr.write(CALENDAR_USAGE);
  return 78;
}
