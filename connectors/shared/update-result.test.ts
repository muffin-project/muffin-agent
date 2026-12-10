import { afterEach, expect, it, vi } from 'vitest';
import type { AuthenticatedUpdateOrigin } from '../../core/maintenance/update-requests.js';
import { DiscordApi } from '../discord/api.js';
import { TelegramApi } from '../telegram/api.js';
import { sendDiscordUpdateResult, sendTelegramUpdateResult } from './update-result.js';

const telegram: AuthenticatedUpdateOrigin = {
  surface: 'telegram',
  ownerId: '44',
  eventId: '7:44:6',
  directAddress: '44',
};
const discord: AuthenticatedUpdateOrigin = {
  surface: 'discord',
  ownerId: '35',
  eventId: '33',
  directAddress: '50',
};
const text = 'Muffin ha completato l’aggiornamento.';

afterEach(() => vi.unstubAllGlobals());

it('sends one direct Telegram POST when the response could have been lost after acceptance', async () => {
  const outbound = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json(
        { ok: false, error_code: 502, description: 'unknown delivery result' },
        { status: 502 },
      ),
    );
  vi.stubGlobal('fetch', outbound);
  const api = new TelegramApi('fixture', 'https://telegram.invalid');
  expect(await sendTelegramUpdateResult(api, telegram, text, () => true)).toMatchObject({
    delivered: false,
    status: 'possibly_sent',
  });
  expect(outbound).toHaveBeenCalledTimes(1);
  const [url, init] = outbound.mock.calls[0] ?? [];
  expect(url).toContain('sendMessage');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
  expect(JSON.parse(String(init?.body))).toMatchObject({ chat_id: 44 });
  expect(await sendTelegramUpdateResult(api, telegram, text, () => false)).toMatchObject({
    delivered: false,
  });
  expect(outbound).toHaveBeenCalledTimes(1);
});

it('resolves the original Discord DM and makes one message POST even when its outcome is ambiguous', async () => {
  const outbound = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: '50' }))
    .mockResolvedValueOnce(Response.json({ message: 'unknown delivery result' }, { status: 502 }));
  vi.stubGlobal('fetch', outbound);
  const api = new DiscordApi('fixture', 'https://discord.invalid');
  expect(await sendDiscordUpdateResult(api, discord, text, () => true)).toMatchObject({
    delivered: false,
    status: 'possibly_sent',
  });
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(outbound.mock.calls[1]?.[0]).toBe('https://discord.invalid/channels/50/messages');
  expect(outbound.mock.calls[1]?.[1]).toMatchObject({ method: 'POST', redirect: 'error' });
});

it('sends no Discord message when authorization changes during address lookup', async () => {
  let allowed = true;
  const outbound = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    allowed = false;
    return Response.json({ id: '50' });
  });
  vi.stubGlobal('fetch', outbound);
  const api = new DiscordApi('fixture', 'https://discord.invalid');
  expect(await sendDiscordUpdateResult(api, discord, text, () => allowed)).toMatchObject({
    delivered: false,
  });
  expect(outbound).toHaveBeenCalledTimes(1);
});

it('defers a Discord DM lookup failure without attempting the message or redirecting it', async () => {
  const sendMessage = vi.fn();
  const api = {
    openDm: vi.fn(async () => {
      throw new Error('lookup unavailable');
    }),
    sendMessage,
  };
  expect(await sendDiscordUpdateResult(api, discord, text, () => true)).toMatchObject({
    delivered: false,
    status: 'deferred',
  });
  expect(sendMessage).not.toHaveBeenCalled();
});
