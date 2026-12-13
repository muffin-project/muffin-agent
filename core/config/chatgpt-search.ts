import { formatChainCooldown } from './chain-describe.js';
import type { ChatGPTConnection } from './chatgpt-oauth.js';
import { type Config, type FallbackLink, inferenceChain } from './config.js';
import { linkId, readChainState } from './provider-chain.js';

export function configuredChatGPTSearchLink(config: Config): FallbackLink | undefined {
  return inferenceChain(config).find((link) => link.provider.kind === 'openai-chatgpt');
}

export function chatGPTSearchConnected(connection: ChatGPTConnection): boolean {
  try {
    return connection.session()?.connected === true;
  } catch {
    return false;
  }
}

export function chatGPTSearchPause(link: FallbackLink, home: string, now = Date.now()) {
  const cooldown = readChainState(home).lanes.main?.cooldowns?.[linkId(link)];
  if (cooldown === undefined || !(cooldown.until > now)) return undefined;
  return {
    reason: `Collegamento ChatGPT ${formatChainCooldown(cooldown)}`,
    remedy: 'Riprova dopo la pausa. Se il problema è già risolto, usa `muffin fallback reset`.',
  };
}
