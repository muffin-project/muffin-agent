import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInit } from '../../cli/init.js';
import { chainSnapshot, describeChain } from './chain-describe.js';
import { type Config, inferenceChain, loadConfig, writeSecret } from './config.js';
import {
  chainStatePath,
  chainTryOrder,
  linkId,
  readChainState,
  writeLaneChainState,
} from './provider-chain.js';
import { XaiOAuthConnection } from './xai-oauth.js';

/**
 * The one structured chain snapshot (#1342): `/model`, `/debug`, doctor and
 * `muffin fallback` all read it, so these tests pin the facts every surface
 * will repeat — next link by the runtime's own rule, every cooldown, last
 * served, last errors, connection state — and that none of it carries a
 * secret, an email, a path or a URL.
 */

const NOW = 1_800_000_000_000;

beforeEach(() => {
  vi.stubEnv('XDG_CONFIG_HOME', mkdtempSync(join(tmpdir(), 'muffin-chain-xdg-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'muffin-chain-'));
  runInit({ home: dir, provider: 'openai-compat', apiKey: 'synthetic-primary-key' });
  return dir;
}

/** Primary on OpenRouter, one xAI fallback, one auth:none local fallback. */
function config(dir: string): Config {
  const base = loadConfig(dir);
  return {
    ...base,
    provider: {
      kind: 'openai-compat',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKeyRef: 'secret://openrouter_api_key',
    },
    models: { main: 'primary/model', light: 'light/model' },
    fallbacks: {
      main: [
        {
          provider: {
            kind: 'openai-compat',
            baseUrl: 'https://api.x.ai/v1',
            apiKeyRef: 'secret://xai_api_key',
          },
          model: 'grok-test',
        },
        {
          provider: { kind: 'openai-compat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none' },
          model: 'local-test',
        },
      ],
    },
  };
}

function chatgptConfig(dir: string): Config {
  return {
    ...loadConfig(dir),
    provider: {
      kind: 'openai-chatgpt',
      baseUrl: 'https://api.openai.com/v1',
      apiKeyRef: 'secret://chatgpt',
    },
    models: { main: 'gpt-test', light: 'gpt-test' },
    fallbacks: undefined,
  };
}

function writeChatgptSession(
  dir: string,
  extra: {
    planLimit?: { at: number };
    lastRefresh?: { at: number; outcome: string };
    expiresAt?: number;
    refreshToken?: string | null;
  } = {},
): void {
  const { expiresAt, refreshToken, ...profileExtra } = extra;
  mkdirSync(join(dir, 'secrets'), { recursive: true });
  writeFileSync(
    join(dir, 'secrets', 'chatgpt'),
    `${JSON.stringify({
      version: 1,
      hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001',
      activeProfileId: 'p1',
      profiles: [
        {
          id: 'p1',
          clientId: 'client',
          subject: 'subject-1',
          email: 'canary-owner@example.com',
          tokens: {
            accessToken: 'canary-access-token',
            refreshToken: refreshToken === undefined ? 'canary-refresh-token' : refreshToken,
            idToken: 'canary-id-token',
            tokenType: 'Bearer',
            scopes: ['chatgpt.tokens.use.direct', 'offline_access', 'resource.invoke'],
            receivedAt: 1,
            idTokenReceivedAt: 1,
            expiresAt: expiresAt ?? NOW + 3_600_000,
            pendingIdentity: false,
          },
          ...profileExtra,
        },
      ],
    })}\n`,
    { mode: 0o600 },
  );
}

describe('chainTryOrder — the shared next-link rule', () => {
  const links = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const cooldown = (until: number) => ({
    until,
    reason: 'quota' as const,
    at: until - 1_000,
    declared: false,
  });

  it('ready links keep priority order; a cooldown expiring exactly now is ready', () => {
    expect(chainTryOrder(links, { a: cooldown(NOW + 1) }, NOW).map((l) => l.id)).toEqual([
      'b',
      'c',
    ]);
    expect(chainTryOrder(links, { a: cooldown(NOW) }, NOW).map((l) => l.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('everything cooling down: all links in priority order anyway', () => {
    const all = { a: cooldown(NOW + 1), b: cooldown(NOW + 2), c: cooldown(NOW + 3) };
    expect(chainTryOrder(links, all, NOW).map((l) => l.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('chainSnapshot', () => {
  it('no recorded state: next is the primary, nothing served, no errors invented', () => {
    const dir = home();
    writeSecret('openrouter_api_key', 'synthetic', dir, 'home');
    const snap = chainSnapshot(config(dir), 'main', dir, NOW);
    expect(snap.next.index).toBe(0);
    expect(snap.next.model).toBe('primary/model');
    expect(snap.next.providerLabel).toBe('OpenRouter');
    expect(snap.lastServed).toBeUndefined();
    expect(snap.degraded).toBe(false);
    expect(snap.allPaused).toBe(false);
    expect(snap.lastError).toBeUndefined();
    expect(snap.lastFallbackError).toBeUndefined();
    expect(snap.links.map((l) => l.connection)).toEqual(['present', 'missing', 'auth-none']);
    expect(snap.links[1]?.remedy).toContain('muffin auth login xai');
    expect(snap.links[2]?.label).toBe('endpoint personalizzato · local-test');
  });

  it('paused primary: next is the fallback, every cooldown and both last errors surface', () => {
    const dir = home();
    const cfg = config(dir);
    const [primary, fallback] = inferenceChain(cfg, 'main');
    const primaryId = linkId(primary as NonNullable<typeof primary>);
    const fallbackId = linkId(fallback as NonNullable<typeof fallback>);
    writeLaneChainState(dir, 'main', {
      active: fallbackId,
      since: NOW - 60_000,
      cooldowns: {
        [primaryId]: { until: NOW + 3_600_000, reason: 'quota', at: NOW - 60_000, declared: true },
        [fallbackId]: { until: NOW - 1_000, reason: 'outage', at: NOW - 120_000, declared: false },
      },
      lastFallbackError: { link: fallbackId, at: NOW - 30_000, status: 404, kind: 'ProviderError' },
      lastError: {
        link: primaryId,
        at: NOW - 60_000,
        reason: 'quota',
        kind: 'ProviderError',
        status: 402,
      },
    });
    const snap = chainSnapshot(cfg, 'main', dir, NOW);
    expect(snap.next.index).toBe(1);
    expect(snap.next.model).toBe('grok-test');
    expect(snap.lastServed?.index).toBe(1);
    expect(snap.degraded).toBe(true);
    expect(snap.allPaused).toBe(false);
    expect(snap.links[0]?.cooldown).toEqual({
      reason: 'quota',
      reasonText: 'quota/piano esaurito',
      until: NOW + 3_600_000,
      at: NOW - 60_000,
      declared: true,
      active: true,
    });
    // Expired cooldowns are history, still reported, marked inactive.
    expect(snap.links[1]?.cooldown?.active).toBe(false);
    expect(snap.lastError).toMatchObject({
      linkIndex: 0,
      model: 'primary/model',
      providerLabel: 'OpenRouter',
      kind: 'ProviderError',
      status: 402,
      reason: 'quota',
      reasonText: 'quota/piano esaurito',
      at: NOW - 60_000,
    });
    expect(snap.lastFallbackError).toMatchObject({ linkIndex: 1, status: 404 });
  });

  it('all paused: next falls back to the primary, as the runtime retries in order', () => {
    const dir = home();
    const cfg = config(dir);
    const ids = inferenceChain(cfg, 'main').map((link) => linkId(link));
    writeLaneChainState(dir, 'main', {
      active: ids[0] as string,
      since: NOW - 60_000,
      cooldowns: Object.fromEntries(
        ids.map((id, i) => [
          id,
          {
            until: NOW + (i + 1) * 60_000,
            reason: 'rate_limit' as const,
            at: NOW,
            declared: false,
          },
        ]),
      ),
    });
    const snap = chainSnapshot(cfg, 'main', dir, NOW);
    expect(snap.allPaused).toBe(true);
    expect(snap.next.index).toBe(0);
  });

  it('an error recorded for a link that left the config keeps no raw link id', () => {
    const dir = home();
    writeLaneChainState(dir, 'main', {
      active: 'gone',
      since: NOW,
      cooldowns: {},
      lastError: {
        link: 'openai-compat|https://canary-host.example/v1|secret://canary_ref|old/model',
        at: NOW,
        kind: 'ProviderError',
        status: 500,
      },
    });
    const snap = chainSnapshot(config(dir), 'main', dir, NOW);
    expect(snap.lastError?.linkIndex).toBeUndefined();
    expect(JSON.stringify(snap)).not.toContain('canary-host');
    expect(JSON.stringify(snap)).not.toContain('canary_ref');
  });

  it('ChatGPT connection states: missing, present, plan-limited, needs-login', () => {
    const dir = home();
    const cfg = chatgptConfig(dir);
    expect(chainSnapshot(cfg, 'main', dir, NOW).next.connection).toBe('missing');
    writeChatgptSession(dir);
    expect(chainSnapshot(cfg, 'main', dir, NOW).next.connection).toBe('present');
    writeChatgptSession(dir, { planLimit: { at: NOW - 1_000 } });
    const limited = chainSnapshot(cfg, 'main', dir, NOW);
    expect(limited.next.connection).toBe('plan-limited');
    // The snapshot is what /debug prints: no email, no token, no path, no URL.
    const text = JSON.stringify(limited);
    expect(text).not.toContain('canary-owner@example.com');
    expect(text).not.toContain('canary-access-token');
    expect(text).not.toContain('canary-refresh-token');
    expect(text).not.toContain(dir);
    expect(text).not.toContain('https://');
    writeChatgptSession(dir, { lastRefresh: { at: NOW, outcome: 'reauth' } });
    const relogin = chainSnapshot(cfg, 'main', dir, NOW);
    expect(relogin.next.connection).toBe('needs-login');
    expect(relogin.next.remedy).toBe('muffin chatgpt login');
  });

  it('xAI login refused on refresh is needs-login, not merely missing', async () => {
    const dir = home();
    await new XaiOAuthConnection(dir).save(
      { accessToken: 'xai-access-canary', refreshToken: 'xai-refresh-canary', expiresIn: 3600 },
      'oauth-device',
    );
    const cfg = config(dir);
    const withOauth: Config = {
      ...cfg,
      fallbacks: {
        main: [
          {
            provider: {
              kind: 'openai-compat',
              baseUrl: 'https://api.x.ai/v1',
              apiKeyRef: 'secret://xai_oauth',
            },
            model: 'grok-test',
          },
        ],
      },
    };
    expect(chainSnapshot(withOauth, 'main', dir, NOW).links[1]?.connection).toBe('present');
    const file = join(dir, 'secrets', 'xai_oauth');
    const store = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...store, lastRefresh: { at: 1, outcome: 'reauth' } }), {
      mode: 0o600,
    });
    const snap = chainSnapshot(withOauth, 'main', dir, NOW);
    expect(snap.links[1]?.connection).toBe('needs-login');
    expect(snap.links[1]?.remedy).toBe('muffin auth login xai');
    expect(JSON.stringify(snap)).not.toContain('canary');
  });

  it('ChatGPT expired access: renewable stays present, unrenewable is needs-login everywhere', () => {
    const dir = home();
    const cfg = chatgptConfig(dir);
    // Access expired but a refresh token exists: the next request renews
    // it, so no surface may call this a login to redo.
    // `session()` reads the wall clock, not NOW: an epoch long gone is
    // expired under either clock.
    writeChatgptSession(dir, { expiresAt: 1 });
    const renewable = chainSnapshot(cfg, 'main', dir, NOW);
    expect(renewable.next.connection).toBe('present');
    expect(renewable.degraded).toBe(false);
    expect(describeChain(cfg, 'main', dir, NOW).missing).toHaveLength(0);

    // Same expired access, no refresh token: neither usable nor renewable.
    writeChatgptSession(dir, { expiresAt: 1, refreshToken: null });
    const dead = chainSnapshot(cfg, 'main', dir, NOW);
    expect(dead.next.connection).toBe('needs-login');
    expect(dead.next.remedy).toBe('muffin chatgpt login');
    expect(dead.degraded).toBe(true);
    const described = describeChain(cfg, 'main', dir, NOW);
    expect(described.degraded).toBe(true);
    expect(described.missing).toHaveLength(1);
    expect(described.lines[0]).toContain('login da rifare → muffin chatgpt login');
    expect(described.remedy).toContain('muffin chatgpt login');
  });

  it('plan-limited and missing primaries are degraded, in missing, with a plan remedy', () => {
    const dir = home();
    const cfg = chatgptConfig(dir);
    const missing = describeChain(cfg, 'main', dir, NOW);
    expect(missing.degraded).toBe(true);
    expect(missing.missing).toHaveLength(1);
    expect(missing.lines[0]).toContain('credenziale mancante → muffin chatgpt login');

    writeChatgptSession(dir, { planLimit: { at: NOW - 1_000 } });
    const snap = chainSnapshot(cfg, 'main', dir, NOW);
    expect(snap.next.connection).toBe('plan-limited');
    expect(snap.degraded).toBe(true);
    // A plan limit is not fixed by logging in again.
    expect(snap.next.remedy).toContain('quota/crediti del piano');
    expect(snap.next.remedy).not.toContain('login');
    const described = describeChain(cfg, 'main', dir, NOW);
    expect(described.degraded).toBe(true);
    expect(described.missing).toHaveLength(1);
    expect(described.lines[0]).toContain('limite del piano raggiunto');
    expect(described.remedy).toContain('quota/crediti del piano');
    expect(described.remedy).not.toContain('chatgpt login');
  });

  it('malformed persisted state never crashes and never diverges: entries are dropped', () => {
    const dir = home();
    writeSecret('openrouter_api_key', 'synthetic', dir, 'home');
    const cfg = config(dir);
    const ids = inferenceChain(cfg, 'main').map((link) => linkId(link));
    writeFileSync(
      chainStatePath(dir),
      JSON.stringify({
        version: 1,
        lanes: {
          main: {
            active: 42,
            since: 'ieri',
            cooldowns: {
              [ids[0] as string]: null,
              [ids[1] as string]: {
                until: String(NOW + 3_600_000),
                reason: 'quota',
                at: NOW,
                declared: 'sì',
              },
              [ids[2] as string]: { until: NOW + 3_600_000, reason: 'canary-reason', at: null },
            },
            lastError: null,
            lastFallbackError: {
              link: ids[1],
              at: 'canary-time',
              kind: 'canary-owner@example.com https://canary.example/secret',
              status: '404',
            },
          },
          light: null,
        },
      }),
    );
    const snap = chainSnapshot(cfg, 'main', dir, NOW);
    // No malformed cooldown pauses anyone; the primary serves next.
    expect(snap.next.index).toBe(0);
    expect(snap.degraded).toBe(false);
    expect(snap.allPaused).toBe(false);
    expect(snap.links.every((link) => link.cooldown === undefined)).toBe(true);
    expect(snap.lastError).toBeUndefined();
    expect(snap.lastFallbackError).toBeUndefined();
    expect(snap.lastServed).toBeUndefined();
    expect(JSON.stringify(snap)).not.toContain('canary');
    expect(() => describeChain(cfg, 'main', dir, NOW)).not.toThrow();
    // The sanitized read is the same for every consumer.
    expect(readChainState(dir).lanes.main?.cooldowns).toEqual({});
    expect(readChainState(dir).lanes.light).toBeUndefined();
  });

  it('a free-text error kind is never echoed: class names only, else plain Error', () => {
    const dir = home();
    const cfg = config(dir);
    const [primary] = inferenceChain(cfg, 'main');
    const primaryId = linkId(primary as NonNullable<typeof primary>);
    writeLaneChainState(dir, 'main', {
      active: primaryId,
      since: NOW,
      cooldowns: {},
      lastError: {
        link: primaryId,
        at: NOW,
        kind: 'canary-owner@example.com https://canary.example/token=segreto',
        status: 500,
      },
      lastFallbackError: { link: primaryId, at: NOW, kind: 'ProviderError', status: 404 },
    });
    const snap = chainSnapshot(cfg, 'main', dir, NOW);
    expect(snap.lastError?.kind).toBe('Error');
    expect(snap.lastFallbackError?.kind).toBe('ProviderError');
    expect(JSON.stringify(snap)).not.toContain('canary');
  });

  it('identical links: next and last-served are one index each, not every twin', () => {
    const dir = home();
    writeSecret('openrouter_api_key', 'synthetic', dir, 'home');
    const base = config(dir);
    const twin = {
      provider: {
        kind: 'openai-compat' as const,
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKeyRef: 'secret://openrouter_api_key',
      },
      model: 'primary/model',
    };
    const cfg: Config = { ...base, fallbacks: { main: [twin, twin] } };
    const ids = inferenceChain(cfg, 'main').map((link) => linkId(link));
    expect(new Set(ids).size).toBe(1);
    writeLaneChainState(dir, 'main', { active: ids[0] as string, since: NOW, cooldowns: {} });
    const snap = chainSnapshot(cfg, 'main', dir, NOW);
    expect(snap.links.filter((link) => link.next).map((link) => link.index)).toEqual([0]);
    expect(snap.links.filter((link) => link.lastServed).map((link) => link.index)).toEqual([0]);
    expect(snap.next.index).toBe(0);
    expect(snap.lastServed?.index).toBe(0);

    // Primary paused, two identical fallbacks ready: the first twin serves.
    const paused: Config = {
      ...base,
      fallbacks: {
        main: [
          {
            provider: {
              kind: 'openai-compat',
              baseUrl: 'https://api.x.ai/v1',
              apiKeyRef: 'secret://xai_api_key',
            },
            model: 'grok-test',
          },
          {
            provider: {
              kind: 'openai-compat',
              baseUrl: 'https://api.x.ai/v1',
              apiKeyRef: 'secret://xai_api_key',
            },
            model: 'grok-test',
          },
        ],
      },
    };
    const pausedIds = inferenceChain(paused, 'main').map((link) => linkId(link));
    writeLaneChainState(dir, 'main', {
      active: pausedIds[1] as string,
      since: NOW,
      cooldowns: {
        [pausedIds[0] as string]: {
          until: NOW + 3_600_000,
          reason: 'quota',
          at: NOW,
          declared: false,
        },
      },
    });
    const snap2 = chainSnapshot(paused, 'main', dir, NOW);
    expect(snap2.links.filter((link) => link.next).map((link) => link.index)).toEqual([1]);
    expect(snap2.links.filter((link) => link.lastServed).map((link) => link.index)).toEqual([1]);
  });

  it('a malformed credential reference is never echoed in remedy or label (canary)', () => {
    const dir = home();
    const base = config(dir);
    for (const ref of [
      'canary-owner@example.com',
      'https://canary.example/secret?token=canary',
      'secret://canary-owner@example.com',
    ]) {
      const cfg: Config = {
        ...base,
        provider: {
          kind: 'openai-compat',
          baseUrl: 'https://openrouter.ai/api/v1',
          apiKeyRef: ref,
        },
        fallbacks: undefined,
      };
      const snap = chainSnapshot(cfg, 'main', dir, NOW);
      expect(snap.next.connection).toBe('missing');
      expect(snap.next.remedy).not.toContain('canary');
      expect(JSON.stringify(snap)).not.toContain('canary');
      const described = describeChain(cfg, 'main', dir, NOW);
      expect(described.lines.join('\n')).not.toContain('canary');
      expect(described.remedy ?? '').not.toContain('canary');
    }
    // A well-formed secret name still gets its exact remedy.
    const named: Config = {
      ...base,
      provider: {
        kind: 'openai-compat',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKeyRef: 'secret://anthropic_api_key_work',
      },
      fallbacks: undefined,
    };
    expect(chainSnapshot(named, 'main', dir, NOW).next.remedy).toBe(
      'muffin secret set anthropic_api_key_work',
    );
  });

  it('describeChain renders from the snapshot without changing its lines', () => {
    const dir = home();
    writeSecret('openrouter_api_key', 'synthetic', dir, 'home');
    const cfg = config(dir);
    const [primary] = inferenceChain(cfg, 'main');
    const primaryId = linkId(primary as NonNullable<typeof primary>);
    writeLaneChainState(dir, 'main', {
      active: primaryId,
      since: NOW - 60_000,
      cooldowns: {
        [primaryId]: { until: NOW + 3_600_000, reason: 'quota', at: NOW - 60_000, declared: true },
      },
    });
    const described = describeChain(cfg, 'main', dir, NOW);
    expect(described.degraded).toBe(true);
    expect(described.lines[0]).toContain('ha risposto per ultimo');
    expect(described.lines[0]).toMatch(/in pausa: .*riprovo dalle/);
    expect(described.lines[1]).toContain('credenziale mancante');
    expect(described.missing).toHaveLength(1);
  });
});
