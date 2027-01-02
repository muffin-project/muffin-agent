import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatGPTConnection,
  ChatGPTReauthenticationRequired,
  ChatGPTSignInError,
} from './chatgpt-oauth.js';

const ISSUER = 'https://auth.openai.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const CLIENT_ID = 'oaiapp_test-issued-client';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const homes: string[] = [];
const { privateKey, publicKey } = await generateKeyPair('RS256');
const publicJwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };

afterEach(() => {
  for (const home of homes.splice(0)) {
    // Test homes are deliberately private and contain only synthetic tokens.
    rmSync(home, { recursive: true, force: true });
  }
});

function home(): string {
  const path = mkdtempSync(join(tmpdir(), 'muffin-chatgpt-oauth-'));
  homes.push(path);
  return path;
}

type StoredProfile = {
  id: string;
  clientId: string;
  subject: string;
  email?: string;
  pendingNonce?: string;
  pendingSignIn?: { nonce: string; tokens: { refreshToken: string } };
  tokens: {
    accessToken: string;
    refreshToken: string;
    idToken: string;
    pendingIdentity: boolean;
  } | null;
};

function storeAt(path: string): { activeProfileId: string | null; profiles: StoredProfile[] } {
  return JSON.parse(readFileSync(join(path, 'secrets', 'chatgpt'), 'utf8')) as {
    activeProfileId: string | null;
    profiles: StoredProfile[];
  };
}

