import dns from 'node:dns/promises';
import { appendFileSync } from 'node:fs';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const loopback = (host) => ['127.0.0.1', '[::1]', '::1', 'localhost'].includes(host);

function assertLocal(host) {
  if (loopback(host)) return;
  appendFileSync(process.env.MUFFIN_CONNECTION_VIEW_NETWORK_LOG, `${host}\n`);
  throw new Error('Connection-view fixture blocks non-loopback access.');
}

const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  assertLocal(new URL(input instanceof Request ? input.url : input).hostname);
  return nativeFetch(input, init);
};

const nativeLookup = dns.lookup;
dns.lookup = (host, options) => {
  assertLocal(host);
  return nativeLookup(host, options);
};

const nativeRequest = https.request;
https.request = (target, ...args) => {
  const host = typeof target === 'string' ? new URL(target).hostname : target.hostname;
  assertLocal(host);
  return nativeRequest(target, ...args);
};
syncBuiltinESMExports();
