import { describe, expect, it } from 'vitest';
import {
  AuxiliaryHealth,
  fastModelFor,
  isFreeRoute,
  linkKey,
  resolveAuxiliary,
} from './auxiliary.js';
import { diagnoseAuxiliary } from './auxiliary-doctor.js';
import {
  type Config,
  ConfigSchema,
  DEFAULT_CONFIG,
  type InferenceProviderConfig,
} from './config.js';

const openrouter: InferenceProviderConfig = {
  kind: 'openai-compat',
  baseUrl: 'https://openrouter.ai/api/v1',
  apiKeyRef: 'secret://openrouter',
};
const xai: InferenceProviderConfig = {
  kind: 'openai-compat',
  baseUrl: 'https://api.x.ai/v1',
  apiKeyRef: 'secret://xai',
};

function config(over: Record<string, unknown> = {}): Config {
  return ConfigSchema.parse({
    ...DEFAULT_CONFIG,
    provider: xai,
    lightProvider: openrouter,
    models: { main: 'grok-4.7', light: 'openrouter/free' },
    ...over,
  });
}

const models = (c: ReturnType<typeof resolveAuxiliary>): string[] =>
  c.candidates.map((x) => x.link.model);

describe('auxiliary models: auto resolves from the chains the user already has', () => {
  it('with nothing configured, every task is auto and orders fast routes before free ones', () => {
    const r = resolveAuxiliary(config(), 'rerank');
    expect(r.setting).toBe('auto');
    // the light lane is a free route here: the main model goes first, the free one is the fallback
    expect(models(r)).toEqual(['grok-4.7', 'openrouter/free']);
    expect(r.warnings).toEqual([]);
  });

  it("keeps the user's own order inside each class and adds their fallbacks", () => {
    const c = config({
      models: { main: 'grok-4.7', light: 'grok-4.7-mini' },
      lightProvider: xai,
      fallbacks: {
        light: [{ provider: openrouter, model: 'openrouter/free' }],
        main: [{ provider: openrouter, model: 'vendor/model:free' }],
      },
    });
    expect(models(resolveAuxiliary(c, 'rerank'))).toEqual([
      'grok-4.7-mini',
      'grok-4.7',
      'openrouter/free',
      'vendor/model:free',
    ]);
  });

  it('never invents a provider: a user with only free routes gets only those, with a warning', () => {
    const c = config({
      provider: openrouter,
      models: { main: 'a/b:free', light: 'openrouter/free' },
    });
    const r = resolveAuxiliary(c, 'rerank');
    expect(models(r)).toEqual(['openrouter/free', 'a/b:free']);
    expect(r.warnings[0]).toContain('gratuite');
  });

  it('drops a route that appears twice', () => {
    const c = config({ lightProvider: xai, models: { main: 'grok-4.7', light: 'grok-4.7' } });
    expect(models(resolveAuxiliary(c, 'judge'))).toEqual(['grok-4.7']);
  });

  it('main, light and off are literal', () => {
    const c = config({ auxiliary: { rerank: 'light', judge: 'main', extraction: 'off' } });
    expect(models(resolveAuxiliary(c, 'rerank'))).toEqual(['openrouter/free']);
    expect(models(resolveAuxiliary(c, 'judge'))).toEqual(['grok-4.7']);
    const off = resolveAuxiliary(c, 'extraction');
    expect(off.setting).toBe('off');
    expect(off.candidates).toEqual([]);
  });

  it('an explicit model is strict: its own fallbacks only, on the light connection unless it names one', () => {
    const c = config({
      auxiliary: {
        rerank: {
          model: 'fast-1',
          fallbacks: [{ provider: xai, model: 'grok-4.7' }],
          budgetMs: 1500,
        },
        compaction: { model: 'big-1', provider: xai },
      },
    });
    const r = resolveAuxiliary(c, 'rerank');
    expect(models(r)).toEqual(['fast-1', 'grok-4.7']);
    expect(r.candidates[0]?.link.provider.baseUrl).toBe(openrouter.baseUrl);
    expect(r.budgetMs).toBe(1500);
    expect(resolveAuxiliary(c, 'compaction').candidates[0]?.link.provider.baseUrl).toBe(
      xai.baseUrl,
    );
  });

  it('knows what a free route looks like', () => {
    expect(isFreeRoute('openrouter/free')).toBe(true);
    expect(isFreeRoute('meta/llama:free')).toBe(true);
    expect(isFreeRoute('grok-4.7')).toBe(false);
    expect(linkKey({ provider: xai, model: 'm' })).not.toBe(
      linkKey({ provider: openrouter, model: 'm' }),
    );
  });
});

