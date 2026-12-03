import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { debuglog } from 'node:util';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { isForbiddenAddress } from './egress.js';

/**
 * Resolve, validate every candidate, and pin the address the hop will
 * connect to. The returned `address` is the exact IP the caller must place
 * on the wire (via {@link buildPinnedUrl}); the caller must never fetch the
 * hostname back, otherwise a second lookup re-opens the rebinding window
 * this exists to close. One private answer vetoes the whole hop — picking
 * "a good one" out of a mixed set would let the hostile answer stay live
 * for the next resolution.
 */
export async function resolvePinnedIp(
  hostname: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<{ address: string; error: null } | { address: null; error: string }> {
  // A literal IP skips DNS but not the check.
  const literal = hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) !== 0) {
    return isForbiddenAddress(literal)
      ? { address: null, error: `address not routable from here: ${literal}` }
      : { address: literal, error: null };
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookupFn(hostname);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { address: null, error: `dns failed for ${hostname}: ${detail}` };
  }
  const first = addresses[0];
  if (!first) return { address: null, error: `dns returned no addresses for ${hostname}` };
  for (const { address } of addresses) {
    if (isForbiddenAddress(address)) {
      return {
        address: null,
        error: `${hostname} resolves to a non-routable address (${address}) — refused`,
      };
    }
  }
  return { address: first.address, error: null };
}

/**
 * Rewrite a validated hop to its pinned IP, preserving everything else
 * (port, userinfo, path, query). The caller sends {@link hostHeaderFor} as
 * the `Host` header and {@link serverNameFor} as TLS SNI so the origin
 * server sees the same hostname it would have seen for a hostname fetch.
 */
export function buildPinnedUrl(original: URL, pinnedIp: string): URL {
  const pinned = new URL(original.href);
  if (isIP(pinnedIp) === 6) pinned.hostname = `[${pinnedIp}]`;
  else pinned.hostname = pinnedIp;
  return pinned;
}

/** Value for the `Host` header: the original host, port included when non-default. */
export function hostHeaderFor(original: URL): string {
  return original.host;
}

/**
 * TLS SNI for the pinned hop: parse the original Host authority and return
 * its hostname, or `undefined` for a literal-IP origin. SNI must not carry an
 * IP address (RFC 6066); the certificate check then correctly runs against
 * the IP itself.
 */
export function serverNameFor(originalAuthority: string): string | undefined {
  let hostname: string;
  try {
    hostname = new URL(`http://${originalAuthority}`).hostname;
  } catch {
    return undefined;
  }
  const bare = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(bare) !== 0) return undefined;
  return bare.length > 0 ? bare : undefined;
}

/** Node's parser diagnostics may print raw wire bytes on malformed responses. */
export function pinnedCredentialDebugEnabled(): boolean {
  return debuglog('http').enabled || debuglog('https').enabled;
}

/**
 * Default transport: connect to the pinned IP literal — which performs no
 * DNS lookup of its own — while presenting the original hostname via `Host`
 * and TLS SNI. Only `node:http`/`node:https` are used: the same stack the
 * global fetch is built on, no new dependency. Fails closed when handed a
 * hostname instead of an IP literal, since that would mean the caller
 * skipped {@link resolvePinnedIp}.
 */
export async function defaultPinnedFetch(
  input: URL | string,
  init?: RequestInit,
): Promise<Response> {
  const url = input instanceof URL ? new URL(input.href) : new URL(String(input));
  const rawHost = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(rawHost) === 0) {
    throw new Error(`pinned fetch requires an IP literal, got ${url.hostname}`);
  }
  if (isForbiddenAddress(rawHost)) {
    throw new Error(`address not routable from here: ${rawHost}`);
  }
  const isHttps = url.protocol === 'https:';
  if (!isHttps && url.protocol !== 'http:') {
    throw new Error(`scheme not allowed: ${url.protocol}`);
  }
  const headers = new Headers(init?.headers);
  // Node can print the constructor options with NODE_DEBUG=https. Apply
  // authorization to the request itself before sending any headers instead.
  const authorization = headers.get('authorization');
  headers.delete('authorization');
  const body = init?.body;
  if (body != null && typeof body !== 'string' && !(body instanceof URLSearchParams)) {
    throw new Error('Pinned fetch requires a non-streaming text body.');
  }
  const payload = body?.toString();
  const credentialBearing = authorization !== null || payload !== undefined;
  if (credentialBearing && pinnedCredentialDebugEnabled()) {
    throw new Error('Disable native HTTP debugging before sending credentials.');
  }
  if (payload !== undefined) headers.set('content-length', String(Buffer.byteLength(payload)));
  if (!headers.has('user-agent')) headers.set('user-agent', 'muffin/0.2 (+personal-agent)');
  const hostHeader = headers.get('host') ?? url.host;
  headers.set('host', hostHeader);
  const servername = serverNameFor(hostHeader);

  const port = url.port !== '' ? Number(url.port) : isHttps ? 443 : 80;
  const path = `${url.pathname}${url.search}`;
  const plainHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    plainHeaders[key] = value;
  });
  const baseOptions = {
    hostname: rawHost,
    port,
    path,
    method: init?.method ?? 'GET',
    headers: plainHeaders,
    signal: init?.signal as AbortSignal | undefined,
    // Use a direct agent for requests carrying authorization or a body,
    // including Node processes with an environment proxy on the default agent.
    ...(credentialBearing ? { agent: false as const } : {}),
    auth:
      url.username !== ''
        ? `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`
        : undefined,
  };

  return new Promise<Response>((resolve, reject) => {
    const onResponse = (res: import('node:http').IncomingMessage) => {
      const outHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const v of value) outHeaders.append(key, v);
        } else {
          outHeaders.set(key, value);
        }
      }
      // 204/304 must not carry a body for the Response constructor.
      if (res.statusCode === 204 || res.statusCode === 304) {
        res.resume();
        resolve(
          new Response(null, {
            status: res.statusCode,
            statusText: res.statusMessage ?? '',
            headers: outHeaders,
          }),
        );
        return;
      }
      try {
        const webBody = Readable.toWeb(res);
        resolve(
          new Response(webBody as ReadableStream<Uint8Array>, {
            status: res.statusCode ?? 500,
            statusText: res.statusMessage ?? '',
            headers: outHeaders,
          }),
        );
      } catch (error) {
        res.destroy();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const req = isHttps
      ? httpsRequest(
          {
            ...baseOptions,
            servername,
            ...(credentialBearing ? { rejectUnauthorized: true } : {}),
          },
          onResponse,
        )
      : httpRequest(baseOptions, onResponse);
    req.on('error', (error) => reject(error instanceof Error ? error : new Error(String(error))));
    if (authorization !== null) req.setHeader('authorization', authorization);
    req.end(payload);
  });
}

