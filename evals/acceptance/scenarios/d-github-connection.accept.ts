import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { writeSecret } from '../../../core/config/config.js';
import type { ConnectionActor, ConnectionProvider } from '../../../core/connections/controller.js';
import type { GithubBrowserConsent } from '../../../core/github/connection.js';
import { install, until } from '../harness.js';
import { callbackQuery, startFakeTelegram } from '../telegram.js';

const repository = 'fixture-owner/fixture-repo';
const credential = 'github-connection-acceptance-only';
const owner = { id: 432123 };
const actor: ConnectionActor = {
  key: `telegram:${owner.id}`,
  isCurrentOwnerDm: () => true,
};

it('keeps browser consent separate from the compiled gateway owner controls', async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (
      req.method !== 'GET' ||
      req.url !== `/repos/${repository}` ||
      req.headers.authorization !== `Bearer ${credential}`
    ) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 42, full_name: repository }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fixture = new URL('../fixtures/github-fetch.mjs', import.meta.url);
  const telegram = await startFakeTelegram();
  try {
    const inst = await install({
      compiled: true,
      env: {
        MUFFIN_EXEC_LOCAL: '0',
        MUFFIN_GITHUB_FIXTURE: apiBase,
        NODE_OPTIONS: `--import=${fixture.href}`,
      },
      main: () => ({ text: 'The service card should never invoke a model.' }),
    });
    try {
      const run = async (args: string[], stdin?: string) => {
        const result = await inst.muffin(args, stdin);
        expect(result.code, result.err).toBe(0);
        expect(result.out + result.err).not.toContain(credential);
        return result.out;
      };
      writeFileSync(
        join(inst.home, 'rot', 'egress.json'),
        JSON.stringify({ schemaVersion: 1, allow: ['api.github.com'] }),
      );
      // This fixture has two processes with distinct XDG environments.
      writeSecret('github_read_token', credential, inst.home);
      await run(['secret', 'set', 'telegram_token'], '123:fixture-only');
      await run([
        'surface',
        'enable',
        'telegram',
        '--api-base',
        telegram.url,
        '--owner',
        String(owner.id),
      ]);
      const gateway = await inst.gateway();

      const controllerUrl = new URL(
        '../../../dist/core/connections/controller.js',
        import.meta.url,
      );
      const githubUrl = new URL('../../../dist/core/github/connection.js', import.meta.url);
      const {
        createConnectionController,
      }: typeof import('../../../core/connections/controller.js') = await import(
        controllerUrl.href
      );
      const { githubConnectionProvider }: typeof import('../../../core/github/connection.js') =
        await import(githubUrl.href);

      const production = createConnectionController([githubConnectionProvider(inst.home)]);
      expect(production.describe).toEqual([{ id: 'github', browserConsentAvailable: false }]);
      expect(
        await production.handle(actor, 'github', { kind: 'begin', resource: repository }),
      ).toEqual({
        state: 'unavailable',
        detail: 'GitHub browser authorization is not configured on this Muffin Home.',
      });
      expect(requests).toEqual([]);

      let now = 1;
      let consent: Awaited<ReturnType<ReturnType<GithubBrowserConsent['prepare']>>> = {
        kind: 'pending',
      };
      const provider: GithubBrowserConsent = {
        appSlug: 'synthetic-fixture',
        prepare: (selected) => {
          expect(selected).toBe(repository);
          return async () => consent;
        },
      };
      const second: ConnectionProvider = {
        id: 'fixture-calendar',
        browserConsentAvailable: false,
        handle: async () => ({ state: 'configured', resource: 'synthetic calendar' }),
      };
      const controller = createConnectionController([
        githubConnectionProvider(inst.home, provider, () => now),
        second,
      ]);
      expect(await controller.handle(actor, second.id, { kind: 'status' })).toEqual({
        state: 'configured',
        resource: 'synthetic calendar',
      });

      async function begin() {
        const result = await controller.handle(actor, 'github', {
          kind: 'begin',
          resource: repository,
        });
        if (result?.state !== 'awaiting-consent')
          throw new Error('Expected a pending fixture request');
        expect(result.resource).toBe(repository);
        expect(result.consentUrl).toBe(
          'https://github.com/apps/synthetic-fixture/installations/new',
        );
        return result;
      }
      const finish = (requestId: string) =>
        controller.handle(actor, 'github', { kind: 'complete', requestId });

      // The in-process compiled controller may only use the same synthetic API as the gateway.
      const fetchFixture = globalThis.fetch;
      vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== 'https://api.github.com') throw new Error('Unexpected fixture origin');
        return fetchFixture(new URL(url.pathname, apiBase), init);
      });
      try {
        const waiting = await begin();
        expect(await finish(waiting.requestId)).toEqual(waiting);
        expect(
          await controller.handle(actor, 'github', {
            kind: 'cancel',
            requestId: waiting.requestId,
          }),
        ).toEqual({ state: 'cancelled' });
        expect(await finish(waiting.requestId)).toEqual({ state: 'expired' });

        const expired = await begin();
        now = expired.expiresAt;
        expect(await finish(expired.requestId)).toEqual({ state: 'expired' });
        expect(requests).toEqual([]);

        consent = { kind: 'denied' };
        expect(await finish((await begin()).requestId)).toEqual({ state: 'cancelled' });
        expect(requests).toEqual([]);

        consent = { kind: 'granted', repositoryId: 42 };
        const stale = await begin();
        await run(['github', 'disconnect']);
        expect(await finish(stale.requestId)).toMatchObject({ state: 'failed' });
        expect(requests).toEqual([]);

        const approved = await begin();
        expect(await finish(approved.requestId)).toEqual({
          state: 'verified',
          resource: repository,
        });
        expect(await finish(approved.requestId)).toEqual({ state: 'expired' });
      } finally {
        vi.unstubAllGlobals();
      }

      const tap = async (data: string, user = owner) => {
        const update = callbackQuery(user, data, {
          chatId: owner.id,
          messageId: 41,
          text: 'Synthetic service card',
        });
        const query = update.callback_query as { id: string };
        telegram.deliver(update);
        const response = () =>
          telegram
            .sent()
            .find(
              (call) =>
                call.method === 'answerCallbackQuery' &&
                call.payload.callback_query_id === query.id,
            )?.payload;
        await until(() => response() !== undefined);
        return response();
      };

      expect((await tap('svc:github:status'))?.text).toContain('configurato');
      expect((await tap('svc:github:disconnect', { id: 1 }))?.text).toBeUndefined();
      // A verb alone was never a receipt for a button on this message.
      for (const verb of ['verify', 'disconnect']) {
        expect((await tap(`svc:github:${verb}`))?.text).toContain('scheda');
      }
      expect(requests).toEqual([`GET /repos/${repository}`]);
      expect((await tap('svc:github:status'))?.text).toContain('configurato');

      await tap('view:github');
      const keyboard = () =>
        telegram
          .sent()
          .find(
            ({ payload }) =>
              payload.message_id === 41 &&
              JSON.stringify(payload.reply_markup ?? '').includes('Verifica accesso'),
          )?.payload.reply_markup as
          | { inline_keyboard: { text: string; callback_data: string }[][] }
          | undefined;
      await until(() => !!keyboard());
      const button = keyboard()
        ?.inline_keyboard.flat()
        .find((b) => b.text === 'Verifica accesso');
      if (!button) throw new Error('Missing GitHub access check');
      expect((await tap(button.callback_data))?.text).toContain('in corso');
      await until(() =>
        telegram
          .messages()
          .some((m) => m.chatId === owner.id && m.text.includes('GitHub · Accesso verificato')),
      );
      await tap(button.callback_data);
      expect(requests).toEqual([`GET /repos/${repository}`, `GET /repos/${repository}`]);
      expect(await production.handle(actor, 'github', { kind: 'disconnect' })).toEqual({
        state: 'disconnected',
      });
      expect((await tap('svc:github:status'))?.text).toContain('scollegato da questa Home');
      expect(inst.provider.main()).toEqual([]);
      expect(JSON.stringify(telegram.sent())).not.toContain(credential);
      expect(gateway.stdout() + gateway.stderr()).not.toContain(credential);
    } finally {
      await inst.cleanup();
    }
  } finally {
    await telegram.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
