import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import { ConfigSchema, loadConfig, saveConfig } from '../core/config/config.js';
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
  it('builds a shadow judge with auth none and no secret', () => {
    const home = homeWith({ ...local, auth: 'none' });
    const runtime = buildRuntime(home, mkdtempSync(join(tmpdir(), 'muffin-jw-ws-')));
    expect(runtime.deps.judgment).toBeDefined();
    expect(runtime.bootLines.join('\n')).not.toContain('system one');
    runtime.close();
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
    expect(parse({ provider: 'typesafe', apiKeyRef: 'secret://typesafe_api_key' })).toBe(true);
  });
});
