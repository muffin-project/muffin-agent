import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCalendarSelection, selectCalendar } from './selection.js';

const SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';

const fake = vi.hoisted(() => ({
  consent: { code: 'fixture-code' } as { code: string } | { refused: true } | { cancelled: true },
  scope: 'https://www.googleapis.com/auth/calendar.events.owned.readonly',
  primaryRole: 'owner',
  primaryZone: 'Europe/Rome',
  tokenCalls: 0,
  // Selection rollback sabotage: throw, or silently not restore (the
  // verified rollback must catch the second by reading state back).
  restoreMode: 'ok' as 'ok' | 'throw' | 'noop',
  disconnectMode: 'ok' as 'ok' | 'throw' | 'noop',
}));

vi.mock('google-auth-library', () => ({
  CodeChallengeMethod: { S256: 'S256' },
  gaxios: { GaxiosError: class extends Error {} },
  OAuth2Client: class {
    transporter = { interceptors: { request: { add: () => {} } } };
    setCredentials() {}
    on() {}
    async generateCodeVerifierAsync() {
      return { codeVerifier: 'fixture-verifier', codeChallenge: 'fixture-challenge' };
    }
    generateAuthUrl() {
      return 'https://accounts.google.com/o/oauth2/v2/auth?fixture=1';
    }
    async getToken() {
      fake.tokenCalls += 1;
      return {
        tokens: {
          access_token: 'fixture-access',
          refresh_token: 'fixture-refresh',
          expiry_date: Date.now() + 3_600_000,
          scope: fake.scope,
          token_type: 'Bearer',
        },
      };
    }
  },
}));

vi.mock('./selection.js', async (original) => {
  const actual = await original<typeof import('./selection.js')>();
  return {
    ...actual,
    restoreCalendarSelection: (
      home: string,
      selection: Parameters<typeof actual.restoreCalendarSelection>[1],
    ) => {
      if (fake.restoreMode === 'throw') throw new Error('fixture restore failure');
      if (fake.restoreMode === 'noop') return selection;
      return actual.restoreCalendarSelection(home, selection);
    },
    disconnectCalendar: (home: string) => {
      if (fake.disconnectMode === 'throw') throw new Error('fixture disconnect failure');
      if (fake.disconnectMode === 'noop') return;
      actual.disconnectCalendar(home);
    },
  };
});

vi.mock('./oauth-callback.js', () => ({
  openCalendarCallback: async () => ({
    callback: Promise.resolve(fake.consent),
    close: () => {},
    state: 'fixture-state',
    redirectUri: 'http://127.0.0.1:9/',
  }),
}));

