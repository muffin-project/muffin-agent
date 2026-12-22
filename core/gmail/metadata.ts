import { lookup } from 'node:dns/promises';
import { debuglog } from 'node:util';
import { z } from 'zod';
import { locateSecret, readSecret } from '../config/config.js';
import { hostAllowed, loadEgress } from '../net/egress.js';
import {
  buildPinnedUrl,
  defaultPinnedFetch,
  readBoundedBody,
  resolvePinnedIp,
} from '../net/pinned-fetch.js';
import { type GmailGrant, gmailAddress, loadGmailGrant } from './grant.js';

const HOST = 'gmail.googleapis.com';
const API = `https://${HOST}/gmail/v1/users/`;
const SECRET = 'secret://gmail_metadata_token';
const PAGE_SIZE = 5;
const MAX_RESPONSE_CHARS = 64_000;

const messages = {
  disconnected: 'No Gmail account is selected for this Muffin Home.',
  changed: 'The Gmail account selection changed during the read. Request a new sample.',
  invalid: 'The Gmail account selection is unreadable. Review it with muffin gmail.',
  egress: 'Gmail API access is disabled by the Muffin egress policy.',
  diagnostics: 'Disable Node HTTP and HTTPS debugging before reading Gmail metadata.',
  credential: 'The Gmail metadata credential is missing, expired or rejected.',
  permission: 'Gmail refused metadata access. Check the Google grant and provider limits.',
  identity: 'The Gmail credential belongs to a different account than the local selection.',
  response: 'Gmail returned an unexpected metadata response.',
  unavailable: 'Gmail is unavailable for this metadata read.',
} as const;

type Failure = keyof typeof messages;
type RequestResult = { data: unknown } | { failure: Failure };

const profile = z.object({ emailAddress: gmailAddress });
const messageId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const page = z.strictObject({
  messages: z.array(z.unknown()).default([]),
  nextPageToken: z.string().min(1).optional(),
});
const messageRef = z.object({ id: messageId });
const message = z.object({
  id: messageId,
  payload: z
    .object({
      headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
    })
    .optional(),
});

function grantForRead(home: string): GmailGrant | Failure {
  try {
    return loadGmailGrant(home) ?? 'disconnected';
  } catch {
    return 'invalid';
  }
}

function allowsApi(home: string): boolean {
  try {
    return hostAllowed(HOST, loadEgress(home));
  } catch {
    return false;
  }
}

function currentGrantFailure(home: string, expected: GmailGrant, token: string): Failure | null {
  const current = grantForRead(home);
  if (typeof current === 'string') return current;
  if (current.revision !== expected.revision || current.account !== expected.account)
    return 'changed';
  if (!allowsApi(home)) return 'egress';
  try {
    return readSecret(SECRET, home) === token ? null : 'credential';
  } catch {
    return 'credential';
  }
}

export function gmailMetadataStatus(home: string): {
  state: Failure | 'configured';
  detail: string;
  blocked: boolean;
} {
  const grant = grantForRead(home);
  if (typeof grant === 'string') {
    return { state: grant, detail: messages[grant], blocked: grant !== 'disconnected' };
  }
  if (!allowsApi(home)) return { state: 'egress', detail: messages.egress, blocked: true };
  try {
    if (locateSecret(SECRET, home)) {
      return {
        state: 'configured',
        detail: 'Gmail metadata configured locally. Access is checked on read.',
        blocked: false,
      };
    }
  } catch {
    // Report a fixed diagnostic without exposing a path or a secret.
  }
  return { state: 'credential', detail: messages.credential, blocked: true };
}

function headerValue(payload: z.infer<typeof message>['payload'], key: string, token: string) {
  const matches = payload?.headers?.filter((header) => header.name.toLowerCase() === key);
  if (matches?.length !== 1) return '';
  const value = matches[0]?.value.trim() ?? '';
  return value.length <= 1024 && !value.includes(token) && !/[\r\n]/.test(value) ? value : '';
}

function projectMessage(data: unknown, id: string, token: string) {
  const parsed = message.safeParse(data);
  if (!parsed.success || parsed.data.id !== id) return null;
  const from = headerValue(parsed.data.payload, 'from', token);
  const address = from.match(/^[^<>]*<([^<>]+)>$/)?.[1] ?? from;
  const date = headerValue(parsed.data.payload, 'date', token);
  // Keep the sender-declared Date header in its original time zone. A
  // conservative calendar syntax excludes arbitrary surrounding text.
  const looksLikeDate =
    /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), )?\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}(?::\d{2})? (?:[+-]\d{4}|UT|GMT)$/i.test(
      date,
    );
  return {
    messageId: id,
    fromAddress: z.email().max(254).safeParse(address).data ?? null,
    declaredDate: looksLikeDate && Number.isFinite(Date.parse(date)) ? date : null,
  };
}

function failed(reason: Failure): { ok: false; error: Failure; message: string } {
  return { ok: false, error: reason, message: messages[reason] };
}

export function readGmailMetadata(home: string, signal?: AbortSignal) {
  return gmailRequest(home, 'metadata', signal);
}

