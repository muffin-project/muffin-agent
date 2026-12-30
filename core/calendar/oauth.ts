import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { CodeChallengeMethod, type Credentials, gaxios, OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import { readSecret, secretDir } from '../config/config.js';
import { ensurePrivateDir } from '../config/private-fs.js';
import { acquireSqliteMutex, acquireSqliteMutexSync } from '../lock/sqlite-mutex.js';
import { hostAllowed, loadEgress } from '../net/egress.js';
import {
  buildPinnedUrl,
  defaultPinnedFetch,
  pinnedCredentialDebugEnabled,
  readBoundedBody,
  resolvePinnedIp,
} from '../net/pinned-fetch.js';
import { openCalendarCallback } from './oauth-callback.js';
import {
  type CalendarSelection,
  canonicalCalendarZone,
  disconnectCalendar,
  loadCalendarSelection,
  restoreCalendarSelection,
  selectCalendar,
} from './selection.js';

const SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';
const TOKEN_HOST = 'oauth2.googleapis.com';
const TOKEN_ENDPOINT = `https://${TOKEN_HOST}/token`;
const SESSION = 'google_calendar_oauth_session';
const CLIENT_REF = 'secret://google_calendar_desktop_client';
const EXPIRY_WINDOW_MS = 30_000;

const token = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[a-zA-Z0-9._~+/-]+=*$/);
const suitableTokens = z.object({
  access_token: token,
  refresh_token: token.optional(),
  expiry_date: z.number().int().positive(),
  scope: z.string().optional(),
  token_type: z.string().regex(/^bearer$/i),
});
const savedSession = z.strictObject({
  calendarRevision: z.uuid(),
  sessionId: z.uuid(),
  clientHash: z.hash('sha256'),
  access: token,
  refresh: token,
  expires: z.number().int().positive(),
  rejected: z.boolean().optional(),
});
type Session = z.infer<typeof savedSession>;
const desktopClient = z.object({
  installed: z.object({
    client_id: z.string().min(1).max(512).endsWith('.apps.googleusercontent.com'),
    client_secret: z.string().min(1).max(512),
  }),
});
type Client = z.infer<typeof desktopClient>['installed'];

/**
 * Muffin's own registered Google Desktop client, shipped with the product
 * when it exists. Google treats Desktop clients as public clients that
 * cannot keep a secret; PKCE is the protection, so this value is declared
 * here in the open, never collected in chat and never invented.
 *
 * Today it does not exist: no client is registered and Google verification
 * for the sensitive scope has not happened, so this stays `null` and the
 * one-tap card declares itself blocked instead of faking a consent screen.
 * When registration and verification are done, filling this one constant
 * (client_id + client_secret of the Desktop client) is the whole change:
 * the card, ticket, egress and receipt already run on it. Until then an
 * owner-provided Desktop client saved on this host (terminal recovery)
 * is the only client the flow can use.
 */
export const shippedCalendarClient: Client | null = null;

export type CalendarOAuthErrorKind =
  | 'selection'
  | 'selection-rollback'
  | 'changed'
  | 'client'
  | 'policy'
  | 'scope'
  | 'refused'
  | 'cancelled'
  | 'browser'
  | 'debug'
  | 'provider';
const errors: Record<CalendarOAuthErrorKind, string> = {
  selection: 'Select an owned calendar and its time zone before connecting Google.',
  'selection-rollback':
    'Google Calendar authorization could not be saved and the prior local selection could not be restored; it may have changed.',
  changed: 'The local Calendar selection or authorization changed. Start a new connection.',
  client: 'Install an owner-provided Google Desktop client configuration before connecting.',
  policy: 'Calendar OAuth requires oauth2.googleapis.com in the Muffin egress policy.',
  scope: 'Google did not return exactly the required owned-events read-only scope.',
  refused: 'Google Calendar consent was declined.',
  cancelled: 'Google Calendar sign-in was cancelled or timed out.',
  browser: 'Could not open a browser on this host for Google Calendar consent.',
  debug: 'Disable native HTTP debugging before starting Calendar consent.',
  provider: 'Google Calendar authorization could not be saved. Check the Desktop client and retry.',
};
/**
 * Typed consent-flow failure. Exported so the one-tap egress hook can
 * abort the exchange with the exact kind (`policy` when widening the
 * declared hosts failed) instead of a generic error the flow would
 * flatten to `provider`.
 */