vi.mock('../net/pinned-fetch.js', async (original) => ({
  ...(await original<typeof import('../net/pinned-fetch.js')>()),
  pinnedCredentialDebugEnabled: () => false,
  resolvePinnedIp: async () => ({ address: '93.184.216.34', error: null }),
  buildPinnedUrl: (url: URL) => url,
  defaultPinnedFetch: async () =>
    new Response(
      JSON.stringify({
        kind: 'calendar#events',
        accessRole: fake.primaryRole,
        timeZone: fake.primaryZone,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
}));

import {
  CalendarAuthError,
  calendarClientAvailable,
  connectCalendarOAuthDetailed,
  shippedCalendarClient,
} from './oauth.js';

describe('Calendar one-tap OAuth flow', () => {
  let home: string;
  const browser = vi.fn(async () => {});

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'muffin-calendar-onetap-'));
    mkdirSync(join(home, 'rot'));
    mkdirSync(join(home, 'secrets'), { mode: 0o700 });
    writeFileSync(
      join(home, 'rot', 'egress.json'),
      JSON.stringify({ schemaVersion: 1, allow: ['www.googleapis.com', 'oauth2.googleapis.com'] }),
    );
    fake.consent = { code: 'fixture-code' };
    fake.scope = SCOPE;
    fake.primaryRole = 'owner';
    fake.primaryZone = 'Europe/Rome';
    fake.tokenCalls = 0;
    fake.restoreMode = 'ok';
    fake.disconnectMode = 'ok';
    browser.mockClear();
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function installClient() {
    writeFileSync(
      join(home, 'secrets', 'google_calendar_desktop_client'),
      JSON.stringify({
        installed: {
          client_id: 'fixture.apps.googleusercontent.com',
          client_secret: 'fixture-secret',
        },
      }),
      { mode: 0o600 },
    );
  }
  const session = () => join(home, 'secrets', 'google_calendar_oauth_session');
  const connect = (options = {}) =>
    connectCalendarOAuthDetailed(home, browser, AbortSignal.timeout(10_000), {
      autoSelectPrimary: true,
      ...options,
    });

  it('ships no invented Muffin client and blocks honestly without one', async () => {
    expect(shippedCalendarClient).toBeNull();
    expect(calendarClientAvailable(home)).toBe(false);
    const result = await connect();
    expect(result).toMatchObject({ ok: false, kind: 'client' });
    expect(browser).not.toHaveBeenCalled();
    expect(loadCalendarSelection(home)).toBeNull();
    expect(existsSync(session())).toBe(false);
  });

  it('consent auto-selects the primary calendar and its time zone, saving the session', async () => {
    installClient();
    expect(calendarClientAvailable(home)).toBe(true);
    const order: string[] = [];
    const result = await connect({
      onBrowserOpened: () => order.push('browser'),
      beforeTokenExchange: () => order.push('egress'),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.selection.calendarId).toBe('primary');
      expect(result.selection.timeZone).toBe('Europe/Rome');
    }
    expect(loadCalendarSelection(home)?.calendarId).toBe('primary');
    expect(existsSync(session())).toBe(true);
    // Egress widening happens after consent, never before the browser.
    expect(order).toEqual(['browser', 'egress']);
    expect(fake.tokenCalls).toBe(1);
  });

  it('refuses a wider scope without saving selection or session', async () => {
    installClient();
    fake.scope = `${SCOPE} https://www.googleapis.com/auth/calendar`;
    const result = await connect();
    expect(result).toMatchObject({ ok: false, kind: 'scope' });
    expect(loadCalendarSelection(home)).toBeNull();
    expect(existsSync(session())).toBe(false);
  });

  it.each([
    [{ refused: true } as const, 'refused'],
    [{ cancelled: true } as const, 'cancelled'],
  ])('consent %o saves nothing and never reaches the egress hook', async (consent, kind) => {
    installClient();
    fake.consent = consent;
    const beforeTokenExchange = vi.fn();
    const result = await connect({ beforeTokenExchange });
    expect(result).toMatchObject({ ok: false, kind });
    expect(beforeTokenExchange).not.toHaveBeenCalled();
    expect(fake.tokenCalls).toBe(0);
    expect(loadCalendarSelection(home)).toBeNull();
    expect(existsSync(session())).toBe(false);
  });

  it('a primary calendar that is not owned saves nothing', async () => {
    installClient();
    fake.primaryRole = 'reader';
    const result = await connect();
    expect(result).toMatchObject({ ok: false, kind: 'provider' });
    expect(loadCalendarSelection(home)).toBeNull();
    expect(existsSync(session())).toBe(false);
  });

  it('a prior explicit secondary selection with a stale zone ends primary with the true zone', async () => {
    installClient();
    // The card and receipt promise the primary calendar: a selection
    // left over from terminal setup must not silently survive the tap.
    selectCalendar(home, 'lavoro@example.com', 'Asia/Tokyo');
    fake.primaryZone = 'Europe/Rome';
    const result = await connect();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.selection.calendarId).toBe('primary');
      expect(result.selection.timeZone).toBe('Europe/Rome');
    }
    expect(loadCalendarSelection(home)).toMatchObject({
      calendarId: 'primary',
      timeZone: 'Europe/Rome',
    });
    expect(existsSync(session())).toBe(true);
  });

  it.each([
    [
      'a wider scope',
      () => {
        fake.scope = `${SCOPE} https://www.googleapis.com/auth/calendar`;
      },
      'scope',
    ],
    [
      'a primary calendar that is not owned',
      () => {
        fake.primaryRole = 'reader';
      },
      'provider',
    ],
  ] as const)('failure (%s) keeps the prior selection exactly', async (_label, spoil, kind) => {
    installClient();
    const prior = selectCalendar(home, 'lavoro@example.com', 'Asia/Tokyo');
    spoil();
    const result = await connect();
    expect(result).toMatchObject({ ok: false, kind });
    expect(loadCalendarSelection(home)).toEqual(prior);
    expect(existsSync(session())).toBe(false);
  });

  // Make the session destination unwritable-by-rename at the pre-save
  // recheck, so saveSession fails after the primary selection was
  // already written and the selection rollback is what decides state.
  const breakSessionSave = () => {
    let checks = 0;
    return {
      stillAuthorized: () => {
        if (++checks === 2) mkdirSync(session());
        return true;
      },
    };
  };

  it('a session save failure after auto-select restores the prior selection exactly', async () => {
    installClient();
    const prior = selectCalendar(home, 'lavoro@example.com', 'Asia/Tokyo');
    const result = await connect(breakSessionSave());
    expect(result.ok).toBe(false);
    expect(loadCalendarSelection(home)).toEqual(prior);
  });

  it('a stale restore temporary does not block restoring the prior selection', async () => {
    installClient();
    const prior = selectCalendar(home, 'lavoro@example.com', 'Asia/Tokyo');
    // Leftover from an earlier restore attempt of this same revision:
    // the temporary name must be unique per attempt, not revision-only.
    writeFileSync(join(home, `.calendar-agenda.json.${prior.revision}`), 'stale');
    const result = await connect(breakSessionSave());
    expect(result.ok).toBe(false);
    expect(loadCalendarSelection(home)).toEqual(prior);
  });

  it.each(['throw', 'noop'] as const)(
    'a restore that %ss is a declared selection-rollback, not nothing saved',
    async (mode) => {
      installClient();
      selectCalendar(home, 'lavoro@example.com', 'Asia/Tokyo');
      fake.restoreMode = mode;
      const result = await connect(breakSessionSave());
      expect(result).toMatchObject({ ok: false, kind: 'selection-rollback' });
      if (!result.ok) expect(result.message).toContain('could not be restored');
      // The primary selection the tap wrote is still there, declared.
      expect(loadCalendarSelection(home)?.calendarId).toBe('primary');
    },
  );

  it.each(['throw', 'noop'] as const)(
    'a disconnect rollback that %ss with no prior selection is declared too',
    async (mode) => {
      installClient();
      fake.disconnectMode = mode;
      const result = await connect(breakSessionSave());
      expect(result).toMatchObject({ ok: false, kind: 'selection-rollback' });
      expect(loadCalendarSelection(home)?.calendarId).toBe('primary');
    },
  );

  it('a widening hook that throws aborts before the token exchange', async () => {
    installClient();
    const result = await connect({
      beforeTokenExchange: () => {
        throw new CalendarAuthError('policy');
      },
    });
    expect(result).toMatchObject({ ok: false, kind: 'policy' });
    expect(fake.tokenCalls).toBe(0);
    expect(loadCalendarSelection(home)).toBeNull();
    expect(existsSync(session())).toBe(false);
  });

  it('actor no longer owner DM before widening: hook never runs, no token', async () => {
    installClient();
    const beforeTokenExchange = vi.fn();
    const result = await connect({ beforeTokenExchange, stillAuthorized: () => false });
    expect(result).toMatchObject({ ok: false, kind: 'changed' });
    expect(beforeTokenExchange).not.toHaveBeenCalled();
    expect(fake.tokenCalls).toBe(0);
    expect(loadCalendarSelection(home)).toBeNull();
    expect(existsSync(session())).toBe(false);
  });

  it('actor no longer owner DM before save: nothing saved, prior selection kept', async () => {
    installClient();
    const prior = selectCalendar(home, 'lavoro@example.com', 'Asia/Tokyo');
    const beforeTokenExchange = vi.fn();
    let checks = 0;
    const result = await connect({
      beforeTokenExchange,
      // Authorized at widening, no longer authorized at save time.
      stillAuthorized: () => ++checks === 1,
    });
    expect(result).toMatchObject({ ok: false, kind: 'changed' });
    expect(beforeTokenExchange).toHaveBeenCalledOnce();
    expect(loadCalendarSelection(home)).toEqual(prior);
    expect(existsSync(session())).toBe(false);
  });
});