describe("auto tries the main provider's own small model first", () => {
  const anthropic = { kind: 'anthropic', apiKeyRef: 'secret://anthropic_api_key' };

  it('anthropic main: Haiku, then the light chain, then the main chain', () => {
    const c = config({
      provider: anthropic,
      lightProvider: openrouter,
      models: { main: 'claude-sonnet-5', light: 'openrouter/free' },
    });
    expect(models(resolveAuxiliary(c, 'rerank'))).toEqual([
      'claude-haiku-4-5-20251001',
      'claude-sonnet-5',
      'openrouter/free',
    ]);
    expect(resolveAuxiliary(c, 'rerank').candidates[0]?.origin).toBe('fast');
  });

  it('a router is keyed by the vendor of the main model, and free main has none', () => {
    const routed = config({
      provider: openrouter,
      lightProvider: openrouter,
      models: { main: 'anthropic/claude-sonnet-5', light: 'openrouter/free' },
    });
    expect(models(resolveAuxiliary(routed, 'rerank'))[0]).toBe('anthropic/claude-haiku-4.5');
    const free = config({
      provider: openrouter,
      lightProvider: openrouter,
      models: { main: 'openrouter/free', light: 'openrouter/free' },
    });
    expect(fastModelFor(free)).toBeNull();
  });

  it('a provider with no entry (xAI) offers none: nothing is guessed', () => {
    expect(fastModelFor(config())).toBeNull();
  });

  it('the user overrides the alias, or says none, per provider', () => {
    const base = {
      provider: anthropic,
      lightProvider: openrouter,
      models: { main: 'claude-sonnet-5', light: 'openrouter/free' },
    };
    const over = config({ ...base, auxiliary: { fastModels: { anthropic: 'claude-haiku-5' } } });
    expect(fastModelFor(over)).toMatchObject({
      source: 'config',
      link: { model: 'claude-haiku-5' },
    });
    expect(models(resolveAuxiliary(over, 'judge'))[0]).toBe('claude-haiku-5');
    const none = config({ ...base, auxiliary: { fastModels: { anthropic: null } } });
    expect(models(resolveAuxiliary(none, 'judge'))).toEqual(['claude-sonnet-5', 'openrouter/free']);
  });

  it('does not use a provider the user did not configure, and drops a free fast model to the end', () => {
    const free = config({
      provider: openrouter,
      lightProvider: openrouter,
      models: { main: 'qwen/qwen3.8-27b', light: 'openrouter/free' },
      auxiliary: { fastModels: { openrouter: 'vendor/tiny:free' } },
    });
    const m = models(resolveAuxiliary(free, 'rerank'));
    expect(m.at(0)).toBe('qwen/qwen3.8-27b');
    expect(m.slice(-2)).toEqual(['vendor/tiny:free', 'openrouter/free']);
  });

  it('compaction defaults to main with its chain; the other tasks to auto', () => {
    const c = config({ fallbacks: { main: [{ provider: openrouter, model: 'vendor/m' }] } });
    const compaction = resolveAuxiliary(c, 'compaction');
    expect(compaction.setting).toBe('main');
    expect(models(compaction)).toEqual(['grok-4.7', 'vendor/m']);
    expect(resolveAuxiliary(c, 'rerank').setting).toBe('auto');
    expect(resolveAuxiliary(c, 'judge').setting).toBe('auto');
    const pinned = config({ auxiliary: { compaction: 'auto' } });
    expect(resolveAuxiliary(pinned, 'compaction').setting).toBe('auto');
  });
});

