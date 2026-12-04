import { isIP } from 'node:net';
import { isForbiddenAddress } from '../net/egress.js';

/**
 * Where an inference endpoint lives, from its URL alone — no DNS, no I/O.
 *
 * `loopback` is this machine, `private` is the owner's LAN (RFC1918, link-local,
 * CGNAT, unique-local, mDNS `.local`), `remote` is everything else. Used to
 * *describe* a connection (doctor, init) and to decide what is worth probing —
 * never to infer credentials: whether an endpoint wants a key is the owner's
 * declaration (`auth: 'none'`), not something read off the hostname.
 */
export type EndpointLocality = 'loopback' | 'private' | 'remote';

export function endpointLocality(baseUrl: string | undefined): EndpointLocality {
  if (baseUrl === undefined) return 'remote';
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return 'remote';
  }
  host = host.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'host.docker.internal')
    return 'loopback';
  if (isIP(host) !== 0) {
    if (host === '::1' || host.startsWith('127.') || host === '::ffff:127.0.0.1') return 'loopback';
    return isForbiddenAddress(host) ? 'private' : 'remote';
  }
  if (host.endsWith('.local') || host.endsWith('.lan') || !host.includes('.')) return 'private';
  return 'remote';
}
