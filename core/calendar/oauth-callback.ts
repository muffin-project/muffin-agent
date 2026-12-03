import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type Callback = { code: string } | { refused: true } | { cancelled: true };

/** One Google Desktop redirect, on a random port reachable only on this host. */
export async function openCalendarCallback(signal: AbortSignal) {
  const state = randomBytes(32).toString('base64url');
  const expected = Buffer.from(state);
  let resolve!: (result: Callback) => void;
  const callback = new Promise<Callback>((finish) => {
    resolve = finish;
  });
  let settled = false;
  function finish(result: Callback) {
    if (settled) return;
    settled = true;
    resolve(result);
    server.close();
  }
  const server = createServer({ maxHeaderSize: 16_384, requestTimeout: 5_000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Connection', 'close');
    if (settled || signal.aborted) return void res.writeHead(410).end('This sign-in is closed.');
    const address = server.address() as AddressInfo;
    const authority = `127.0.0.1:${address.port}`;
    if (req.headers.host !== authority || req.method !== 'GET' || !req.url?.startsWith('/?')) {
      return void res.writeHead(404).end('This is not the Calendar sign-in callback.');
    }
    const params = new URLSearchParams(req.url.slice(2));
    const [received, duplicate] = params.getAll('state');
    const bytes = Buffer.from(received ?? '');
    if (
      duplicate !== undefined ||
      bytes.length !== expected.length ||
      !timingSafeEqual(bytes, expected)
    ) {
      return void res
        .writeHead(400)
        .end('This sign-in response does not match the current session.');
    }
    const codes = params.getAll('code');
    const errors = params.getAll('error');
    if (errors.length === 1 && codes.length === 0) {
      res.writeHead(400).end('Calendar authorization was declined. Return to Muffin.');
      finish({ refused: true });
      return;
    }
    const code = codes[0];
    if (
      errors.length ||
      codes.length !== 1 ||
      !code ||
      code.length > 8192 ||
      !/^[\x21-\x7e]+$/.test(code)
    ) {
      return void res.writeHead(400).end('This sign-in response is incomplete.');
    }
    res.writeHead(200).end('Calendar consent received. Return to Muffin to see the result.');
    finish({ code });
  });
  const close = () => {
    signal.removeEventListener('abort', close);
    finish({ cancelled: true });
    server.closeAllConnections();
  };
  signal.throwIfAborted();
  await new Promise<void>((ready, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', ready);
  });
  const { port } = server.address() as AddressInfo;
  signal.addEventListener('abort', close, { once: true });
  if (signal.aborted) close();
  return { callback, close, state, redirectUri: `http://127.0.0.1:${port}/` };
}
