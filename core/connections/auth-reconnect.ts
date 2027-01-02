import { createHash } from 'node:crypto';
import {
  CHATGPT_OAUTH_ISSUER,
  ChatGPTConnection,
  type ChatGPTSession,
  ChatGPTSignInError,
} from '../config/chatgpt-oauth.js';
import { clearChainPauses } from '../config/provider-chain.js';
import { PROVIDERS } from '../config/providers.js';
import {
  beginLocalXaiOAuth,
  exchangeXaiAuthorizationCode,
  type LocalXaiOAuthSession,
  XAI_OAUTH_ISSUER,
  XAI_OAUTH_REF,
  XaiOAuthConnection,
  type XaiOAuthStatus,
  XaiSignInError,
  type XaiTokenResponse,
} from '../config/xai-oauth.js';
import { claimConsentFlow, type PreparedConnect } from './prepared-connect.js';

/**
 * Auth reconnect in chat (#1342): when a ChatGPT or xAI login needs the
 * owner again, the private chat card offers one tap — the provider's
 * consent screen opens in the host browser, exactly like Calendar
 * one-tap (C9), and the outcome is a plain-words receipt or a tappable
 * remedy. No terminal, no pasted code, no secret in chat.
 *
 * Honest states: only `needs-login` gets a button. A usable login, a
 * login that renews itself, a plan at its usage limit (reconnecting
 * does not lift it) and an unreadable local store get no button that
 * would pretend otherwise.
 *
 * The ChatGPT authorize URL carries no `id_token_hint`/`login_hint`,
 * email or token (the opener spawns it as argv, readable in `ps`),
 * and no authorize URL ever reaches chat text, logs or outcomes.
 * Receipts name hosts, time, verification and cleared chain
 * pauses; never an email, token or URL. Verification reads the model
 * catalog only: no inference, no spend.
 */

export type AuthReconnectProvider = 'chatgpt' | 'xai';

export type AuthReconnectState =
  | 'needs-login'
  | 'usable'
  | 'renewable'
  | 'plan-limited'
  | 'invalid';

export type AuthReconnectStatus = {
  provider: AuthReconnectProvider;
  state: AuthReconnectState;
  /** Exact hosts the tap talks to, declared on the card before consent. */
  hosts: readonly string[];
};

export type AuthReconnectOutcome =
  | { state: 'connected'; text: string }
  | {
      state: 'failed';
      kind: 'busy' | 'changed' | 'refused' | 'cancelled' | 'browser' | 'provider' | 'verify';
      text: string;
    };

export type PreparedAuthReconnect = PreparedConnect<AuthReconnectOutcome> & {
  provider: AuthReconnectProvider;
};

/**
 * Declared hosts, derived from the sources that actually talk to
 * them — the OAuth issuers and the provider API bases — never a
 * second hardcoded copy that can drift from the flow.
 */
export const authReconnectHosts: Record<AuthReconnectProvider, readonly string[]> = {
  chatgpt: [new URL(CHATGPT_OAUTH_ISSUER).host, new URL(PROVIDERS.chatgpt.baseUrl).host],
  xai: [new URL(XAI_OAUTH_ISSUER).host, new URL(PROVIDERS.xai.baseUrl).host],
};

export const authReconnectNames: Record<AuthReconnectProvider, string> = {
  chatgpt: 'ChatGPT',
  xai: 'xAI',
};

/** Exact chain-pause reference per provider: only its links are unpaused. */
const pauseRefs: Record<AuthReconnectProvider, string> = {
  chatgpt: `secret://${PROVIDERS.chatgpt.secretName}`,
  xai: XAI_OAUTH_REF,
};

type XaiSession = Pick<
  LocalXaiOAuthSession,
  'authorizeUrl' | 'redirectUri' | 'verifier' | 'code' | 'close'
>;