describe('auxiliary config validation', () => {
  it('rejects a word that is not one of ours, naming the choices', () => {
    const r = ConfigSchema.safeParse({
      ...config(),
      auxiliary: { rerank: 'fast' },
    });
    expect(r.success).toBe(false);
    const message = r.success
      ? ''
      : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
    expect(message).toContain('auxiliary.rerank');
    expect(message).toContain('"auto", "main", "light", "off"');
  });

  it('rejects an unknown task and an unknown field of an explicit route', () => {
    expect(ConfigSchema.safeParse({ ...config(), auxiliary: { reranker: 'auto' } }).success).toBe(
      false,
    );
    expect(
      ConfigSchema.safeParse({ ...config(), auxiliary: { rerank: { model: 'x', modle: 'y' } } })
        .success,
    ).toBe(false);
  });

  it('keeps the precise field error of an object, and bounds the budget', () => {
    const r = ConfigSchema.safeParse({
      ...config(),
      auxiliary: { rerank: { model: 'x', budgetMs: 5 } },
    });
    expect(r.success).toBe(false);
    const paths = r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
    expect(paths.some((p) => p.endsWith('budgetMs'))).toBe(true);
  });

  it('is optional: a config without `auxiliary` parses as before', () => {
    expect(config().auxiliary).toBeUndefined();
  });
});

describe('latency guard memory', () => {
  it('pauses a route until the cooldown ends, then probes it again', () => {
    let now = 1_000;
    const health = new AuxiliaryHealth(60_000, () => now);
    const routes = [{ key: 'a' }, { key: 'b' }];
    expect(health.pick(routes)?.key).toBe('a');
    health.markSlow('a');
    expect(health.pick(routes)?.key).toBe('b');
    health.markSlow('b');
    expect(health.pick(routes)).toBeUndefined();
    now += 60_001;
    expect(health.pick(routes)?.key).toBe('a');
  });
});

describe('muffin doctor: auxiliary', () => {
  const home = '/nonexistent-muffin-home';
  it('explains an unusable explicit route as a failure and an unusable auto as a warning', () => {
    const explicit = diagnoseAuxiliary(config({ auxiliary: { rerank: { model: 'x' } } }), home);
    const rerank = explicit.find((c) => c.name === 'auxiliary rerank');
    expect(rerank?.level).toBe('fail');
    expect(rerank?.remedy).toContain('muffin auth login openrouter');
    const auto = diagnoseAuxiliary(config(), home).find((c) => c.name === 'auxiliary judge');
    expect(auto?.level).toBe('warn');
    expect(auto?.detail).toContain('il compito viene saltato');
  });

  it('distinguishes pending automatic summaries from missing credentials and explicit opt-out', () => {
    const checks = diagnoseAuxiliary(
      config({ auxiliary: { compaction: { model: 'summary' } } }),
      home,
    );
    expect(checks.find((c) => c.name === 'auxiliary compaction')).toMatchObject({
      level: 'fail',
      detail: expect.stringContaining('riassunto automatico non attivo'),
      remedy: expect.stringContaining('muffin auth login openrouter'),
    });
    expect(checks.filter((c) => c.detail.includes('riassunto automatico'))).toHaveLength(1);
    const off = diagnoseAuxiliary(config({ auxiliary: { compaction: 'off' } }), home);
    expect(off.find((c) => c.name === 'auxiliary compaction')).toMatchObject({
      level: 'ok',
      detail: 'disattivato per scelta (off)',
    });
  });

  it('says off is a choice, and lists every task', () => {
    const checks = diagnoseAuxiliary(config({ auxiliary: { rerank: 'off' } }), home);
    expect(checks.map((c) => c.name)).toEqual([
      'auxiliary rerank',
      'auxiliary compaction',
      'auxiliary extraction',
      'auxiliary judge',
    ]);
    expect(checks[0]).toMatchObject({ level: 'ok', detail: expect.stringContaining('off') });
  });
});
