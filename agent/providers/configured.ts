import { paramsDigest } from '../../core/config/actions-digest.js';
import { ChatGPTConnection } from '../../core/config/chatgpt-oauth.js';
import {
  type Config,
  type FallbackLink,
  type InferenceLane,
  type InferenceProviderConfig,
  inferenceChain,
  readSecret,
} from '../../core/config/config.js';
import { keyRefOf } from '../../core/config/key-ref.js';
import {
  chainStateWatcher,
  linkId,
  linkLabel,
  readChainState,
  writeLaneChainState,
} from '../../core/config/provider-chain.js';
import { PROVIDERS, providerFor } from '../../core/config/providers.js';
import {
  XAI_OAUTH_REF,
  XaiOAuthConnection,
  XaiReauthenticationRequired,
} from '../../core/config/xai-oauth.js';
import { AnthropicProvider } from './anthropic.js';
import { type ChainEvent, type ChainLink, nextChainLink, providerChain } from './chain.js';
import { audioAccettato } from './modalita.js';
import { OpenAIChatGPTProvider } from './openai-chatgpt.js';
import { OpenAICompatProvider, routingBody, speaksXai } from './openai-compat.js';
import { type Provider, ProviderError } from './types.js';
import { XaiResponsesProvider } from './xai-responses.js';

// The Anthropic SDK reads its endpoint from the environment at construction
// when configuration omits it. Resolve the same default for the receipt.
function anthropicEndpoint(provider: InferenceProviderConfig): string {
  return (
    provider.baseUrl ?? (process.env.ANTHROPIC_BASE_URL?.trim() || PROVIDERS.anthropic.baseUrl)
  );
}

/** One authenticated adapter for one connection — the only place adapters are chosen. */
export function connectionProvider(
  configuration: InferenceProviderConfig,
  home: string,
  fetch?: typeof globalThis.fetch,
): Provider {
  // Dispatch attests what this adapter was built with, even across a live change.
  const selected = structuredClone(configuration);
  if (selected.kind === 'anthropic') selected.baseUrl = anthropicEndpoint(selected);
  const dispatch = {
    audioDestination: (model: string) => audioDestination({ provider: selected, model }),
    ...(fetch ? { fetch } : {}),
  };
  if (selected.kind === 'openai-chatgpt') {
    return new OpenAIChatGPTProvider(new ChatGPTConnection(home, fetch ? { fetch } : {}), dispatch);
  }
  const ref = keyRefOf(selected);
  // `auth: 'none'` (openai-compat only, enforced by the schema): no secret is
  // looked up and no bearer is sent. Absence of a ref is never read as "none".
  const key =
    selected.auth === 'none'
      ? null
      : ref === undefined
        ? failMissingRef()
        : isXaiLogin(selected)
          ? xaiLoginToken(home, fetch)
          : readSecret(ref, home);
  if (selected.kind === 'anthropic') {
    if (typeof key !== 'string') throw new Error('secret://xai_oauth is not an Anthropic key');
    return new AnthropicProvider(key, selected.baseUrl, dispatch);
  }
  // xAI's developer API goes over the Responses API: it is the only wire that
  // hands the model its encrypted reasoning back (docs.x.ai, A10). A lookalike
  // host is not xAI (`speaksXai` is exact-host), and a `reasoningDialect` the
  // owner declared by hand is a statement about a Chat Completions endpoint.
  // An explicit keyless connection also uses the generic Chat Completions wire.
  if (key !== null && usesXaiResponses(selected)) {
    return new XaiResponsesProvider(key, selected.baseUrl, { 'X-Title': 'muffin' }, dispatch);
  }
  return new OpenAICompatProvider(
    key,
    selected.baseUrl,
    { 'HTTP-Referer': 'https://github.com/muffin-ai/muffin', 'X-Title': 'muffin' },
    {
      ...dispatch,
      ...(selected.routing ? { routing: selected.routing } : {}),
      ...(selected.reasoningDialect ? { reasoningDialect: selected.reasoningDialect } : {}),
      ...(fetch ? { metadataFetch: fetch } : {}),
    },
  );
}

function usesXaiResponses(selected: InferenceProviderConfig): boolean {
  return (
    selected.kind === 'openai-compat' &&
    selected.auth !== 'none' &&
    speaksXai(selected.baseUrl) &&
    !selected.reasoningDialect
  );
}

/** Ask the live chain for its next link. Only the adapter can attest the actual send. */
export function voiceTarget(config: Config, provider?: Provider): FallbackLink | undefined {
  const [main, ...fallbacks] = inferenceChain(config);
  if (fallbacks.length === 0) return main;
  const next = provider && nextChainLink(provider);
  if (!next) return undefined;
  // The primary always uses the caller's current model, including after a hot switch.
  return next.model === undefined ? main : fallbacks.find((link) => linkId(link) === next.id);
}

