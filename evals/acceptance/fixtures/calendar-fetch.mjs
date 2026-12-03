import dns from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const nativeDate = Date;
const base = nativeDate.now();
const fixtureNow = nativeDate.parse(
  readFileSync(process.env.MUFFIN_CALENDAR_FIXTURE_CLOCK, 'utf8'),
);
const now = () => fixtureNow + (nativeDate.now() - base);
globalThis.Date = new Proxy(nativeDate, {
  apply: () => new nativeDate(now()).toString(),
  construct: (target, args, receiver) =>
    Reflect.construct(target, args.length ? args : [now()], receiver),
  get: (target, key, receiver) => (key === 'now' ? now : Reflect.get(target, key, receiver)),
});

const upstream = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === '127.0.0.1' || url.hostname === '[::1]') return upstream(input, init);
  throw new Error('Non-fixture network access');
};

// Model traffic uses fetch over loopback. The Calendar adapter separately
// uses actual pinned DNS and HTTPS code, with only its wire crossing replaced.
const google = 'www.googleapis.com';
const publicAddress = '203.0.113.17';
dns.lookup = async (hostname) => {
  if (hostname !== google) throw new Error('Non-fixture DNS lookup');
  const answers = [{ address: publicAddress, family: 4 }];
  if (existsSync(process.env.MUFFIN_CALENDAR_FIXTURE_MIXED_DNS)) {
    answers.push({ address: '127.0.0.1', family: 4 });
  }
  return answers;
};

https.request = (options, callback) => {
  if (
    options.hostname !== publicAddress ||
    options.servername !== google ||
    options.port !== 443 ||
    options.headers.host !== google ||
    options.headers['accept-encoding'] !== 'identity'
  ) {
    throw new Error('Unpinned or non-fixture HTTPS request');
  }
  const loopback = new URL(process.env.MUFFIN_CALENDAR_FIXTURE);
  return http.request(
    {
      hostname: loopback.hostname,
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
