import { afterEach, expect, it, vi } from 'vitest';
import { DiscordApi } from './api.js';
import { discordSurface } from './surface.js';

const owner = '888000000000000001';
const dm = '888000000000000002';
afterEach(() => vi.unstubAllGlobals());

it('does not send to a previously bound owner after the DM lookup returns', async () => {
  let bound = true;
  const outbound = vi.fn(async () => {
    bound = false;
    return Response.json({ id: dm });
  });
  vi.stubGlobal('fetch', outbound);
  const surface = discordSurface(new DiscordApi('fixture'), owner, () => bound);

  expect(surface.handles('discord')).toBe(true);
  expect(
    await surface.deliver('discord', 'Muffin si è aggiornato.', {
      id: 'notice',
      singleAttempt: true,
    }),
  ).toMatchObject({
    delivered: false,
    status: 'deferred',
  });
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(surface.handles('discord')).toBe(false);
});

it('does not retry the message POST after a possibly delivered one-shot notice', async () => {
  const outbound = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: dm }))
    .mockResolvedValueOnce(Response.json({ message: 'unknown delivery result' }, { status: 500 }));
  vi.stubGlobal('fetch', outbound);
  const surface = discordSurface(new DiscordApi('fixture'), owner);

  expect(
    await surface.deliver('discord', 'Muffin si è aggiornato.', {
      id: 'notice',
      singleAttempt: true,
    }),
  ).toMatchObject({ delivered: false });
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(outbound.mock.calls[1]?.[0]).toContain('/messages');
});
