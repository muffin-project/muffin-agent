import { randomUUID } from 'node:crypto';
import type {
  ConnectionAction,
  ConnectionActor,
  ConnectionProvider,
  ConnectionResult,
} from '../connections/controller.js';
import {
  disconnectGithubRead,
  githubReadMessages,
  githubReadStatus,
  prepareGithubReadGrant,
  repositoryName,
  verifyGithubRead,
} from './read.js';

const CONSENT_MS = 5 * 60_000;
const unavailable = 'GitHub browser authorization is not configured on this Muffin Home.';
const failed = 'GitHub could not confirm authorization for this repository.';

type Consent = { kind: 'pending' } | { kind: 'denied' } | { kind: 'granted'; repositoryId: number };

/**
 * Trusted provider boundary. prepare is local, with no network effects. check must verify
 * the owner authorization and exact installation repository, using server-side evidence.
 * Browser navigation, a redirect parameter and a chat reply are not provider evidence.
 */
export type GithubBrowserConsent = {
  appSlug: string;
  prepare(repository: string): (signal: AbortSignal) => Promise<Consent>;
};

type Pending = {
  actorKey: string;
  abort: AbortController;
  check: ReturnType<GithubBrowserConsent['prepare']>;
  grant: ReturnType<typeof prepareGithubReadGrant>;
  busy: boolean;
  view: Extract<ConnectionResult, { state: 'awaiting-consent' }>;
};

export function githubConnectionProvider(
  home: string,
  browser?: GithubBrowserConsent,
  now: () => number = Date.now,
): ConnectionProvider {
  let pending: Pending | undefined;
  const consentUrl =
    browser && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(browser.appSlug)
      ? `https://github.com/apps/${browser.appSlug}/installations/new`
      : undefined;

  function clear() {
    pending?.abort.abort();
    pending = undefined;
  }

  async function handle(
    action: ConnectionAction,
    actor: ConnectionActor,
  ): Promise<ConnectionResult> {
    if (pending && pending.actorKey !== actor.key) clear();
    if (action.kind === 'disconnect') {
      clear();
      try {
        disconnectGithubRead(home);
        return { state: 'disconnected' };
      } catch {
        return { state: 'failed', detail: 'GitHub could not be disconnected from this Home.' };
      }
    }
    if (action.kind === 'verify') {
      const verified = await verifyGithubRead(home);
      if (verified.ok) return { state: 'verified', resource: verified.repository };
      if (verified.error === 'disconnected') return { state: 'disconnected' };
      return { state: 'failed', detail: githubReadMessages[verified.error] };
    }
    if (pending && now() >= pending.view.expiresAt) {
      clear();
      if (action.kind !== 'begin') return { state: 'expired' };
    }
    if (action.kind === 'status') {
      if (pending) return pending.view;
      const status = githubReadStatus(home);
      if (status.state === 'configured')
        return { state: 'configured', resource: status.repository };
      if (status.state === 'disconnected') return { state: 'disconnected' };
      return { state: 'failed', detail: status.detail };
    }
    if (action.kind === 'begin') {
      if (!browser || !consentUrl) return { state: 'unavailable', detail: unavailable };
      const selected = repositoryName.safeParse(action.resource);
      if (!selected.success)
        return { state: 'failed', detail: 'Choose one GitHub repository as OWNER/REPO.' };
      if (pending?.view.resource === selected.data) return pending.view;
      clear();
      try {
        const view = {
          state: 'awaiting-consent',
          resource: selected.data,
          requestId: randomUUID(),
          consentUrl,
          expiresAt: now() + CONSENT_MS,
        } as const;
        pending = {
          actorKey: actor.key,
          abort: new AbortController(),
          check: browser.prepare(selected.data),
          grant: prepareGithubReadGrant(home, selected.data),
          busy: false,
          view,
        };
        return view;
      } catch {
        return { state: 'failed', detail: failed };
      }
    }

    const current = pending;
    if (!current || current.view.requestId !== action.requestId) return { state: 'expired' };
    if (action.kind === 'cancel') {
      clear();
      return { state: 'cancelled' };
    }
    if (current.busy) return current.view;
    current.busy = true;
    let waitForConsent = false;
    const signal = AbortSignal.any([
      current.abort.signal,
      AbortSignal.timeout(Math.max(0, current.view.expiresAt - now())),
    ]);
    const stillCurrent = () =>
      pending === current &&
      !signal.aborted &&
      now() < current.view.expiresAt &&
      actor.isCurrentOwnerDm();
    try {
      if (!current.grant.isCurrent())
        return { state: 'failed', detail: githubReadMessages.changed };
      const consent = await current.check(signal);
      if (!stillCurrent()) return { state: 'expired' };
      if (consent.kind === 'pending') {
        waitForConsent = true;
        return current.view;
      }
      if (consent.kind === 'denied') return { state: 'cancelled' };
      if (!Number.isSafeInteger(consent.repositoryId) || consent.repositoryId <= 0) {
        return { state: 'failed', detail: failed };
      }
      const result = await current.grant.connect({
        repositoryId: consent.repositoryId,
        signal,
        stillCurrent,
      });
      if (!stillCurrent()) return { state: 'expired' };
      return result.ok
        ? { state: 'verified', resource: current.view.resource }
        : { state: 'failed', detail: githubReadMessages[result.error] };
    } catch {
      return stillCurrent() ? { state: 'failed', detail: failed } : { state: 'expired' };
    } finally {
      current.busy = false;
      if (pending === current && (!waitForConsent || !stillCurrent())) clear();
    }
  }

  return { id: 'github', browserConsentAvailable: consentUrl !== undefined, handle };
}
