import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install, type Run, until } from '../harness.js';

const calendar = 'fixture-agenda@fixture.example';
const route = `/calendar/v3/calendars/${encodeURIComponent(calendar)}/events`;
const token = 'synthetic-calendar-credential';
const zone = 'Europe/Rome';

const timed = (id: string, start: string, end: string, summary = id) => ({
  id,
  summary,
  start: { dateTime: start },
  end: { dateTime: end },
});
const allDay = (id: string, start: string, end: string) => ({
  id,
  summary: id,
  start: { date: start },
  end: { date: end },
});

it('reads only the selected civil-day Google agenda through the compiled gateway', async () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-calendar-fixture-'));
  const clock = join(root, 'clock');
  const mixedDns = join(root, 'mixed-dns');
  writeFileSync(clock, '2026-03-28T23:30:00Z');
  const requests: { method: string | undefined; url: URL; credentialMatched: boolean }[] = [];
  let respond: (
    reply: (body: unknown, status?: number, location?: string, encoding?: string) => void,
  ) => void = () => {};
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const credentialMatched = request.headers.authorization === `Bearer ${token}`;
    requests.push({ method: request.method, url, credentialMatched });
    if (url.pathname !== route || request.method !== 'GET' || !credentialMatched) {
      response.writeHead(400, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    respond((body, status = 200, location, encoding) => {
      if (location) response.setHeader('location', location);
      if (encoding) response.setHeader('content-encoding', encoding);
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const fixture = new URL('../fixtures/calendar-fetch.mjs', import.meta.url);
  const page = (items: unknown[], extra: Record<string, unknown> = {}) => ({
    kind: 'calendar#events',
    accessRole: 'owner',
    timeZone: zone,
    items,
    ...extra,
  });
  const inst = await install({
    compiled: true,
    env: {
      MUFFIN_EXEC_LOCAL: '0',
      MUFFIN_CALENDAR_FIXTURE_CLOCK: clock,
      MUFFIN_CALENDAR_FIXTURE_MIXED_DNS: mixedDns,
      MUFFIN_CALENDAR_FIXTURE: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      NODE_OPTIONS: `--import=${fixture.href}`,
    },
    main: (request) => {
      if (
        request.messages.some(
          (message) =>
            message.role === 'tool' &&
            !JSON.stringify(message.content).includes('Selected for the next'),
        )
      )
        return { text: 'Fixture agenda checked.' };
      if (!request.tools.includes('calendar_agenda')) {
        return {
          tool: {
            name: 'capability_search',
            args: { query: 'calendar agenda today', max_results: 1 },
          },
        };
      }
      return {
        tool: {
          name: 'calendar_agenda',
          args: JSON.stringify(
            request.messages.findLast((message) => message.role === 'user')?.content,
          ).includes('OTHER-CALENDAR')
            ? { calendarId: 'other@fixture.example' }
            : {},
        },
      };
    },
  });

  const run = async (args: string[], stdin?: string): Promise<Run> => {
    const result = await inst.muffin(args, stdin);
    expect(result.out + result.err).not.toContain(token);
    return result;
  };
  const toolResult = () =>
    inst.db(
      (db) =>
        db
          .prepare(
            "SELECT content, is_error, tier FROM turn_tool_calls WHERE tool = 'calendar_agenda' ORDER BY rowid DESC LIMIT 1",
          )
          .get() as { content: string; is_error: number; tier: number },
    );
  const turn = async (fragment: string, isError = 0, ask = 'Read today’s calendar agenda') => {
    const result = await run(['run', '--timeout', '30', ask]);
    expect(result.code, result.out + result.err).toBe(0);
    expect(result.out).toContain('Fixture agenda checked.');
    expect(
      JSON.stringify(
        inst.provider
          .main()
          .at(-1)
          ?.messages.filter((message) => message.role === 'tool'),
      ),
    ).toContain(JSON.stringify(fragment).slice(1, -1));
    expect(toolResult()).toMatchObject({
      content: expect.stringContaining(fragment),
      is_error: isError,
    });
    return toolResult();
  };
  const requestedWindow = () => {
    const params = requests.at(-1)?.url.searchParams;
    return [params?.get('timeMin'), params?.get('timeMax')];
  };

  try {
    expect((await run(['calendar', 'status'])).out).toContain('No calendar is selected');
    expect((await run(['calendar', 'select', 'primary', '--timezone', zone])).code).toBe(78);
    expect((await run(['calendar', 'select', calendar, '--timezone', 'Not/AZone'])).code).toBe(78);
    const select = async () =>
      expect((await run(['calendar', 'select', calendar, '--timezone', zone])).code).toBe(0);
    expect((await run(['model', 'embed', 'off'])).code).toBe(0);
    const gateway = await inst.gateway();
    try {
      await gateway.waitFor(/muffin gateway/);
      await turn('No calendar is selected', 1);
      await select();
      await turn('disabled by the Muffin egress policy', 1);
      const egress = join(inst.home, 'rot', 'egress.json');
      writeFileSync(egress, JSON.stringify({ schemaVersion: 1, allow: ['www.googleapis.com'] }));
      await turn('credential is missing', 1);
      // C9: the OAuth session is the only Calendar credential; the legacy
      // static read token configures nothing.
      const client = { client_id: 'fixture.apps.googleusercontent.com', client_secret: 'fixture' };
      expect(
        (
          await run(
            ['secret', 'set', 'google_calendar_desktop_client'],
            JSON.stringify({ installed: client }),
          )
        ).code,
      ).toBe(0);
      const installSession = () => {
        const selection = JSON.parse(readFileSync(join(inst.home, 'calendar-agenda.json'), 'utf8'));
        writeFileSync(
          join(inst.home, 'secrets', 'google_calendar_oauth_session'),
          JSON.stringify({
            calendarRevision: selection.revision,
            sessionId: randomUUID(),
            clientHash: createHash('sha256').update(JSON.stringify(client)).digest('hex'),
            access: token,
            refresh: 'fixture-refresh',
            expires: Date.now() + 86_400_000,
          }),
          { mode: 0o600 },
        );
      };
      installSession();
      expect((await run(['calendar', 'status'])).out).toContain(calendar);
      const doctor = (await run(['doctor'])).out;
      expect(doctor).toContain('Google Calendar authorization saved');
      expect(doctor).not.toContain(calendar);
      await turn('takes no arguments', 1, 'Read today’s agenda from OTHER-CALENDAR');
      writeFileSync(mixedDns, '');
      try {
        await turn('did not resolve to a permitted public address', 1);
        expect(requests).toHaveLength(0);
      } finally {
        rmSync(mixedDns);
      }
      expect(requests).toHaveLength(0);

      respond = (reply) => reply(page([]));
      const check = await run(['calendar', 'status', '--verify']);
      expect(check.code, check.err).toBe(0);
      expect(check.out).toContain('Calendar access and time zone verified');
      expect(check.out).not.toContain(calendar);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url.searchParams.get('fields')).toBe('kind,timeZone,accessRole');
      expect(requests[0]?.url.searchParams.get('maxResults')).toBe('1');
      respond = (reply) =>
        reply(
          page(
            [
              timed('overlaps-midnight', '2026-03-28T22:30:00Z', '2026-03-29T00:30:00Z'),
              timed('ends-at-midnight', '2026-03-28T22:30:00Z', '2026-03-28T23:00:00Z'),
              timed('starts-next-day', '2026-03-29T22:00:00Z', '2026-03-29T23:00:00Z'),
              {
                ...timed(
                  'after-jump',
                  '2026-03-29T07:00:00Z',
                  '2026-03-29T08:00:00Z',
                  `Morning ${token}`,
                ),
                htmlLink: 'https://calendar.google.com/calendar/event?eid=fixture-1',
              },
              allDay('today-all-day', '2026-03-29', '2026-03-30'),
              {
                ...timed('open-ended', '2026-03-29T11:00:00Z', '2026-03-29T12:00:00Z'),
                endTimeUnspecified: true,
              },
              allDay('ended-yesterday', '2026-03-28', '2026-03-29'),
              { id: 'broken', start: { date: '2026-03-29' } },
            ],
            { nextPageToken: 'private-page-cursor' },
          ),
        );
      const spring = await turn('today-all-day');
      expect(spring).toMatchObject({ tier: 3 });
      for (const found of [
        '"date":"2026-03-29"',
        '"complete":false',
        'More events were available',
        'Some events had unusable data',
        '2026-03-29T09:00:00.000+02:00',
        '"endDateExclusive":"2026-03-30"',
        'overlaps-midnight',
        'calendar/event?eid=fixture-1',
        '"endUnspecified":true',
      ])
        expect(spring.content).toContain(found);
      for (const absent of [
        'ends-at-midnight',
        'starts-next-day',
        'ended-yesterday',
        'private-page-cursor',
      ]) {
        expect(spring.content).not.toContain(absent);
      }
      expect(requestedWindow()).toEqual(['2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z']);
      expect(requests.at(-1)?.url.searchParams.get('singleEvents')).toBe('true');
      expect(requests.at(-1)?.url.searchParams.has('timeZone')).toBe(false);

      respond = (reply) => reply({ error: { message: `raw provider error ${token}` } }, 403);
      await turn('refused this read', 1);
      respond = (reply) => reply({ error: { message: token } }, 401);
      await turn('expired or rejected', 1);
      // A valid agenda shape whose only failure is exceeding the read limit.
      respond = (reply) =>
        reply(
          page([
            timed(
              'long-summary',
              '2026-03-29T09:00:00Z',
              '2026-03-29T10:00:00Z',
              'x'.repeat(520_000),
            ),
          ]),
        );
      await turn('unexpected agenda response', 1);
      respond = (reply) => reply(page([]), 200, undefined, 'gzip');
      await turn('unexpected agenda response', 1);
      respond = (reply) => reply({}, 302, '/some-other-resource');
      await turn('is unavailable for this agenda read', 1);
      respond = (reply) => reply(page([], { accessRole: 'freeBusyReader' }));
      const refused = await run(['calendar', 'status', '--verify']);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('event-read access');
      await turn('event-read access', 1);
      respond = (reply) => reply(page([], { timeZone: 'UTC' }));
      await turn('different calendar time zone', 1);

      const tokenPath = join(inst.home, 'secrets', 'google_calendar_oauth_session');
      const savedSession = readFileSync(tokenPath, 'utf8');
      respond = (reply) => {
        rmSync(tokenPath);
        reply(page([]));
      };
      try {
        const stale = await run(['calendar', 'status', '--verify']);
        expect(stale.code).toBe(1);
        expect(stale.err).toContain('selection changed');
        expect(stale.out).not.toContain('verified');
      } finally {
        writeFileSync(tokenPath, savedSession, { mode: 0o600 });
      }

      let release: (() => void) | undefined;
      respond = (reply) => {
        release = () => reply(page([allDay('stale-view', '2026-03-29', '2026-03-30')]));
      };
      const pending = turn('selection changed during this read', 1);
      try {
        await until(() => release !== undefined, 8_000);
        expect((await run(['calendar', 'disconnect'])).code).toBe(0);
        await select();
      } finally {
        release?.();
      }
      await pending;
      expect(JSON.stringify(inst.provider.requests)).not.toContain('stale-view');
      const count = requests.length;
      expect((await run(['calendar', 'disconnect'])).code).toBe(0);
      await turn('No calendar is selected', 1);
      expect(requests).toHaveLength(count);
      expect(gateway.stderr() + gateway.stdout()).not.toContain(token);
    } finally {
      await gateway.stop();
    }

    writeFileSync(clock, '2026-10-25T00:15:00Z');
    await select();
    // Selecting again cleared the session; bind a fresh one to the new
    // selection, as a new consent would.
    {
      const client = { client_id: 'fixture.apps.googleusercontent.com', client_secret: 'fixture' };
      const selection = JSON.parse(readFileSync(join(inst.home, 'calendar-agenda.json'), 'utf8'));
      writeFileSync(
        join(inst.home, 'secrets', 'google_calendar_oauth_session'),
        JSON.stringify({
          calendarRevision: selection.revision,
          sessionId: randomUUID(),
          clientHash: createHash('sha256').update(JSON.stringify(client)).digest('hex'),
          access: token,
          refresh: 'fixture-refresh',
          expires: Date.now() + 86_400_000,
        }),
        { mode: 0o600 },
      );
    }
    const fallGateway = await inst.gateway();
    try {
      await fallGateway.waitFor(/muffin gateway/);
      respond = (reply) =>
        reply(
          page([
            timed('first-0230', '2026-10-25T00:30:00Z', '2026-10-25T00:40:00Z'),
            timed('second-0230', '2026-10-25T01:30:00Z', '2026-10-25T01:40:00Z'),
          ]),
        );
      const fall = await turn('"complete":true');
      expect(fall.content).toContain('2026-10-25T02:30:00.000+02:00');
      expect(fall.content).toContain('2026-10-25T02:30:00.000+01:00');
      expect(requestedWindow()).toEqual(['2026-10-24T22:00:00.000Z', '2026-10-25T23:00:00.000Z']);
      expect(
        requests.every(
          ({ method, url, credentialMatched }) =>
            method === 'GET' && url.pathname === route && credentialMatched,
        ),
      ).toBe(true);
      expect(JSON.stringify(inst.provider.requests)).not.toContain(token);
      expect(JSON.stringify(inst.provider.requests)).not.toContain('raw provider error');
      expect(JSON.stringify(inst.provider.requests)).not.toContain(calendar);
      const traces = join(inst.home, 'traces');
      for (const filename of readdirSync(traces)) {
        const log = readFileSync(join(traces, filename), 'utf8');
        expect(log).not.toContain(token);
        expect(log).not.toContain('raw provider error');
      }
    } finally {
      await fallGateway.stop();
    }
  } finally {
    await inst.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
