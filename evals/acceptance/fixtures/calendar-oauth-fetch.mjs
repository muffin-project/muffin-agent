import dns from 'node:dns/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const fixture = new URL(process.env.MUFFIN_CALENDAR_OAUTH_FIXTURE);
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === '127.0.0.1' || url.hostname === '[::1]') return nativeFetch(input, init);
  throw new Error('Non-fixture network access');
};

const token = 'oauth2.googleapis.com';
const agenda = 'www.googleapis.com';
const pinned = '203.0.113.17';
dns.lookup = async (hostname) => {
  if (hostname !== token && hostname !== agenda) throw new Error('Non-fixture DNS lookup');
  const answers = [{ address: pinned, family: 4 }];
  if (hostname === token && existsSync(process.env.MUFFIN_CALENDAR_OAUTH_MIXED_DNS)) {
    answers.push({ address: '127.0.0.1', family: 4 });
  }
  return answers;
};
https.request = (options, callback) => {
  const host = options.servername;
  if (
    options.hostname !== pinned ||
    options.port !== 443 ||
    options.headers.host !== host ||
    options.headers.authorization !== undefined ||
    options.headers['accept-encoding'] !== 'identity' ||
    options.agent !== false ||
    options.rejectUnauthorized !== true ||
    Object.hasOwn(options, 'body') ||
    !(
      (host === token && options.path === '/token' && options.method === 'POST') ||
      (host === agenda && options.method === 'GET')
    )
  ) {
    throw new Error('Non-fixture HTTPS request');
  }
  return http.request(
    {
      hostname: '127.0.0.1',
      port: fixture.port,
      path: options.path,
      method: options.method,
      headers: options.headers,
      signal: options.signal,
    },
    callback,
  );
};
syncBuiltinESMExports();
