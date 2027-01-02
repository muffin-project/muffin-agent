import { describe, expect, it, vi } from 'vitest';
import { type ChatGPTSession, ChatGPTSignInError } from '../config/chatgpt-oauth.js';
import { type XaiOAuthStatus, XaiSignInError } from '../config/xai-oauth.js';
import {
  type AuthReconnectDeps,
  authReconnectStatus,
  prepareAuthReconnect,
} from './auth-reconnect.js';
import { createConnectionController } from './controller.js';

const home = '/tmp/muffin-auth-reconnect-test';

function chatgptSession(overrides: Partial<ChatGPTSession> = {}): ChatGPTSession {
  return {
    profileId: 'profile-1',
    email: 'owner@example.com',
    connected: true,
    usable: false,
    renewable: false,
    accessExpired: true,
    needsLogin: true,
    planLimited: false,
    scopes: ['offline_access'],
    expiresAt: 1_000,
    ...overrides,
  };
}

function xaiStatus(overrides: Partial<XaiOAuthStatus> = {}): XaiOAuthStatus {
  return {
    connected: true,
    method: 'oauth-pkce',
    email: 'owner@example.com',
    expiresAt: 1_000,
    usable: false,
    renewable: false,
    accessExpired: true,
    needsLogin: true,
    ...overrides,
  };
}

function deps(overrides: Partial<AuthReconnectDeps> = {}): AuthReconnectDeps {
  return {
    chatgptSession: () => chatgptSession(),
    xaiStatus: () => xaiStatus(),
    chatgptSignIn: vi.fn(async (_home, openBrowser) => {
      await openBrowser('https://auth.openai.com/authorize?state=opaque');
    }),
    chatgptListModels: vi.fn(async () => 7),
    xaiBegin: vi.fn(async () => ({
      authorizeUrl: 'https://auth.x.ai/oauth2/authorize?state=SECRET',
      redirectUri: 'http://127.0.0.1:1234/callback',
      verifier: 'verifier-secret',
      code: Promise.resolve('code-secret'),
      close: vi.fn(async () => {}),
    })),
    xaiExchange: vi.fn(async () => ({
      accessToken: 'access-secret',
      refreshToken: 'refresh-secret',
    })),
    xaiSave: vi.fn(async () => {}),
    xaiProbeModels: vi.fn(async () => ({ ok: true as const, models: 5 })),
    clearPauses: vi.fn(() => 2),
    now: () => new Date('2027-01-02T12:00:00Z'),
    ...overrides,
  };
}

const browser = vi.fn(async () => {});

describe('auth reconnect status', () => {
  it.each([
    ['needs-login', chatgptSession()],
    ['usable', chatgptSession({ needsLogin: false, usable: true, renewable: true })],
    ['renewable', chatgptSession({ needsLogin: false, renewable: true })],
    ['plan-limited', chatgptSession({ planLimited: true })],
    ['needs-login', null],
  ] as const)('chatgpt %s', (state, session) => {
    const d = deps({ chatgptSession: () => session });
    expect(authReconnectStatus(home, 'chatgpt', d)).toEqual({
      provider: 'chatgpt',
      state,
      hosts: ['auth.openai.com', 'api.openai.com'],
    });
    // Only needs-login prepares a button.
    expect(prepareAuthReconnect(home, 'chatgpt', browser, d) !== null).toBe(
      state === 'needs-login',
    );
  });

  it.each([
    ['needs-login', xaiStatus()],
    ['usable', xaiStatus({ needsLogin: false, usable: true, renewable: true })],
    ['renewable', xaiStatus({ needsLogin: false, renewable: true })],
    [
      'needs-login',
      xaiStatus({ connected: false, needsLogin: false, usable: false, renewable: false }),
    ],
  ] as const)('xai %s', (state, status) => {
    const d = deps({ xaiStatus: () => status });
    expect(authReconnectStatus(home, 'xai', d).state).toBe(state);
    expect(prepareAuthReconnect(home, 'xai', browser, d) !== null).toBe(state === 'needs-login');
  });

  it('unreadable store is invalid and prepares nothing', () => {
    const d = deps({
      chatgptSession: () => {
        throw new Error('store invalid');
      },
      xaiStatus: () => {
        throw new Error('store invalid');
      },
    });
    expect(authReconnectStatus(home, 'chatgpt', d).state).toBe('invalid');
    expect(authReconnectStatus(home, 'xai', d).state).toBe('invalid');
    expect(prepareAuthReconnect(home, 'chatgpt', browser, d)).toBeNull();
    expect(prepareAuthReconnect(home, 'xai', browser, d)).toBeNull();
  });
});

