import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === '127.0.0.1' || url.hostname === '[::1]') return nativeFetch(input, init);
  throw new Error('Non-fixture network access');
};

// Keep the actual pinned transport through construction of DNS, TLS and
// request options. Replace only the final socket with the synthetic service.
const host = 'gmail.googleapis.com';
const pinned = '203.0.113.17';
const loopback = new URL(process.env.MUFFIN_GMAIL_FIXTURE);
dns.lookup = async (name) => {
  if (name !== host) throw new Error('Non-fixture DNS lookup');
  return [{ address: pinned, family: 4 }];
};
https.request = (options, callback) => {
  if (
    options.hostname !== pinned ||
    options.servername !== host ||
    options.port !== 443 ||
    options.agent !== false ||
    options.rejectUnauthorized !== true ||
    Object.keys(options.headers).some((key) => key.toLowerCase() === 'authorization') ||
    options.headers.host !== host ||
    options.headers['accept-encoding'] !== 'identity'
  ) {
    throw new Error('Unpinned or non-fixture HTTPS request');
  }
  return http.request(
    {
      hostname: '127.0.0.1',
      port: loopback.port,
      path: options.path,
      method: options.method,
      headers: options.headers,
      signal: options.signal,
    },
    callback,
  );
};
syncBuiltinESMExports();
