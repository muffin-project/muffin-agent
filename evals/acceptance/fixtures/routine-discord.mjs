import { appendFileSync, existsSync } from 'node:fs';

// Only the synthetic provider on loopback may leave this process. A failed
// gateway lookup keeps inbound Discord offline while exercising REST delivery.
const local = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (['[::1]', '127.0.0.1'].includes(url.hostname)) return local(input, init);
  if (url.origin !== 'https://discord.com') throw new Error('Unexpected fixture host');
  const path = url.pathname.replace(/^\/api\/v10/, '');
  if (path === '/users/@me') return Response.json({ id: '888888', username: 'fixture' });
  if (path === '/gateway/bot') return new Response(null, { status: 403 });
  if (init?.method === 'POST') {
    const body = JSON.parse(init.body);
    if (path === '/users/@me/channels' && body.recipient_id === '424242') {
      if (process.env.ROUTINE_DISCORD === 'lookup') {
        appendFileSync('discord-lookup', 'opening');
        return new Promise(() => {});
      }
      return Response.json({ id: '555555' });
    }
    const channel = /^\/channels\/(\d+)\/messages$/.exec(path)?.[1];
    if (channel) {
      const file = 'discord-out.jsonl';
      const first = !existsSync(file);
      appendFileSync(file, `${JSON.stringify({ channel, content: body.content })}\n`);
      if (first) {
        switch (process.env.ROUTINE_DISCORD) {
          case 'hold':
            return new Promise(() => {});
          case 'lost':
            throw new Error('Connection lost after POST');
          case 'missing':
            return Response.json({ channel_id: channel });
        }
      }
      return Response.json({ id: '777777', channel_id: channel });
    }
  }
  throw new Error('Unexpected Discord fixture request');
};
