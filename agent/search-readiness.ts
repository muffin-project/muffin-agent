import { ChatGPTConnection } from '../core/config/chatgpt-oauth.js';
import {
  chatGPTSearchConnected,
  chatGPTSearchPause,
  configuredChatGPTSearchLink,
} from '../core/config/chatgpt-search.js';
import { type Config, ConfigError, loadConfig } from '../core/config/config.js';
import { linkId } from '../core/config/provider-chain.js';
import { CHATGPT_SEARCH_PROVIDER } from '../core/config/providers.js';
import { type EgressPolicy, hostAllowed, loadEgress } from '../core/net/egress.js';
import { OpenAIChatGPTProvider } from './providers/openai-chatgpt.js';
import { ProviderError } from './providers/types.js';
import { diagnoseSearch, type SearchBackend, type SearchDiagnosis } from './tools/search.js';

export function chatGPTSearchBackend(config: Config, home: string): SearchBackend {
  const link = configuredChatGPTSearchLink(config);
  if (link === undefined) {
    throw new ConfigError('Nessun collegamento ChatGPT nella catena principale', 'muffin model');
  }
  const connection = new ChatGPTConnection(home);
  if (!chatGPTSearchConnected(connection)) {
    throw new ConfigError('ChatGPT plan permission is unavailable', 'muffin chatgpt login');
  }
  const provider = new OpenAIChatGPTProvider(connection);
  const endpointHost = new URL(CHATGPT_SEARCH_PROVIDER.endpoint).hostname;
  function selectedRoute() {
    let current: Config;
    let egress: EgressPolicy;
    try {
      current = loadConfig(home);
      egress = loadEgress(home);
    } catch {
      throw new ProviderError('ChatGPT search configuration is unavailable', false);
    }
    const currentLink = configuredChatGPTSearchLink(current);
    if (current.search?.provider !== 'chatgpt' || currentLink === undefined) {
      throw new ProviderError(
        'Ricerca ChatGPT non più disponibile nella catena principale. Controlla `muffin doctor`.',
        false,
      );
    }
    if (!hostAllowed(endpointHost, egress)) {
      throw new ProviderError('ChatGPT search no longer has network permission', false);
    }
    const pause = chatGPTSearchPause(currentLink, home);
    if (pause !== undefined) {
      throw new ProviderError(`Ricerca non inviata. ${pause.reason}. ${pause.remedy}`, false);
    }
    return { link: currentLink, maxResults: current.search.maxResults };
  }
  return {
    ...CHATGPT_SEARCH_PROVIDER,
    search(query, signal) {
      const route = selectedRoute();
      return provider.searchWeb(route.link.model, query, signal, {
        maxResults: route.maxResults,
        beforeSend: () => {
          if (linkId(selectedRoute().link) !== linkId(route.link)) {
            throw new ProviderError(
              'ChatGPT search route changed before the request started',
              false,
            );
          }
        },
      });
    },
  };
}

export function diagnoseConfiguredSearch(
  config: Config,
  egress: EgressPolicy,
  home: string,
  resolveApiKey?: (ref: string) => string,
): SearchDiagnosis & { pause?: ReturnType<typeof chatGPTSearchPause> } {
  const diagnosis = diagnoseSearch(config, egress, resolveApiKey, () =>
    chatGPTSearchBackend(config, home),
  );
  const link =
    config.search?.provider === 'chatgpt' ? configuredChatGPTSearchLink(config) : undefined;
  // A cooldown gates requests, not registration: the running gateway can use
  // this backend again as soon as the authoritative pause clears.
  return diagnosis.on && link !== undefined
    ? { ...diagnosis, pause: chatGPTSearchPause(link, home) }
    : diagnosis;
}