function seedExpiredGrant(path: string): string {
  const dir = join(path, 'secrets');
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, 'chatgpt');
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      hostId: 'synthetic-host',
      activeProfileId: 'p',
      profiles: [
        {
          id: 'p',
          clientId: CLIENT_ID,
          subject: 'subject-1',
          tokens: {
            accessToken: 'access-login-secret',
            refreshToken: 'refresh-login-secret',
            idToken: 'synthetic-id-token',
            tokenType: 'Bearer',
            scopes: SCOPES.split(' '),
            receivedAt: 1,
            idTokenReceivedAt: 1,
            expiresAt: 1,
            pendingIdentity: false,
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  return file;
}

async function idToken(
  input: {
    nonce?: string;
    sub?: string;
    audience?: string | string[];
    azp?: string;
    expired?: boolean;
    issuer?: string;
    expiresInSeconds?: number;
  } = {},
): Promise<string> {
  const jwt = new SignJWT({
    email: 'account@example.test',
    ...(input.nonce ? { nonce: input.nonce } : {}),
    ...(input.azp ? { azp: input.azp } : {}),
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(input.issuer ?? ISSUER)
    .setSubject(input.sub ?? 'subject-1')
    .setAudience(input.audience ?? CLIENT_ID)
    .setIssuedAt();
  const expiration = input.expired
    ? Math.floor(Date.now() / 1000) - 60
    : input.expiresInSeconds === undefined
      ? '10m'
      : Math.floor(Date.now() / 1000) + input.expiresInSeconds;
  return jwt.setExpirationTime(expiration).sign(privateKey);
}

function fakeFetch(
  options: {
    refresh?: () => Promise<Record<string, unknown>>;
    loginScopes?: string;
    loginIdToken?: (nonce: string) => Promise<string>;
    loginExpiresIn?: number;
    loginTokenType?: string;
    loginAccessToken?: string;
    loginRefreshToken?: string;
  } = {},
) {
  let refreshCount = 0;
  const requests: Array<{ url: string; body?: URLSearchParams }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body instanceof URLSearchParams ? init.body : undefined;
    requests.push({ url, ...(body ? { body } : {}) });
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/api/accounts/authorize`,
        token_endpoint: `${ISSUER}/api/accounts/oauth/token`,
        jwks_uri: JWKS_URL,
        revocation_endpoint: `${ISSUER}/api/accounts/oauth/revoke`,
      });
    }
    if (url === JWKS_URL) return Response.json({ keys: [publicJwk] });
    if (url === `${ISSUER}/api/accounts/oauth/token`) {
      if (body?.get('grant_type') === 'authorization_code') {
        const authNonce = new URLSearchParams(String(init?.body)).get('nonce') ?? '';
        // The test injects nonce out-of-band after the authorize URL is observed.
        const nonce = loginNonce;
        return Response.json({
          access_token: options.loginAccessToken ?? 'access-login-secret',
          refresh_token: options.loginRefreshToken ?? 'refresh-login-secret',
          id_token: await (options.loginIdToken?.(nonce) ?? idToken({ nonce })),
          token_type: options.loginTokenType ?? 'Bearer',
          scope: options.loginScopes ?? SCOPES,
          expires_in: options.loginExpiresIn ?? 3600,
        });
      }
      if (body?.get('grant_type') === 'refresh_token') {
        refreshCount += 1;
        const value = options.refresh
          ? await options.refresh()
          : {
              access_token: 'access-rotated-secret',
              refresh_token: 'refresh-rotated-secret',
              id_token: await idToken(),
              token_type: 'Bearer',
              scope: SCOPES,
              expires_in: 3600,
            };
        return Response.json(value);
      }
      return new Response('unexpected', { status: 400 });
    }
    if (url === 'https://api.openai.com/v1/models') {
      return Response.json({
        models: [
          {
            slug: 'model-visible',
            display_name: 'Visible model',
            visibility: 'list',
            supported_reasoning_levels: [
              { effort: 'low', description: 'Low reasoning' },
              { effort: 'medium', description: 'Medium reasoning' },
              { effort: 'none', description: 'Disable reasoning', instructions: 'ignored' },
              { effort: 'ultra', description: 'Unsupported by Muffin' },
              { effort: 'unknown', description: 'Unknown effort' },
              'low',
            ],
            default_reasoning_level: 'low',
            provider_private_field: 'must not escape parser',
          },
          { slug: 'model-hidden', display_name: 'Hidden model', visibility: 'hide' },
        ],
      });
    }
    if (url === `${ISSUER}/api/accounts/oauth/revoke`) return new Response(null, { status: 200 });
    throw new Error(`Unexpected URL ${url}`);
  };
  return { fetchImpl, requests, refreshCount: () => refreshCount };
}

let loginNonce = '';

async function signIn(
  connection: ChatGPTConnection,
  options: { profileId?: string; newProfile?: boolean } = {},
): Promise<{ session: Awaited<ReturnType<ChatGPTConnection['signIn']>>; authorize: URL }> {
  let authorize: URL | undefined;
  const session = await connection.signIn({
    ...options,
    openBrowser: async (url) => {
      authorize = new URL(url);
      loginNonce = authorize.searchParams.get('nonce') ?? '';
      const callback = authorize.searchParams.get('redirect_uri');
      if (!callback) throw new Error('missing callback');
      const state = authorize.searchParams.get('state') ?? '';
      const wrong = await fetch(`${callback}?state=wrong&code=forged&client_id=${CLIENT_ID}`);
      expect(wrong.status).toBe(400);
      const response = await fetch(
        `${callback}?state=${encodeURIComponent(state)}&code=auth-code&client_id=${CLIENT_ID}`,
      );
      expect(response.status).toBe(200);
    },
  });
  if (!authorize) throw new Error('browser was not opened');
  return { session, authorize };
}

async function attemptSignIn(
  connection: ChatGPTConnection,
  options: {
    profileId?: string;
    newProfile?: boolean;
    stillAuthorized?: () => boolean;
    signal?: AbortSignal;
  } = {},
): Promise<unknown> {
  return connection
    .signIn({
      ...options,
      openBrowser: async (url) => {
        const auth = new URL(url);
        loginNonce = auth.searchParams.get('nonce') ?? '';
        const callback = auth.searchParams.get('redirect_uri') ?? '';
        await fetch(
          `${callback}?state=${encodeURIComponent(auth.searchParams.get('state') ?? '')}&code=auth-code&client_id=${CLIENT_ID}`,
        );
      },
    })
    .catch((caught: unknown) => caught);
}

/**
 * Holds the first JWKS fetch open: sign-in is then parked inside
 * identity validation with its pending checkpoint already saved,
 * which is exactly where a concurrent `accessToken()` used to slip
 * in and promote the pending login without the consent binding.
 */
function gatedJwks(service: ReturnType<typeof fakeFetch>) {
  let releaseGate!: () => void;
  let markEntered!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    releaseGate = resolveGate;
  });
  const validationEntered = new Promise<void>((resolveEntered) => {
    markEntered = resolveEntered;
  });
  let armed = true;
  const fetchImpl: typeof fetch = async (input, init) => {
    if (armed && String(input) === JWKS_URL) {
      armed = false;
      markEntered();
      await gate;
    }
    return service.fetchImpl(input, init);
  };
  return { fetchImpl, validationEntered, release: () => releaseGate() };
}

async function signInWithCallbackFixture(connection: ChatGPTConnection): Promise<void> {
  let callbackServer: Server | undefined;
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    callbackServer = this;
    const ready = args.at(-1);
    if (typeof ready !== 'function') throw new Error('Missing callback listener');
    ready();
    return this;
  });
  const address = vi
    .spyOn(Server.prototype, 'address')
    .mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 12345 });
  try {
    await connection.signIn({
      openBrowser: async (url) => {
        const authorize = new URL(url);
        loginNonce = authorize.searchParams.get('nonce') ?? '';
        const callback = new URL(authorize.searchParams.get('redirect_uri') ?? '');
        callback.searchParams.set('state', authorize.searchParams.get('state') ?? '');
        callback.searchParams.set('code', 'auth-code');
        const response = { writeHead: vi.fn().mockReturnThis(), end: vi.fn() };
        if (!callbackServer) throw new Error('Callback listener was not created');
        callbackServer.emit('request', { method: 'GET', url: callback.href }, response);
        expect(response.writeHead).toHaveBeenCalledWith(200, expect.anything());
      },
    });
  } finally {
    address.mockRestore();
    listen.mockRestore();
  }
}

describe('ChatGPT plan OAuth credentials', () => {
  it('uses the official public-client callback contract and returns safe profile metadata', async () => {
    const path = home();
    const { fetchImpl, requests } = fakeFetch();
    const connection = new ChatGPTConnection(path, { fetch: fetchImpl });
    const { session, authorize } = await signIn(connection);

    expect(authorize.origin + authorize.pathname).toBe(`${ISSUER}/api/accounts/authorize`);
    expect(authorize.searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect(authorize.searchParams.get('response_type')).toBe('code');
    expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorize.searchParams.get('redirect_uri')).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/,
    );
    expect(authorize.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct');
    expect(
      requests
        .find((request) => request.body?.get('grant_type') === 'authorization_code')
        ?.body?.get('client_id'),
    ).toBe(CLIENT_ID);
    expect(
      requests
        .find((request) => request.body?.get('grant_type') === 'authorization_code')
        ?.body?.get('redirect_uri'),
    ).toBe(authorize.searchParams.get('redirect_uri'));
    expect(session).toMatchObject({
      connected: true,
      email: 'account@example.test',
      scopes: expect.arrayContaining(['chatgpt.tokens.use.direct']),
    });
    expect(JSON.stringify(session)).not.toContain('access-login-secret');
    expect(JSON.stringify(connection.profiles())).not.toContain('refresh-login-secret');
    expect(statSync(join(path, 'secrets')).mode & 0o777).toBe(0o700);
    expect(statSync(join(path, 'secrets', 'chatgpt')).mode & 0o777).toBe(0o600);
    expect(connection.session()?.profileId).toBe(session.profileId);
    expect(await connection.listModels()).toEqual([
      {
        slug: 'model-visible',
        displayName: 'Visible model',
        supportedReasoningLevels: ['low', 'medium', 'none'],
        defaultReasoningLevel: 'low',
      },
    ]);
  });

  it('rejects signature, nonce, and audience faults without activating the pending account', async () => {
    for (const [index, bad] of [
      { loginIdToken: async (nonce: string) => idToken({ nonce: `${nonce}-wrong` }) },
      { loginIdToken: async (nonce: string) => idToken({ nonce, audience: 'other-client' }) },
      {
        loginIdToken: async (nonce: string) =>
          idToken({ nonce, audience: [CLIENT_ID, 'other-client'] }),
      },
      {
        loginIdToken: async (nonce: string) =>
          idToken({ nonce, audience: [CLIENT_ID, 'other-client'], azp: 'other-client' }),
      },
      { loginIdToken: async (nonce: string) => idToken({ nonce, expired: true }) },
      { loginIdToken: async (nonce: string) => idToken({ nonce, issuer: 'https://evil.example' }) },
      {
        loginIdToken: async (nonce: string) => {
          const token = await idToken({ nonce });
          const [header, payload, signature] = token.split('.');
          const first = signature?.[0] === 'a' ? 'b' : 'a';
          return `${header}.${payload}.${first}${signature?.slice(1) ?? ''}`;
        },
      },
    ].entries()) {
      const path = home();
      const connection = new ChatGPTConnection(path, { fetch: fakeFetch(bad).fetchImpl });
      let signInError: unknown;
      try {
        await signIn(connection);
      } catch (error) {
        signInError = error;
      }
      expect(signInError, `fault case ${index}`).toBeInstanceOf(Error);
      expect(signInError, `fault case ${index}`).toMatchObject({
        message: expect.stringMatching(/ChatGPT identity validation failed/),
      });
      expect(connection.session()).toBeNull();
      expect(connection.profiles()).toHaveLength(1); // issued client registration was checkpointed
      expect(connection.profiles()[0]?.connected).toBe(false);
    }
  });

  it('does not accept a token grant that lacks direct plan-use scope', async () => {
    const path = home();
    const connection = new ChatGPTConnection(path, {
      fetch: fakeFetch({ loginScopes: 'openid profile offline_access resource.invoke' }).fetchImpl,
    });
    await expect(signIn(connection)).rejects.toThrow('ChatGPT connection failed');
    expect(connection.session()).toBeNull();
  });

  it('requires a positive expiry and bearer token type in the authorization grant', async () => {
    for (const grant of [{ loginExpiresIn: 0 }, { loginTokenType: 'MAC' }]) {
      const path = home();
      const connection = new ChatGPTConnection(path, { fetch: fakeFetch(grant).fetchImpl });
      await expect(signIn(connection)).rejects.toThrow('ChatGPT connection failed');
      expect(connection.session()).toBeNull();
    }
  });

  it('keeps existing credentials until a reauthorization identity is validated', async () => {
    const path = home();
    let loginNumber = 0;
    const service = fakeFetch({
      loginIdToken: (nonce) => {
        loginNumber += 1;
        return idToken({ nonce, sub: loginNumber === 1 ? 'subject-1' : 'subject-2' });
      },
    });
    const connection = new ChatGPTConnection(path, { fetch: service.fetchImpl });
    const { session } = await signIn(connection);
    const before = storeAt(path);
    let reauthUrl: URL | undefined;
    let reauthRawUrl = '';
    await expect(
      connection.signIn({
        profileId: session.profileId,
        openBrowser: async (url) => {
          reauthRawUrl = url;
          reauthUrl = new URL(url);
          loginNonce = reauthUrl.searchParams.get('nonce') ?? '';
          const callback = reauthUrl.searchParams.get('redirect_uri')!;
          await fetch(
            `${callback}?state=${encodeURIComponent(reauthUrl.searchParams.get('state')!)}&code=reauth-code`,
          );
        },
      }),
    ).rejects.toThrow('ChatGPT account identity changed');
    const after = storeAt(path);
    expect(reauthUrl?.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(reauthUrl?.searchParams.has('agent_name_hint')).toBe(false);
    // The opener spawns this URL as argv (readable in `ps`): no hint,
    // no email, no token of the saved login may ride in it.
    expect(reauthUrl?.searchParams.has('id_token_hint')).toBe(false);
    expect(reauthUrl?.searchParams.has('login_hint')).toBe(false);
    expect(reauthRawUrl).not.toContain('account@example.test');
    expect(reauthRawUrl).not.toContain(encodeURIComponent('account@example.test'));
    expect(reauthRawUrl).not.toContain(before.profiles[0]?.tokens?.idToken ?? 'missing');
    expect(after.profiles[0]?.tokens?.refreshToken).toBe(before.profiles[0]?.tokens?.refreshToken);
    // Identity mismatch after the pending checkpoint: this flow's
    // pending tokens are taken back, never left promotable.
    expect(after.profiles[0]?.pendingSignIn).toBeUndefined();
    expect(connection.profiles()[0]?.connected).toBe(true);
  });

  it('keeps provider callback and token endpoint error text out of thrown errors', async () => {
    const callbackPath = home();
    const connection = new ChatGPTConnection(callbackPath, { fetch: fakeFetch().fetchImpl });
    await expect(
      connection.signIn({
        openBrowser: async (url) => {
          const auth = new URL(url);
          const callback = auth.searchParams.get('redirect_uri');
          await fetch(
            `${callback}?state=${encodeURIComponent(auth.searchParams.get('state') ?? '')}&error=${encodeURIComponent('provider-secret-detail')}`,
          );
        },
      }),
    ).rejects.toThrow('ChatGPT authorization was not completed');

    const exchangePath = home();
    const failing: typeof fetch = async (input) => {
      if (String(input) === `${ISSUER}/api/accounts/oauth/token`)
        return new Response('response-body-has-secret', { status: 403 });
      return fakeFetch().fetchImpl(input);
    };
    const exchangeConnection = new ChatGPTConnection(exchangePath, { fetch: failing });
    await expect(signIn(exchangeConnection)).rejects.toThrow('ChatGPT connection failed');
  });

  it('stillAuthorized false after consent: typed changed, no exchange, nothing saved', async () => {
    const path = home();
    const service = fakeFetch();
    const connection = new ChatGPTConnection(path, { fetch: service.fetchImpl });
    const error = await connection
      .signIn({
        stillAuthorized: () => false,
        openBrowser: async (url) => {
          const auth = new URL(url);
          const callback = auth.searchParams.get('redirect_uri');
          await fetch(
            `${callback}?state=${encodeURIComponent(auth.searchParams.get('state') ?? '')}&code=auth-code&client_id=${CLIENT_ID}`,
          );
        },
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatGPTSignInError);
    expect(error).toMatchObject({ kind: 'changed' });
    expect(String(error)).not.toContain('id_token_hint');
    // No token exchange was attempted and no profile was checkpointed.
    expect(service.requests.some((request) => request.url.includes('/oauth/token'))).toBe(false);
    expect(connection.session()).toBeNull();
    expect(connection.profiles()).toHaveLength(0);
  });

  it('browser failure is typed and never echoes the authorize URL', async () => {
    const path = home();
    const connection = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    const error = await connection
      .signIn({
        openBrowser: async () => {
          throw new Error('spawn failed');
        },
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ChatGPTSignInError);
    expect(error).toMatchObject({ kind: 'browser' });
    expect(String(error)).not.toMatch(/auth\.openai\.com|id_token_hint|login_hint/);
  });

  it('stillAuthorized falls after the pending checkpoint: pending taken back, old login stays', async () => {
    const path = home();
    const first = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    const { session } = await signIn(first);
    const service = fakeFetch({
      loginAccessToken: 'access-new-secret',
      loginRefreshToken: 'refresh-new-secret',
    });
    const connection = new ChatGPTConnection(path, { fetch: service.fetchImpl });
    let calls = 0;
    let pendingAtDrop = false;
    const error = await attemptSignIn(connection, {
      profileId: session.profileId,
      stillAuthorized: () => {
        calls += 1;
        // Calls: callback, exchange, pending save (out+in), then the
        // post-validation recheck — the checkpoint is already saved.
        if (calls === 5) {
          pendingAtDrop = storeAt(path).profiles[0]?.pendingSignIn !== undefined;
          return false;
        }
        return true;
      },
    });
    expect(pendingAtDrop).toBe(true);
    expect(error).toBeInstanceOf(ChatGPTSignInError);
    expect(error).toMatchObject({ kind: 'changed' });
    const after = storeAt(path);
    expect(after.profiles[0]?.pendingSignIn).toBeUndefined();
    expect(after.profiles[0]?.tokens?.refreshToken).toBe('refresh-login-secret');
    // accessToken must not promote the dropped flow's tokens.
    await expect(connection.accessToken()).resolves.toBe('access-login-secret');
    expect(connection.session()).toMatchObject({ connected: true, usable: true });
  });

  it('abort after the pending checkpoint: pending taken back despite the aborted signal', async () => {
    const path = home();
    const first = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    const { session } = await signIn(first);
    const service = fakeFetch({
      loginAccessToken: 'access-new-secret',
      loginRefreshToken: 'refresh-new-secret',
    });
    const controller = new AbortController();
    let armed = true;
    const connection = new ChatGPTConnection(path, {
      fetch: async (input, init) => {
        // Abort while identity validation is in flight, after the
        // pending checkpoint has been saved.
        if (armed && String(input) === JWKS_URL) {
          armed = false;
          expect(storeAt(path).profiles[0]?.pendingSignIn).toBeDefined();
          controller.abort();
        }
        return service.fetchImpl(input, init);
      },
    });
    const error = await attemptSignIn(connection, {
      profileId: session.profileId,
      signal: controller.signal,
    });
    expect(error).toBeInstanceOf(ChatGPTSignInError);
    expect(error).toMatchObject({ kind: 'cancelled' });
    expect(storeAt(path).profiles[0]?.pendingSignIn).toBeUndefined();
    await expect(connection.accessToken()).resolves.toBe('access-login-secret');
  });

  it('concurrent accessToken during validation, binding falls: no promotion, old login stays, changed is true', async () => {
    const path = home();
    const first = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    const { session } = await signIn(first);
    const gated = gatedJwks(
      fakeFetch({
        loginAccessToken: 'access-new-secret',
        loginRefreshToken: 'refresh-new-secret',
      }),
    );
    const connection = new ChatGPTConnection(path, { fetch: gated.fetchImpl });
    let authorized = true;
    const attempt = attemptSignIn(connection, {
      profileId: session.profileId,
      stillAuthorized: () => authorized,
    });
    await gated.validationEntered;
    // Checkpoint saved, validation in flight, lock held by sign-in.
    expect(storeAt(path).profiles[0]?.pendingSignIn).toBeDefined();
    // A separate instance: only the cross-instance lock can stop it
    // promoting the pending login while the binding is about to fall.
    const concurrent = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    let concurrentSettled = false;
    const concurrentToken = concurrent.accessToken().then((token) => {
      concurrentSettled = true;
      return token;
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    expect(concurrentSettled).toBe(false);
    authorized = false;
    gated.release();
    const error = await attempt;
    expect(error).toBeInstanceOf(ChatGPTSignInError);
    expect(error).toMatchObject({ kind: 'changed' });
    // It waited out the section, then used the old login: the
    // discarded pending tokens were never promoted.
    await expect(concurrentToken).resolves.toBe('access-login-secret');
    const after = storeAt(path);
    expect(after.profiles[0]?.pendingSignIn).toBeUndefined();
    expect(after.profiles[0]?.tokens?.refreshToken).toBe('refresh-login-secret');
    expect(connection.session()).toMatchObject({ connected: true, usable: true });
  });

  it('concurrent accessToken during validation, binding holds: sign-in activates, waiter uses the new login', async () => {
    const path = home();
    const first = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    const { session } = await signIn(first);
    const gated = gatedJwks(
      fakeFetch({
        loginAccessToken: 'access-new-secret',
        loginRefreshToken: 'refresh-new-secret',
      }),
    );
    const connection = new ChatGPTConnection(path, { fetch: gated.fetchImpl });
    const attempt = attemptSignIn(connection, { profileId: session.profileId });
    await gated.validationEntered;
    expect(storeAt(path).profiles[0]?.pendingSignIn).toBeDefined();
    const concurrent = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    let concurrentSettled = false;
    const concurrentToken = concurrent.accessToken().then((token) => {
      concurrentSettled = true;
      return token;
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    expect(concurrentSettled).toBe(false);
    gated.release();
    // The receipt basis is intact: sign-in itself activated.
    await expect(attempt).resolves.toMatchObject({ connected: true, usable: true });
    await expect(concurrentToken).resolves.toBe('access-new-secret');
    const after = storeAt(path);
    expect(after.profiles[0]?.pendingSignIn).toBeUndefined();
    expect(after.profiles[0]?.tokens?.refreshToken).toBe('refresh-new-secret');
  });

  it('cleanup never touches another flow pending checkpoint', async () => {
    const path = home();
    const first = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    const { session } = await signIn(first);
    const connection = new ChatGPTConnection(path, {
      fetch: fakeFetch({
        loginAccessToken: 'access-new-secret',
        loginRefreshToken: 'refresh-new-secret',
      }).fetchImpl,
    });
    let calls = 0;
    const error = await attemptSignIn(connection, {
      profileId: session.profileId,
      stillAuthorized: () => {
        calls += 1;
        if (calls === 5) {
          // Another flow overwrote the pending checkpoint meanwhile.
          const store = storeAt(path) as {
            profiles: Array<Record<string, unknown>>;
          };
          const profile = store.profiles[0] as {
            pendingSignIn: { nonce: string; tokens: { refreshToken: string } };
          };
          profile.pendingSignIn.nonce = 'other-flow-nonce';
          profile.pendingSignIn.tokens.refreshToken = 'refresh-other-secret';
          writeFileSync(join(path, 'secrets', 'chatgpt'), JSON.stringify(store), { mode: 0o600 });
          return false;
        }
        return true;
      },
    });
    expect(error).toMatchObject({ kind: 'changed' });
    const after = storeAt(path);
    expect(after.profiles[0]?.pendingSignIn?.nonce).toBe('other-flow-nonce');
    expect(after.profiles[0]?.pendingSignIn?.tokens.refreshToken).toBe('refresh-other-secret');
    expect(after.profiles[0]?.tokens?.refreshToken).toBe('refresh-login-secret');
  });

  it('new profile: binding falls after pending save, tokens removed, registration shell kept', async () => {
    const path = home();
    const connection = new ChatGPTConnection(path, {
      fetch: fakeFetch({
        loginAccessToken: 'access-new-secret',
        loginRefreshToken: 'refresh-new-secret',
      }).fetchImpl,
    });
    let calls = 0;
    let pendingAtDrop = false;
    const error = await attemptSignIn(connection, {
      stillAuthorized: () => {
        calls += 1;
        // Calls: callback, registration save, exchange, pending save
        // (out+in), then the post-validation recheck.
        if (calls === 6) {
          const profile = storeAt(path).profiles[0];
          pendingAtDrop =
            profile?.tokens?.pendingIdentity === true &&
            profile.tokens.refreshToken === 'refresh-new-secret';
          return false;
        }
        return true;
      },
    });
    expect(pendingAtDrop).toBe(true);
    expect(error).toMatchObject({ kind: 'changed' });
    const after = storeAt(path);
    // Declared retention: the issued registration shell stays (it
    // grants nothing); the pending tokens and nonce are gone.
    expect(after.profiles).toHaveLength(1);
    expect(after.profiles[0]).toMatchObject({
      clientId: CLIENT_ID,
      subject: '',
      tokens: null,
    });
    expect(after.profiles[0]?.pendingNonce).toBeUndefined();
    expect(after.activeProfileId).toBeNull();
    expect(connection.session()).toBeNull();
    await expect(connection.accessToken()).rejects.toBeInstanceOf(ChatGPTReauthenticationRequired);
  });

  it.each([
    [400, 'invalid_grant', true],
    [400, 'invalid_request', false],
    [503, 'invalid_grant', false],
  ])('classifies refresh HTTP %i with OAuth code %s', async (status, code, reauthenticate) => {
    const path = home();
    const { fetchImpl } = fakeFetch({ loginExpiresIn: 1 });
    const connection = new ChatGPTConnection(path, {
      fetch: async (input, init) => {
        if (
          init?.body instanceof URLSearchParams &&
          init.body.get('grant_type') === 'refresh_token'
        ) {
          return Response.json(
            { error: code, error_description: 'private OAuth payload' },
            { status },
          );
        }
        return fetchImpl(input, init);
      },
    });
    await signIn(connection);
    const storePath = join(path, 'secrets', 'chatgpt');
    const saved = readFileSync(storePath, 'utf8');
    const error = await connection.listModels().catch((failure: unknown) => failure);
    if (reauthenticate) {
      expect(error).toBeInstanceOf(ChatGPTReauthenticationRequired);
      expect(String(error)).toContain('muffin chatgpt login');
    } else {
      expect(error).toMatchObject({ name: 'Error', message: 'ChatGPT connection failed' });
    }
    expect(String(error)).not.toContain('private OAuth payload');
    const after = JSON.parse(readFileSync(storePath, 'utf8')) as {
      profiles: Array<{ tokens: unknown; lastRefresh?: { outcome: string } }>;
    };
    const before = JSON.parse(saved) as { profiles: Array<{ tokens: unknown }> };
    expect(after.profiles[0]?.tokens).toEqual(before.profiles[0]?.tokens);
    expect(JSON.stringify(after)).not.toContain('private OAuth payload');
    if (reauthenticate) {
      expect(after.profiles[0]?.lastRefresh?.outcome).toBe('reauth');
      expect(connection.session()).toMatchObject({
        connected: true,
        usable: false,
        needsLogin: true,
      });
    }
  });

  it.each([false, true])(
    'clears a refused refresh when a new login is validated (recovery=%s)',
    async (recover) => {
      const path = home();
      seedExpiredGrant(path);
      let jwksUnavailable = false;
      const service = fakeFetch();
      const connection = new ChatGPTConnection(path, {
        fetch: async (input, init) => {
          if (
            init?.body instanceof URLSearchParams &&
            init.body.get('grant_type') === 'refresh_token'
          )
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
          if (jwksUnavailable && String(input) === JWKS_URL)
            return new Response(null, { status: 503 });
          return service.fetchImpl(input, init);
        },
      });
      const profileId = connection.session()?.profileId;
      await expect(connection.accessToken()).rejects.toBeInstanceOf(
        ChatGPTReauthenticationRequired,
      );
      expect(connection.session()).toMatchObject({ usable: false, needsLogin: true });

      if (recover) {
        jwksUnavailable = true;
        await expect(signInWithCallbackFixture(connection)).rejects.toThrow(
          'ChatGPT identity validation unavailable',
        );
        expect(connection.session()).toMatchObject({ usable: false, needsLogin: true });
        jwksUnavailable = false;
        await expect(connection.accessToken()).resolves.toBe('access-login-secret');
      } else {
        await signInWithCallbackFixture(connection);
      }
      const saved = new ChatGPTConnection(path).session();
      expect(saved).toMatchObject({
        profileId,
        usable: true,
        needsLogin: false,
      });
      expect(saved).not.toHaveProperty('refreshOutcome');
    },
  );

  it('preserves the reauthentication error if recording the refresh outcome fails', async () => {
    const path = home();
    const storePath = seedExpiredGrant(path);
    const { fetchImpl } = fakeFetch();
    const connection = new ChatGPTConnection(path, {
      fetch: async (input, init) => {
        if (
          init?.body instanceof URLSearchParams &&
          init.body.get('grant_type') === 'refresh_token'
        ) {
          rmSync(storePath);
          mkdirSync(storePath);
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return fetchImpl(input, init);
      },
    });
    await expect(connection.listModels()).rejects.toBeInstanceOf(ChatGPTReauthenticationRequired);
  });

  it('reports an expired grant as renewable and refreshes it on use', async () => {
    const path = home();
    seedExpiredGrant(path);
    const service = fakeFetch();
    const connection = new ChatGPTConnection(path, { fetch: service.fetchImpl });
    expect(connection.session()).toMatchObject({
      connected: true,
      usable: false,
      renewable: true,
      accessExpired: true,
    });
    expect(service.refreshCount()).toBe(0);
    await expect(connection.accessToken()).resolves.toBe('access-rotated-secret');
    expect(connection.session()).toMatchObject({ usable: true, accessExpired: false });
  });

  it('keeps a plan usage-limit refusal until a reply succeeds, without touching tokens', async () => {
    const path = home();
    seedExpiredGrant(path);
    const service = fakeFetch();
    const connection = new ChatGPTConnection(path, { fetch: service.fetchImpl });
    await connection.accessToken();
    const before = connection.session();
    expect(before).toMatchObject({ usable: true, planLimited: false });

    await connection.recordPlanUsage(true);
    const limited = connection.session();
    expect(limited).toMatchObject({ usable: false, renewable: true, planLimited: true });
    expect(limited?.planLimitedAt).toEqual(expect.any(Number));
    expect(limited?.expiresAt).toBe(before?.expiresAt);
    await expect(connection.accessToken()).resolves.toBe('access-rotated-secret');

    await connection.recordPlanUsage(false);
    expect(connection.session()).toMatchObject({ usable: true, planLimited: false });
    expect(connection.session()).not.toHaveProperty('planLimitedAt');
  });

  it('checkpoints rotation with an empty access token as failed and retries with the rotated grant', async () => {
    const path = home();
    seedExpiredGrant(path);
    let accessToken = '';
    let refreshToken = 'refresh-rotated-secret';
    const service = fakeFetch({
      refresh: async () => ({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: 3600,
      }),
    });
    const connection = new ChatGPTConnection(path, { fetch: service.fetchImpl });
    await expect(connection.accessToken()).rejects.toThrow();
    expect(connection.session()).toMatchObject({
      usable: false,
      accessExpired: false,
      needsLogin: false,
      refreshOutcome: 'failed',
    });
    accessToken = 'access-recovered-secret';
    refreshToken = 'refresh-recovered-secret';
    await expect(connection.accessToken()).resolves.toBe('access-recovered-secret');
    const refreshes = service.requests.filter(
      ({ body }) => body?.get('grant_type') === 'refresh_token',
    );
    expect(refreshes.map(({ body }) => body?.get('refresh_token'))).toEqual([
      'refresh-login-secret',
      'refresh-rotated-secret',
    ]);
    expect(connection.session()).toMatchObject({ usable: true, refreshOutcome: 'ok' });
  });

  it('serializes independent refresh callers and checkpoints the rotating token set', async () => {
    const path = home();
    let refreshStarted!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      refreshStarted = resolveStarted;
    });
    const service = fakeFetch({
      refresh: async () => {
        refreshStarted();
        await new Promise((resolveWait) => setTimeout(resolveWait, 35));
        return {
          access_token: 'access-rotated-secret',
          refresh_token: 'refresh-rotated-secret',
          id_token: await idToken(),
          token_type: 'Bearer',
          scope: SCOPES,
          expires_in: 3600,
        };
      },
    });
    const first = new ChatGPTConnection(path, { fetch: service.fetchImpl });
    const { session } = await signIn(first);
    const credentialFile = join(path, 'secrets', 'chatgpt');
    const saved = JSON.parse(readFileSync(credentialFile, 'utf8')) as {
      profiles: Array<{ tokens: { expiresAt: number } }>;
    };
    saved.profiles[0]!.tokens.expiresAt = Date.now() - 1;
    writeFileSync(credentialFile, JSON.stringify(saved));
    chmodSync(credentialFile, 0o600);
    const second = new ChatGPTConnection(path, { fetch: service.fetchImpl });

    const one = first.accessToken();
    await started;
    const two = second.accessToken();
    await expect(Promise.all([one, two])).resolves.toEqual([
      'access-rotated-secret',
      'access-rotated-secret',
    ]);
    expect(service.refreshCount()).toBe(1);
    const updated = JSON.parse(readFileSync(credentialFile, 'utf8')) as {
      profiles: Array<{
        tokens: { refreshToken: string; accessToken: string; pendingIdentity: boolean };
      }>;
    };
    expect(updated.profiles[0]?.tokens).toMatchObject({
      accessToken: 'access-rotated-secret',
      refreshToken: 'refresh-rotated-secret',
      pendingIdentity: false,
    });
    expect(first.profiles()[0]?.profileId).toBe(session.profileId);
  });

  it('retains a successful rotation if later JWKS identity validation is unavailable', async () => {
    const path = home();
    const normal = fakeFetch();
    const connection = new ChatGPTConnection(path, { fetch: normal.fetchImpl });
    await signIn(connection);
    const credentialFile = join(path, 'secrets', 'chatgpt');
    const saved = JSON.parse(readFileSync(credentialFile, 'utf8')) as {
      profiles: Array<{ tokens: { expiresAt: number } }>;
    };
    saved.profiles[0]!.tokens.expiresAt = Date.now() - 1;
    writeFileSync(credentialFile, JSON.stringify(saved));
    chmodSync(credentialFile, 0o600);
    let jwksUnavailable = false;
    const failing: typeof fetch = async (input, init) => {
      if (jwksUnavailable && String(input) === JWKS_URL)
        return new Response('secret-provider-body', { status: 503 });
      return normal.fetchImpl(input, init);
    };
    const recovery = new ChatGPTConnection(path, { fetch: failing });
    jwksUnavailable = true;
    await expect(recovery.accessToken()).rejects.toThrow('ChatGPT identity validation unavailable');
    const checkpoint = JSON.parse(readFileSync(credentialFile, 'utf8')) as {
      profiles: Array<{ tokens: { refreshToken: string; pendingIdentity: boolean } }>;
    };
    expect(checkpoint.profiles[0]?.tokens).toMatchObject({
      refreshToken: 'refresh-rotated-secret',
      pendingIdentity: true,
    });
    jwksUnavailable = false;
    await expect(recovery.accessToken()).resolves.toBe('access-rotated-secret');
    expect(normal.refreshCount()).toBe(1);
  });

  it('retains authorization-code tokens before first identity validation so a pending profile can recover', async () => {
    const path = home();
    const normal = fakeFetch({ loginIdToken: (nonce) => idToken({ nonce, expiresInSeconds: 2 }) });
    let jwksUnavailable = true;
    const failing: typeof fetch = async (input, init) => {
      if (jwksUnavailable && String(input) === JWKS_URL)
        return new Response('temporary JWKS outage', { status: 503 });
      return normal.fetchImpl(input, init);
    };
    const connection = new ChatGPTConnection(path, { fetch: failing });
    await expect(signIn(connection)).rejects.toThrow('ChatGPT identity validation unavailable');
    const [pending] = connection.profiles();
    expect(pending).toMatchObject({ connected: false, active: false });
    expect(pending?.profileId).toBeTruthy();
    jwksUnavailable = false;
    await connection.select(pending!.profileId);
    await new Promise((resolveWait) => setTimeout(resolveWait, 2_100));
    await expect(connection.accessToken()).resolves.toBe('access-login-secret');
    expect(connection.session()).toMatchObject({ connected: true, email: 'account@example.test' });
  });

  it('clears local credentials when revocation cannot be confirmed and reports that fact safely', async () => {
    const path = home();
    const normal = fakeFetch();
    const failing: typeof fetch = async (input, init) => {
      if (String(input) === `${ISSUER}/api/accounts/oauth/revoke`)
        return new Response('do-not-surface-provider-body', { status: 503 });
      return normal.fetchImpl(input, init);
    };
    const connection = new ChatGPTConnection(path, { fetch: failing });
    const { session: firstSession } = await signIn(connection);
    await expect(connection.disconnect()).resolves.toEqual({ remoteRevoked: false });
    expect(connection.session()).toBeNull();
    expect(connection.profiles()[0]).toMatchObject({ connected: false, active: false });
    const resumed = await signIn(connection, { profileId: firstSession.profileId });
    expect(resumed.session.profileId).toBe(firstSession.profileId);
    expect(resumed.authorize.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(resumed.authorize.searchParams.has('agent_name_hint')).toBe(false);
  });

  it('rejects symlinked credential and lock files before following them', async () => {
    const path = home();
    const connection = new ChatGPTConnection(path, { fetch: fakeFetch().fetchImpl });
    connection.profiles();
    const secretFile = join(path, 'secrets', 'chatgpt');
    const outside = join(path, 'outside-secret');
    writeFileSync(outside, 'untouched');
    rmSync(secretFile);
    symlinkSync(outside, secretFile);
    expect(() => connection.session()).toThrow('ChatGPT credential file is unsafe');
    expect(readFileSync(outside, 'utf8')).toBe('untouched');

    rmSync(secretFile);
    writeFileSync(secretFile, '{}', { mode: 0o600 });
    const lock = join(path, 'secrets', 'chatgpt-lock.db');
    symlinkSync(outside, lock);
    await expect(connection.select('profile')).rejects.toThrow('ChatGPT credential lock is unsafe');
    expect(readFileSync(outside, 'utf8')).toBe('untouched');
  });
});