export type AuthReconnectDeps = {
  chatgptSession(home: string): ChatGPTSession | null;
  xaiStatus(home: string): XaiOAuthStatus;
  chatgptSignIn(
    home: string,
    openBrowser: (url: string) => Promise<void>,
    signal: AbortSignal,
    stillAuthorized?: () => boolean,
  ): Promise<unknown>;
  /** Model catalog read (no inference); resolves the visible model count. */
  chatgptListModels(home: string, signal: AbortSignal): Promise<number>;
  xaiBegin(signal: AbortSignal): Promise<XaiSession>;
  xaiExchange(session: XaiSession, code: string, signal: AbortSignal): Promise<XaiTokenResponse>;
  xaiSave(home: string, token: XaiTokenResponse): Promise<void>;
  /** GET /models probe (no inference); the token never leaves this call. */
  xaiProbeModels(
    token: string,
    signal: AbortSignal,
  ): Promise<{ ok: true; models: number } | { ok: false; status?: number }>;
  clearPauses(home: string, apiKeyRef: string): number;
  now(): Date;
};

const productionDeps: AuthReconnectDeps = {
  chatgptSession: (home) => new ChatGPTConnection(home).session(),
  xaiStatus: (home) => new XaiOAuthConnection(home).status(),
  chatgptSignIn: (home, openBrowser, signal, stillAuthorized) =>
    new ChatGPTConnection(home).signIn({
      openBrowser,
      signal,
      ...(stillAuthorized ? { stillAuthorized } : {}),
    }),
  chatgptListModels: async (home, signal) =>
    (await new ChatGPTConnection(home).listModels(signal)).length,
  xaiBegin: (signal) => beginLocalXaiOAuth({ signal }),
  xaiExchange: (session, code, signal) =>
    exchangeXaiAuthorizationCode({
      code,
      verifier: session.verifier,
      redirectUri: session.redirectUri,
      signal,
    }),
  xaiSave: (home, token) => new XaiOAuthConnection(home).save(token, 'oauth-pkce'),
  xaiProbeModels: async (token, signal) => {
    try {
      const response = await fetch(`${PROVIDERS.xai.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      if (!response.ok) return { ok: false, status: response.status };
      const body = (await response.json().catch(() => null)) as { data?: unknown } | null;
      return { ok: true, models: Array.isArray(body?.data) ? body.data.length : 0 };
    } catch {
      return { ok: false };
    }
  },
  clearPauses: (home, apiKeyRef) => clearChainPauses(home, { apiKeyRef }),
  now: () => new Date(),
};

/**
 * Non-secret fingerprint of the login state a card was prepared from:
 * state flags, expiry and refresh outcome, hashed. A refresh, a new
 * login, a plan limit or a store swap between card and tap changes it,
 * so `current()` fails instead of consenting over a different state.
 * No email, no token, no profile id in the clear.
 */
function fingerprint(
  provider: AuthReconnectProvider,
  deps: AuthReconnectDeps,
  home: string,
): string {
  let parts: unknown[];
  try {
    if (provider === 'chatgpt') {
      const session = deps.chatgptSession(home);
      parts =
        session === null
          ? ['chatgpt', 'none']
          : [
              'chatgpt',
              session.profileId,
              session.connected,
              session.usable,
              session.renewable,
              session.needsLogin,
              session.planLimited,
              session.expiresAt ?? 0,
              session.refreshOutcome ?? '',
              session.scopes.join(' '),
            ];
    } else {
      const status = deps.xaiStatus(home);
      parts = [
        'xai',
        status.connected,
        status.method ?? '',
        status.usable,
        status.renewable,
        status.needsLogin,
        status.expiresAt ?? 0,
        status.refreshOutcome ?? '',
      ];
    }
  } catch {
    parts = [provider, 'invalid'];
  }
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function classifyChatgpt(session: ChatGPTSession | null): AuthReconnectState {
  if (session === null) return 'needs-login';
  // A plan at its limit stays limited after a reconnect: no button
  // that pretends otherwise, even when a login is also due.
  if (session.planLimited) return 'plan-limited';
  if (session.needsLogin || !session.connected) return 'needs-login';
  if (session.usable) return 'usable';
  if (session.renewable) return 'renewable';
  return 'needs-login';
}

function classifyXai(status: XaiOAuthStatus): AuthReconnectState {
  if (!status.connected || status.needsLogin) return 'needs-login';
  if (status.usable) return 'usable';
  if (status.renewable) return 'renewable';
  return 'needs-login';
}

/** Local read only: no provider call, no browser, nothing saved. */
export function authReconnectStatus(
  home: string,
  provider: AuthReconnectProvider,
  deps: AuthReconnectDeps = productionDeps,
): AuthReconnectStatus {
  let state: AuthReconnectState;
  try {
    state =
      provider === 'chatgpt'
        ? classifyChatgpt(deps.chatgptSession(home))
        : classifyXai(deps.xaiStatus(home));
  } catch {
    state = 'invalid';
  }
  return { provider, state, hosts: authReconnectHosts[provider] };
}

const failureText = (
  provider: AuthReconnectProvider,
): Record<'refused' | 'cancelled' | 'browser' | 'provider' | 'changed' | 'busy', string> => {
  const name = authReconnectNames[provider];
  return {
    refused:
      `${name} non ricollegato: hai detto no sulla schermata ${name}. ` +
      'Non ho salvato niente. Tocca Riprova quando vuoi.',
    cancelled:
      `${name} non ricollegato: la schermata ${name} è scaduta o è stata annullata. ` +
      'Non ho attivato nessun nuovo login. Tocca Riprova per riaprirla.',
    browser:
      `${name} non ricollegato: non sono riuscito ad aprire il browser sul computer di Muffin. ` +
      'Non ho salvato niente. Controlla che quel computer abbia un browser, poi tocca Riprova.',
    provider:
      `${name} non ricollegato: non sono riuscito a completare il collegamento. ` +
      'Tocca Riprova tra poco.',
    // Changed can land after the pending checkpoint was saved; the
    // checkpoint is taken back, so the true claim is only that no
    // new login was activated — never "prima di salvare".
    changed:
      `${name} non ricollegato: qualcosa è cambiato mentre collegavo, ` +
      'quindi non ho attivato il nuovo login. Apri la scheda e riprova da lì.',
    // Busy is cross-provider (one consent per Home): the screen
    // already open may be another provider's, so name none.
    busy: 'Collegamento già in corso: dì sì sulla schermata aperta sul computer di Muffin.',
  };
};

function receipt(
  provider: AuthReconnectProvider,
  at: Date,
  models: number,
  pausesCleared: number,
): string {
  const name = authReconnectNames[provider];
  return [
    `Ricevuta · ${name} ricollegato`,
    `Quando: ${at.toISOString()}`,
    `Host: ${authReconnectHosts[provider].join(' e ')}.`,
    models > 0
      ? `Verifica: il catalogo modelli risponde (${models} modelli visibili), senza consumare inferenza.`
      : 'Verifica: il catalogo modelli risponde, senza consumare inferenza.',
    pausesCleared > 0
      ? `Pause tolte: ${pausesCleared} collegamenti in pausa per questo login sono di nuovo attivi.`
      : 'Pause tolte: nessuna pausa attiva per questo login.',
    `Per scollegare o controllare: /connetti ${provider} in questa chat privata.`,
  ].join('\n');
}

function verifyFailureText(provider: AuthReconnectProvider, pausesCleared: number): string {
  const name = authReconnectNames[provider];
  return (
    `${name} ricollegato e salvato, ma la verifica immediata sul catalogo modelli ` +
    'non è riuscita: l’accesso vero non è confermato. ' +
    (pausesCleared > 0 ? `Pause tolte: ${pausesCleared}. ` : '') +
    `Apri /connetti ${provider} e controlla la scheda tra poco.`
  );
}

/**
 * Local preparation only, mirroring prepareCalendarConnect: null
 * unless the login honestly needs the owner (`needs-login`), so the
 * card shows its state sentence instead of a button that cannot help.
 */
export function prepareAuthReconnect(
  home: string,
  provider: AuthReconnectProvider,
  openBrowser: (url: string, signal: AbortSignal) => Promise<void>,
  deps: AuthReconnectDeps = productionDeps,
): PreparedAuthReconnect | null {
  if (authReconnectStatus(home, provider, deps).state !== 'needs-login') return null;
  const preparedFingerprint = fingerprint(provider, deps, home);
  const current = () =>
    authReconnectStatus(home, provider, deps).state === 'needs-login' &&
    fingerprint(provider, deps, home) === preparedFingerprint;
  const texts = failureText(provider);
  const failed = (
    kind: Extract<AuthReconnectOutcome, { state: 'failed' }>['kind'],
  ): AuthReconnectOutcome => ({ state: 'failed', kind, text: texts[kind as keyof typeof texts] });

  async function runChatgpt(
    signal: AbortSignal,
    browserOpened: () => void,
    stillAuthorized?: () => boolean,
  ): Promise<AuthReconnectOutcome> {
    try {
      await deps.chatgptSignIn(
        home,
        async (url) => {
          // Host browser only: no authorize URL in chat, logs or outcomes.
          await openBrowser(url, signal);
          browserOpened();
        },
        signal,
        stillAuthorized,
      );
    } catch (error) {
      if (error instanceof ChatGPTSignInError) return failed(error.kind);
      return failed('provider');
    }
    let pausesCleared = 0;
    try {
      pausesCleared = deps.clearPauses(home, pauseRefs.chatgpt);
    } catch {
      // Advisory chain state: a failed unpause never undoes the login.
    }
    try {
      const models = await deps.chatgptListModels(home, signal);
      return { state: 'connected', text: receipt(provider, deps.now(), models, pausesCleared) };
    } catch {
      return {
        state: 'failed',
        kind: 'verify',
        text: verifyFailureText(provider, pausesCleared),
      };
    }
  }

  async function runXai(
    signal: AbortSignal,
    browserOpened: () => void,
    stillAuthorized?: () => boolean,
  ): Promise<AuthReconnectOutcome> {
    let session: XaiSession;
    try {
      session = await deps.xaiBegin(signal);
    } catch {
      return failed(signal.aborted ? 'cancelled' : 'provider');
    }
    try {
      try {
        await openBrowser(session.authorizeUrl, signal);
      } catch {
        return failed(signal.aborted ? 'cancelled' : 'browser');
      }
      browserOpened();
      let code: string;
      try {
        code = await session.code;
      } catch (error) {
        return failed(error instanceof XaiSignInError ? error.kind : 'provider');
      }
      if (signal.aborted) return failed('cancelled');
      // Recheck the owner DM before the exchange and again before the
      // save: a consent tapped from a chat that stopped being the
      // owner DM must not exchange or persist anything.
      if (stillAuthorized && !stillAuthorized()) return failed('changed');
      let token: XaiTokenResponse;
      try {
        token = await deps.xaiExchange(session, code, signal);
      } catch (error) {
        return failed(
          signal.aborted ? 'cancelled' : error instanceof XaiSignInError ? error.kind : 'provider',
        );
      }
      if (stillAuthorized && !stillAuthorized()) return failed('changed');
      try {
        await deps.xaiSave(home, token);
      } catch {
        return failed('provider');
      }
      let pausesCleared = 0;
      try {
        pausesCleared = deps.clearPauses(home, pauseRefs.xai);
      } catch {
        // Advisory chain state, as above.
      }
      const probe = await deps.xaiProbeModels(token.accessToken, signal);
      if (!probe.ok) {
        return {
          state: 'failed',
          kind: 'verify',
          text:
            probe.status === 401 || probe.status === 403
              ? `xAI ricollegato e salvato, ma ${authReconnectHosts.xai[1]} ha rifiutato questo login: ` +
                'xAI decide per piano chi ha accesso API. ' +
                (pausesCleared > 0 ? `Pause tolte: ${pausesCleared}. ` : '') +
                'Apri /connetti xai e controlla la scheda.'
              : verifyFailureText(provider, pausesCleared),
        };
      }
      return {
        state: 'connected',
        text: receipt(provider, deps.now(), probe.models, pausesCleared),
      };
    } finally {
      await session.close().catch(() => {});
    }
  }

  return {
    provider,
    current,
    async run(signal, browserOpened, stillAuthorized) {
      if (!current()) return failed('changed');
      const release = claimConsentFlow(home);
      if (release === null) return failed('busy');
      try {
        return provider === 'chatgpt'
          ? await runChatgpt(signal, browserOpened, stillAuthorized)
          : await runXai(signal, browserOpened, stillAuthorized);
      } finally {
        release();
      }
    },
  };
}
