import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { install, until } from '../harness.js';
import { callbackQuery, privateMessage, startFakeTelegram } from '../telegram.js';

const OWNER = { id: 4242, name: 'Fixture owner' };

describe('compiled Telegram · connection views', () => {
  it('opens the same owner-DM view from the native menu and conversational intent', async () => {
    const tg = await startFakeTelegram();
    const networkDir = mkdtempSync(join(tmpdir(), 'muffin-connection-views-'));
    const externalLog = join(networkDir, 'outbound.log');
    const networkFixture = new URL('../fixtures/connection-views-network.mjs', import.meta.url);
    const prompts = [
      { text: 'Collega GitHub', provider: 'github' },
      {
        text: 'Vorrei collegare il mio account per consultare il repository GitHub.',
        provider: 'github',
      },
      { text: 'Come posso abilitare la lettura dei metadati della mia Gmail?', provider: 'gmail' },
      { text: 'Dove collego il calendario?', provider: 'calendar' },
      { text: 'Quali connessioni MCP devo controllare?', provider: 'mcp' },
    ];
    const inst = await install({
      compiled: true,
      main: (request) => {
        const latest = request.messages.findLast((message) => message.role === 'user');
        const intent = prompts.find(({ text }) =>
          JSON.stringify(latest?.content ?? null).includes(text),
        );
        if (!intent || request.messages.at(-1)?.role === 'tool')
          return { text: 'Richiesta ricevuta.' };
        if (!request.tools.includes('open_view')) return { text: 'Vista assente.' };
        return {
          tool: { name: 'open_view', args: { view: 'connections', provider: intent.provider } },
        };
      },
      env: {
        MUFFIN_GATEWAY_TICK_MS: '200',
        MUFFIN_CONNECTION_VIEW_NETWORK_LOG: externalLog,
        NODE_OPTIONS: `--import=${networkFixture.href}`,
      },
    });
    try {
      const snapshot = await inst.muffin(['connections', 'status', '--json']);
      expect(snapshot.code, snapshot.err).toBe(0);
      expect(JSON.parse(snapshot.out)).toEqual({
        online: false,
        connections: ['github', 'gmail', 'calendar', 'mcp'].map((provider) =>
          expect.objectContaining({
            provider,
            state: 'disconnected',
            next: 'muffin ' + provider + ' --help',
          }),
        ),
      });
      const alias = await inst.muffin(['connettori']);
      expect(alias.code, alias.err).toBe(0);
      expect(alias.out).toContain('Access is unverified');
      expect((await inst.muffin(['connections', '--verify'])).code).toBe(78);
      const secret = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fixture-only');
      expect(secret.code, secret.err).toBe(0);
      const setup = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
      expect(setup.code, setup.err).toBe(0);
      const code = /\n\s{6}([A-Z0-9-]{4,})\n/.exec(setup.err)?.[1];
      if (!code) throw new Error('pairing code not displayed');
      const gw = await inst.gateway();
      try {
        await gw.waitFor(/muffin gateway/, 20_000);
        tg.deliver(privateMessage(OWNER, code));
        await until(() => tg.messages().some((m) => m.text.includes('Sei tu.')), 20_000);
        const menus = () => tg.sent().filter((call) => call.method === 'setMyCommands');
        await until(() => menus().length >= 2, 5_000).catch(() => {
          throw new Error(`native paired-DM Connections menu missing: ${JSON.stringify(menus())}`);
        });
        expect(
          menus().find(({ payload }) => JSON.stringify(payload.scope).includes('all_private_chats'))
            ?.payload.commands,
        ).not.toEqual(expect.arrayContaining([expect.objectContaining({ command: 'connettori' })]));
        expect(menus().at(-1)?.payload).toMatchObject({
          scope: { type: 'chat', chat_id: OWNER.id },
          commands: expect.arrayContaining([
            expect.objectContaining({ command: 'connetti' }),
            expect.objectContaining({ command: 'connettori' }),
          ]),
        });

        tg.deliver(privateMessage(OWNER, '/help'));
        const ownerHelp = () =>
          tg.messages().find(({ chatId, text }) => chatId === OWNER.id && text.includes('/stop'));
        await until(() => ownerHelp() !== undefined, 10_000);
        expect(ownerHelp()?.text).toContain('/connetti');
        expect(ownerHelp()?.text).not.toContain('/yolo');

        tg.deliver(privateMessage(OWNER, '/connetti'));
        const hub = () =>
          tg
            .sent()
            .find((call) =>
              JSON.stringify(call.payload.reply_markup ?? null).includes('view:github'),
            );
        await until(() => hub() !== undefined, 10_000);
        expect(hub()?.payload.reply_markup).toMatchObject({
          inline_keyboard: [
            ...['github', 'gmail', 'calendar', 'mcp'].map((provider) => [
              expect.objectContaining({
                callback_data: 'view:' + provider,
                text: expect.stringContaining('Non collegato'),
              }),
            ]),
            [
              expect.objectContaining({
                callback_data: 'view:auth:chatgpt',
                text: expect.stringContaining('ChatGPT'),
              }),
            ],
            [
              expect.objectContaining({
                callback_data: 'view:auth:xai',
                text: expect.stringContaining('xAI'),
              }),
            ],
          ],
        });
        const hubId = hub()?.messageId;
        if (!hubId) throw new Error('hub message has no confirmed message id');
        tg.deliver(
          callbackQuery(OWNER, 'view:github', {
            chatId: OWNER.id,
            messageId: hubId,
            text: 'Connettori',
          }),
        );

        const cards = () =>
          tg.sent().filter((call) => String(call.payload.text).includes('Cosa può fare Muffin:'));
        await until(() => cards().length === 1, 10_000);
        const menuCard = cards()[0]?.payload;
        expect(menuCard).toMatchObject({
          chat_id: OWNER.id,
          text: expect.stringContaining('Permessi da concedere: sola lettura, un solo repository'),
        });
        const callbackReply = (id: string) =>
          tg
            .sent()
            .find(
              ({ method, payload }) =>
                method === 'answerCallbackQuery' && payload.callback_query_id === id,
            )?.payload;
        const pressStatus = (sender: { id: number; name: string }) => {
          const update = callbackQuery(sender, 'svc:github:status', {
            chatId: OWNER.id,
            messageId: hubId,
            text: 'GitHub',
          });
          const { id } = update.callback_query as { id: string };
          tg.deliver(update);
          return id;
        };
        const ownerStatus = pressStatus(OWNER);
        await until(() => callbackReply(ownerStatus) !== undefined, 10_000);
        expect(callbackReply(ownerStatus)?.text).toBe('Il servizio è scollegato da questa Home.');
        expect(cards()).toHaveLength(1);
        expect(inst.provider.main()).toHaveLength(0);
        for (const [i, prompt] of prompts.entries()) {
          tg.deliver(privateMessage(OWNER, prompt.text));
          await until(() => cards().length === i + 2, 10_000);
          const card = cards().at(-1)?.payload;
          const setup = {
            github: 'Passo ancora manuale',
            gmail: 'gmail.metadata',
            calendar: 'calendar.events.owned.readonly',
            mcp: 'Nessun collegamento da chat per MCP',
          };
          expect(card?.text).toContain(setup[prompt.provider as keyof typeof setup]);
          if (prompt.provider === 'calendar') {
            // C9 with no registered Muffin client: exact hosts, one
            // blocked line, no fake connect button, no console link.
            expect(card?.text).toContain('www.googleapis.com e oauth2.googleapis.com');
            expect(card?.text).toContain('Collegamento in un tap non ancora disponibile');
            expect(JSON.stringify(card?.reply_markup ?? '')).not.toContain(
              'Collega Google Calendar',
            );
            expect(JSON.stringify(card?.reply_markup ?? '')).not.toContain(
              'console.cloud.google.com',
            );
          }
          expect(card?.text).toContain('Non collegato');
          expect(card?.text).not.toMatch(/muffin (secret|github|gmail|calendar|mcp) /);
          if (prompt.provider === 'github') expect(card?.text).toBe(menuCard?.text);
        }
        // Only catalog official links may appear as URL buttons.
        for (const { payload } of cards()) {
          const urls = [
            ...JSON.stringify(payload.reply_markup ?? '').matchAll(/"url":"([^"]+)"/g),
          ].map((match) => new URL(match[1] ?? '').hostname);
          for (const host of urls)
            expect(['github.com', 'console.cloud.google.com']).toContain(host);
        }
        expect(inst.db((db) => db.prepare('SELECT count(*) AS n FROM approvals').get())).toEqual({
          n: 0,
        });

        const foreign = { id: 9898, name: 'Other fixture user' };
        const foreignStatus = pressStatus(foreign);
        tg.deliver(privateMessage(foreign, '/help'));
        tg.deliver(privateMessage(foreign, '/connettori'));
        const foreignNavigation = callbackQuery(foreign, 'view:github', {
          chatId: foreign.id,
          messageId: hubId,
          text: 'Connettori',
        });
        tg.deliver(foreignNavigation);
        const groupCallbacks = [
          { id: 'fixture-group-navigation', data: 'view:github' },
          { id: 'fixture-group-status', data: 'svc:github:status' },
        ];
        for (const callback of groupCallbacks) {
          tg.deliver({
            callback_query: {
              ...callback,
              from: { id: OWNER.id, is_bot: false, first_name: OWNER.name },
              chat_instance: 'fixture-group',
              message: {
                message_id: hubId,
                date: Math.floor(Date.now() / 1000),
                chat: { id: -12345, type: 'supergroup', title: 'Fixture group' },
                text: 'Connettori',
              },
            },
          });
        }
        const rejectedCallbacks = [
          foreignStatus,
          (foreignNavigation.callback_query as { id: string }).id,
          ...groupCallbacks.map(({ id }) => id),
        ];
        await until(() => rejectedCallbacks.every((id) => callbackReply(id)), 10_000);
        for (const id of rejectedCallbacks) expect(callbackReply(id)?.text).toBeUndefined();
        expect(cards()).toHaveLength(prompts.length + 1);
        expect(tg.messages().filter(({ chatId }) => chatId !== OWNER.id)).toEqual([]);

        const groupText = '@muffin_test_bot Collega GitHub';
        tg.deliver({
          message: {
            message_id: 7050,
            date: Math.floor(Date.now() / 1000),
            chat: { id: -100_705, type: 'supergroup', title: 'Fixture group' },
            from: { id: OWNER.id, is_bot: false, first_name: OWNER.name },
            text: '/help@muffin_test_bot',
          },
        });
        await until(
          () =>
            tg
              .messages()
              .some(
                ({ chatId, text }) => chatId === -100_705 && text.includes('Richiesta ricevuta.'),
              ),
          10_000,
        );
        expect(
          tg
            .messages()
            .filter(({ chatId }) => chatId === -100_705)
            .map(({ text }) => text),
        ).not.toEqual(expect.arrayContaining([expect.stringContaining('/connettori')]));
        tg.deliver({
          message: {
            message_id: 7051,
            date: Math.floor(Date.now() / 1000),
            chat: { id: -100_705, type: 'supergroup', title: 'Fixture group' },
            from: { id: OWNER.id, is_bot: false, first_name: OWNER.name },
            text: groupText,
          },
        });
        await until(
          () =>
            tg
              .messages()
              .some(({ chatId, text }) => chatId === -100_705 && text.includes('Vista assente.')),
          10_000,
        );
        const groupRequest = inst.provider
          .main()
          .find((request) => request.transcript.includes(groupText));
        expect(groupRequest?.tools).toBeDefined();
        expect(groupRequest?.tools).not.toContain('open_view');
        expect(cards()).toHaveLength(prompts.length + 1);
        expect(existsSync(externalLog)).toBe(false);

        const legacyStart = tg.sent().length;
        tg.guasta('sendMessage', 400, 'RICH_MESSAGE_INVALID');
        tg.deliver(privateMessage(OWNER, '/connettori'));
        const legacyHub = () =>
          tg
            .sent()
            .slice(legacyStart)
            .find(
              ({ method, payload }) =>
                method === 'sendMessage' &&
                payload.rich_message === undefined &&
                JSON.stringify(payload.reply_markup ?? null).includes('view:github'),
            );
        await until(() => legacyHub() !== undefined, 10_000);
        expect(legacyHub()?.payload.text).toContain('Connettori\nScegli');
        const legacyHubId = legacyHub()?.messageId;
        if (legacyHubId === undefined) throw new Error('missing legacy hub message id');
        tg.guasta('editMessageText', 400, 'RICH_MESSAGE_INVALID');
        tg.deliver(
          callbackQuery(OWNER, 'view:github', {
            chatId: OWNER.id,
            messageId: legacyHubId,
            text: 'Connettori',
          }),
        );
        const legacyCard = () =>
          tg
            .sent()
            .slice(legacyStart)
            .find(
              ({ method, payload }) =>
                method === 'editMessageText' &&
                payload.message_id === legacyHubId &&
                payload.rich_message === undefined &&
                String(payload.text).includes('Nessuna verifica online'),
            );
        await until(() => legacyCard() !== undefined, 10_000);
        expect(legacyCard()?.payload.text).toContain('Passo ancora manuale');
        expect(legacyCard()?.payload.reply_markup).toEqual({
          inline_keyboard: [
            [
              {
                text: 'Crea credenziale su GitHub',
                url: 'https://github.com/settings/personal-access-tokens/new',
              },
            ],
            [{ text: 'Aggiorna stato', callback_data: 'view:github' }],
            [{ text: 'Connettori', callback_data: 'view:connections' }],
          ],
        });

        // A live refresh sees changes in this Home, even when a sibling entry is broken.
        const marker = join(networkDir, 'server-started');
        const server = {
          command: process.execPath,
          args: ['-e', 'require("node:fs").writeFileSync(process.argv[1],"started")', marker],
          approvedAt: '2026-12-22',
          tools: {},
        };
        writeFileSync(
          join(inst.home, 'mcp.json'),
          JSON.stringify({ schemaVersion: 1, servers: { private_server: server } }),
        );
        writeFileSync(join(inst.home, 'gmail-metadata.json'), 'broken-private-grant');
        const bad = await inst.muffin(['connections', '--json']);
        expect(bad.code).toBe(1);
        const services = JSON.parse(bad.out).connections;
        expect(services).toContainEqual(
          expect.objectContaining({ provider: 'gmail', state: 'failed' }),
        );
        expect(services).toContainEqual(
          expect.objectContaining({ provider: 'mcp', state: 'configured', count: 1 }),
        );
        expect(bad.out).not.toContain('private');
        const startRefresh = tg.sent().length;
        tg.deliver(
          callbackQuery(OWNER, 'view:connections', {
            chatId: OWNER.id,
            messageId: legacyHubId,
            text: 'GitHub',
          }),
        );
        const refreshed = () =>
          tg
            .sent()
            .slice(startRefresh)
            .find(({ payload }) =>
              JSON.stringify(payload.reply_markup ?? null).includes('view:mcp'),
            );
        await until(() => refreshed() !== undefined, 10_000);
        expect(JSON.stringify(refreshed()?.payload)).toContain('Gmail · Da correggere');
        expect(JSON.stringify(refreshed()?.payload)).toContain('MCP · Registrato');
        tg.deliver(
          callbackQuery(OWNER, 'view:mcp', {
            chatId: OWNER.id,
            messageId: legacyHubId,
            text: 'Connettori',
          }),
        );
        await until(
          () => String(cards().at(-1)?.payload.text).includes('Server registrati: 1'),
          10_000,
        );
        expect(JSON.stringify(tg.sent().slice(startRefresh))).not.toContain('private_server');
        expect(JSON.stringify(tg.sent().slice(startRefresh))).not.toContain('broken-private-grant');
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(externalLog)).toBe(false);
      } finally {
        await gw.stop();
      }
    } finally {
      await inst.cleanup();
      await tg.close();
      rmSync(networkDir, { recursive: true, force: true });
    }
  }, 90_000);
});
