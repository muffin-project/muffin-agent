import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { DiscordApi } from './api.js';
import { discordSurface } from './surface.js';

const channel = '888000000000000002';
type Create = { content: string; nonce?: string; enforce_nonce?: boolean };

async function discord(failure: 'lost' | 'overloaded' | 'limited') {
  const posts: Create[] = [];
  const visible: Create[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== `/channels/${channel}/messages`) {
      res.writeHead(400).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body) as Create;
    posts.push(message);
    if (posts.length === 1 && failure === 'limited') {
      res.writeHead(429).end(JSON.stringify({ retry_after: 0 }));
      return;
    }
    // A confirmed duplicate returns the original message within Discord's
    // short deduplication window. Plain POSTs always create a new message.
    const prior =
      message.enforce_nonce && message.nonce
        ? visible.findIndex((previous) => previous.nonce === message.nonce)
        : -1;
    const id = prior === -1 ? visible.push(message) : prior + 1;
    if (posts.length === 1) {
      if (failure === 'lost') res.destroy();
      else res.writeHead(503).end(JSON.stringify({ retry_after: 0 }));
      return;
    }
    res.writeHead(200).end(JSON.stringify({ id: String(id), channel_id: channel, ...message }));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const port = (server.address() as AddressInfo).port;
  return {
    api: new DiscordApi('local-fixture', `http://127.0.0.1:${port}`),
    posts,
    visible,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

describe('Discord text create identity', () => {
  it.each(['lost', 'overloaded', 'limited'] as const)(
    'protects a retried create (%s) and keeps intentional identical sends distinct',
    async (failure) => {
      const fixture = await discord(failure);
      const { api, posts, visible } = fixture;
      try {
        const first = await api.sendMessage(channel, 'Same words.');
        expect(visible).toHaveLength(1);
        expect(first.id).toBe('1');
        expect(posts).toHaveLength(2);
        expect(posts[0]).toMatchObject({
          content: 'Same words.',
          enforce_nonce: true,
          nonce: expect.stringMatching(/^[a-f0-9]{24}$/),
        });
        expect(posts[1]).toEqual(posts[0]);
        const second = await api.sendMessage(channel, 'Same words.');
        expect(second.id).toBe('2');
        expect(posts[2]?.nonce).not.toBe(posts[0]?.nonce);
        expect(visible).toHaveLength(2);

        const surface = discordSurface(api, undefined);
        expect(await surface.deliver(`discord:${channel}`, 'a'.repeat(4800))).toMatchObject({
          delivered: true,
        });
        expect(posts).toHaveLength(6);
        expect(visible).toHaveLength(5);
        expect(visible.slice(2).map((part) => part.content.length)).toEqual([2000, 2000, 800]);
        expect(
          visible
            .slice(2)
            .map((part) => part.content)
            .join(''),
        ).toBe('a'.repeat(4800));
        expect(new Set(visible.map((post) => post.nonce)).size).toBe(visible.length);
      } finally {
        await fixture.close();
      }
    },
  );

  it('keeps the existing single-attempt contract after a lost response', async () => {
    const fixture = await discord('lost');
    try {
      const surface = discordSurface(fixture.api, undefined);
      expect(
        await surface.deliver(`discord:${channel}`, 'One notice.', {
          id: 'notice',
          singleAttempt: true,
        }),
      ).toMatchObject({ delivered: false });
      expect(fixture.posts).toHaveLength(1);
      expect(fixture.visible).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });
});
