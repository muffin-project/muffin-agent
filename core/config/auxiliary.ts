/**
 * Which model runs a side job (rerank, compaction, extraction, judge).
 *
 * Muffin is used by people with very different setups: a ChatGPT plan, an
 * xAI key, an OpenRouter key with credit, only free routes. So nothing here
 * names a model. The default (`auto`) is derived from what the user already
 * configured — their light lane, their main lane, and each lane's fallbacks —
 * and every task can be pinned in `config.json` §auxiliary. Peers do the same:
 * Hermes `auxiliary.<task>.provider: auto` (main model, then the configured
 * fallbacks, never an unconfigured provider), OpenClaw `utilityModel`, Codex
 * `review_model` (unset = the session model), Claude Code
 * `ANTHROPIC_DEFAULT_HAIKU_MODEL`. See docs/decisions/ (ADR on auxiliary models).
 */
import {
  AUXILIARY_TASKS,
  type AuxiliaryTask,
  type AuxiliaryTaskConfig,
  type Config,
  type FallbackLink,
  inferenceChain,
  inferenceProvider,
} from './config.js';

export { AUXILIARY_TASKS, type AuxiliaryTask };

/**
 * A route that costs nothing and is shared: rate limited and queued, so its
 * latency is the provider's to decide (measured 22–27 s median for a rerank on
 * `openrouter/free`, 2026-12-01). It is a valid last resort, a poor first pick
 * for a job a person is waiting on. Matches OpenRouter's `:free` variants and
 * its `openrouter/free` router; the user's own explicit choice is never
 * second-guessed by it.
 */
export function isFreeRoute(model: string): boolean {
  return model.endsWith(':free') || model === 'openrouter/free' || model.endsWith('/free');
}

/** Identity of a link for health and dedupe: the endpoint and the model. */
export function linkKey(link: FallbackLink): string {
  const p = link.provider;
  return `${p.kind}|${p.baseUrl ?? ''}|${link.model}`;
}

export type AuxiliaryOrigin = 'task' | 'light' | 'main';

export interface AuxiliaryCandidate {
  readonly link: FallbackLink;
  readonly key: string;
  readonly origin: AuxiliaryOrigin;
  readonly free: boolean;
}

export interface AuxiliaryResolution {
  readonly task: AuxiliaryTask;
  /** What the user wrote, or `auto` when nothing is written. */
  readonly setting: 'auto' | 'main' | 'light' | 'off' | 'explicit';
  /** Try in order; empty only when `setting` is `off`. */
  readonly candidates: readonly AuxiliaryCandidate[];
  /** The task's own latency ceiling, when the user set one. */
  readonly budgetMs?: number;
  /** Things worth saying in `muffin doctor`; never blocking. */
  readonly warnings: readonly string[];
}

function candidate(link: FallbackLink, origin: AuxiliaryOrigin): AuxiliaryCandidate {
  return { link, key: linkKey(link), origin, free: isFreeRoute(link.model) };
}

function dedupe(list: readonly AuxiliaryCandidate[]): AuxiliaryCandidate[] {
  const seen = new Set<string>();
  const out: AuxiliaryCandidate[] = [];
  for (const c of list) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    out.push(c);
  }
  return out;
}

export function auxiliarySetting(config: Config, task: AuxiliaryTask): AuxiliaryTaskConfig {
  return config.auxiliary?.[task] ?? 'auto';
}

/**
 * Pure: no network, no secrets read. `auto` is, in order, the user's light
 * chain then their main chain, with free routes moved after the paid or
 * plan-funded ones inside that order — "fast first, free as the fallback".
 * It never invents a provider the user did not configure.
 */
export function resolveAuxiliary(config: Config, task: AuxiliaryTask): AuxiliaryResolution {
  const setting = auxiliarySetting(config, task);
  const warnings: string[] = [];
  const light = inferenceChain(config, 'light').map((l) => candidate(l, 'light'));
  const main = inferenceChain(config, 'main').map((l) => candidate(l, 'main'));

  if (setting === 'off') return { task, setting: 'off', candidates: [], warnings };
  if (setting === 'light') {
    return { task, setting: 'light', candidates: dedupe(light), warnings };
  }
  if (setting === 'main') return { task, setting: 'main', candidates: dedupe(main), warnings };
  if (setting === 'auto') {
    const ordered = dedupe([...light, ...main]);
    const fast = ordered.filter((c) => !c.free);
    const free = ordered.filter((c) => c.free);
    if (fast.length === 0 && free.length > 0) {
      warnings.push(
        `${task}: tutte le rotte configurate sono gratuite (${free.map((c) => c.link.model).join(', ')}): ` +
          'sono code condivise e lente, il lavoro può essere saltato quando supera il budget',
      );
    }
    return { task, setting: 'auto', candidates: [...fast, ...free], warnings };
  }
  const own: FallbackLink = {
    provider: setting.provider ?? inferenceProvider(config, 'light'),
    model: setting.model,
  };
  return {
    task,
    setting: 'explicit',
    candidates: dedupe([
      candidate(own, 'task'),
      ...(setting.fallbacks ?? []).map((l) => candidate(l, 'task')),
    ]),
    ...(setting.budgetMs === undefined ? {} : { budgetMs: setting.budgetMs }),
    warnings,
  };
}

export function describeLink(link: FallbackLink): string {
  const host =
    link.provider.baseUrl === undefined ? link.provider.kind : hostOf(link.provider.baseUrl);
  return `${link.model} @ ${host}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Latency guard: which candidates have recently blown their budget.
 *
 * Reuses the mechanism of #1061 (recall budget + cooldown after an abort) but
 * keeps the memory per route, not per reranker instance, so a task that falls
 * to the next candidate stays there until the pause ends — LiteLLM's router
 * cooldown, applied to a side job. In process memory by design: a restart
 * forgets it and the first call after it simply measures again.
 */
export class AuxiliaryHealth {
  private readonly slowUntil = new Map<string, number>();

  constructor(
    private readonly cooldownMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Pause a route; `forMs` overrides the default pause (a quota reset is not a slow answer). */
  markSlow(key: string, forMs: number = this.cooldownMs): void {
    this.slowUntil.set(key, this.now() + forMs);
  }

  isHealthy(key: string): boolean {
    const until = this.slowUntil.get(key);
    if (until === undefined) return true;
    if (until > this.now()) return false;
    this.slowUntil.delete(key);
    return true;
  }

  /** First candidate not in its pause, or undefined when every one is paused. */
  pick<T extends { key: string }>(candidates: readonly T[]): T | undefined {
    return candidates.find((c) => this.isHealthy(c.key));
  }
}
