import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install, until } from '../harness.js';
import { callbackQuery, privateMessage, startFakeTelegram } from '../telegram.js';

it.each(['gmail', 'calendar'] as const)(
  'checks a selected %s service once from a paired card and reports the observed state privately',
  async (provider) => {
    const account = 'profile@fixture.example';
    const calendar = provider === 'calendar';
    const serviceName = calendar ? 'Google Calendar' : 'Gmail';
    const zone = 'Europe/Rome';
    const select = calendar
      ? ['calendar', 'select', account, '--timezone', zone]
      : ['gmail', 'select', account];
    const success = calendar
      ? { kind: 'calendar#events', accessRole: 'owner', timeZone: zone }
      : { emailAddress: account };
    const root = mkdtempSync(join(tmpdir(), 'muffin-card-fixture-'));
    const token = 'synthetic-profile-only';
    const owner = { id: 4242, name: 'Owner' };
    const tg = await startFakeTelegram();
    const requests: string[] = [];
    let result = 200;
    let delay = false;
    let release: (() => void) | undefined;
    const server = createServer((request, response) => {
      requests.push(request.method + ' ' + request.url);
      const code = request.headers.authorization === 'Bearer ' + token ? result : 403;
      const finish = () => {
        if (response.writableEnded) return;
        response
          .writeHead(code, { 'content-type': 'application/json' })
          .end(JSON.stringify(code === 200 ? success : { error: 'private-provider-diagnostic' }));
      };
      if (delay) release = finish;
      else finish();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const transport = new URL(`../fixtures/${provider}-fetch.mjs`, import.meta.url);
      const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const clock = join(root, 'clock');
      writeFileSync(clock, '2026-03-28T23:30:00Z');
      const inst = await install({
        compiled: true,
        env: {
          MUFFIN_EXEC_LOCAL: '0',
          ...(calendar
            ? {
                MUFFIN_CALENDAR_FIXTURE: origin,
                MUFFIN_CALENDAR_FIXTURE_CLOCK: clock,
                MUFFIN_CALENDAR_FIXTURE_MIXED_DNS: join(root, 'mixed'),
              }
            : { MUFFIN_GMAIL_FIXTURE: origin }),
          NODE_OPTIONS: '--import=' + transport.href,
        },
        main: () => ({ text: 'Checking a service never calls the model.' }),
      });
      try {
        const run = async (args: string[], input?: string) => {
          const response = await inst.muffin(args, input);
          expect(response.code, response.err).toBe(0);
        };
        writeFileSync(
          join(inst.home, 'rot', 'egress.json'),
          JSON.stringify({
            schemaVersion: 1,
            allow: [calendar ? 'www.googleapis.com' : 'gmail.googleapis.com'],
          }),
        );
        await run(select);
        // C9: Calendar's only credential is the OAuth session bound to
        // the selection; Gmail keeps its metadata token.
        const installCalendarSession = async () => {
          const client = {
            client_id: 'fixture.apps.googleusercontent.com',
            client_secret: 'fixture',
          };
          await run(
            ['secret', 'set', 'google_calendar_desktop_client'],
            JSON.stringify({ installed: client }),
          );
          const selection = JSON.parse(
            readFileSync(join(inst.home, 'calendar-agenda.json'), 'utf8'),
          );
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
        if (calendar) await installCalendarSession();
        else await run(['secret', 'set', 'gmail_metadata_token'], token);
        await run(['secret', 'set', 'telegram_token'], '123456:fixture-only');
        await run([
          'surface',
          'enable',
          'telegram',
          '--api-base',
          tg.url,
          '--owner',
          String(owner.id),
        ]);
        const gateway = await inst.gateway();
        try {
          await gateway.waitFor(/muffin gateway/, 20_000);
          tg.deliver(privateMessage(owner, '/connettori'));
          const menu = () =>
            tg
              .sent()
              .find(({ payload }) =>
                JSON.stringify(payload.reply_markup ?? '').includes(`view:${provider}`),
              );
          await until(() => !!menu()?.messageId);
          const id = menu()?.messageId;
          if (!id) throw new Error('Missing message receipt');
          const press = async (data: string, messageId = id, from = owner) => {
            const tap = callbackQuery(from, data, {
              chatId: owner.id,
              messageId,
              text: serviceName,
            });
            const cbid = (tap.callback_query as { id: string }).id;
            tg.deliver(tap);
            const acknowledgement = () =>
              tg
                .sent()
                .find(
                  ({ method, payload }) =>
                    method === 'answerCallbackQuery' && payload.callback_query_id === cbid,
                );
            await until(() => acknowledgement() !== undefined);
            return acknowledgement()?.payload.text;
          };
          const card = async () => {
            const start = tg.sent().length;
            await press(`view:${provider}`);
            const rendered = () =>
              tg
                .sent()
                .slice(start)
                .find(
                  ({ payload }) =>
                    payload.message_id === id &&
                    String(payload.text).includes(`${serviceName} · Collegato (da verificare)`),
                );
            await until(() => rendered() !== undefined);
            const buttons = rendered()?.payload.reply_markup as {
              inline_keyboard: { text: string; callback_data: string }[][];
            };
            const check = buttons.inline_keyboard.flat().find((b) => b.text === 'Verifica accesso');
            if (!check) throw new Error('The configured service has no check button');
            expect(Buffer.byteLength(check.callback_data)).toBeLessThanOrEqual(64);
            return check.callback_data;
          };
          const observed = (text: string) =>
            tg.messages().filter((m) => m.chatId === owner.id && m.text.includes(text)).length;
          const old = await card();
          expect(await press(old, id, { id: 333, name: 'Visitor' })).toBeUndefined();
          await press(old, id + 1);
          await run(select); // same label, new selection
          if (calendar) await installCalendarSession(); // re-selecting cleared the session
          await press(old);
          expect(requests).toEqual([]);

          const first = await card();
          expect(first).not.toBe(old);
          delay = true;
          await press(first);
          await until(() => !!release);
          // The slow service cannot hold the next callback or consume a second check.
          await press(first);
          expect(requests).toHaveLength(1);
          if (calendar) {
            const [method, path] = (requests[0] ?? '').split(' ');
            expect(method).toBe('GET');
            const url = new URL(path ?? '', origin);
            expect(url.pathname).toBe(
              `/calendar/v3/calendars/${encodeURIComponent(account)}/events`,
            );
            expect(url.searchParams.get('fields')).toBe('kind,timeZone,accessRole');
            expect(url.searchParams.get('maxResults')).toBe('1');
          } else {
            expect(requests).toEqual(['GET /gmail/v1/users/me/profile?fields=emailAddress']);
          }
          delay = false;
          release?.();
          await until(() => observed(`${serviceName} · Accesso verificato`) === 1);
          await press(first);
          expect(requests).toHaveLength(1);
          for (const [status, text] of [
            [401, `${serviceName} · Autorizzazione richiesta`],
            [503, `${serviceName} · Verifica non riuscita`],
          ] as const) {
            result = status;
            const data = await card();
            await press(data);
            await until(() => observed(text) === 1);
          }
          expect(requests).toHaveLength(3);
          expect(new Set(requests).size).toBe(1);

          // Guided disconnect: ticketed ask, explicit confirm, receipt.
          await card();
          const detail = tg
            .sent()
            .filter(({ payload }) => String(payload.text).includes('Scollega da Muffin'))
            .at(-1);
          const detailButtons = detail?.payload.reply_markup as {
            inline_keyboard: { text: string; callback_data?: string; url?: string }[][];
          };
          const ask = detailButtons.inline_keyboard
            .flat()
            .find((b) => b.text === 'Scollega da Muffin')?.callback_data;
          if (!ask) throw new Error('The configured service has no disconnect button');
          expect(JSON.stringify(detailButtons)).toContain('myaccount.google.com/permissions');
          expect(await press(ask, id, { id: 333, name: 'Visitor' })).toBeUndefined();
          expect(observed('Ricevuta')).toBe(0);
          await press(ask);
          const confirmMessage = () =>
            tg
              .sent()
              .filter(({ payload }) => String(payload.text).includes(`Scollegare ${serviceName}`))
              .at(-1);
          await until(() => confirmMessage()?.messageId !== undefined);
          const confirmId = confirmMessage()?.messageId;
          const confirmButtons = confirmMessage()?.payload.reply_markup as {
            inline_keyboard: { text: string; callback_data?: string }[][];
          };
          const confirm = confirmButtons.inline_keyboard
            .flat()
            .find((b) => b.text === 'Conferma scollegamento')?.callback_data;
          if (!confirm || !confirmId) throw new Error('Missing disconnect confirmation');
          await press(confirm, id);
          expect(observed('Ricevuta')).toBe(0);
          await press(confirm, confirmId);
          await until(() => observed(`Ricevuta · ${serviceName} scollegato`) === 1);
          const after = await inst.muffin(['connections', '--json']);
          expect(JSON.parse(after.out).connections).toContainEqual(
            expect.objectContaining({ provider, state: 'disconnected' }),
          );
          expect(inst.provider.main()).toEqual([]);
          expect(tg.messages().every((m) => m.chatId === owner.id)).toBe(true);
          const output = JSON.stringify(tg.sent()) + gateway.stderr() + gateway.stdout();
          for (const secret of [token, account, 'private-provider-diagnostic'])
            expect(output).not.toContain(secret);
        } finally {
          release?.();
          await gateway.stop();
        }
      } finally {
        await inst.cleanup();
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
      await tg.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  90_000,
);
