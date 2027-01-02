import { LOCAL_SERVERS } from '../agent/providers/local-servers.js';
import { AuthProfileError, keySecretName } from '../core/config/auth-profile.js';
import {
  chainConnectionState,
  connectionRemedy,
  credentialRemedy,
  describeChain,
  xaiLoginUsable,
} from '../core/config/chain-describe.js';
import {
  type Config,
  FALLBACK_CHAIN_MAX,
  type FallbackLink,
  type InferenceLane,
  inferenceChain,
  loadConfig,
  saveConfig,
} from '../core/config/config.js';
import { endpointLocality } from '../core/config/local-endpoint.js';
import { catalogLink, clearChainPauses, linkId, linkLabel } from '../core/config/provider-chain.js';
import { PROVIDERS, providerFor } from '../core/config/providers.js';
import { XAI_OAUTH_REF, XAI_OAUTH_SECRET } from '../core/config/xai-oauth.js';

export { credentialRemedy, describeChain, xaiLoginUsable };

/**
 * `muffin fallback` — the owner's whole interface to provider chains (ADR-0110).
 *
 * Three verbs and no flags beyond the lane and the account, because the owner
 * asked for fewer commands, not more: list, add, remove. Providers are named
 * by their catalog id; the endpoint, adapter and secret name come from the
 * catalog, so nothing provider-specific is typed or hardcoded here.
 */

export const FALLBACK_USAGE = `uso:
  muffin fallback                                   mostra le catene e quale anello sta servendo
  muffin fallback add <provider> <model> [--light] [--account <id>]
  muffin fallback add local <model> [--url <base-url>] [--light]   server locale (Ollama, LM Studio, llama.cpp, vLLM), senza chiave
  muffin fallback remove <provider|posizione> [--light]
  muffin fallback reset [--light|--main]            toglie ogni pausa ora (account invariato)
provider: ${Object.keys(PROVIDERS).join(', ')}, local`;

export type FallbackDeps = { out: (line: string) => void };

function parseFlags(args: string[]): {
  positional: string[];
  lane: InferenceLane;
  account?: string;
  url?: string;
} | null {
  const positional: string[] = [];
  let lane: InferenceLane = 'main';
  let account: string | undefined;
  let url: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--light') lane = 'light';
    else if (a === '--account') {
      const v = args[++i];
      if (v === undefined) return null;
      account = v;
    } else if (a === '--url') {
      const v = args[++i];
      if (v === undefined) return null;
      url = v;
    } else if (a.startsWith('--')) return null;
    else positional.push(a);
  }
  return {
    positional,
    lane,
    ...(account === undefined ? {} : { account }),
    ...(url === undefined ? {} : { url }),
  };
}

/**
 * A local inference server as a chain link: `auth: 'none'`, no secret to find,
 * and nothing to "log in" to. The default endpoint is Ollama's, the one local
 * port worth guessing; every other server is named with `--url`.
 */
function addLocalLink(
  config: Config,
  home: string,
  lane: InferenceLane,
  model: string,
  url: string | undefined,
  deps: FallbackDeps,
): number {
  const baseUrl = (url ?? LOCAL_SERVERS[0]?.baseUrl ?? '').replace(/\/+$/, '');
  const parsed = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (
    parsed === null ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname === '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    deps.out('--url richiede un endpoint HTTP(S) senza credenziali nell’indirizzo');
    return 2;
  }
  const link: FallbackLink = {
    provider: { kind: 'openai-compat', baseUrl, auth: 'none' },
    model,
  };
  const current = config.fallbacks?.[lane] ?? [];
  if (inferenceChain(config, lane).some((l) => linkId(l) === linkId(link))) {
    deps.out(`${linkLabel(link)} è già nella catena ${lane}`);
    return 0;
  }
  if (current.length >= FALLBACK_CHAIN_MAX) {
    deps.out(`la catena ha già ${FALLBACK_CHAIN_MAX} ripieghi: togline uno prima`);
    return 1;
  }
  saveConfig({ ...config, fallbacks: { ...config.fallbacks, [lane]: [...current, link] } }, home);
  deps.out(`aggiunto alla catena ${lane}: ${linkLabel(link)} (locale, senza chiave, spesa 0)`);
  // Declared keyless, but the address is neither this machine nor the LAN: the
  // owner may have meant a hosted endpoint, and prompts would go out with no key.
  if (endpointLocality(baseUrl) === 'remote') {
    deps.out(
      `attenzione: ${baseUrl} non è su questa macchina né nella tua rete locale e non invia nessuna chiave — se il server ne vuole una usa \`muffin secret set\` e un collegamento con chiave`,
    );
  }
  deps.out(
    'nota: un modello locale non è controllato da questo comando — verifica con `muffin doctor`',
  );
  if (lane === 'main') {
    deps.out(
      'attenzione: le chiamate a strumenti su /v1 dei server locali sono meno affidabili (OpenClaw consiglia l’API nativa di Ollama); i modelli piccoli reggono meglio i lavori leggeri (`--light`)',
    );
  }
  return 0;
}

