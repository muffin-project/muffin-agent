import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install, until } from '../harness.js';
import { callbackQuery, privateMessage, startFakeTelegram } from '../telegram.js';

it('checks a selected profile once from a paired card and reports the observed state privately', async () => {
  const account = 'profile@fixture.example';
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
        .end(
          JSON.stringify(
            code === 200 ? { emailAddress: account } : { error: 'private-provider-diagnostic' },
          ),
        );
    };
    if (delay) release = finish;
    else finish();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const transport = new URL('../fixtures/gmail-fetch.mjs', import.meta.url);
    const inst = await install({
      compiled: true,
      env: {
        MUFFIN_EXEC_LOCAL: '0',
        MUFFIN_GMAIL_FIXTURE: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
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
          allow: ['gmail.googleapis.com'],
        }),
      );
      await run(['gmail', 'select', account]);
      await run(['secret', 'set', 'gmail_metadata_token'], token);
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
              JSON.stringify(payload.reply_markup ?? '').includes('view:gmail'),
            );
        await until(() => !!menu()?.messageId);
        const id = menu()?.messageId;
        if (!id) throw new Error('Missing message receipt');
        const press = async (data: string, messageId = id, from = owner) => {
          const tap = callbackQuery(from, data, { chatId: owner.id, messageId, text: 'Gmail' });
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
          await press('view:gmail');
          const rendered = () =>
            tg
              .sent()
              .slice(start)
              .find(
                ({ payload }) =>
                  payload.message_id === id && String(payload.text).includes('Gmail · Configurato'),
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
        await run(['gmail', 'select', account]); // same label, new selection
        await press(old);
        expect(requests).toEqual([]);

        const first = await card();
        expect(first).not.toBe(old);
        delay = true;
        await press(first);
        await until(() => !!release);
        // The slow service cannot hold the next callback or consume a second check.
        await press(first);
        expect(requests).toEqual(['GET /gmail/v1/users/me/profile?fields=emailAddress']);
        delay = false;
        release?.();
        await until(() => observed('Gmail · Accesso verificato') === 1);
        await press(first);
        expect(requests).toHaveLength(1);
        for (const [status, text] of [
          [401, 'Gmail · Autorizzazione richiesta'],
          [503, 'Gmail · Verifica non riuscita'],
        ] as const) {
          result = status;
          const data = await card();
          await press(data);
          await until(() => observed(text) === 1);
        }
        expect(requests).toHaveLength(3);
        expect(new Set(requests).size).toBe(1);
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
    await tg.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 90_000);
