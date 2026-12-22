import { lookup } from 'node:dns/promises';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { locateSecret, readSecret } from '../config/config.js';
import { hostAllowed, loadEgress } from '../net/egress.js';
import {
  buildPinnedUrl,
  defaultPinnedFetch,
  readBoundedBody,
  resolvePinnedIp,
} from '../net/pinned-fetch.js';
import { redactText } from '../tracing/redact.js';
import { calendarOAuthAccess, calendarOAuthStatus } from './oauth.js';
import {
  type CalendarSelection,
  canonicalCalendarZone,
  loadCalendarSelection,
} from './selection.js';

const API = 'https://www.googleapis.com';
const HOST = new URL(API).hostname;
const SECRET = 'secret://google_calendar_read_token';
const PAGE_SIZE = 100;
const MAX_RESPONSE_CHARS = 512_000;

const messages = {
  disconnected: 'No calendar is selected for this Muffin Home.',
  changed: 'The calendar selection changed during this read. Request a new agenda.',
  invalid: 'The calendar selection is unreadable. Review it with muffin calendar.',
  credential: 'The calendar read credential is missing, expired or rejected.',
  oauth:
    'Google Calendar authorization could not be used. Check muffin calendar status or reconnect.',
  egress: 'Google Calendar API access is disabled by the Muffin egress policy.',
  permission:
    'Google Calendar refused this read. Check event-read access to the selected calendar and provider limits.',
  missing: 'The selected calendar is unavailable or the credential cannot read it.',
  zone: 'Google Calendar reported a different calendar time zone. Check the selected calendar’s IANA time zone.',
  response: 'Google Calendar returned an unexpected agenda response.',
  unavailable: 'Google Calendar is unavailable for this agenda read.',
  destination: 'Google Calendar API did not resolve to a permitted public address.',
} as const;

const metadataSchema = z.object({
  kind: z.literal('calendar#events'),
  timeZone: z.string(),
  accessRole: z.string(),
  nextPageToken: z.string().min(1).optional(),
  items: z.array(z.unknown()).default([]),
});
const boundarySchema = z.union([
  z.strictObject({ date: z.iso.date(), timeZone: z.string().optional() }),
  z.strictObject({
    dateTime: z.iso.datetime({ offset: true, local: true }),
    timeZone: z.string().optional(),
  }),
]);
const eventSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]{1,1024}$/i),
  status: z.enum(['confirmed', 'tentative', 'cancelled']).optional(),
  summary: z.string().optional(),
  htmlLink: z.string().optional(),
  endTimeUnspecified: z.boolean().optional(),
  start: boundarySchema,
  end: boundarySchema,
});

type Failure = keyof typeof messages;

function selectionForAgenda(home: string): CalendarSelection | Failure {
  try {
    return loadCalendarSelection(home) ?? 'disconnected';
  } catch {
    return 'invalid';
  }
}

function allowsCalendarApi(home: string): boolean {
  try {
    return hostAllowed(HOST, loadEgress(home));
  } catch {
    return false;
  }
}

function currentSelectionFailure(home: string, expected: CalendarSelection): Failure | null {
  const current = selectionForAgenda(home);
  if (typeof current === 'string') return current;
  if (current.revision !== expected.revision) return 'changed';
  return allowsCalendarApi(home) ? null : 'egress';
}

export function calendarAgendaStatus(home: string): {
  state: Failure | 'configured' | 'renewal' | 'oauth-policy';
  detail: string;
  blocked: boolean;
} {
  const selection = selectionForAgenda(home);
  if (typeof selection === 'string') {
    return { state: selection, detail: messages[selection], blocked: selection !== 'disconnected' };
  }
  if (!allowsCalendarApi(home)) return { state: 'egress', detail: messages.egress, blocked: true };
  try {
    const oauth = calendarOAuthStatus(home, selection);
    if (oauth) return oauth;
    if (locateSecret(SECRET, home)) {
      return {
        state: 'configured',
        detail: 'Google Calendar agenda configured. Access is checked on read.',
        blocked: false,
      };
    }
  } catch {
    // Show the same safe diagnostic as for a missing stored credential.
  }
  return { state: 'credential', detail: messages.credential, blocked: true };
}

function firstInstantOfDay(date: DateTime): DateTime {
  const alternatives = date.startOf('day').getPossibleOffsets();
  return alternatives.reduce((first, time) => (time.toMillis() < first.toMillis() ? time : first));
}

