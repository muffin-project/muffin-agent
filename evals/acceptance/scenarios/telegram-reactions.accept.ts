import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { seal } from '../../../core/rot/verify.js';
import { type Install, install, until } from '../harness.js';
import { startFakeTelegram } from '../telegram.js';

const OWNER = 424242;
const STRANGER = 141414;

function dm(updateId: number, chatId: number, messageId: number, text: string) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: Math.floor(Date.now() / 1000),
      from: { id: chatId, is_bot: false, first_name: 'Fixture user' },
      chat: { id: chatId, type: 'private' },
      text,
    },
  };
}

function reaction(updateId: number, userId: number) {
  return {
    update_id: updateId,
    message_reaction: {
      chat: { id: userId, type: 'private' },
      user: { id: userId, is_bot: false, first_name: 'Fixture user' },
      date: Math.floor(Date.now() / 1000),
      message_id: 123,
      old_reaction: [],
      new_reaction: [{ type: 'emoji', emoji: '👍' }],
    },
  };
}

async function processed(inst: Install, updateId: number): Promise<void> {
  await until(
    () =>
      inst.db((db) =>
        db
          .prepare(
            'SELECT 1 FROM telegram_updates WHERE update_id = ? AND processed_at IS NOT NULL',
          )
          .get(updateId),
      ) !== undefined,
  );
}

describe('acceptance · Telegram owner DM reactions · A8', () => {
  it('uses the paired DM and original message, then continues the turn with one reaction', async () => {
    const inst = await install({
      compiled: true,
      main: [
        { tool: { name: 'react', args: {} } },
        { tool: { name: 'react', args: { emoji: '👍', message_id: 999 } } },
        { tool: { name: 'react', args: { emoji: '🔥' } } },
        { tool: { name: 'react', args: { emoji: '👍' } } },
        { text: 'The fixture turn continued after reacting.' },
        { tool: { name: 'react', args: { emoji: '👍' } } },
        { text: 'The fixture turn continued without reaction support.' },
      ],
    });
    const telegram = await startFakeTelegram({
      availableReactions: [{ type: 'emoji', emoji: '👍' }],
    });
    try {
      mkdirSync(join(inst.home, 'models'), { recursive: true });
      writeFileSync(join(inst.home, 'models', 'ggml-base.bin'), 'unused text-only fixture');
      const secret = await inst.muffin(
        ['secret', 'set', 'telegram_token'],
        '123:fixture-reactions',
      );
      expect(secret.code, secret.err).toBe(0);
      const enable = await inst.muffin([
        'surface',
        'enable',
        'telegram',
        '--api-base',
        telegram.url,
        '--owner',
        String(OWNER),
      ]);
      expect(enable.code, enable.err).toBe(0);
      seal(inst.home, '1', new Date());
      const gateway = await inst.gateway();
      await gateway.waitFor(/telegram: connesso/, 15_000);

      telegram.deliver(dm(1, STRANGER, 122, 'Stranger DM fixture.'));
      telegram.deliver(reaction(2, STRANGER));
      telegram.deliver(reaction(3, OWNER));
      await processed(inst, 3);
      expect(inst.provider.main()).toHaveLength(0);
      expect(telegram.lastAllowedUpdates()).toContain('message');
      expect(telegram.lastAllowedUpdates()).not.toContain('message_reaction');
      expect(telegram.sent().filter((call) => call.method === 'setMessageReaction')).toEqual([]);

      const update = dm(4, OWNER, 123, 'List the choices, then react and continue.');
      telegram.deliver(update);
      telegram.deliver(update);
      await until(() => inst.provider.main().length > 0);
      expect(inst.provider.main()[0]?.tools).toContain('react');
      await processed(inst, 4);
      const model = inst.provider.main();
      expect(model[1]?.transcript).toContain('"status":"available","emoji":["👍"]');
      expect(model[2]?.transcript).toContain('"status":"wrong_message"');
      expect(model[3]?.transcript).toContain('"status":"reaction_not_allowed"');
      expect(model[4]?.transcript).toContain('"status":"sent"');

      telegram.guasta('getChat', 404, 'Unsupported method');
      telegram.deliver(dm(5, OWNER, 124, 'Try when reaction support is missing.'));
      await processed(inst, 5);
      expect(inst.provider.main()).toHaveLength(7);
      expect(inst.provider.main()[6]?.transcript).toContain('"status":"reaction_unavailable"');
      expect(
        telegram
          .sent()
          .filter((call) => call.method === 'getChat')
          .map((call) => call.payload),
      ).toEqual(Array.from({ length: 4 }, () => ({ chat_id: OWNER })));
      expect(telegram.sent().filter((call) => call.method === 'setMessageReaction')).toEqual([
        {
          method: 'setMessageReaction',
          payload: { chat_id: OWNER, message_id: 123, reaction: [{ type: 'emoji', emoji: '👍' }] },
        },
      ]);
      expect(telegram.messages()).toEqual([
        { chatId: OWNER, text: 'The fixture turn continued after reacting.' },
        { chatId: OWNER, text: 'The fixture turn continued without reaction support.' },
      ]);
      await gateway.stop();
    } finally {
      await inst.cleanup();
      await telegram.close();
    }
  }, 60_000);
});
