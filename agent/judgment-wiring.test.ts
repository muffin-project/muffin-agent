import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runInit } from '../cli/init.js';
import { ConfigSchema, loadConfig, saveConfig } from '../core/config/config.js';
import { recentSignificantEvents } from '../core/memory/recent-events.js';
import { griefMemory, HOST, MORNING } from '../evals/salience/fixtures.js';
import { buildRuntime } from './runtime.js';

/**
 * The local System One is wired on the production boot path: a `judgment`
 * block with `provider: 'openai-compat'` and `auth: 'none'` yields a live
 * shadow judge with no secret on disk; a block that names a key that is not
 * there yields no judge and a boot line, never a crash. Reverting the call to
 * `buildJudgmentPort` in `agent/runtime.ts` makes the first test red.
 */
function homeWith(judgment: unknown): string {
  const home = mkdtempSync(join(tmpdir(), 'muffin-judgment-wiring-'));
  runInit({ home, provider: 'openai-compat', apiKey: 'unused-synthetic-key' });
  saveConfig(ConfigSchema.parse({ ...loadConfig(home), judgment }), home);
  return home;
}
const local = {
  provider: 'openai-compat',
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'qwen3-1.7b',
};

describe('config.judgment openai-compat', () => {
  it.each([
    ['userinfo', 'https://fixture:synthetic-url-marker@example.test/v1'],
    ['unsupported scheme', 'file:///tmp/synthetic-judge-endpoint'],
  ])('rejects %s in local judge config', (_label, baseUrl) => {
    const result = ConfigSchema.shape.judgment.safeParse({ ...local, baseUrl, auth: 'none' });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain('synthetic-url-marker');
  });

  it('builds a shadow judge with auth none and no secret', () => {
    const home = homeWith({ ...local, auth: 'none' });
    const runtime = buildRuntime(home, mkdtempSync(join(tmpdir(), 'muffin-jw-ws-')));
    expect(runtime.deps.judgment).toBeDefined();
    expect(runtime.deps.eventSignals).toBeUndefined();
    expect(runtime.bootLines.join('\n')).not.toContain('system one');
    runtime.close();
  });

  it('uses the configured local port for opt-in routine signals', async () => {
    const home = homeWith({ ...local, auth: 'none', eventSignals: true });
    const workspace = mkdtempSync(join(tmpdir(), 'muffin-jw-ws-'));
    const runtime = buildRuntime(home, workspace);
    const fetch = vi.fn(async () =>
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                q1: { option_percent: { routine: 0, variation: 0, singular: 100 } },
                q2: { option_percent: { level_0: 0, level_1: 0, level_2: 50, level_3: 50 } },
                q3: { yes_percent: 90 },
                q4: { yes_percent: 40 },
              }),
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetch);
    try {
      const { griefFactId } = griefMemory(runtime.memory.store);
      const events = recentSignificantEvents(runtime.memory.store, HOST);
      const annotated = await runtime.deps.eventSignals?.annotate(HOST, events, MORNING);
      const grief = annotated?.find((event) => event.factId === griefFactId);
      expect(grief?.signals).toMatchObject({
        pattern: { label: 'singular', probability: 1 },
        weight: { score: 2.5 },
        delicate: 0.9,
        openLoop: 0.4,
      });
      expect(fetch).toHaveBeenCalledWith(
        `${local.baseUrl}/chat/completions`,
        expect.objectContaining({ headers: { 'content-type': 'application/json' } }),
      );
    } finally {
      vi.unstubAllGlobals();
      runtime.close();
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('a missing key is a boot line and no judge', () => {
    const home = homeWith({ ...local, apiKeyRef: 'secret://absent_judge_key' });
    const runtime = buildRuntime(home, mkdtempSync(join(tmpdir(), 'muffin-jw-ws-')));
    expect(runtime.deps.judgment).toBeUndefined();
    expect(runtime.bootLines.join('\n')).toContain('system one');
    runtime.close();
  });

  it('refuses both or neither of auth none and apiKeyRef, and keeps the typesafe shape valid', () => {
    const parse = (judgment: unknown) =>
      ConfigSchema.safeParse({
        ...JSON.parse(JSON.stringify(loadConfig(homeWith({ ...local, auth: 'none' })))),
        judgment,
      }).success;
    expect(parse(local)).toBe(false);
    expect(parse({ ...local, auth: 'none', apiKeyRef: 'secret://k' })).toBe(false);
    expect(
      parse({ provider: 'typesafe', apiKeyRef: 'secret://typesafe_api_key', eventSignals: true }),
    ).toBe(true);
  });
});
