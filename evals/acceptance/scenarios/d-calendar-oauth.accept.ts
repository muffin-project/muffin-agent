import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { install, until } from '../harness.js';

const scope = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';
const calendar = 'calendar-oauth-fixture@example.test';
const calendarRoute = `/calendar/v3/calendars/${encodeURIComponent(calendar)}/events`;
const clientId = 'fixture-client.apps.googleusercontent.com';
const secret = 'fixture-desktop-client-secret';
const code = 'fixture-authorization-code';
const refresh = 'fixture-refresh-token';
const rotated = 'fixture-rotated-renewal-credential';
const initial = 'fixture-initial-bearer';
const renewed = 'fixture-renewed-bearer';
const providerError = 'fixture-untrusted-provider-error';

function assertCaseInsensitive(directory: string) {
  const probe = mkdtempSync(join(directory, 'case-folding-'));
  try {
    const original = join(probe, 'Marker');
    const alias = join(probe, 'marker');
    writeFileSync(original, 'fixture marker', { flag: 'wx' });
    expect(existsSync(alias), 'Calendar OAuth CI requires a case-insensitive secret volume').toBe(
      true,
    );
    expect(statSync(alias).ino).toBe(statSync(original).ino);
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

type Mode =
  | 'deny'
  | 'wrong-state'
  | 'cancel'
  | 'broad'
  | 'allow'
  | 'refuse-refresh'
  | 'rotate-refresh'
  | 'hold-refresh'
  | 'hold-exchange';

it('connects through a local browser and renews the selected agenda through the compiled gateway', async () => {
  let mode: Mode = 'deny';
  let authorize: URLSearchParams | undefined;
  const authorization = () => authorize;
  let exchangeCount = 0;
  let refreshCount = 0;
  let activeRefresh = refresh;
  const callbackStatuses: number[] = [];
  const agendas: string[] = [];
  const errors: string[] = [];
  let release: (() => void) | undefined;
  const releaseResponse = () => release?.();

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const reply = (body: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    let body = '';
    for await (const chunk of request) body += chunk.toString();
    if (url.pathname === '/authorize' && request.method === 'POST') {
      authorize = new URLSearchParams(body);
      const state = authorize.get('state');
      if (mode === 'cancel') return reply(null);
      if (mode === 'wrong-state') return reply({ state: 'unmatched', code });
      if (mode === 'deny')
        return reply({ state, error: 'access_denied', error_description: providerError });
      return reply({ state, code });
    }
    if (url.pathname === '/callback-status') {
      callbackStatuses.push(Number(body));
      return reply({});
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      const params = new URLSearchParams(body);
      let valid = params.get('client_id') === clientId && params.get('client_secret') === secret;
      if (params.get('grant_type') === 'authorization_code') {
        exchangeCount++;
        const verifier = params.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        valid &&=
          !!verifier &&
          params.get('code') === code &&
          challenge === authorize?.get('code_challenge') &&
          params.get('redirect_uri') === authorize?.get('redirect_uri');
        if (!valid) {
          errors.push('invalid authorization form');
          return reply({ error: 'invalid_grant' }, 400);
        }
        activeRefresh = refresh;
        const token = {
          scope: mode === 'broad' ? `${scope} https://www.googleapis.com/auth/calendar` : scope,
          access_token: initial,
          refresh_token: refresh,
          token_type: 'Bearer',
          expires_in: 3600,
        };
        if (mode === 'hold-exchange') {
          release = () => reply(token);
          return;
        }
        return reply(token);
      }
      if (params.get('grant_type') === 'refresh_token') {
        refreshCount++;
        if (!valid || params.get('refresh_token') !== activeRefresh) {
          errors.push('invalid refresh form');
          return reply({ error: 'invalid_grant' }, 400);
        }
        if (mode === 'refuse-refresh')
          return reply({ error: 'invalid_grant', error_description: providerError }, 400);
        const token = { access_token: renewed, token_type: 'Bearer', expires_in: 3600 };
        if (mode === 'rotate-refresh') {
          activeRefresh = rotated;
          release = () => reply({ ...token, refresh_token: rotated });
          return;
        }
        if (mode === 'hold-refresh') {
          release = () => reply(token);
          return;
        }
        return reply(token);
      }
    }
    if (url.pathname === calendarRoute && request.method === 'GET') {
      if (
        ![initial, renewed].some((bearer) => request.headers.authorization === `Bearer ${bearer}`)
      ) {
        errors.push('invalid agenda authorization');
        return reply({}, 401);
      }
      agendas.push(request.headers.authorization === `Bearer ${renewed}` ? 'renewed' : 'initial');
      const start = url.searchParams.get('timeMin') ?? '';
      const end = new Date(Date.parse(start) + 3_600_000).toISOString();
      return reply({
        kind: 'calendar#events',
        accessRole: 'owner',
        timeZone: 'Europe/Rome',
        items: [
          {
            id: 'oauth-fixture-event',
            summary: 'Synthetic owner agenda',
            start: { dateTime: start },
            end: { dateTime: end },
          },
        ],
      });
    }
    errors.push('unexpected request');
    return reply({}, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = mkdtempSync(join(tmpdir(), 'muffin-oauth-browser-'));
  const fixture = new URL('../fixtures/calendar-oauth-fetch.mjs', import.meta.url);
  const agendaModule = new URL('../../../dist/core/calendar/agenda.js', import.meta.url);
  const mixedDns = join(dir, 'mixed-dns');
  const env = {
    MUFFIN_EXEC_LOCAL: '0',
    MUFFIN_CALENDAR_OAUTH_FIXTURE: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    MUFFIN_CALENDAR_OAUTH_MIXED_DNS: mixedDns,
    NODE_OPTIONS: `--import=${fixture.href}`,
    PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
  };
  const browser = fileURLToPath(
    new URL('../fixtures/calendar-consent-browser.mjs', import.meta.url),
  );
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(dir, name), `#!/bin/sh\nexec node "${browser}" "$1"\n`, { mode: 0o700 });
  }
  try {
    const inst = await install({
      compiled: true,
      env,
      main: (request) => {
        if (
          request.messages.some(
            (message) =>
              message.role === 'tool' &&
              !JSON.stringify(message.content).includes('Selected for the next'),
          )
        )
          return { text: 'Calendar fixture checked.' };
        if (!request.tools.includes('calendar_agenda')) {
          return {
            tool: {
              name: 'capability_search',
              args: { query: 'calendar agenda today', max_results: 1 },
            },
          };
        }
        return { tool: { name: 'calendar_agenda', args: {} } };
      },
    });
    const confidential = [
      clientId,
      secret,
      code,
      refresh,
      rotated,
      initial,
      renewed,
      providerError,
    ];
    const run = async (args: string[], input?: string) => {
      const result = await inst.muffin(args, input);
      for (const value of confidential) expect(result.out + result.err).not.toContain(value);
      return result;
    };
    const connect = () => run(['calendar', 'connect', '--confirm']);
    const select = async () =>
      expect((await run(['calendar', 'select', calendar, '--timezone', 'Europe/Rome'])).code).toBe(
        0,
      );
    const disconnect = async () => expect((await run(['calendar', 'disconnect'])).code).toBe(0);
    const session = join(inst.home, 'secrets', 'google_calendar_oauth_session');
    const overlappingRead = (nodeDebug?: string) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        const { readCalendarAgenda } = await import(process.argv[1]);
        const pending = readCalendarAgenda(process.argv[2]);
        console.log('agenda read entered');
        const result = await pending;
        console.log(result.ok ? result.content : result.message);
        if (!result.ok) process.exitCode = 1;
      `,
          agendaModule.href,
          inst.home,
        ],
        {
          env: {
            ...process.env,
            ...env,
            XDG_CONFIG_HOME: join(dirname(inst.home), 'xdg'),
            ...(nodeDebug ? { NODE_DEBUG: nodeDebug } : {}),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      const finished = new Promise<{ exit: number | null; output: string }>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (exit) => resolve({ exit, output: stdout + stderr }));
      });
      return { child, finished, entered: () => stdout.includes('agenda read entered') };
    };
    const expire = () => {
      const synthetic = JSON.parse(readFileSync(session, 'utf8'));
      writeFileSync(session, JSON.stringify({ ...synthetic, expires: Date.now() - 10_000 }));
    };
    const turn = async (expected: string, isError = 0) => {
      const result = await run(['run', '--timeout', '30', 'Read today’s agenda']);
      expect(result.code, result.out + result.err).toBe(0);
      expect(result.out).toContain('Calendar fixture checked.');
      const row = inst.db((db) =>
        db
          .prepare(
            "SELECT content, is_error FROM turn_tool_calls WHERE tool = 'calendar_agenda' ORDER BY rowid DESC LIMIT 1",
          )
          .get(),
      );
      expect(row).toMatchObject({ content: expect.stringContaining(expected), is_error: isError });
    };

    try {
      await select();
      expect((await connect()).err).toContain('owner-provided Google Desktop client');
      expect(authorize).toBeUndefined();
      expect((await run(['calendar', 'connect'])).err).toContain('consent cancelled');
      expect(authorize).toBeUndefined();
      expect(
        (
          await run(
            ['secret', 'set', 'google_calendar_desktop_client'],
            JSON.stringify({
              installed: {
                client_id: clientId,
                client_secret: secret,
                token_uri: 'https://ignored.example.test/token',
              },
            }),
          )
        ).code,
      ).toBe(0);
      expect((await connect()).err).toContain('egress policy');
      expect(authorize).toBeUndefined();
      writeFileSync(
        join(inst.home, 'rot', 'egress.json'),
        JSON.stringify({
          schemaVersion: 1,
          allow: ['oauth2.googleapis.com', 'www.googleapis.com'],
        }),
      );
      expect((await connect()).err).toContain('consent was declined');
      expect(callbackStatuses.at(-1)).toBe(400);
      expect(exchangeCount).toBe(0);
      expect(existsSync(session)).toBe(false);

      mode = 'wrong-state';
      const count = callbackStatuses.length;
      const mismatched = inst.spawnRaw(['calendar', 'connect', '--confirm']);
      await until(() => callbackStatuses.length > count);
      expect(callbackStatuses.at(-1)).toBe(400);
      mismatched.kill('SIGINT');
      expect(await mismatched.exited).toBe(1);
      expect(exchangeCount).toBe(0);
      expect(existsSync(session)).toBe(false);

      mode = 'cancel';
      authorize = undefined;
      const cancelled = inst.spawnRaw(['calendar', 'connect', '--confirm']);
      await until(() => authorize !== undefined);
      cancelled.kill('SIGINT');
      expect(await cancelled.exited).toBe(1);
      expect(exchangeCount).toBe(0);
      expect(existsSync(session)).toBe(false);

      mode = 'broad';
      expect((await connect()).err).toContain('did not return exactly the required');
      expect(existsSync(session)).toBe(false);
      expect(exchangeCount).toBe(1);

      mode = 'allow';
      writeFileSync(mixedDns, '');
      try {
        expect((await connect()).err).toContain('authorization could not be saved');
        expect(exchangeCount).toBe(1);
        expect(existsSync(session)).toBe(false);
      } finally {
        rmSync(mixedDns);
      }
      const previousDebug = process.env.NODE_DEBUG;
      const countBeforeDebug = callbackStatuses.length;
      const browserBeforeDebug = authorization();
      try {
        process.env.NODE_DEBUG = 'http';
        expect((await connect()).err).toContain('Disable native HTTP debugging');
      } finally {
        if (previousDebug === undefined) delete process.env.NODE_DEBUG;
        else process.env.NODE_DEBUG = previousDebug;
      }
      expect(callbackStatuses).toHaveLength(countBeforeDebug);
      expect(authorization()).toBe(browserBeforeDebug);
      expect(exchangeCount).toBe(1);
      const connected = await connect();
      expect(connected.code, connected.out + connected.err).toBe(0);
      expect(connected.out).toContain('authorization saved');
      expect(authorization()?.get('scope')).toBe(scope);
      expect(authorization()?.get('access_type')).toBe('offline');
      expect(authorization()?.get('prompt')).toBe('consent select_account');
      expect(authorization()?.get('code_challenge_method')).toBe('S256');
      expect(authorization()?.get('state')).toMatch(/^[a-zA-Z0-9_-]{43}$/);
      const redirect = new URL(authorization()?.get('redirect_uri') ?? '');
      expect([redirect.protocol, redirect.hostname, redirect.pathname]).toEqual([
        'http:',
        '127.0.0.1',
        '/',
      ]);
      expect(statSync(session).mode & 0o777).toBe(0o600);
      const persistentDir = join(inst.xdg, 'muffin', 'secrets');
      // The existing extended workflow passes this lane through to Vitest.
      if (process.env.LANE === 'macos-acceptance') {
        assertCaseInsensitive(dirname(session));
        assertCaseInsensitive(persistentDir);
      }
      const configPath = join(inst.home, 'config.json');
      const savedConfig = readFileSync(configPath, 'utf8');
      const privateState = readFileSync(session, 'utf8');
      const persistentNames = readdirSync(persistentDir).sort();
      try {
        for (const name of ['google_calendar_oauth_session', 'Google_Calendar_OAuth_Session']) {
          const config = JSON.parse(savedConfig);
          config.provider.apiKeyRef = `secret://${name}`;
          writeFileSync(configPath, JSON.stringify(config));
          const diagnostic = await run(['doctor']);
          expect(diagnostic.code).toBe(2);
          expect(diagnostic.out).toContain('reserved for the agenda');
          const reserved = await run(['secret', 'set', name], 'fixture ordinary value');
          expect(reserved.code).toBe(78);
          expect(reserved.err).toContain('muffin calendar connect');
        }
      } finally {
        writeFileSync(configPath, savedConfig);
      }
      expect(readFileSync(session, 'utf8') === privateState).toBe(true);
      expect(readdirSync(persistentDir).sort()).toEqual(persistentNames);
      expect((await run(['calendar', 'status'])).out).toContain('authorization saved');
      expect((await run(['model', 'embed', 'off'])).code).toBe(0);
      const gateway = await inst.gateway();
      try {
        await gateway.waitFor(/muffin gateway/);
        await turn('Synthetic owner agenda');
        expect(agendas).toEqual(['initial']);

        expire();
        const debug = await overlappingRead('http').finished;
        expect(debug.exit).toBe(1);
        expect(debug.output).toContain('authorization could not be used');
        for (const value of confidential) expect(debug.output).not.toContain(value);
        expect(refreshCount).toBe(0);
        expect((await run(['calendar', 'status'])).out).toContain('will try renewal');
        await turn('Synthetic owner agenda');
        expect(agendas).toEqual(['initial', 'renewed']);
        expect(refreshCount).toBe(1);

        expire();
        mode = 'rotate-refresh';
        const renewing = turn('Synthetic owner agenda');
        let otherReader: ReturnType<typeof overlappingRead> | undefined;
        try {
          await until(() => release !== undefined);
          const other = overlappingRead();
          otherReader = other;
          await until(other.entered);
        } finally {
          releaseResponse();
        }
        try {
          await renewing;
          const outcome = await otherReader?.finished;
          expect(outcome?.exit, outcome?.output).toBe(0);
          expect(outcome?.output).toContain('Synthetic owner agenda');
          for (const value of confidential) expect(outcome?.output).not.toContain(value);
        } finally {
          otherReader?.child.kill();
        }
        expect(agendas).toHaveLength(4);
        expect(refreshCount).toBe(2);
        expect(JSON.parse(readFileSync(session, 'utf8')).refresh === rotated).toBe(true);

        expire();
        mode = 'refuse-refresh';
        await turn('authorization could not be used', 1);
        expect((await run(['calendar', 'status'])).out).toContain('needs reconnection');
        expect(agendas).toHaveLength(4);
        expect(refreshCount).toBe(3);
        await turn('authorization could not be used', 1);
        expect(refreshCount).toBe(3);

        mode = 'allow';
        expect((await connect()).code).toBe(0);
        expire();
        mode = 'hold-refresh';
        release = undefined;
        const pending = turn('No calendar is selected', 1);
        try {
          await until(() => release !== undefined);
          await disconnect();
        } finally {
          releaseResponse();
        }
        await pending;
        expect(existsSync(session)).toBe(false);
        expect(agendas).toHaveLength(4);
        await turn('No calendar is selected', 1);
        expect(refreshCount).toBe(4);

        await select();
        mode = 'hold-exchange';
        release = undefined;
        const late = connect();
        try {
          await until(() => release !== undefined);
          await disconnect();
        } finally {
          releaseResponse();
        }
        expect((await late).err).toContain('authorization changed');
        expect(existsSync(session)).toBe(false);
        expect(agendas).toHaveLength(4);
        expect((await run(['calendar', 'status'])).out).toContain('No calendar is selected');
        expect(errors).toEqual([]);
        expect(callbackStatuses.length).toBeGreaterThan(3);
        const traces = join(inst.home, 'traces');
        const diagnostic = [
          JSON.stringify(inst.provider.requests),
          gateway.stderr() + gateway.stdout(),
          ...readdirSync(traces).map((file) => readFileSync(join(traces, file), 'utf8')),
        ].join('');
        for (const value of [
          ...confidential,
          scope,
          authorization()?.get('state'),
          authorization()?.get('code_challenge'),
        ]) {
          if (value) expect(diagnostic).not.toContain(value);
        }
      } finally {
        await gateway.stop();
      }
    } finally {
      await inst.cleanup();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
