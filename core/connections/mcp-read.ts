import { randomUUID } from 'node:crypto';
import type { McpConnection } from '../mcp/connect.js';
import { reversibleFromAnnotations, verifyTools } from '../mcp/registry.js';
import type { Principal } from '../policy/types.js';
import type { ConnectionActor, ConnectionProvider, ConnectionResult } from './controller.js';

type Client = Pick<McpConnection, 'call'>;
type AuthorizedClient = {
  discover(signal: AbortSignal, timeout: number): Promise<Pick<McpConnection, 'tools' | 'call'>>;
};
type OwnerTurn = {
  tenant: string;
  principal: Principal;
  signal?: AbortSignal | undefined;
  jobId?: string | undefined;
  replyChannel?: string | null | undefined;
};
type Outcome = { ok: true; content: string } | { ok: false; message: string };

export type ServiceReader<Id extends string, Input = void> = {
  readonly id: Id;
  readonly resource: string;
  read(turn: OwnerTurn, input: Input): Promise<Outcome>;
};

/** The host retains browser state, SDK transport and credentials for one attempt. */
export type Authorization = {
  /** Permanently invalidated by host withdrawal or a change of selected resource. */
  readonly binding: AbortSignal;
  start(signal: AbortSignal): Promise<void>;
  finish(signal: AbortSignal): Promise<'pending' | 'denied' | AuthorizedClient>;
  close(): Promise<void>;
};

type Session = {
  actor: ConnectionActor;
  authorization: Authorization;
  controller: AbortController;
  view: Extract<ConnectionResult, { state: 'awaiting-consent' }>;
  timer: NodeJS.Timeout;
  busy: boolean;
  client?: AuthorizedClient;
};

const lifetime = 5 * 60_000;
const failure = 'Access could not be verified. Reconnect to try again.';

/**
 * One in-memory owner grant for one host-selected resource. A service supplies its own
 * identity proof and a fixed projection. No SDK methods or credentials reach the model.
 */