/** Explicit, minimum-data access check. Never offered to the model. */
export function verifyGmailProfile(home: string, signal?: AbortSignal, expectedRevision?: string) {
  return gmailRequest(home, 'verify', signal, expectedRevision);
}

/** Keep verification and reads behind the same credential, destination and grant checks. */
async function gmailRequest(
  home: string,
  mode: 'metadata' | 'verify',
  signal?: AbortSignal,
  expectedRevision?: string,
): Promise<{ ok: true; content: string } | { ok: false; error: Failure; message: string }> {
  const grant = grantForRead(home);
  if (typeof grant === 'string') return failed(grant);
  if (expectedRevision !== undefined && grant.revision !== expectedRevision)
    return failed('changed');
  if (!allowsApi(home)) return failed('egress');
  // Native HTTP diagnostics can log the wire response before it is projected.
  if (debuglog('http').enabled || debuglog('https').enabled) return failed('diagnostics');

  let token: string;
  try {
    token = readSecret(SECRET, home);
    if (!/^[a-zA-Z0-9._~+/-]{16,4096}=*$/.test(token) || token.length > 4096)
      return failed('credential');
  } catch {
    return failed('credential');
  }

  const deadline = AbortSignal.timeout(12_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const pinned = await resolvePinnedIp(HOST, (host) => lookup(host, { all: true }));
  const address = pinned.address;
  if (address === null) return failed('unavailable');

  const get = async (route: string, query: URLSearchParams): Promise<RequestResult> => {
    const blocked = currentGrantFailure(home, grant, token);
    if (blocked || requestSignal.aborted) return { failure: blocked ?? 'unavailable' };
    const url = new URL(`${API}${route}`);
    url.search = query.toString();
    try {
      const response = await defaultPinnedFetch(buildPinnedUrl(url, address), {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          'accept-encoding': 'identity',
          host: HOST,
        },
        redirect: 'manual',
        signal: requestSignal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 401) return { failure: 'credential' };
        if (response.status === 403) return { failure: 'permission' };
        return { failure: 'unavailable' };
      }
      const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
      if (encoding && encoding !== 'identity') {
        await response.body?.cancel().catch(() => undefined);
        return { failure: 'response' };
      }
      const body = await readBoundedBody(response, MAX_RESPONSE_CHARS);
      if (body.truncated) return { failure: 'response' };
      return { data: JSON.parse(body.text) };
    } catch (error) {
      return { failure: error instanceof SyntaxError ? 'response' : 'unavailable' };
    }
  };

  const identity = await get('me/profile', new URLSearchParams({ fields: 'emailAddress' }));
  if ('failure' in identity) return failed(identity.failure);
  const verified = profile.safeParse(identity.data);
  if (!verified.success) return failed('response');
  if (verified.data.emailAddress !== grant.account) return failed('identity');

  if (mode === 'verify') {
    const revoked = currentGrantFailure(home, grant, token);
    if (revoked) return failed(revoked);
    if (requestSignal.aborted) return failed('unavailable');
    return {
      ok: true,
      content: 'Gmail profile matches the selected account. Mail access is checked on read.',
    };
  }

  const route = `${encodeURIComponent(grant.account)}/messages`;
  const listed = await get(
    route,
    new URLSearchParams({ maxResults: String(PAGE_SIZE), fields: 'messages(id),nextPageToken' }),
  );
  if ('failure' in listed) return failed(listed.failure);
  const sample = page.safeParse(listed.data);
  if (!sample.success) return failed('response');

  const query = new URLSearchParams([
    ['format', 'metadata'],
    ['metadataHeaders', 'From'],
    ['metadataHeaders', 'Date'],
    ['fields', 'id,payload(headers(name,value))'],
  ]);
  const seen = new Set<string>();
  const rows = [];
  let unreadable = 0;
  for (const entry of sample.data.messages.slice(0, PAGE_SIZE)) {
    const parsed = messageRef.safeParse(entry);
    if (!parsed.success || parsed.data.id.includes(token) || seen.has(parsed.data.id)) {
      unreadable++;
      continue;
    }
    const { id } = parsed.data;
    seen.add(id);
    const fetched = await get(`${route}/${id}`, query);
    if ('failure' in fetched) {
      if (fetched.failure !== 'response' && fetched.failure !== 'unavailable') {
        return failed(fetched.failure);
      }
      unreadable++;
      continue;
    }
    const row = projectMessage(fetched.data, id, token);
    if (row) rows.push(row);
    else unreadable++;
  }

  const revoked = currentGrantFailure(home, grant, token);
  if (revoked) return failed(revoked);
  if (signal?.aborted) return failed('unavailable');
  if (rows.length === 0 && unreadable > 0) return failed('unavailable');
  const moreAvailable = !!sample.data.nextPageToken || sample.data.messages.length > PAGE_SIZE;
  return {
    ok: true,
    content: JSON.stringify({
      source: 'Gmail',
      complete: unreadable === 0 && !moreAvailable,
      moreAvailable,
      unreadableMessages: unreadable,
      messages: rows,
    }),
  };
}