const DECOMPRESSOR_FACTORIES = new Map<string, () => NodeJS.ReadWriteStream>([
  ['gzip', () => createGunzip() as unknown as NodeJS.ReadWriteStream],
  ['x-gzip', () => createGunzip() as unknown as NodeJS.ReadWriteStream],
  ['deflate', () => createInflate() as unknown as NodeJS.ReadWriteStream],
  ['br', () => createBrotliDecompress() as unknown as NodeJS.ReadWriteStream],
]);

export class UnsupportedContentEncodingError extends Error {
  constructor() {
    super('unsupported Content-Encoding');
    this.name = 'UnsupportedContentEncodingError';
  }
}

/**
 * Read a response body as bounded decompressed text.
 *
 * The cap applies while streaming — before any unbounded string exists and
 * before extraction — and counts *decompressed* characters, so a gzip/br
 * bomb cannot expand past it in-process. `Content-Length` is ignored for
 * safety (missing/lying are both covered); chunked bodies are just streams.
 * On truncation the stream is cancelled/destroyed so the socket stops.
 * Uses only `node:stream`/`node:zlib` bridging for br, no new dependency
 * (`DecompressionStream` in this runtime lacks br).
 */
export async function readBoundedBody(
  response: Response,
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  const body = response.body;
  if (body === null) return { text: '', truncated: false };
  const encodings = (response.headers.get('content-encoding') ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '' && part !== 'identity');
  const unsupported = encodings.some((encoding) => !DECOMPRESSOR_FACTORIES.has(encoding));
  if (unsupported) {
    // Content-Encoding defines how to recover the media-type bytes; raw fallback would mislabel them.
    await body.cancel().catch(() => {});
    throw new UnsupportedContentEncodingError();
  }
  if (encodings.length === 0) {
    return readBoundedWebStream(body, maxChars);
  }
  return readBoundedDecompressed(body, encodings, maxChars);
}

async function readBoundedWebStream(
  stream: ReadableStream<Uint8Array>,
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let out = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
      if (out.length > maxChars) {
        out = out.slice(0, maxChars);
        await reader.cancel().catch(() => {});
        return { text: out, truncated: true };
      }
    }
    out += decoder.decode();
    if (out.length > maxChars) {
      return { text: out.slice(0, maxChars), truncated: true };
    }
    return { text: out, truncated: false };
  } finally {
    reader.releaseLock();
  }
}

function decompressorFor(encoding: string): NodeJS.ReadWriteStream | null {
  return DECOMPRESSOR_FACTORIES.get(encoding)?.() ?? null;
}

async function readBoundedDecompressed(
  webBody: ReadableStream<Uint8Array>,
  encodings: string[],
  maxChars: number,
): Promise<{ text: string; truncated: boolean }> {
  // Content-Encoding lists layers in the order applied; decode in reverse.
  const layers = [...encodings].reverse();
  let source: Readable = Readable.fromWeb(webBody as never) as Readable;
  const stages: Readable[] = [source];
  for (const encoding of layers) {
    const stage = decompressorFor(encoding);
    if (stage === null) continue;
    source.pipe(stage as never);
    source = stage as unknown as Readable;
    stages.push(source);
  }
  const destroyAll = () => {
    for (const stage of stages) {
      try {
        stage.destroy();
      } catch {
        // Destroying twice is not an error worth surfacing.
      }
    }
    // No `webBody.cancel()` here: `Readable.fromWeb` locks the web side, so
    // cancelling it directly throws `ERR_INVALID_STATE`. Destroying the Node
    // entry stage already releases the web source.
  };
  const decoder = new TextDecoder('utf-8');
  let out = '';
  try {
    for await (const chunk of source as AsyncIterable<Uint8Array | string>) {
      const bytes =
        typeof chunk === 'string' ? new TextEncoder().encode(chunk) : (chunk as Uint8Array);
      out += decoder.decode(bytes, { stream: true });
      if (out.length > maxChars) {
        out = out.slice(0, maxChars);
        destroyAll();
        return { text: out, truncated: true };
      }
    }
    out += decoder.decode();
    if (out.length > maxChars) {
      return { text: out.slice(0, maxChars), truncated: true };
    }
    return { text: out, truncated: false };
  } catch (error) {
    destroyAll();
    throw error instanceof Error ? error : new Error(String(error));
  }
}