export function mcpReadConnection<Id extends string, Input = void>(service: {
  id: Id;
  resource: string;
  /** Approved independently of the server's live catalogue, as in the MCP registry. */
  pins: Readonly<Record<string, string>>;
  authorize(): Authorization;
  verify(client: Client, signal: AbortSignal): Promise<boolean>;
  read(client: Client, input: Input, signal: AbortSignal): Promise<string>;
  timeoutMs?: number;
  now?: () => number;
}): ServiceReader<Id, Input> & { provider: ConnectionProvider } {
  const { id, resource, authorize, verify, read, timeoutMs = 10_000, now = Date.now } = service;
  const pins = { ...service.pins };
  const count = Object.keys(pins).length;
  if (!resource || !count) throw new Error('A fixed resource and pinned reads are required.');
  let current: Session | undefined;

  function retire(session = current) {
    if (!session || current !== session) return;
    current = undefined;
    clearTimeout(session.timer);
    session.controller.abort();
    // Teardown cannot hold the owner callback hostage or restore this grant.
    void Promise.resolve()
      .then(() => session.authorization.close())
      .catch(() => {});
  }

  function live(session: Session) {
    return (
      current === session &&
      !session.authorization.binding.aborted &&
      (session.client !== undefined || now() < session.view.expiresAt) &&
      session.actor.isCurrentOwnerDm()
    );
  }

  async function verified(session: Session, source: AuthorizedClient, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!live(session)) throw new Error(failure);
    const { tools, call } = await source.discover(signal, timeoutMs);
    signal.throwIfAborted();
    if (
      tools.length !== count ||
      !verifyTools(tools, pins).ok ||
      tools.some((tool) => reversibleFromAnnotations(tool.annotations) !== 'yes')
    )
      throw new Error(failure);
    // Even a multi-call projection loses the ability to send requests when retired.
    const client: Client = {
      async call(name, args) {
        signal.throwIfAborted();
        if (!live(session) || !Object.hasOwn(pins, name)) throw new Error(failure);
        const result = await call(name, args);
        signal.throwIfAborted();
        if (!live(session) || result.isError) throw new Error(failure);
        return result;
      },
    };
    if (!(await verify(client, signal)) || !live(session)) throw new Error(failure);
    return client;
  }

  // Some providers ignore cancellation. Bound the wait as well as signalling the SDK.
  async function bounded<T>(
    session: Session,
    operation: (signal: AbortSignal) => Promise<T>,
    caller?: AbortSignal,
  ): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const signals = [deadline.signal, session.controller.signal, session.authorization.binding];
    if (caller) signals.push(caller);
    const signal = AbortSignal.any(signals);
    let abort: () => void = () => {};
    try {
      signal.throwIfAborted();
      if (!live(session)) throw new Error(failure);
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(new Error(failure));
        signal.addEventListener('abort', abort, { once: true });
      });
      const result = await Promise.race([operation(signal), interrupted]);
      signal.throwIfAborted();
      if (!live(session)) throw new Error(failure);
      return result;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  function snapshot(actor: ConnectionActor): ConnectionResult {
    // Observing a lost binding invalidates the old session even if that owner returns.
    if (current && !live(current)) retire();
    if (!current || current.actor.key !== actor.key || !actor.isCurrentOwnerDm())
      return { state: 'disconnected' };
    return current.client ? { state: 'configured', resource } : current.view;
  }
  const provider: ConnectionProvider = {
    snapshot,
    id,
    resource,
    browserConsentAvailable: true,
    close: () => retire(),
    async handle(action, actor): Promise<ConnectionResult> {
      if (current && (current.actor.key !== actor.key || !live(current))) retire();
      if (action.kind === 'disconnect') {
        retire();
        return { state: 'disconnected' };
      }
      if (action.kind === 'status') return snapshot(actor);
      if (action.kind === 'begin') {
        if (action.resource !== resource) return { state: 'failed', detail: failure };
        if (current?.client) return { state: 'configured', resource };
        if (current) return current.view;
        const session: Session = {
          actor,
          authorization: authorize(),
          controller: new AbortController(),
          timer: setTimeout(() => retire(session), lifetime).unref(),
          busy: true,
          view: {
            state: 'awaiting-consent',
            requestId: randomUUID(),
            expiresAt: now() + lifetime,
            resource,
          },
        };
        current = session;
        try {
          session.authorization.binding.addEventListener('abort', () => retire(session), {
            once: true,
            signal: session.controller.signal,
          });
          await bounded(session, (signal) => session.authorization.start(signal));
          return session.view;
        } catch {
          retire(session);
          return { state: 'failed', detail: failure };
        } finally {
          session.busy = false;
        }
      }
      const session = current;
      if (action.kind === 'verify') {
        if (!session?.client) return { state: 'disconnected' };
        const client = session.client;
        try {
          await bounded(session, (signal) => verified(session, client, signal), action.signal);
          if (live(session)) return { state: 'verified', resource };
        } catch {
          // A refused or timed-out verification is never proof of access.
        }
        retire(session);
        return { state: 'failed', detail: failure };
      }
      if (!session || session.client || session.view.requestId !== action.requestId)
        return { state: 'expired' };
      if (action.kind === 'cancel') {
        retire(session);
        return { state: 'cancelled' };
      }
      if (session.busy) return session.view;
      session.busy = true;
      try {
        const client = await bounded(session, (signal) => session.authorization.finish(signal));
        if (client === 'pending') return session.view;
        if (client === 'denied') {
          retire(session);
          return { state: 'cancelled' };
        }
        await bounded(session, (signal) => verified(session, client, signal));
        if (!live(session)) throw new Error(failure);
        clearTimeout(session.timer);
        session.client = client;
        return { state: 'verified', resource };
      } catch {
        retire(session);
        return { state: 'failed', detail: failure };
      } finally {
        session.busy = false;
      }
    },
  };

  return {
    id,
    resource,
    provider,
    async read(turn, input) {
      const session = current;
      const principal = turn.principal;
      if (
        !session?.client ||
        turn.tenant !== 'host' ||
        turn.jobId !== undefined ||
        principal.kind !== 'owner' ||
        turn.replyChannel !== session.actor.key ||
        session.actor.key !== `${principal.connector}:${principal.externalId}`
      )
        return { ok: false, message: 'No verified connection for this owner.' };
      const source = session.client;
      try {
        const content = await bounded(
          session,
          async (signal) => {
            const client = await verified(session, source, signal);
            const result = await read(client, input, signal);
            await verified(session, source, signal);
            return result;
          },
          turn.signal,
        );
        if (!live(session) || turn.signal?.aborted) throw new Error(failure);
        return { ok: true, content };
      } catch {
        if (!turn.signal?.aborted) retire(session);
        return { ok: false, message: failure };
      }
    },
  };
}
