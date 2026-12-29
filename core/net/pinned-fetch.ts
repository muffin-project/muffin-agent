import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { debuglog } from 'node:util';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { causaDiRete } from './causa.js';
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
export type PinnedResolution =
  | { address: string; addresses: string[]; error: null }
  | { address: null; addresses: []; error: string };

export async function resolvePinnedIp(
  hostname: string,
  lookupFn: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<PinnedResolution> {
  // Error strings carry no hostname, address, or resolver detail: the
  // hostname of a redirect hop is server-chosen text, and these messages
  // reach the model outside any fence (tier 0). `causaDiRete` admits only
  // a class name and a code-shaped token.
  // A literal IP skips DNS but not the check.
  const literal = hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) !== 0) {
    return isForbiddenAddress(literal)
      ? { address: null, addresses: [], error: 'address not routable from here' }
      : { address: literal, addresses: [literal], error: null };
  }
  let answers: Array<{ address: string }>;
  try {
    answers = await lookupFn(hostname);
  } catch (error) {
    return { address: null, addresses: [], error: `dns failed (${causaDiRete(error)})` };
  }
  if (answers.length === 0) {
    return { address: null, addresses: [], error: 'dns returned no addresses' };
  }
  for (const { address } of answers) {
    if (isForbiddenAddress(address)) {
      return {
        address: null,
        addresses: [],
        error: 'host resolves to a non-routable address — refused',
      };
    }
  }
  // Every answer passed the floor, so every answer is a legitimate pin:
  // `addresses` lets the caller fall back to the next validated answer
  // when the first is dead, without a second lookup (which would reopen
  // the rebinding window). Deduplicated, resolver order preserved.
  const addresses = [...new Set(answers.map(({ address }) => address))];
  const first = addresses[0] as string;
  return { address: first, addresses, error: null };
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
    throw new Error('pinned fetch requires an IP literal');
  }
  if (isForbiddenAddress(rawHost)) {
    throw new Error('address not routable from here');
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
 * before extraction — and counts *decoded* characters, so a gzip/br bomb
 * cannot expand past it in-process. Bytes are decoded in fixed slices so a
 * single huge chunk cannot materialize a huge string before the cap check.
 * `Content-Length` is ignored for safety (missing/lying are both covered);
 * chunked bodies are just streams. On truncation the stream is
 * cancelled/destroyed so the socket stops. Uses only `node:stream`/
 * `node:zlib` bridging for br, no new dependency (`DecompressionStream` in
 * this runtime lacks br).
 *
 * Charset: the `charset` parameter of `Content-Type` is honored (a legacy
 * ISO-8859-1/Windows-1252 page used to arrive as mojibake under a forced
 * UTF-8 decode). An unknown label falls back instead of failing the read.
 * When the caller passes `allowMetaCharset` (the body is HTML, declared or
 * sniffable), the first 1,024 bytes are buffered and prescanned — the HTML
 * standard's own window — whether or not the header declares a charset,
 * because a leading BOM wins over both header and `<meta charset>`, as it
 * does in browsers: a UTF-16LE BOM under `charset=utf-8` is UTF-16, not
 * mojibake. Priority: BOM, then header, then meta, then UTF-8. The label
 * is only ever handed to `TextDecoder`; it is never reflected into any
 * message, so a hostile charset value has nowhere to land.
 */
export async function readBoundedBody(
  response: Response,
  maxChars: number,
  options: {
    allowMetaCharset?: boolean;
    /**
     * For a generically-typed body that may turn out to be HTML: once the
     * first {@link SNIFF_HEAD_CHARS} decoded characters exist, this decides
     * whether the cap widens to `expandedMaxChars`. Deciding on the head —
     * not downloading the wide cap for every generic body — keeps a 1MB
     * octet-stream aborting at the narrow cap exactly as before, while an
     * HTML page a misconfigured server typed as binary still gets read
     * whole for extraction.
     */
    sniffHtmlHead?: (head: string) => boolean;
    expandedMaxChars?: number;
  } = {},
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
  const headerDecoder = decoderForLabel(
    charsetFromContentType(response.headers.get('content-type')),
  );
  const stream = openBodyStream(body, encodings);
  // Null until the charset is decided. With meta prescan allowed that is
  // after the first 1,024 bytes (or EOF), buffered meanwhile — even when
  // the header declares a charset, because a BOM outranks it and only the
  // buffered head can show one. Without prescan, the header charset (or
  // UTF-8) decides immediately.
  let decoder: InstanceType<typeof TextDecoder> | null = options.allowMetaCharset
    ? null
    : (headerDecoder ?? new TextDecoder('utf-8'));
  let buffered: Uint8Array[] = [];
  let bufferedBytes = 0;
  let out = '';
  let truncated = false;
  let effectiveMaxChars = maxChars;
  let sniffPending =
    options.sniffHtmlHead !== undefined && (options.expandedMaxChars ?? 0) > maxChars;

  const appendBytes = (bytes: Uint8Array): boolean => {
    // Decode in slices: the cap is checked between slices, so `out` can
    // overshoot by at most one slice's worth of characters, never by a
    // whole decompressor chunk.
    const active = decoder as InstanceType<typeof TextDecoder>;
    for (let offset = 0; offset < bytes.length; offset += DECODE_SLICE_BYTES) {
      out += active.decode(bytes.subarray(offset, offset + DECODE_SLICE_BYTES), { stream: true });
      if (sniffPending && out.length >= SNIFF_HEAD_CHARS) {
        sniffPending = false;
        if (options.sniffHtmlHead?.(out.slice(0, SNIFF_HEAD_CHARS))) {
          effectiveMaxChars = options.expandedMaxChars as number;
        }
      }
      if (out.length > effectiveMaxChars) {
        out = clipToCap(out, effectiveMaxChars);
        truncated = true;
        return false;
      }
    }
    return true;
  };
  const decideDecoder = (): boolean => {
    decoder = decoderFromPrescan(buffered, bufferedBytes, headerDecoder);
    const pending = buffered;
    buffered = [];
    bufferedBytes = 0;
    for (const chunk of pending) {
      if (!appendBytes(chunk)) return false;
    }
    return true;
  };

  try {
    for await (const chunk of stream.chunks) {
      if (decoder === null) {
        buffered.push(chunk);
        bufferedBytes += chunk.length;
        if (bufferedBytes < META_PRESCAN_BYTES) continue;
        if (!decideDecoder()) break;
        continue;
      }
      if (!appendBytes(chunk)) break;
    }
    if (!truncated && decoder === null) decideDecoder();
    if (!truncated && decoder !== null) {
      out += decoder.decode();
      if (out.length > effectiveMaxChars) {
        out = clipToCap(out, effectiveMaxChars);
        truncated = true;
      }
    }
    return { text: out, truncated };
  } finally {
    await stream.close();
  }
}

/** Bytes decoded between cap checks. */
const DECODE_SLICE_BYTES = 32_768;
/** The HTML standard's prescan window for `<meta charset>`. */
const META_PRESCAN_BYTES = 1_024;
/** Decoded head length at which the HTML sniff decides the wide cap. */
const SNIFF_HEAD_CHARS = 4_096;

function clipToCap(text: string, maxChars: number): string {
  const clipped = text.slice(0, maxChars);
  // Never leave a lone high surrogate at the cut: it is not a character
  // the page contained, and downstream encoders replace it noisily.
  const last = clipped.charCodeAt(clipped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped;
}

function charsetFromContentType(contentType: string | null): string | null {
  if (!contentType) return null;
  const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType);
  return match?.[1] ?? null;
}

/** A decoder for a server-declared label, or null when the label is unusable. */
function decoderForLabel(label: string | null): InstanceType<typeof TextDecoder> | null {
  if (!label) return null;
  try {
    return new TextDecoder(label.trim());
  } catch {
    return null;
  }
}

/**
 * Decide the decoder from the buffered head: BOM first (it is the bytes
 * declaring themselves, and it outranks the header), then the header
 * charset, then `<meta charset>` inside the prescan window, then UTF-8.
 * A meta declaration of UTF-16 is read as UTF-8 — the prescan only works
 * because those bytes were ASCII-compatible, so they cannot actually be
 * UTF-16 (the HTML standard's rule, same reason).
 */
function decoderFromPrescan(
  buffered: Uint8Array[],
  bufferedBytes: number,
  headerDecoder: InstanceType<typeof TextDecoder> | null,
): InstanceType<typeof TextDecoder> {
  const head = new Uint8Array(Math.min(bufferedBytes, META_PRESCAN_BYTES));
  let offset = 0;
  for (const chunk of buffered) {
    if (offset >= head.length) break;
    const take = Math.min(chunk.length, head.length - offset);
    head.set(chunk.subarray(0, take), offset);
    offset += take;
  }
  if (head[0] === 0xff && head[1] === 0xfe) return new TextDecoder('utf-16le');
  if (head[0] === 0xfe && head[1] === 0xff) return new TextDecoder('utf-16be');
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return new TextDecoder('utf-8');
  if (headerDecoder) return headerDecoder;
  // ASCII-compatible scan: every byte maps to itself under latin1, so the
  // tag syntax is findable whatever single-byte encoding the page uses.
  const scanned = new TextDecoder('iso-8859-1').decode(head);
  const label = metaCharsetLabel(scanned);
  if (label && !/^utf-?16/i.test(label)) {
    const decoder = decoderForLabel(label);
    if (decoder) return decoder;
  }
  return new TextDecoder('utf-8');
}

/** Elements whose content is text: a `<meta>` inside is not a declaration. */
const PRESCAN_RAW_TEXT_ELEMENTS = new Set([
  'script',
  'style',
  'title',
  'textarea',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
]);

/**
 * The charset label a real `<meta>` declares in the prescan window, or
 * null. A tag scanner, not a regex over the window: comments and the
 * raw-text/RCDATA elements (`<script>`, `<title>`, …) are skipped whole,
 * so a `<meta charset>` quoted in a script string or a title cannot win
 * over the real declaration after it; tag ends respect quoted attribute
 * values, so `<meta name="a>b" charset="windows-1252">` is still found
 * and a `<meta …>` inside another tag's quoted attribute is not. Only a
 * `charset` attribute, or `http-equiv="content-type"` with a charset in
 * its `content`, counts — `charset=…` inside some other attribute's
 * value is text, not a declaration. Metas without a charset (viewport
 * and friends) are passed over. Bounded by the 1,024-byte window and
 * linear in it.
 */
function metaCharsetLabel(head: string): string | null {
  let i = 0;
  while (i < head.length) {
    const open = head.indexOf('<', i);
    if (open === -1) return null;
    if (head.startsWith('<!--', open)) {
      const end = head.indexOf('-->', open + 4);
      if (end === -1) return null;
      i = end + 3;
      continue;
    }
    const next = head[open + 1];
    if (next === '!' || next === '?') {
      // Doctype, bogus comment, processing instruction: ends at the
      // first `>`, as the parser ends it.
      const end = head.indexOf('>', open + 2);
      if (end === -1) return null;
      i = end + 1;
      continue;
    }
    const closing = next === '/';
    const nameStart = open + (closing ? 2 : 1);
    const first = head[nameStart];
    if (first === undefined || !isAsciiLetter(first)) {
      i = open + 1;
      continue;
    }
    let nameEnd = nameStart;
    while (nameEnd < head.length && isTagNameChar(head[nameEnd] as string)) nameEnd++;
    const name = head.slice(nameStart, nameEnd).toLowerCase();
    const tag = scanTagEnd(head, nameEnd);
    if (closing) {
      i = tag.end;
      continue;
    }
    if (name === 'plaintext') return null;
    if (PRESCAN_RAW_TEXT_ELEMENTS.has(name)) {
      const close = findRawTextClose(head, tag.end, name);
      if (close === -1) return null;
      i = scanTagEnd(head, close + 2 + name.length).end;
      continue;
    }
    if (name === 'meta') {
      const label = charsetFromMetaAttributes(parseAttributes(head, nameEnd, tag.innerEnd));
      if (label) return label;
    }
    i = tag.end;
  }
  return null;
}

/**
 * End of the tag starting before `from`, respecting quoted attribute
 * values: `end` is just past the closing `>` (or the window's end),
 * `innerEnd` is the `>` itself (or the window's end).
 */
function scanTagEnd(head: string, from: number): { end: number; innerEnd: number } {
  let quote = '';
  for (let k = from; k < head.length; k++) {
    const ch = head[k] as string;
    if (quote !== '') {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return { end: k + 1, innerEnd: k };
    }
  }
  return { end: head.length, innerEnd: head.length };
}

/**
 * Attributes in `head[start..innerEnd)`, names lowercased, first
 * occurrence winning (as the parser keeps it). Quoted values may hold
 * `>` and `=`; unquoted values end at whitespace.
 */
function parseAttributes(head: string, start: number, innerEnd: number): Map<string, string> {
  const attributes = new Map<string, string>();
  let i = start;
  while (i < innerEnd) {
    while (i < innerEnd && (isHtmlWhitespace(head[i] as string) || head[i] === '/')) i++;
    if (i >= innerEnd) break;
    const nameStart = i;
    while (
      i < innerEnd &&
      !isHtmlWhitespace(head[i] as string) &&
      head[i] !== '=' &&
      head[i] !== '/' &&
      head[i] !== '>'
    ) {
      i++;
    }
    const name = head.slice(nameStart, i).toLowerCase();
    while (i < innerEnd && isHtmlWhitespace(head[i] as string)) i++;
    let value = '';
    if (head[i] === '=') {
      i++;
      while (i < innerEnd && isHtmlWhitespace(head[i] as string)) i++;
      const quote = head[i];
      if (quote === '"' || quote === "'") {
        i++;
        const valueStart = i;
        while (i < innerEnd && head[i] !== quote) i++;
        value = head.slice(valueStart, i);
        if (i < innerEnd) i++;
      } else {
        const valueStart = i;
        while (i < innerEnd && !isHtmlWhitespace(head[i] as string) && head[i] !== '>') i++;
        value = head.slice(valueStart, i);
      }
    }
    if (name && !attributes.has(name)) attributes.set(name, value);
    if (i === nameStart) i++;
  }
  return attributes;
}

function charsetFromMetaAttributes(attributes: Map<string, string>): string | null {
  const direct = attributes.get('charset')?.trim();
  if (direct) return direct;
  if (attributes.get('http-equiv')?.trim().toLowerCase() === 'content-type') {
    const content = attributes.get('content');
    const match = content ? /charset\s*=\s*["']?\s*([a-zA-Z0-9._:-]+)/i.exec(content) : null;
    if (match?.[1]) return match[1];
  }
  return null;
}

/**
 * Index of the `</name` ending a raw-text element, or -1. The name must
 * be followed by whitespace, `/`, `>` or the window's end, so
 * `</scriptx>` inside a script is script text, as for the parser.
 */
function findRawTextClose(head: string, from: number, name: string): number {
  let i = from;
  for (;;) {
    const candidate = head.indexOf('</', i);
    if (candidate === -1) return -1;
    const nameStart = candidate + 2;
    let matches = true;
    for (let c = 0; c < name.length; c++) {
      const ch = head[nameStart + c];
      if (ch === undefined || ch.toLowerCase() !== name[c]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const after = head[nameStart + name.length];
      if (after === undefined || after === '>' || after === '/' || isHtmlWhitespace(after)) {
        return candidate;
      }
    }
    i = candidate + 2;
  }
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isTagNameChar(ch: string): boolean {
  return isAsciiLetter(ch) || (ch >= '0' && ch <= '9') || ch === '-';
}

function isHtmlWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';
}

type BodyStream = {
  chunks: AsyncIterable<Uint8Array>;
  close: () => Promise<void>;
};

/**
 * The decompressed byte stream, whichever transport shape it arrived in,
 * with one close that stops the socket on truncation or error.
 */
function openBodyStream(body: ReadableStream<Uint8Array>, encodings: string[]): BodyStream {
  if (encodings.length === 0) {
    const reader = body.getReader();
    let closed = false;
    return {
      chunks: {
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<Uint8Array>> {
              const { done, value } = await reader.read();
              return done ? { done: true, value: undefined } : { done: false, value };
            },
            async return(): Promise<IteratorResult<Uint8Array>> {
              await reader.cancel().catch(() => {});
              return { done: true, value: undefined };
            },
          };
        },
      },
      async close() {
        if (closed) return;
        closed = true;
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      },
    };
  }
  // Content-Encoding lists layers in the order applied; decode in reverse.
  const layers = [...encodings].reverse();
  let source: Readable = Readable.fromWeb(body as never) as Readable;
  const stages: Readable[] = [source];
  for (const encoding of layers) {
    const stage = DECOMPRESSOR_FACTORIES.get(encoding)?.() as unknown as Readable;
    source.pipe(stage as never);
    source = stage;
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
    // No `body.cancel()` here: `Readable.fromWeb` locks the web side, so
    // cancelling it directly throws `ERR_INVALID_STATE`. Destroying the Node
    // entry stage already releases the web source.
  };
  return {
    chunks: (async function* () {
      try {
        for await (const chunk of source as AsyncIterable<Uint8Array | string>) {
          yield typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
        }
      } catch (error) {
        destroyAll();
        throw error instanceof Error ? error : new Error(String(error));
      }
    })(),
    async close() {
      destroyAll();
    },
  };
}
