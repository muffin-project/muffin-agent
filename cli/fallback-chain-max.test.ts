import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FALLBACK_CHAIN_MAX, loadConfig } from '../core/config/config.js';
import { cmdFallback } from './fallback.js';
import { runInit } from './init.js';

it('muffin fallback stops at the schema bound: FALLBACK_CHAIN_MAX is one number', () => {
  const home = mkdtempSync(join(tmpdir(), 'muffin-chain-max-'));
  runInit({ home, provider: 'openai-compat', apiKey: 'unused-synthetic-key' });
  const out: string[] = [];
  const run = (...argv: string[]) => cmdFallback(home, argv, { out: (l) => out.push(l) });
  for (let i = 0; i < FALLBACK_CHAIN_MAX; i++) expect(run('add', 'openrouter', `m/${i}`)).toBe(0);
  expect(run('add', 'openrouter', 'm/over')).toBe(1);
  expect(out.at(-1)).toContain(`${FALLBACK_CHAIN_MAX} ripieghi`);
  expect(loadConfig(home).fallbacks?.main).toHaveLength(FALLBACK_CHAIN_MAX);
});
