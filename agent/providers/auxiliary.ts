/**
 * Builds what an auxiliary task runs on, from `resolveAuxiliary`
 * (core/config/auxiliary.ts): one wrapped provider per route — billed, sampled
 * and transport-retried like the light lane — and, for the rerank, the guarded
 * reranker over those routes.
 */

import {
  type AuxiliaryHealth,
  describeLink,
  resolveAuxiliary,
} from '../../core/config/auxiliary.js';
import type { Config, FallbackLink } from '../../core/config/config.js';
import {
  GuardedReranker,
  LlmReranker,
  type Reranker,
  type RerankRoute,
} from '../../core/memory/rerank.js';
import { CONSERVATIVE, type Profile } from '../profiles/profile.js';
import { DEFAULT_COOLDOWN_MS, failoverReason } from './chain.js';
import { connectionProvider } from './configured.js';
import { type LightAttemptReport, type LightSpend, lightLane } from './light-lane.js';
import type { Provider } from './types.js';

export interface AuxiliaryBuildDeps {
  home: string;
  health: AuxiliaryHealth;
  /** The profile for a model id (sampling and the request deadline). */
  profileFor: (model: string) => Profile | undefined;
  /** Bills a call as the route that served it. */
  record: (entry: LightSpend, link: FallbackLink) => void;
  onAttempt?: (attempt: LightAttemptReport) => void;
  /** A route that cannot be built (missing secret, signed out) is left out and said once. */
  onUnavailable?: (message: string) => void;
  fetch?: typeof globalThis.fetch;
}

/** Wraps a route like the light lane; `undefined` when its connection cannot be built right now. */
export function auxiliaryProvider(
  link: FallbackLink,
  deps: AuxiliaryBuildDeps,
): Provider | undefined {
  try {
    const inner = connectionProvider(link.provider, deps.home, deps.fetch);
    return lightLane(inner, {
      profile: deps.profileFor(link.model) ?? CONSERVATIVE,
      record: (entry) => deps.record(entry, link),
      ...(deps.onAttempt === undefined ? {} : { onAttempt: deps.onAttempt }),
    });
  } catch (error) {
    deps.onUnavailable?.(
      `modello ausiliario ${describeLink(link)} non disponibile: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/** The reranker for `auxiliary.rerank`; `undefined` when the user turned it off. */
export function buildAuxiliaryReranker(
  config: Config,
  deps: AuxiliaryBuildDeps,
): Reranker | undefined {
  const resolution = resolveAuxiliary(config, 'rerank');
  if (resolution.setting === 'off') return undefined;
  const routes: RerankRoute[] = [];
  for (const c of resolution.candidates) {
    const provider = auxiliaryProvider(c.link, deps);
    if (provider === undefined) continue;
    routes.push({
      key: c.key,
      reranker: new LlmReranker(provider, c.link.model, failoverReason),
    });
  }
  return new GuardedReranker(
    routes,
    deps.health,
    resolution.budgetMs,
    (reason) => DEFAULT_COOLDOWN_MS[reason],
  );
}
