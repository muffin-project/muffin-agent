import type { ChatCall } from './types.js';

/** SDK authentication and request preparation may await after the route is chosen. */
export function clientForDispatch<
  Client extends {
    withOptions(options: { fetch: typeof globalThis.fetch }): Client;
  },
>(client: Client, call: ChatCall, transport: typeof globalThis.fetch = globalThis.fetch): Client {
  const { beforeDispatch, admitDispatch } = call;
  // A local transcript is still private voice content, even outside a project.
  if (
    beforeDispatch === undefined &&
    admitDispatch === undefined &&
    !call.messages.some(
      (message) =>
        message.voiceTranscriptDestination !== undefined ||
        message.content.some((block) => block.type === 'audio'),
    )
  )
    return client;
  return client.withOptions({
    fetch: (input, init) => {
      beforeDispatch?.();
      admitDispatch?.();
      // A native redirect would dispatch again inside fetch, outside this check.
      return transport(input, { ...init, redirect: 'error' });
    },
  });
}
