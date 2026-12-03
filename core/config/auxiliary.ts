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
 * `ANTHROPIC_DEFAULT_HAIKU_MODEL`. See ADR-0119 (docs/decisions/0119-modelli-ausiliari-per-compito.md).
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
import { PROVIDERS, providerFor } from './providers.js';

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

export type AuxiliaryOrigin = 'task' | 'fast' | 'light' | 'main';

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

/**
 * What a task does when the user wrote nothing. Compaction summarizes the whole
 * thread, so its quality is the conversation's quality: it follows the main
 * model and its chain (ADR-0116, decision 13), as Codex's compaction follows
 * the session model. The side jobs that only rank or extract are `auto`.
 */
export const AUXILIARY_DEFAULTS: Readonly<Record<AuxiliaryTask, 'auto' | 'main'>> = {
  rerank: 'auto',
  compaction: 'main',
  extraction: 'auto',
  judge: 'auto',
};

export function auxiliarySetting(config: Config, task: AuxiliaryTask): AuxiliaryTaskConfig {
  return config.auxiliary?.[task] ?? AUXILIARY_DEFAULTS[task];
}

/**
 * The small/fast model of each catalog provider (`core/config/providers.ts`),
 * which `auto` tries first on the user's *main* connection, when there is one.
 *
 * Same idea as Claude Code's `haiku` alias (resolved per provider, redefinable
 * with `ANTHROPIC_DEFAULT_HAIKU_MODEL`) and OpenClaw's `utilityModel` default
 * ("the primary provider's declared small-model default when one exists"). A
 * provider with no entry has none to offer and `auto` goes on to the light
 * chain: xAI's models page lists a single flagship (grok-4.7), so nothing is
 * guessed. Model slugs come and go (OpenAI retired gpt-5.4-mini from Codex on
 * 2026-08-31 for gpt-6-luna, plan permitting), which is why this is a table the
 * user overrides with `auxiliary.fastModels`, and why a route whose model is
 * refused is paused by the guard instead of retried on every search.
 *
 * A router (OpenRouter) hosts other vendors' models: the entry is keyed by the
 * vendor prefix of the user's main model, so a user on `anthropic/…` gets
 * Haiku and one on `openrouter/free` gets nothing.
 */
export const FAST_MODEL_ALIASES: Readonly<
  Record<string, string | Readonly<Record<string, string>>>
> = {
  anthropic: 'claude-haiku-4-5-20251001',
  chatgpt: 'gpt-6-luna',
  openrouter: {
    anthropic: 'anthropic/claude-haiku-4.5',
    openai: 'openai/gpt-5-nano',
    qwen: 'qwen/qwen3.7-flash',
    google: 'google/gemma-4-26b-a4b-it',
  },
};

/** The fast model on the user's main connection, from their override or the table; `null` when none. */
export function fastModelFor(
  config: Config,
): { link: FallbackLink; source: 'config' | 'table' } | null {
  const provider = inferenceProvider(config, 'main');
  const entry = providerFor(provider);
  if (entry === null) return null;
  const override = config.auxiliary?.fastModels?.[entry.id];
  if (override === null) return null;
  if (override !== undefined) return { link: { provider, model: override }, source: 'config' };
  const shipped = FAST_MODEL_ALIASES[entry.id];
  if (shipped === undefined) return null;
  if (typeof shipped === 'string') return { link: { provider, model: shipped }, source: 'table' };
  const vendor = config.models.main.split('/')[0] ?? '';
  const model = shipped[vendor];
  return model === undefined ? null : { link: { provider, model }, source: 'table' };
}

/** `fastModels` keys that name no catalog provider: said by `muffin doctor`, never fatal. */
export function unknownFastModelKeys(config: Config): string[] {
  return Object.keys(config.auxiliary?.fastModels ?? {}).filter(
    (id) => !Object.hasOwn(PROVIDERS, id),
  );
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
    // The main provider's own small model first (when it has one), then the
    // user's light chain, then the main chain; free routes after all of them.
    const fastModel = fastModelFor(config);
    const fastFirst = fastModel === null ? [] : [candidate(fastModel.link, 'fast')];
    const ordered = dedupe([...fastFirst, ...light, ...main]);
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
    const until = this.now() + forMs;
    // Concurrent calls can fail for different reasons. Keep the latest deadline.
    this.slowUntil.set(key, Math.max(this.slowUntil.get(key) ?? until, until));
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
