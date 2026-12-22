import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install, until } from '../harness.js';

const account = 'mailbox@fixture.example';
const other = 'other@fixture.example';
const profile = '/gmail/v1/users/me/profile';
const mailbox = `/gmail/v1/users/${encodeURIComponent(account)}/messages`;
const token = 'synthetic-gmail-credential';
const excluded = [
  'fixture-body',
  'fixture-attachment',
  'fixture-subject',
  'fixture-page',
  'fixture-raw-error',
];
const row = (id: string) => ({
  id,
  snippet: excluded[0],
  payload: {
    body: { data: excluded[0], attachmentId: excluded[1] },
    headers: [
      { name: 'From', value: 'Fixture sender <sender@fixture.example>' },
      { name: 'Date', value: 'Tue, 14 Nov 2023 22:13:20 +0000' },
      { name: 'Subject', value: excluded[2] },
    ],
  },
});

type Reply = (data: unknown, status?: number, location?: string) => void;
const sample = (ids: string[], hasNext = false) => ({
  messages: ids.map((id) => ({ id })),
  ...(hasNext ? { nextPageToken: excluded[3] } : {}),
});

async function checkGmailMetadata(debug: string) {
  const requests: { method: string | undefined; url: URL; bearerMatches: boolean }[] = [];
  const normal = (url: URL, reply: Reply) => {
    if (url.pathname === profile) reply({ emailAddress: account.toUpperCase() });
    else if (url.pathname === mailbox) reply(sample(['message-1']));
    else reply(row(url.pathname.split('/').at(-1) ?? ''));
  };
  let respond: typeof normal = debug ? (_url, reply) => reply({}, 503) : normal;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const bearerMatches = request.headers.authorization === `Bearer ${token}`;
    requests.push({ method: request.method, url, bearerMatches });
    const reply: Reply = (data, status = 200, location) => {
      if (location) response.setHeader('location', location);
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    };
    if (
      request.method !== 'GET' ||
      !bearerMatches ||
      (url.pathname !== profile &&
        url.pathname !== mailbox &&
        !url.pathname.startsWith(`${mailbox}/`))
    ) {
      reply({}, 400);
      return;
    }
    respond(url, reply);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const fixture = new URL('../fixtures/gmail-fetch.mjs', import.meta.url);
  try {
    const inst = await install({
      compiled: true,
      env: {
        MUFFIN_EXEC_LOCAL: '0',
        MUFFIN_GMAIL_FIXTURE: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        NODE_DEBUG: debug,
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
          return { text: 'Fixture Gmail checked.' };
        if (!request.tools.includes('gmail_metadata')) {
          return {
            tool: {
              name: 'capability_search',
              args: { query: 'gmail email metadata', max_results: 1 },
            },
          };
        }
        const asksForOtherAccount = JSON.stringify(
          request.messages.findLast((message) => message.role === 'user')?.content,
        ).includes('OTHER-MAILBOX');
        return {
          tool: { name: 'gmail_metadata', args: asksForOtherAccount ? { email: other } : {} },
        };
      },
    });

    const run = async (args: string[], stdin?: string) => {
      const result = await inst.muffin(args, stdin);
      expect(result.out + result.err).not.toContain(token);
      return result;
    };
    const turn = async (
      fragment: string,
      isError = 0,
      ask = 'Show a few Gmail metadata records',
    ) => {
      const result = await run(['run', '--timeout', '30', ask]);
      expect(result.code, result.out + result.err).toBe(0);
      expect(result.out).toContain('Fixture Gmail checked.');
      const tool = inst.db(
        (db) =>
          db
            .prepare(
              "SELECT content, is_error, tier FROM turn_tool_calls WHERE tool = 'gmail_metadata' ORDER BY rowid DESC LIMIT 1",
            )
            .get() as { content: string; is_error: number; tier: number },
      );
      expect(tool).toMatchObject({
        content: expect.stringContaining(fragment),
        is_error: isError,
        tier: isError ? 0 : 3,
      });
      expect(JSON.stringify(inst.provider.main().at(-1)?.messages)).toContain(
        JSON.stringify(fragment).slice(1, -1),
      );
      for (const value of [token, ...excluded]) expect(tool.content).not.toContain(value);
      return tool.content;
    };
    const select = async () => {
      const result = await run(['gmail', 'select', account]);
      expect(result.code).toBe(0);
      expect(result.out).toContain('selected locally');
    };
    const disconnect = async () => {
      const result = await run(['gmail', 'disconnect']);
      expect(result.code).toBe(0);
      expect(result.out).toContain('disconnected');
    };
    const routes = (start: number) => requests.slice(start).map(({ url }) => url.pathname);

    try {
      expect((await run(['gmail', 'status'])).out).toContain('No Gmail account is selected');
      expect((await run(['gmail', 'select', 'me'])).code).toBe(78);
      expect((await run(['model', 'embed', 'off'])).code).toBe(0);
      const gateway = await inst.gateway();
      try {
        await gateway.waitFor(/muffin gateway/);
        await turn('No Gmail account is selected', 1);
        await select();
        await turn('disabled by the Muffin egress policy', 1);
        const egress = join(inst.home, 'rot', 'egress.json');
        writeFileSync(
          egress,
          JSON.stringify({ schemaVersion: 1, allow: ['gmail.googleapis.com'] }),
        );
        const missing = await run(['connections', '--json']);
        expect(missing.code).toBe(1);
        expect(JSON.parse(missing.out).connections).toContainEqual(
          expect.objectContaining({ provider: 'gmail', state: 'needs-consent' }),
        );
        expect(missing.out).not.toContain(account);
        if (!debug) await turn('credential is missing', 1);
        await turn('takes no arguments', 1, 'Show Gmail metadata for OTHER-MAILBOX');
        expect(requests).toHaveLength(0);
        expect((await run(['secret', 'set', 'gmail_metadata_token'], token)).code).toBe(0);
        const status = (await run(['gmail', 'status'])).out;
        expect(status).toContain(account);
        expect(status).toContain('configured locally. Access is checked on read.');
        const doctor = (await run(['doctor'])).out;
        expect(doctor).toContain('Gmail metadata configured locally');
        expect(doctor).not.toContain(account);

        if (debug) {
          const warning = 'Disable Node HTTP and HTTPS debugging before reading Gmail metadata.';
          expect(await turn(warning, 1)).toBe(warning);
          expect(requests).toHaveLength(0);
          return;
        }

        const success = await turn('"messageId":"message-1"');
        expect(success).toContain('"declaredDate":"Tue, 14 Nov 2023 22:13:20 +0000"');
        expect(success).toContain('"fromAddress":"sender@fixture.example"');
        expect(success).toContain('"complete":true');
        expect(success).not.toContain('Fixture sender');
        expect(routes(0)).toEqual([profile, mailbox, `${mailbox}/message-1`]);
        expect(Object.fromEntries(requests[0]?.url.searchParams ?? [])).toEqual({
          fields: 'emailAddress',
        });
        expect(Object.fromEntries(requests[1]?.url.searchParams ?? [])).toEqual({
          maxResults: '5',
          fields: 'messages(id),nextPageToken',
        });
        expect([...(requests[2]?.url.searchParams ?? [])]).toEqual([
          ['format', 'metadata'],
          ['metadataHeaders', 'From'],
          ['metadataHeaders', 'Date'],
          ['fields', 'id,payload(headers(name,value))'],
        ]);

        const beforeCheck = requests.length;
        const check = await run(['gmail', 'status', '--verify']);
        expect(check.code, check.err).toBe(0);
        expect(check.out).toContain('Gmail profile matches');
        expect(check.out).not.toContain(account);
        expect(routes(beforeCheck)).toEqual([profile]);
        expect(requests.at(-1)?.url.searchParams.get('fields')).toBe('emailAddress');
        const tokenPath = join(inst.xdg, 'muffin', 'secrets', 'gmail_metadata_token');
        respond = (url, reply) => {
          writeFileSync(tokenPath, 'new-synthetic-gmail-credential');
          normal(url, reply);
        };
        try {
          const stale = await run(['gmail', 'status', '--verify']);
          expect(stale.code).toBe(1);
          expect(stale.err).toContain('credential');
          expect(stale.out).not.toContain('matches');
        } finally {
          writeFileSync(tokenPath, token);
        }
        respond = (url, reply) => {
          if (url.pathname === profile) reply({ emailAddress: other });
          else normal(url, reply);
        };
        let count = requests.length;
        const mismatch = await run(['gmail', 'status', '--verify']);
        expect(mismatch.code).toBe(1);
        expect(mismatch.err).toContain('belongs to a different account');
        expect(routes(count)).toEqual([profile]);
        count = requests.length;
        await turn('belongs to a different account', 1);
        expect(routes(count)).toEqual([profile]);

        respond = (url, reply) => {
          if (url.pathname === mailbox)
            reply(sample(['message-1', 'deleted', '../unlisted', 'x', 'y', 'six'], true));
          else if (url.pathname.endsWith('/deleted')) reply({ error: excluded[4] }, 404);
          else normal(url, reply);
        };
        count = requests.length;
        const partial = await turn('"complete":false');
        expect(partial).toContain('"moreAvailable":true');
        expect(partial).toContain('"unreadableMessages":2');
        expect(routes(count)).toEqual([
          profile,
          mailbox,
          ...['message-1', 'deleted', 'x', 'y'].map((id) => `${mailbox}/${id}`),
        ]);

        respond = (url, reply) => {
          if (url.pathname === mailbox) reply({});
          else normal(url, reply);
        };
        expect(await turn('"messages":[]')).toContain('"complete":true');

        respond = (url, reply) => {
          if (url.pathname === mailbox) reply(sample(['message-1', 'denied']));
          else if (url.pathname.endsWith('/denied'))
            reply({ error: `${excluded[4]} ${token}` }, 403);
          else normal(url, reply);
        };
        expect(await turn('Gmail refused metadata access', 1)).not.toContain(
          'sender@fixture.example',
        );

        respond = (url, reply) => {
          if (url.pathname === profile) reply({ error: token }, 401);
          else normal(url, reply);
        };
        count = requests.length;
        await turn('expired or rejected', 1);
        expect(routes(count)).toEqual([profile]);

        respond = (url, reply) => {
          if (url.pathname === mailbox) reply({}, 302, 'https://different.fixture.example/handoff');
          else normal(url, reply);
        };
        count = requests.length;
        await turn('Gmail is unavailable', 1);
        expect(routes(count)).toEqual([profile, mailbox]);

        let release: (() => void) | undefined;
        respond = (url, reply) => {
          if (url.pathname === mailbox) release = () => reply(sample(['stale-message']));
          else normal(url, reply);
        };
        count = requests.length;
        const pending = turn('selection changed during the read', 1);
        try {
          await until(() => release !== undefined, 8_000);
          await disconnect();
          await select();
        } finally {
          release?.();
        }
        await pending;
        expect(routes(count)).toEqual([profile, mailbox]);

        let releaseLast: (() => void) | undefined;
        respond = (url, reply) => {
          if (url.pathname === mailbox) reply(sample(['stale-message']));
          else if (url.pathname.endsWith('/stale-message')) {
            releaseLast = () => reply(row('stale-message'));
          } else normal(url, reply);
        };
        count = requests.length;
        const finalRead = turn('No Gmail account is selected', 1);
        try {
          await until(() => releaseLast !== undefined, 8_000);
          await disconnect();
        } finally {
          releaseLast?.();
        }
        await finalRead;
        expect(routes(count)).toEqual([profile, mailbox, `${mailbox}/stale-message`]);

        count = requests.length;
        expect((await run(['gmail', 'status'])).out).toContain('No Gmail account is selected');
        await turn('No Gmail account is selected', 1);
        expect(routes(count)).toEqual([]);
        expect(requests.every((request) => request.method === 'GET' && request.bearerMatches)).toBe(
          true,
        );
        for (const content of [
          JSON.stringify(inst.provider.requests),
          gateway.stderr() + gateway.stdout(),
          ...readdirSync(join(inst.home, 'traces')).map((file) =>
            readFileSync(join(inst.home, 'traces', file), 'utf8'),
          ),
        ]) {
          for (const value of [token, ...excluded, 'stale-message', 'different.fixture.example']) {
            expect(content).not.toContain(value);
          }
        }
      } finally {
        await gateway.stop();
      }
    } finally {
      await inst.cleanup();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it.each(['', 'http', 'https'])(
  'Gmail metadata on the compiled gateway (%j)',
  checkGmailMetadata,
  90_000,
);
