import { randomUUID } from 'node:crypto';
import type { ConnectionProvider as Service } from './catalog.js';
import type { PreparedCheck } from './check.js';

/** Owner controls for the service card. This contract is never a model tool. */
export type ConnectionAction =
  | { kind: 'status' }
  | { kind: 'verify'; signal?: AbortSignal }
  | { kind: 'disconnect' }
  | { kind: 'begin'; resource: string }
  | { kind: 'complete' | 'cancel'; requestId: string };

export type ConnectionResult =
  | { state: 'disconnected' | 'cancelled' | 'expired' }
  | { state: 'configured' | 'verified'; resource: string }
  | {
      state: 'awaiting-consent';
      resource: string;
      requestId: string;
      /** An SDK may already have handed the URL to the host browser. Never echo it in chat. */
      consentUrl?: string;
      expiresAt: number;
    }
  | { state: 'unavailable' | 'failed'; detail: string };

export type ConnectionActor = {
  /** A surface-qualified key derived from the authenticated event. */
  key: string;
  /** Rechecks that the private owner binding is current. */
  isCurrentOwnerDm(): boolean;
};

export type ConnectionProvider = {
  id: string;
  browserConsentAvailable: boolean;
  /** Present only for a host-selected, fixed read target. Never supplied by the model. */
  resource?: string;
  /** Synchronous, private and local. Never start an authorization or a probe. */
  snapshot?(actor: ConnectionActor): ConnectionResult;
  handle(action: ConnectionAction, actor: ConnectionActor): Promise<ConnectionResult>;
  close?(): void;
};

export type ConnectionOffer = { id: string; resource: string };

export function createConnectionController(
  providers: readonly ConnectionProvider[],
  prepare?: (id: Service) => PreparedCheck | null,
) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  if (byId.size !== providers.length) throw new Error('Duplicate service connection.');
  // An old button cannot pick a different target after a restart or reconfiguration.
  const offers = new Map<string, ConnectionOffer>();
  for (const { id, resource, browserConsentAvailable } of providers) {
    if (browserConsentAvailable && resource) offers.set(id, { id: randomUUID(), resource });
  }
  return {
    describe: Array.from(byId.values(), ({ id, browserConsentAvailable }) => ({
      id,
      browserConsentAvailable,
    })),
    close() {
      offers.clear();
      const registered = Array.from(byId.values());
      byId.clear();
      for (const provider of registered) {
        try {
          provider.close?.();
        } catch {
          // A broken transport must not prevent withdrawal of the remaining sessions.
        }
      }
    },
    snapshot(actor: ConnectionActor, id: string): ConnectionResult | undefined {
      if (!offers.has(id) || !actor.isCurrentOwnerDm()) return undefined;
      return byId.get(id)?.snapshot?.(actor) ?? { state: 'disconnected' };
    },
    offer(id: string): ConnectionOffer | undefined {
      const offer = offers.get(id);
      return offer && { ...offer };
    },
    prepareCheck(actor: ConnectionActor, id: Service): PreparedCheck | null {
      if (!actor.isCurrentOwnerDm()) return null;
      const offer = offers.get(id);
      if (offer) {
        // The offer rotates on begin and disconnect, even when reconnecting the same resource.
        const revision = offer.id;
        const provider = byId.get(id);
        if (!provider || id === 'mcp') return null;
        const current = () =>
          actor.isCurrentOwnerDm() &&
          offers.get(id)?.id === revision &&
          provider.snapshot?.(actor).state === 'configured';
        if (!current()) return null;
        return {
          provider: id,
          host: true,
          current,
          async run(signal) {
            if (signal.aborted || !current()) return 'failed';
            const result = await provider.handle({ kind: 'verify', signal }, actor);
            return result.state === 'verified' &&
              result.resource === offer.resource &&
              current() &&
              !signal.aborted
              ? 'usable'
              : 'failed';
          },
        };
      }
      const check = prepare?.(id);
      if (!check) return null;
      const current = () => actor.isCurrentOwnerDm() && check.current();
      return {
        provider: check.provider,
        current,
        async run(signal) {
          if (!current() || signal.aborted) return 'failed';
          const state = await check.run(signal);
          return current() && !signal.aborted ? state : 'failed';
        },
      };
    },
    async handle(
      actor: ConnectionActor,
      providerId: string,
      action: ConnectionAction,
    ): Promise<ConnectionResult | null> {
      if (!actor.isCurrentOwnerDm()) return null;
      const provider = byId.get(providerId);
      if (provider === undefined) return { state: 'unavailable', detail: 'Service unavailable.' };
      try {
        const result = await provider.handle(action, actor);
        // A previous account's buttons cannot disconnect or restart a later grant.
        const offer = offers.get(providerId);
        if (
          offer &&
          ((action.kind === 'begin' && result.state === 'awaiting-consent') ||
            (action.kind === 'disconnect' && result.state === 'disconnected'))
        )
          offer.id = randomUUID();
        return actor.isCurrentOwnerDm() ? result : null;
      } catch {
        return actor.isCurrentOwnerDm()
          ? { state: 'failed', detail: 'Service action failed.' }
          : null;
      }
    },
  };
}

export type ConnectionController = ReturnType<typeof createConnectionController>;