export function agendaDay(now: number, zone: string) {
  const local = DateTime.fromMillis(now, { zone });
  const date = local.toISODate();
  if (date === null) throw new Error('Invalid calendar day');
  return {
    date,
    start: firstInstantOfDay(local),
    end: firstInstantOfDay(local.plus({ days: 1 })),
  };
}

function eventInstant(value: string, fieldZone: string | undefined): DateTime | null {
  const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  if (!hasOffset && (fieldZone === undefined || canonicalCalendarZone(fieldZone) === null)) {
    return null;
  }
  const time = DateTime.fromISO(value, hasOffset ? { setZone: true } : { zone: fieldZone });
  if (!time.isValid) return null;
  // A datetime with an explicit offset identifies an instant by itself. For
  // a floating datetime, a fold or a skipped wall time leaves that ambiguous.
  if (
    !hasOffset &&
    (time.getPossibleOffsets().length !== 1 ||
      time.toFormat("yyyy-MM-dd'T'HH:mm") !== value.slice(0, 16))
  )
    return null;
  return time;
}

function eventLink(value: string | undefined, token: string): string | undefined {
  if (!value || value.includes(token) || value.length > 1500) return undefined;
  try {
    const url = new URL(value);
    const eventId = url.searchParams.get('eid');
    if (
      ['https://calendar.google.com', 'https://www.google.com'].includes(url.origin) &&
      !url.username &&
      !url.password &&
      url.pathname === '/calendar/event' &&
      eventId &&
      /^[a-z0-9_-]+={0,2}$/i.test(eventId) &&
      !eventId.includes(token)
    ) {
      return `https://calendar.google.com/calendar/event?eid=${encodeURIComponent(eventId)}`;
    }
  } catch {
    // The event ID still provides a source reference when a link is unusable.
  }
  return undefined;
}

function projectEvent(
  raw: unknown,
  day: ReturnType<typeof agendaDay>,
  zone: string,
  token: string,
) {
  if (typeof raw === 'object' && raw !== null && 'status' in raw && raw.status === 'cancelled') {
    return 'skip';
  }
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) return 'invalid';
  const { start, end, summary, id, htmlLink, status, endTimeUnspecified } = parsed.data;
  const clean = (value: string) => redactText(value.replaceAll(token, '[redacted]'));
  const source = { eventId: clean(id), url: eventLink(htmlLink, token) };
  const detail = { title: clean(summary?.trim() || 'Busy').slice(0, 300), status, source };
  if ('date' in start && 'date' in end) {
    if (end.date <= start.date) return 'invalid';
    if (start.date > day.date || end.date <= day.date) return 'skip';
    return {
      ...detail,
      allDay: true,
      startDate: start.date,
      ...(endTimeUnspecified ? { endUnspecified: true } : { endDateExclusive: end.date }),
    };
  }
  if ('dateTime' in start && 'dateTime' in end) {
    const startsAt = eventInstant(start.dateTime, start.timeZone);
    const endsAt = eventInstant(end.dateTime, end.timeZone);
    if (!startsAt || !endsAt || endsAt <= startsAt) return 'invalid';
    if (startsAt >= day.end || endsAt <= day.start) return 'skip';
    return {
      ...detail,
      allDay: false,
      startsAt: startsAt.setZone(zone).toISO(),
      ...(endTimeUnspecified ? { endUnspecified: true } : { endsAt: endsAt.setZone(zone).toISO() }),
    };
  }
  return 'invalid';
}

function failure(reason: Failure): { ok: false; error: Failure; message: string } {
  return { ok: false, error: reason, message: messages[reason] };
}

export function readCalendarAgenda(home: string, signal?: AbortSignal) {
  return calendarRequest(home, 'agenda', signal);
}

/** Explicit, minimum-data access check. Never offered to the model. */
export function verifyCalendarAccess(
  home: string,
  signal?: AbortSignal,
  expectedRevision?: string,
) {
  return calendarRequest(home, 'verify', signal, expectedRevision);
}