export function cmdFallback(home: string, argv: string[], deps: FallbackDeps): number {
  const [verb, ...rest] = argv;
  let config: Config;
  try {
    config = loadConfig(home);
  } catch (error) {
    deps.out(error instanceof Error ? error.message : String(error));
    return 1;
  }
  if (verb === undefined || verb === 'list') {
    for (const lane of ['main', 'light'] as const) {
      deps.out(`${lane}:`);
      for (const line of describeChain(config, lane, home).lines) deps.out(`  ${line}`);
    }
    if (!config.fallbacks?.main?.length && !config.fallbacks?.light?.length) {
      deps.out('nessun ripiego: aggiungine uno con `muffin fallback add <provider> <model>`');
    }
    return 0;
  }
  const flags = parseFlags(rest);
  if (flags === null) {
    deps.out(FALLBACK_USAGE);
    return 2;
  }
  const { positional, lane } = flags;
  const current = config.fallbacks?.[lane] ?? [];

  if (verb === 'add') {
    const [providerId, model, extra] = positional;
    if (providerId === undefined || model === undefined || extra !== undefined) {
      deps.out(FALLBACK_USAGE);
      return 2;
    }
    if (providerId === 'local') {
      if (flags.account !== undefined) {
        deps.out('--account non si applica ai collegamenti locali senza chiave');
        return 2;
      }
      return addLocalLink(config, home, lane, model, flags.url, deps);
    }
    if (flags.url !== undefined) {
      deps.out('--url vale solo per `local`');
      return 2;
    }
    let secretName: string | undefined;
    // xAI without --account: the login when there is one (ADR-0113), otherwise
    // the default key. `--account default` names the key explicitly.
    if (providerId === 'xai' && flags.account === undefined && xaiLoginUsable(home)) {
      secretName = XAI_OAUTH_SECRET;
    }
    if (flags.account !== undefined) {
      if (providerId !== 'openrouter' && providerId !== 'anthropic' && providerId !== 'xai') {
        deps.out(`--account vale per i provider a chiave, non per ${providerId}`);
        return 2;
      }
      try {
        secretName = keySecretName(providerId, flags.account);
      } catch (error) {
        deps.out(error instanceof AuthProfileError ? error.message : String(error));
        return 2;
      }
    }
    const link = catalogLink(providerId, model, secretName);
    if (link === null) {
      deps.out(`provider sconosciuto: ${providerId}\n${FALLBACK_USAGE}`);
      return 2;
    }
    const id = linkId(link);
    if (inferenceChain(config, lane).some((l) => linkId(l) === id)) {
      deps.out(`${linkLabel(link)} è già nella catena ${lane}`);
      return 0;
    }
    if (current.length >= FALLBACK_CHAIN_MAX) {
      deps.out(`la catena ha già ${FALLBACK_CHAIN_MAX} ripieghi: togline uno prima`);
      return 1;
    }
    const next: Config = {
      ...config,
      fallbacks: { ...config.fallbacks, [lane]: [...current, link] },
    };
    saveConfig(next, home);
    deps.out(`aggiunto alla catena ${lane}: ${linkLabel(link)}`);
    if (link.provider.apiKeyRef === XAI_OAUTH_REF) {
      deps.out('credenziale: il tuo login xAI (secret://xai_oauth), rinnovato da solo');
    }
    const connection = chainConnectionState(link, home);
    if (connection === 'missing') {
      deps.out(`manca la credenziale: ${connectionRemedy(link, connection)}`);
    } else if (connection === 'needs-login') {
      deps.out(`login da rifare: ${connectionRemedy(link, connection)}`);
    } else if (connection === 'plan-limited') {
      deps.out(`limite del piano raggiunto: ${connectionRemedy(link, connection)}`);
    }
    if (link.provider.kind !== 'openai-chatgpt') {
      deps.out('nota: quando serve questo ripiego la spesa conta nei tetti di budget');
    }
    return 0;
  }

  if (verb === 'reset') {
    if (rest.some((a) => a !== '--light' && a !== '--main')) {
      deps.out(FALLBACK_USAGE);
      return 2;
    }
    const lanes: InferenceLane[] = rest.includes('--light')
      ? ['light']
      : rest.includes('--main')
        ? ['main']
        : ['main', 'light'];
    const cleared = clearChainPauses(home, { lanes });
    deps.out(
      cleared === 0
        ? 'nessuna pausa da togliere'
        : `${cleared === 1 ? 'tolta 1 pausa' : `tolte ${cleared} pause`}: il prossimo messaggio riprova dalla connessione principale`,
    );
    return 0;
  }

  if (verb === 'remove') {
    const [target, extra] = positional;
    if (target === undefined || extra !== undefined) {
      deps.out(FALLBACK_USAGE);
      return 2;
    }
    const position = /^\d+$/.test(target) ? Number(target) : undefined;
    let index = -1;
    if (position !== undefined) {
      // Positions are the ones `muffin fallback` prints: 1 is the lane's own
      // connection, which is changed with `muffin model`, not removed here.
      if (position === 1) {
        deps.out('la posizione 1 è la connessione della corsia: cambiala con `muffin model`');
        return 2;
      }
      index = position - 2;
    } else {
      const matches = current
        .map((l, i) => ({ l, i }))
        .filter(({ l }) => providerFor(l.provider)?.id === target);
      if (matches.length > 1) {
        deps.out(
          `${matches.length} ripieghi ${target} nella catena ${lane}: togline uno per posizione ` +
            `(${matches.map(({ i }) => i + 2).join(', ')}), vedi \`muffin fallback\``,
        );
        return 2;
      }
      index = matches[0]?.i ?? -1;
    }
    if (index < 0 || index >= current.length) {
      deps.out(`nessun ripiego ${target} nella catena ${lane}`);
      return 1;
    }
    const removed = current[index];
    if (removed === undefined) return 1;
    const remaining = current.filter((_, i) => i !== index);
    const fallbacks = { ...config.fallbacks, [lane]: remaining };
    if (remaining.length === 0) delete fallbacks[lane];
    const next: Config = { ...config, fallbacks };
    if (Object.keys(fallbacks).length === 0) delete next.fallbacks;
    saveConfig(next, home);
    deps.out(`tolto dalla catena ${lane}: ${linkLabel(removed)}`);
    return 0;
  }

  deps.out(FALLBACK_USAGE);
  return 2;
}