describe('auth reconnect run', () => {
  it('chatgpt: consent, exact pause ref, catalog verify, receipt without secrets', async () => {
    const d = deps();
    const opened = vi.fn();
    const prepared = prepareAuthReconnect(home, 'chatgpt', browser, d);
    const outcome = await prepared?.run(AbortSignal.timeout(10_000), opened, () => true);
    expect(opened).toHaveBeenCalledOnce();
    expect(d.clearPauses).toHaveBeenCalledWith(home, 'secret://chatgpt');
    expect(d.chatgptListModels).toHaveBeenCalledOnce();
    expect(outcome?.state).toBe('connected');
    expect(outcome?.text).toContain('Ricevuta · ChatGPT ricollegato');
    expect(outcome?.text).toContain('2027-01-02T12:00:00.000Z');
    expect(outcome?.text).toContain('auth.openai.com e api.openai.com');
    expect(outcome?.text).toContain('7 modelli visibili');
    expect(outcome?.text).toContain('Pause tolte: 2');
    expect(outcome?.text).not.toMatch(/SECRET|owner@example|https?:|terminale|muffin chatgpt/i);
  });

  it('xai: begin, exchange, save, exact pause ref, models probe, receipt', async () => {
    const d = deps();
    const prepared = prepareAuthReconnect(home, 'xai', browser, d);
    const outcome = await prepared?.run(
      AbortSignal.timeout(10_000),
      () => {},
      () => true,
    );
    expect(d.xaiExchange).toHaveBeenCalledOnce();
    expect(d.xaiSave).toHaveBeenCalledWith(home, {
      accessToken: 'access-secret',
      refreshToken: 'refresh-secret',
    });
    expect(d.clearPauses).toHaveBeenCalledWith(home, 'secret://xai_oauth');
    expect(d.xaiProbeModels).toHaveBeenCalledWith('access-secret', expect.any(AbortSignal));
    expect(outcome?.state).toBe('connected');
    expect(outcome?.text).toContain('Ricevuta · xAI ricollegato');
    expect(outcome?.text).toContain('auth.x.ai e api.x.ai');
    expect(outcome?.text).toContain('5 modelli visibili');
    expect(outcome?.text).not.toMatch(/secret|owner@example|https?:|terminale|muffin auth/i);
  });

  it('xai: stillAuthorized false before exchange exchanges and saves nothing', async () => {
    const d = deps();
    const prepared = prepareAuthReconnect(home, 'xai', browser, d);
    const outcome = await prepared?.run(
      AbortSignal.timeout(10_000),
      () => {},
      () => false,
    );
    expect(outcome).toMatchObject({ state: 'failed', kind: 'changed' });
    expect(d.xaiExchange).not.toHaveBeenCalled();
    expect(d.xaiSave).not.toHaveBeenCalled();
    expect(d.clearPauses).not.toHaveBeenCalled();
  });

  it('xai: stillAuthorized dropping after exchange saves nothing', async () => {
    const d = deps();
    let calls = 0;
    const prepared = prepareAuthReconnect(home, 'xai', browser, d);
    const outcome = await prepared?.run(
      AbortSignal.timeout(10_000),
      () => {},
      () => ++calls === 1,
    );
    expect(outcome).toMatchObject({ state: 'failed', kind: 'changed' });
    expect(d.xaiExchange).toHaveBeenCalledOnce();
    expect(d.xaiSave).not.toHaveBeenCalled();
  });

  it.each(['refused', 'cancelled', 'browser', 'changed', 'provider'] as const)(
    'chatgpt typed %s maps to plain text with Riprova or card remedy',
    async (kind) => {
      const d = deps({
        chatgptSignIn: vi.fn(async () => {
          throw new ChatGPTSignInError(kind, 'safe');
        }),
      });
      const outcome = await prepareAuthReconnect(home, 'chatgpt', browser, d)?.run(
        AbortSignal.timeout(10_000),
        () => {},
      );
      expect(outcome).toMatchObject({ state: 'failed', kind });
      expect(outcome?.text).not.toMatch(/terminale|muffin chatgpt|https?:/i);
      // Changed/cancelled can land after a pending checkpoint: the
      // text must not claim nothing was saved / stopped before saving.
      if (kind === 'changed' || kind === 'cancelled') {
        expect(outcome?.text).not.toMatch(/Non ho salvato|prima di salvare/);
        expect(outcome?.text).toMatch(/[Nn]on ho attivato/);
      }
      expect(d.clearPauses).not.toHaveBeenCalled();
    },
  );

  it('xai refused callback is typed refused, nothing exchanged', async () => {
    const d = deps({
      xaiBegin: vi.fn(async () => ({
        authorizeUrl: 'https://auth.x.ai/oauth2/authorize?state=x',
        redirectUri: 'http://127.0.0.1:1234/callback',
        verifier: 'v',
        code: Promise.reject(new XaiSignInError('refused', 'xAI authorization was not completed')),
        close: vi.fn(async () => {}),
      })),
    });
    const outcome = await prepareAuthReconnect(home, 'xai', browser, d)?.run(
      AbortSignal.timeout(10_000),
      () => {},
    );
    expect(outcome).toMatchObject({ state: 'failed', kind: 'refused' });
    expect(d.xaiExchange).not.toHaveBeenCalled();
  });

  it('verify failure keeps the saved login and says access is unconfirmed', async () => {
    const d = deps({
      chatgptListModels: vi.fn(async () => {
        throw new Error('catalog down');
      }),
    });
    const outcome = await prepareAuthReconnect(home, 'chatgpt', browser, d)?.run(
      AbortSignal.timeout(10_000),
      () => {},
    );
    expect(outcome).toMatchObject({ state: 'failed', kind: 'verify' });
    expect(outcome?.text).toContain('salvato');
    expect(outcome?.text).toContain('non è confermato');
    expect(outcome?.text).not.toContain('Ricevuta');
  });

  it('xai probe 403 is honest about per-plan API access', async () => {
    const d = deps({ xaiProbeModels: vi.fn(async () => ({ ok: false as const, status: 403 })) });
    const outcome = await prepareAuthReconnect(home, 'xai', browser, d)?.run(
      AbortSignal.timeout(10_000),
      () => {},
    );
    expect(outcome).toMatchObject({ state: 'failed', kind: 'verify' });
    expect(outcome?.text).toContain('api.x.ai ha rifiutato');
  });

  it('current() fingerprint: a state swap after prepare fails the tap', async () => {
    let session = chatgptSession();
    const d = deps({ chatgptSession: () => session });
    const prepared = prepareAuthReconnect(home, 'chatgpt', browser, d);
    expect(prepared?.current()).toBe(true);
    session = chatgptSession({ expiresAt: 2_000 });
    expect(prepared?.current()).toBe(false);
    const outcome = await prepared?.run(AbortSignal.timeout(10_000), () => {});
    expect(outcome).toMatchObject({ state: 'failed', kind: 'changed' });
    expect(d.chatgptSignIn).not.toHaveBeenCalled();
  });

  it('one consent per Home across providers: second run is busy', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const d = deps({
      chatgptSignIn: vi.fn(async () => {
        await gate;
      }),
    });
    const first = prepareAuthReconnect(home, 'chatgpt', browser, d)?.run(
      AbortSignal.timeout(10_000),
      () => {},
    );
    const second = await prepareAuthReconnect(home, 'xai', browser, d)?.run(
      AbortSignal.timeout(10_000),
      () => {},
    );
    expect(second).toMatchObject({ state: 'failed', kind: 'busy' });
    // Cross-provider busy names no provider screen: ChatGPT's is open.
    expect(second?.text).toContain('schermata aperta sul computer di Muffin');
    expect(second?.text).not.toContain('schermata xAI');
    expect(d.xaiBegin).not.toHaveBeenCalled();
    release();
    expect((await first)?.state).toBe('connected');
  });

  it('controller gates prepare/status on the owner DM and rechecks inside', async () => {
    const d = deps();
    const controller = createConnectionController([], undefined, undefined, undefined, undefined, {
      prepare: (provider) => prepareAuthReconnect(home, provider, browser, d),
      status: (provider) => authReconnectStatus(home, provider, d),
    });
    const stranger = { key: 'telegram:2', isCurrentOwnerDm: () => false };
    expect(controller.prepareAuthReconnect(stranger, 'xai')).toBeNull();
    expect(controller.authReconnectStatus(stranger, 'xai')).toBeNull();
    let owner = true;
    const actor = { key: 'telegram:1', isCurrentOwnerDm: () => owner };
    expect(controller.authReconnectStatus(actor, 'chatgpt')?.state).toBe('needs-login');
    const prepared = controller.prepareAuthReconnect(actor, 'xai');
    owner = false;
    const outcome = await prepared?.run(AbortSignal.timeout(10_000), () => {});
    expect(outcome).toMatchObject({ state: 'failed', kind: 'changed' });
    expect(d.xaiBegin).not.toHaveBeenCalled();
  });
});