export async function configuredAudio(
  target: FallbackLink | undefined,
  home?: string,
): Promise<{
  accepted: boolean | undefined;
  destination?: string;
}> {
  if (!target) return { accepted: undefined };
  if (target.provider.kind !== 'openai-compat' || usesXaiResponses(target.provider)) {
    return { accepted: false, destination: audioDestination(target) };
  }
  // The catalogue probe carries the configured key when there is one: an
  // endpoint that requires auth on /models otherwise answers 401 and the
  // voice note is held as unverified even though the key was right there.
  // A missing/unreadable secret degrades to the unauthenticated probe.
  let apiKey: string | undefined;
  const ref = target.provider.auth === 'none' ? undefined : keyRefOf(target.provider);
  if (ref !== undefined && home !== undefined) {
    try {
      apiKey = readSecret(ref, home);
    } catch {
      apiKey = undefined;
    }
  }
  const accepted = await audioAccettato(target.provider.baseUrl, target.model, { apiKey });
  // The destination is known even when the capability is not: omitting it
  // made `voceFor` read an unverified capability as a changed destination,
  // so the note was held with the wrong reason. Binding stays exact — an
  // undefined capability still refuses in `decidiVoce`, it just refuses as
  // what it is.
  return { accepted, destination: audioDestination(target) };
}

export function audioDestination(link: FallbackLink): string {
  // Bind the configured recipient, including upstream restrictions. The chain's
  // health key omits routing. Only the account reference is used here.
  const { provider, model } = link;
  return paramsDigest('voice-destination', {
    kind: provider.kind,
    endpoint: provider.kind === 'anthropic' ? anthropicEndpoint(provider) : provider.baseUrl,
    account: keyRefOf(provider) ?? 'auth:none',
    model,
    routing: routingBody(provider.routing),
    reasoningDialect: provider.reasoningDialect,
  });
}

function failMissingRef(): never {
  throw new Error("connection has neither apiKeyRef nor auth: 'none'");
}

/** An xAI connection that authenticates with the xAI login instead of a key (ADR-0113). */
export function isXaiLogin(selected: InferenceProviderConfig): boolean {
  return selected.apiKeyRef === XAI_OAUTH_REF && providerFor(selected)?.id === 'xai';
}

/**
 * The per-request bearer for an xAI login: refreshed before expiry, shared by
 * every request of this adapter. Failures are classified here so the chain
 * (ADR-0110) treats them as an account problem and moves on.
 */
function xaiLoginToken(home: string, fetch?: typeof globalThis.fetch): () => Promise<string> {
  const connection = new XaiOAuthConnection(home, fetch ? { fetch } : {});
  // Fail at construction, like a missing key file: no login, no adapter.
  if (!connection.status().connected) throw new Error('xAI login missing: muffin auth login xai');
  return async () => {
    try {
      return await connection.accessToken();
    } catch (error) {
      if (error instanceof XaiReauthenticationRequired) {
        throw new ProviderError(error.message, false, undefined, 'transport', undefined, false, {
          reauthentication: 'xai',
        });
      }
      throw new ProviderError(
        'xAI access token unavailable',
        false,
        undefined,
        'transport',
        undefined,
        false,
        { credentials: 'unavailable' },
      );
    }
  };
}

export type ConfiguredProviderOptions = {
  /** Persist chain transitions so `muffin doctor` can read them (runtime only). */
  persistChainState?: boolean;
  onFailover?: (event: ChainEvent) => void;
};

function chainLink(
  link: FallbackLink,
  index: number,
  home: string,
  fetch?: typeof globalThis.fetch,
): ChainLink {
  return {
    id: linkId(link),
    label: linkLabel(link),
    kind: link.provider.kind,
    ...(link.provider.baseUrl === undefined ? {} : { baseUrl: link.provider.baseUrl }),
    // Link 0 keeps the caller's `call.model`: the loop and the light lane
    // already send the lane's configured slug.
    ...(index === 0 ? {} : { model: link.model }),
    create: () => connectionProvider(link.provider, home, fetch),
  };
}

/**
 * Runtime and online verification construct the same authenticated protocol.
 *
 * A lane with fallbacks becomes an ordered chain (ADR-0110); a lane without
 * them is the bare adapter, built eagerly exactly as before so a missing
 * primary secret still fails at construction.
 */
export function configuredProvider(
  config: Config,
  home: string,
  fetch?: typeof globalThis.fetch,
  lane: InferenceLane = 'main',
  options: ConfiguredProviderOptions = {},
): Provider {
  const chain = inferenceChain(config, lane);
  if (chain.length === 1) return connectionProvider(chain[0].provider, home, fetch);
  const links = chain.map((link, index) => chainLink(link, index, home, fetch)) as [
    ChainLink,
    ...ChainLink[],
  ];
  const initial = options.persistChainState ? readChainState(home).lanes[lane] : undefined;
  return providerChain(links, {
    lane,
    ...(initial === undefined ? {} : { initial }),
    ...(options.persistChainState
      ? {
          onState: (state) => writeLaneChainState(home, lane, state),
          refresh: chainStateWatcher(home, lane),
        }
      : {}),
    ...(options.onFailover ? { onFailover: options.onFailover } : {}),
  });
}
