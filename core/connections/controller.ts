import type {
  AuthReconnectProvider,
  AuthReconnectStatus,
  PreparedAuthReconnect,
} from './auth-reconnect.js';
import type { CalendarConnectAvailability, PreparedCalendarConnect } from './calendar-connect.js';
import type { ConnectionProvider as Service } from './catalog.js';
import type { PreparedCheck } from './check.js';
import type { PreparedDisconnect } from './disconnect.js';

/** Owner controls for the service card. This contract is never a model tool. */
export type ConnectionAction =
  | { kind: 'status' }
  | { kind: 'verify' }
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
      consentUrl: string;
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
  handle(action: ConnectionAction, actor: ConnectionActor): Promise<ConnectionResult>;
};

export function createConnectionController(
  providers: readonly ConnectionProvider[],
  prepare?: (id: Service) => PreparedCheck | null,
  prepareDisconnect?: (id: Service) => PreparedDisconnect | null,
  prepareConnect?: () => PreparedCalendarConnect | null,
  connectAvailability?: () => CalendarConnectAvailability,
  authReconnect?: {
    prepare(provider: AuthReconnectProvider): PreparedAuthReconnect | null;
    status(provider: AuthReconnectProvider): AuthReconnectStatus;
  },
) {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  return {
    describe: Array.from(byId.values(), ({ id, browserConsentAvailable }) => ({
      id,
      browserConsentAvailable,
    })),
    prepareCheck(actor: ConnectionActor, id: Service): PreparedCheck | null {
      if (!actor.isCurrentOwnerDm()) return null;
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
    prepareDisconnect(actor: ConnectionActor, id: Service): PreparedDisconnect | null {
      if (!actor.isCurrentOwnerDm()) return null;
      const disconnect = prepareDisconnect?.(id);
      if (!disconnect) return null;
      const current = () => actor.isCurrentOwnerDm() && disconnect.current();
      return {
        provider: disconnect.provider,
        current,
        run: () => current() && disconnect.run(),
      };
    },
    /** Calendar one-tap connect, owner DM only, like check/disconnect. */
    prepareCalendarConnect(actor: ConnectionActor): PreparedCalendarConnect | null {
      if (!actor.isCurrentOwnerDm()) return null;
      const connect = prepareConnect?.();
      if (!connect) return null;
      const current = () => actor.isCurrentOwnerDm() && connect.current();
      return {
        provider: 'calendar',
        current,
        run: (signal, browserOpened) =>
          current()
            ? // The actor is rechecked inside the flow, immediately
              // before egress widens and before anything is saved —
              // not only here at tap time.
              connect.run(signal, browserOpened, () => actor.isCurrentOwnerDm())
            : Promise.resolve({
                state: 'failed' as const,
                kind: 'changed' as const,
                text: 'Scheda scaduta. Riapri /connetti.',
              }),
      };
    },
    calendarConnectAvailability(actor: ConnectionActor): CalendarConnectAvailability | null {
      if (!actor.isCurrentOwnerDm()) return null;
      return connectAvailability?.() ?? null;
    },
    /** ChatGPT/xAI reconnect, owner DM only, like the Calendar tap. */
    prepareAuthReconnect(
      actor: ConnectionActor,
      provider: AuthReconnectProvider,
    ): PreparedAuthReconnect | null {
      if (!actor.isCurrentOwnerDm()) return null;
      const reconnect = authReconnect?.prepare(provider);
      if (!reconnect) return null;
      const current = () => actor.isCurrentOwnerDm() && reconnect.current();
      return {
        provider,
        current,
        run: (signal, browserOpened) =>
          current()
            ? // The actor is rechecked inside the flow, immediately
              // before the code exchange and before anything is saved.
              reconnect.run(signal, browserOpened, () => actor.isCurrentOwnerDm())
            : Promise.resolve({
                state: 'failed' as const,
                kind: 'changed' as const,
                text: 'Scheda scaduta. Riapri /connetti.',
              }),
      };
    },
    authReconnectStatus(
      actor: ConnectionActor,
      provider: AuthReconnectProvider,
    ): AuthReconnectStatus | null {
      if (!actor.isCurrentOwnerDm()) return null;
      return authReconnect?.status(provider) ?? null;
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