export class CalendarAuthError extends Error {
  constructor(readonly kind: CalendarOAuthErrorKind) {
    super(errors[kind]);
  }
}

function withSessionLock<T>(home: string, run: () => T): T {
  const unlock = acquireSqliteMutexSync(
    join(home, 'google-calendar-oauth.lock'),
    errors.changed,
    1000,
  );
  try {
    return run();
  } finally {
    unlock();
  }
}

function sessionPath(home: string) {
  return join(secretDir('home', home), SESSION);
}

function readSession(home: string): Session | null {
  let fd: number;
  try {
    fd = openSync(
      sessionPath(home),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32_768 || (stat.mode & 0o077) !== 0) {
      throw new CalendarAuthError('provider');
    }
    return savedSession.parse(JSON.parse(readFileSync(fd, 'utf8')));
  } finally {
    closeSync(fd);
  }
}

function saveSession(home: string, value: Session) {
  const dir = secretDir('home', home);
  if (!ensurePrivateDir(dir)) throw new CalendarAuthError('provider');
  const dest = sessionPath(home);
  const scratch = `${dest}.${randomUUID()}.tmp`;
  try {
    writeFileSync(scratch, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(scratch, dest);
  } finally {
    rmSync(scratch, { force: true });
  }
}

function sameSelection(home: string, selection: CalendarSelection) {
  const current = loadCalendarSelection(home);
  return current?.revision === selection.revision && current.calendarId === selection.calendarId;
}

function canReachTokenEndpoint(home: string) {
  try {
    return hostAllowed(TOKEN_HOST, loadEgress(home));
  } catch {
    return false;
  }
}

function loadClient(home: string): Client {
  try {
    const raw = readSecret(CLIENT_REF, home);
    if (raw.length > 8192) throw new Error();
    return desktopClient.parse(JSON.parse(raw)).installed;
  } catch {
    // No owner-provided client on this host: the shipped public client is
    // the only other source, and it is absent until Muffin registers one.
    if (shippedCalendarClient) return shippedCalendarClient;
    throw new CalendarAuthError('client');
  }
}

/**
 * Whether a consent screen can honestly be offered from chat: a shipped
 * Muffin client, or an owner-provided Desktop client already saved on this
 * host. Reads no token and calls no provider.
 */
export function calendarClientAvailable(home: string): boolean {
  try {
    loadClient(home);
    return true;
  } catch {
    return false;
  }
}

function clientHash(client: Client) {
  return createHash('sha256').update(JSON.stringify(client)).digest('hex');
}

function makeClient(
  client: Client,
  signal: AbortSignal,
  authorizeRequest: () => void,
  redirectUri?: string,
) {
  const sdk = new OAuth2Client({
    clientId: client.client_id,
    clientSecret: client.client_secret,
    ...(redirectUri === undefined ? {} : { redirectUri }),
    transporterOptions: {
      timeout: 8_000,
      fetchImplementation: async (input, init) => {
        authorizeRequest();
        signal.throwIfAborted();
        const form = init?.body;
        if (
          String(input) !== TOKEN_ENDPOINT ||
          init?.method !== 'POST' ||
          !form ||
          (typeof form !== 'string' && !(form instanceof URLSearchParams))
        ) {
          throw new CalendarAuthError('provider');
        }
        // The official SDK builds and parses the form. Only its fixed HTTPS
        // exchange may leave this process, without redirects or diagnostics.
        const pinned = await resolvePinnedIp(TOKEN_HOST, (host) => lookup(host, { all: true }));
        if (pinned.address === null) throw new CalendarAuthError('provider');
        authorizeRequest();
        signal.throwIfAborted();
        const headers = new Headers(init.headers);
        headers.set('host', TOKEN_HOST);
        headers.set('accept-encoding', 'identity');
        const response = await defaultPinnedFetch(
          buildPinnedUrl(new URL(TOKEN_ENDPOINT), pinned.address),
          {
            method: 'POST',
            headers,
            body: form,
            signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
            redirect: 'manual',
          },
        );
        if (response.status !== 200 && response.status !== 400 && response.status !== 401) {
          await response.body?.cancel().catch(() => undefined);
          throw new CalendarAuthError('provider');
        }
        const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
        if (encoding && encoding !== 'identity') {
          await response.body?.cancel().catch(() => undefined);
          throw new CalendarAuthError('provider');
        }
        const body = await readBoundedBody(response, 32_768);
        if (body.truncated) throw new CalendarAuthError('provider');
        return new Response(body.text, {
          status: response.status,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
  });
  sdk.transporter.interceptors.request.add({
    resolved: async (options) => ({ ...options, retry: false }),
  });
  return sdk;
}

function requireScope(credentials: Credentials, allowOmitted = false) {
  if (!(allowOmitted && credentials.scope === undefined) && credentials.scope?.trim() !== SCOPE) {
    throw new CalendarAuthError('scope');
  }
}

function checkSelection(home: string, selection: CalendarSelection | null, sessionId?: string) {
  const current = loadCalendarSelection(home);
  const same =
    selection === null
      ? current === null
      : current?.revision === selection.revision && current.calendarId === selection.calendarId;
  if (!same || readSession(home)?.sessionId !== sessionId) {
    throw new CalendarAuthError('changed');
  }
}

function checkAuthority(home: string, selection: CalendarSelection | null, sessionId?: string) {
  checkSelection(home, selection, sessionId);
  if (!canReachTokenEndpoint(home)) throw new CalendarAuthError('policy');
}

const API_HOST = 'www.googleapis.com';
const primaryMetadata = z.object({
  kind: z.literal('calendar#events'),
  timeZone: z.string(),
  accessRole: z.string(),
});

/**
 * After consent, learn the primary calendar's time zone from the same
 * events endpoint the agenda reads, with no event fields requested. The
 * granted scope cannot list calendars; Google's `primary` alias names the
 * consenting account's own calendar, and `accessRole: owner` proves it.
 */
async function fetchPrimaryTimeZone(
  home: string,
  access: string,
  signal: AbortSignal,
  authorizeRequest: () => void,
): Promise<string> {
  let allowed = false;
  try {
    allowed = hostAllowed(API_HOST, loadEgress(home));
  } catch {
    allowed = false;
  }
  if (!allowed) throw new CalendarAuthError('policy');
  const url = new URL('/calendar/v3/calendars/primary/events', `https://${API_HOST}`);
  url.search = new URLSearchParams({
    timeMin: new Date().toISOString(),
    maxResults: '1',
    fields: 'kind,timeZone,accessRole',
  }).toString();
  authorizeRequest();
  signal.throwIfAborted();
  const pinned = await resolvePinnedIp(API_HOST, (host) => lookup(host, { all: true }));
  if (pinned.address === null) throw new CalendarAuthError('provider');
  authorizeRequest();
  signal.throwIfAborted();
  const response = await defaultPinnedFetch(buildPinnedUrl(url, pinned.address), {
    method: 'GET',
    headers: {
      authorization: `Bearer ${access}`,
      accept: 'application/json',
      'accept-encoding': 'identity',
      host: API_HOST,
    },
    redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new CalendarAuthError('provider');
  }
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') {
    await response.body?.cancel().catch(() => undefined);
    throw new CalendarAuthError('provider');
  }
  const body = await readBoundedBody(response, 32_768);
  if (body.truncated) throw new CalendarAuthError('provider');
  const parsed = primaryMetadata.safeParse(JSON.parse(body.text));
  if (!parsed.success || parsed.data.accessRole !== 'owner') {
    throw new CalendarAuthError('provider');
  }
  const zone = canonicalCalendarZone(parsed.data.timeZone);
  if (!zone) throw new CalendarAuthError('provider');
  return zone;
}

export type CalendarConnectOptions = {
  /**
   * One-tap connect from chat: consent comes first and the primary
   * calendar plus its true time zone are selected automatically from
   * the consent — always, even over a prior explicit selection of
   * another calendar or a stale time zone, because the card and the
   * receipt promise the primary calendar. The prior selection is only
   * replaced after consent and exact-scope checks pass; any failure
   * before the session is saved restores it exactly and verifies the
   * restore, or declares `selection-rollback` when that cannot be
   * proven. Without this (terminal recovery) an explicit prior
   * selection is required
   * and kept, as before.
   */
  autoSelectPrimary?: boolean;
  /**
   * Live authority recheck (the current owner DM), consulted again
   * immediately before the egress-widening hook runs and immediately
   * before the selection/session are saved: authority at tap time is
   * not authority minutes later, after a consent screen. False aborts
   * as `changed` and saves nothing.
   */
  stillAuthorized?: () => boolean;
  /**
   * Runs after Google returns a consent code and before the token
   * exchange: the one moment where widening egress to the declared hosts
   * is an effect of the owner's tap plus consent. Refusal, cancellation
   * and timeout never reach it, so they widen nothing. Throwing aborts
   * the exchange before any token is requested or saved.
   */
  beforeTokenExchange?: () => Promise<void> | void;
  /** The consent screen was handed to the host browser. */
  onBrowserOpened?: () => void;
};

export type CalendarConnectResult =
  | { ok: true; selection: CalendarSelection }
  | { ok: false; kind: CalendarOAuthErrorKind; message: string };

/**
 * The one consent flow, shared by the terminal recovery command and the
 * one-tap card. Failure kinds stay distinct so the card can offer the
 * right remedy instead of one flattened error. The one failure that
 * may leave a changed selection behind — a session save that does not
 * complete and whose selection rollback does not verify — is declared
 * as `selection-rollback`, never as nothing saved.
 */
export async function connectCalendarOAuthDetailed(
  home: string,
  openBrowser: (url: string, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
  options: CalendarConnectOptions = {},
): Promise<CalendarConnectResult> {
  try {
    if (pinnedCredentialDebugEnabled()) throw new CalendarAuthError('debug');
    const selection = loadCalendarSelection(home);
    if (!selection && !options.autoSelectPrimary) throw new CalendarAuthError('selection');
    const before = readSession(home)?.sessionId;
    const client = loadClient(home);
    // Consent itself needs no egress: the browser talks to Google and the
    // callback is loopback. Policy is enforced at the token exchange,
    // after `beforeTokenExchange` had its chance to widen the declared
    // hosts. The terminal path passes no hook, so it keeps failing here,
    // before any browser opens, exactly as before.
    if (options.beforeTokenExchange) checkSelection(home, selection, before);
    else checkAuthority(home, selection, before);
    const callback = await openCalendarCallback(signal);
    try {
      const sdk = makeClient(
        client,
        signal,
        () => checkAuthority(home, selection, before),
        callback.redirectUri,
      );
      const pkce = await sdk.generateCodeVerifierAsync();
      if (!pkce.codeChallenge) throw new CalendarAuthError('provider');
      const url = sdk.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent select_account',
        response_type: 'code',
        scope: SCOPE,
        state: callback.state,
        code_challenge_method: CodeChallengeMethod.S256,
        code_challenge: pkce.codeChallenge,
      });
      signal.throwIfAborted();
      try {
        await openBrowser(url, signal);
      } catch {
        throw new CalendarAuthError('browser');
      }
      options.onBrowserOpened?.();
      const consent = await callback.callback;
      if ('refused' in consent) throw new CalendarAuthError('refused');
      if ('cancelled' in consent) throw new CalendarAuthError('cancelled');
      checkSelection(home, selection, before);
      if (options.stillAuthorized && !options.stillAuthorized())
        throw new CalendarAuthError('changed');
      await options.beforeTokenExchange?.();
      checkAuthority(home, selection, before);
      const { tokens } = await sdk.getToken({
        code: consent.code,
        codeVerifier: pkce.codeVerifier,
      });
      // Exactly the declared scope, or nothing is saved. A wider grant
      // from Google is refused here, before selection or session exist.
      requireScope(tokens);
      const valid = suitableTokens.parse(tokens);
      const refresh = valid.refresh_token;
      if (!refresh || valid.expiry_date <= Date.now()) throw new CalendarAuthError('provider');
      const timeZone = options.autoSelectPrimary
        ? await fetchPrimaryTimeZone(home, valid.access_token, signal, () =>
            checkAuthority(home, selection, before),
          )
        : null;
      const saved = withSessionLock(home, () => {
        signal.throwIfAborted();
        checkAuthority(home, selection, before);
        if (clientHash(loadClient(home)) !== clientHash(client))
          throw new CalendarAuthError('changed');
        if (options.stillAuthorized && !options.stillAuthorized())
          throw new CalendarAuthError('changed');
        const chosen = options.autoSelectPrimary
          ? selectCalendar(home, 'primary', timeZone as string)
          : (selection as CalendarSelection);
        try {
          saveSession(home, {
            calendarRevision: chosen.revision,
            sessionId: randomUUID(),
            clientHash: clientHash(client),
            access: valid.access_token,
            refresh,
            expires: valid.expiry_date,
          });
        } catch (error) {
          // An auto-selected calendar without its session is not a
          // half-connection the owner asked for: a failure keeps the
          // prior selection exactly (or none), never the new primary.
          // The rollback is verified, not assumed: restoring without
          // throwing is not proof the prior selection is back, so the
          // state on disk is read again and compared exactly. A
          // rollback that fails or does not verify is its own declared
          // kind — never folded into the original failure, whose text
          // may claim nothing was saved.
          if (options.autoSelectPrimary) {
            try {
              if (selection === null) disconnectCalendar(home);
              else restoreCalendarSelection(home, selection);
              const restored = loadCalendarSelection(home);
              const back =
                selection === null
                  ? restored === null
                  : restored?.revision === selection.revision &&
                    restored.calendarId === selection.calendarId &&
                    restored.timeZone === selection.timeZone;
              if (!back) throw new Error('selection rollback did not verify');
            } catch {
              throw new CalendarAuthError('selection-rollback');
            }
          }
          throw error;
        }
        return chosen;
      });
      return { ok: true, selection: saved };
    } finally {
      callback.close();
    }
  } catch (error) {
    if (signal.aborted) return { ok: false, kind: 'cancelled', message: errors.cancelled };
    if (error instanceof CalendarAuthError)
      return { ok: false, kind: error.kind, message: error.message };
    return { ok: false, kind: 'provider', message: errors.provider };
  }
}

export async function connectCalendarOAuth(
  home: string,
  openBrowser: (url: string, signal: AbortSignal) => Promise<void>,
  signal: AbortSignal,
): Promise<string | null> {
  const result = await connectCalendarOAuthDetailed(home, openBrowser, signal);
  return result.ok ? null : result.message;
}

export function selectCalendarForAgenda(home: string, id: string, zone: string) {
  withSessionLock(home, () => {
    selectCalendar(home, id, zone);
    rmSync(sessionPath(home), { force: true });
  });
}

export function disconnectCalendarOAuth(home: string) {
  withSessionLock(home, () => {
    disconnectCalendar(home);
    rmSync(sessionPath(home), { force: true });
  });
}

export function calendarOAuthStatus(home: string, selection: CalendarSelection) {
  const saved = readSession(home);
  if (!saved || saved.calendarRevision !== selection.revision) return null;
  try {
    if (saved.rejected || clientHash(loadClient(home)) !== saved.clientHash) {
      return {
        state: 'credential' as const,
        detail: 'Google Calendar authorization needs reconnection.',
        blocked: true,
      };
    }
  } catch (error) {
    return {
      state: 'credential' as const,
      detail: error instanceof CalendarAuthError ? error.message : errors.client,
      blocked: true,
    };
  }
  if (saved.expires <= Date.now() + EXPIRY_WINDOW_MS) {
    return !canReachTokenEndpoint(home)
      ? { state: 'oauth-policy' as const, detail: errors.policy, blocked: true }
      : {
          state: 'renewal' as const,
          detail: 'Saved Google Calendar access is expiring. Muffin will try renewal on read.',
          blocked: false,
        };
  }
  return {
    state: 'configured' as const,
    detail: 'Google Calendar authorization saved. Calendar access is checked on read.',
    blocked: false,
  };
}

export async function calendarOAuthAccess(
  home: string,
  selection: CalendarSelection,
  callerSignal?: AbortSignal,
): Promise<{ access: string; current: () => boolean } | null> {
  const saved = readSession(home);
  if (!saved || saved.calendarRevision !== selection.revision) return null;
  const client = loadClient(home);
  if (saved.rejected || clientHash(client) !== saved.clientHash)
    throw new CalendarAuthError('client');
  const current = () => {
    try {
      const latest = readSession(home);
      return (
        sameSelection(home, selection) &&
        latest?.sessionId === saved.sessionId &&
        !latest.rejected &&
        clientHash(loadClient(home)) === saved.clientHash
      );
    } catch {
      return false;
    }
  };
  if (saved.expires > Date.now() + EXPIRY_WINDOW_MS) return { access: saved.access, current };
  const deadline = AbortSignal.timeout(18_000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  // A refresh can rotate the credential. Serialize it across processes, while
  // keeping the local select/disconnect lock free during network I/O.
  const unlock = await acquireSqliteMutex(
    join(home, 'google-calendar-oauth-refresh.lock'),
    errors.provider,
    9_000,
  );
  try {
    signal.throwIfAborted();
    const latest = readSession(home);
    if (!latest || latest.rejected || !current()) throw new CalendarAuthError('changed');
    if (latest.expires > Date.now() + EXPIRY_WINDOW_MS) return { access: latest.access, current };
    const access = await renewCalendarOAuth(home, selection, client, latest, current, signal);
    return { access, current };
  } finally {
    unlock();
  }
}

async function renewCalendarOAuth(
  home: string,
  selection: CalendarSelection,
  client: Client,
  saved: Session,
  current: () => boolean,
  signal: AbortSignal,
): Promise<string> {
  const sdk = makeClient(client, signal, () => {
    checkAuthority(home, selection, saved.sessionId);
    if (!current()) throw new CalendarAuthError('changed');
  });
  sdk.setCredentials({ refresh_token: saved.refresh });
  let receivedRefresh: string | null | undefined;
  sdk.on('tokens', (creds: Credentials) => {
    receivedRefresh = creds.refresh_token;
  });
  try {
    const { credentials } = await sdk.refreshAccessToken();
    requireScope(credentials, true);
    const valid = suitableTokens.parse(credentials);
    if (valid.expiry_date <= Date.now()) throw new CalendarAuthError('provider');
    return withSessionLock(home, () => {
      signal.throwIfAborted();
      checkAuthority(home, selection, saved.sessionId);
      if (!current()) throw new CalendarAuthError('changed');
      saveSession(home, {
        ...saved,
        access: valid.access_token,
        refresh: token.parse(receivedRefresh ?? saved.refresh),
        expires: valid.expiry_date,
      });
      return valid.access_token;
    });
  } catch (error) {
    if (
      error instanceof gaxios.GaxiosError &&
      error.response?.status === 400 &&
      (error.response.data as { error?: string } | undefined)?.error === 'invalid_grant'
    ) {
      withSessionLock(home, () => {
        const latest = readSession(home);
        if (current() && latest?.access === saved.access && latest.refresh === saved.refresh) {
          saveSession(home, { ...saved, rejected: true });
        }
      });
    }
    throw new CalendarAuthError('provider');
  }
}
