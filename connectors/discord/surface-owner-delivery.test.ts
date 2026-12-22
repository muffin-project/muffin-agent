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

it('claims a routine only after the DM is resolved and the binding rechecked', async () => {
  let bound = true;
  const outbound = vi.fn(async () => {
    bound = false;
    return Response.json({ id: dm });
  });
  vi.stubGlobal('fetch', outbound);
  const surface = discordSurface(new DiscordApi('fixture'), owner, () => bound);
  const claimRoutine = vi.fn(() => true);
  expect(await surface.deliver('discord', 'Lezione.', { id: 'work', claimRoutine })).toMatchObject({
    delivered: false,
    status: 'deferred',
  });
  expect(claimRoutine).not.toHaveBeenCalled();
  expect(outbound).toHaveBeenCalledTimes(1);
});

it('does not POST after losing the routine claim', async () => {
  const outbound = vi.fn();
  vi.stubGlobal('fetch', outbound);
  const surface = discordSurface(new DiscordApi('fixture'), owner);
  expect(
    await surface.deliver(`discord:${dm}`, 'Lezione.', { id: 'work', claimRoutine: () => false }),
  ).toMatchObject({ delivered: false, status: 'deferred' });
  expect(outbound).not.toHaveBeenCalled();
});

it.each([
  ['wrong channel', Response.json({ id: '888888', channel_id: owner })],
  ['numeric id', Response.json({ id: 888888, channel_id: dm })],
  ['no content', new Response(null, { status: 204 })],
  ['server error', new Response(null, { status: 500 })],
] as const)('stops a multipart routine on an uncertain receipt (%s)', async (_, reply) => {
  const outbound = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: '777777', channel_id: dm }))
    .mockResolvedValueOnce(reply);
  vi.stubGlobal('fetch', outbound);
  const surface = discordSurface(new DiscordApi('fixture'), owner);
  const claimRoutine = vi.fn(() => true);
  expect(
    await surface.deliver(`discord:${dm}`, 'x'.repeat(4500), { id: 'work', claimRoutine }),
  ).toMatchObject({ delivered: false, status: 'possibly_sent' });
  expect(claimRoutine).toHaveBeenCalledTimes(1);
  expect(outbound).toHaveBeenCalledTimes(2);
  for (const [, init] of outbound.mock.calls) expect(init?.redirect).toBe('error');
});

it('stops the remaining routine parts after midnight without reclaiming the Work', async () => {
  let today = true;
  const outbound = vi.fn(async () => {
    today = false;
    return Response.json({ id: '777777', channel_id: dm });
  });
  vi.stubGlobal('fetch', outbound);
  const surface = discordSurface(new DiscordApi('fixture'), owner);
  const claimRoutine = vi.fn(() => true);
  expect(
    await surface.deliver(`discord:${dm}`, 'x'.repeat(4500), {
      id: 'work',
      claimRoutine,
      canAttemptRoutine: () => today,
    }),
  ).toMatchObject({ delivered: false, status: 'possibly_sent' });
  expect(claimRoutine).toHaveBeenCalledTimes(1);
  expect(outbound).toHaveBeenCalledTimes(1);
});
