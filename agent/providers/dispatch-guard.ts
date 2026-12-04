import type { ChatCall } from './types.js';

/** SDK authentication and request preparation may await after the route is chosen. */
export function clientForDispatch<
  Client extends {
    withOptions(options: { fetch: typeof globalThis.fetch }): Client;
  },
>(client: Client, call: ChatCall, transport: typeof globalThis.fetch = globalThis.fetch): Client {
  const beforeDispatch = call.beforeDispatch;
  if (beforeDispatch === undefined) return client;
  return client.withOptions({
    fetch: (input, init) => {
      beforeDispatch();
      // A native redirect would dispatch again inside fetch, outside this check.
      return transport(input, { ...init, redirect: 'error' });
    },
  });
}
