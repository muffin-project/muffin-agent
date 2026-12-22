import { type ChatCall, ProviderError } from './types.js';

export type DispatchOptions = {
  fetch?: typeof globalThis.fetch;
  audioDestination?: (model: string) => string;
};

/** SDK authentication and request preparation may await after the route is chosen. */
export function clientForDispatch<
  Client extends {
    withOptions(options: { fetch: typeof globalThis.fetch }): Client;
  },
>(client: Client, call: ChatCall, options: DispatchOptions): Client {
  const { beforeDispatch, admitDispatch } = call;
  const voice = call.messages.some(
    (message) =>
      message.voiceTranscriptDestination !== undefined ||
      message.content.some((block) => block.type === 'audio'),
  );
  if (!voice && beforeDispatch === undefined && admitDispatch === undefined) return client;
  if (voice) {
    // Validate the actual adapter and model, including fallback, retry and
    // restored history. A configured recipient cannot inherit unbound audio.
    const destination = options.audioDestination?.(call.model);
    if (
      call.messages.some(
        (message) =>
          (message.voiceTranscriptDestination !== undefined &&
            message.voiceTranscriptDestination !== destination) ||
          message.content.some(
            (block) => block.type === 'audio' && block.destination !== destination,
          ),
      )
    ) {
      throw new ProviderError('voice destination changed: voice content was not sent', false);
    }
  }
  const transport = options.fetch ?? globalThis.fetch;
  return client.withOptions({
    fetch: (input, init) => {
      beforeDispatch?.();
      admitDispatch?.();
      // A native redirect would dispatch again inside fetch, outside this check.
      return transport(input, { ...init, redirect: 'error' });
    },
  });
}