/** Keep verification and reads behind the same credential, destination and grant checks. */
async function calendarRequest(
  home: string,
  mode: 'agenda' | 'verify',
  signal?: AbortSignal,
  expectedRevision?: string,
): Promise<{ ok: true; content: string } | { ok: false; error: Failure; message: string }> {
  const selection = selectionForAgenda(home);
  if (typeof selection === 'string') return failure(selection);
  if (expectedRevision !== undefined && selection.revision !== expectedRevision)
    return failure('changed');
  if (!allowsCalendarApi(home)) return failure('egress');
  let oauth: Awaited<ReturnType<typeof calendarOAuthAccess>>;
  try {
    oauth = await calendarOAuthAccess(home, selection, signal);
  } catch {
    return failure(currentSelectionFailure(home, selection) ?? 'oauth');
  }
  let token: string;
  try {
    token = oauth?.access ?? readSecret(SECRET, home);
    if (!token || /\s/.test(token)) return failure('credential');
  } catch {
    return failure('credential');
  }
  const currentAccessFailure = (): Failure | null => {
    const changed = currentSelectionFailure(home, selection);
    if (changed) return changed;
    if (oauth) return oauth.current() ? null : 'changed';
    try {
      // A new browser session takes precedence over the old static credential.
      if (calendarOAuthStatus(home, selection)) return 'changed';
      return readSecret(SECRET, home) === token ? null : 'credential';
    } catch {
      return 'credential';
    }
  };
  const day = agendaDay(Date.now(), selection.timeZone);
  const url = new URL(
    `/calendar/v3/calendars/${encodeURIComponent(selection.calendarId)}/events`,
    API,
  );
  url.search = new URLSearchParams({
    timeMin: day.start.toUTC().toISO() ?? '',
    timeMax: day.end.toUTC().toISO() ?? '',
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: mode === 'verify' ? '1' : String(PAGE_SIZE),
    fields:
      mode === 'verify'
        ? 'kind,timeZone,accessRole'
        : 'kind,timeZone,accessRole,nextPageToken,items(id,status,summary,endTimeUnspecified,start(date,dateTime,timeZone),end(date,dateTime,timeZone),htmlLink)',
  }).toString();

  const deadline = AbortSignal.timeout(12_000);
  const pinned = await resolvePinnedIp(HOST, (host) => lookup(host, { all: true }));
  if (pinned.error !== null) return failure('destination');
  const blocked = currentAccessFailure();
  if (blocked) return failure(blocked);
  let data: unknown;
  try {
    const response = await defaultPinnedFetch(buildPinnedUrl(url, pinned.address), {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'accept-encoding': 'identity',
        host: HOST,
      },
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401) return failure('credential');
      if (response.status === 403) return failure('permission');
      if (response.status === 404 || response.status === 410) return failure('missing');
      return failure('unavailable');
    }
    const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
    if (encoding && encoding !== 'identity') {
      await response.body?.cancel().catch(() => undefined);
      return failure('response');
    }
    const body = await readBoundedBody(response, MAX_RESPONSE_CHARS);
    if (body.truncated) return failure('response');
    data = JSON.parse(body.text);
  } catch (error) {
    return failure(error instanceof SyntaxError ? 'response' : 'unavailable');
  }
  const parsed = metadataSchema.safeParse(data);
  if (!parsed.success) return failure('response');
  const page = parsed.data;
  if (
    oauth
      ? page.accessRole !== 'owner'
      : !['reader', 'writer', 'owner', 'writerWithoutPrivateAccess'].includes(page.accessRole)
  ) {
    return failure('permission');
  }
  if (canonicalCalendarZone(page.timeZone) !== canonicalCalendarZone(selection.timeZone)) {
    return failure('zone');
  }
  if (mode === 'verify') {
    const revoked = currentAccessFailure();
    if (revoked) return failure(revoked);
    if (signal?.aborted || deadline.aborted) return failure('unavailable');
    return {
      ok: true,
      content: 'Calendar access and time zone verified. No event fields requested.',
    };
  }
  const records = page.items
    .slice(0, PAGE_SIZE)
    .map((raw) => projectEvent(raw, day, selection.timeZone, token));
  const partialReasons = [];
  if (page.nextPageToken || page.items.length > PAGE_SIZE)
    partialReasons.push('More events were available.');
  if (records.includes('invalid')) partialReasons.push('Some events had unusable data.');
  const revoked = currentAccessFailure();
  if (revoked) return failure(revoked);
  return {
    ok: true,
    content: JSON.stringify({
      source: 'Google Calendar',
      observedAt: new Date(Date.now()).toISOString(),
      date: day.date,
      timeZone: selection.timeZone,
      complete: partialReasons.length === 0,
      partialReasons,
      events: records.filter((event) => typeof event !== 'string'),
    }),
  };
}
