import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script run by `npm run prepare`
import { decide } from './install-git-hooks.mjs';

const base = { env: {}, root: '/r', topLevel: '/r', hasHook: true, hooksPath: null };

describe('install-git-hooks decide', () => {
  it('installs in a plain contributor clone', () => {
    expect(decide(base).install).toBe(true);
  });

  it.each([
    ['CI', { ...base, env: { CI: 'true' } }],
    ['an explicit opt-out', { ...base, env: { MUFFIN_SKIP_GIT_HOOKS: '1' } }],
    ['no git work tree', { ...base, topLevel: null }],
    ['a nested package', { ...base, topLevel: '/elsewhere' }],
    [
      'a muffin update release',
      {
        ...base,
        root: '/srv/muffin/.releases/abc123',
        topLevel: '/srv/muffin/.releases/abc123',
      },
    ],
    ['a missing hook file', { ...base, hasHook: false }],
    ['a hooksPath someone already chose', { ...base, hooksPath: '.husky' }],
  ])('does nothing for %s', (_name, state) => {
    expect(decide(state).install).toBe(false);
  });
});

describe('install-git-hooks end to end', () => {
  const run = (cwd: string, env: Record<string, string> = {}) => {
    const clean = { ...process.env };
    for (const k of Object.keys(clean))
      if (k.startsWith('GIT_') && !k.startsWith('GIT_CONFIG')) delete clean[k];
    clean.CI = '';
    execFileSync('node', [join(cwd, 'scripts/install-git-hooks.mjs')], {
      cwd,
      env: { ...clean, ...env },
      stdio: 'ignore',
    });
    try {
      return execFileSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
        cwd,
        encoding: 'utf8',
        env: clean,
      }).trim();
    } catch {
      return '';
    }
  };
  const fixture = () => {
    const dir = mkdtempSync(join(tmpdir(), 'hooks-'));
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, '.githooks'));
    cpSync('scripts/install-git-hooks.mjs', join(dir, 'scripts/install-git-hooks.mjs'));
    writeFileSync(join(dir, '.githooks/pre-push'), '#!/bin/sh\n');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    return dir;
  };

  it('sets core.hooksPath once in a fresh clone and leaves an opt-out alone', () => {
    const dir = fixture();
    try {
      expect(run(dir, { MUFFIN_SKIP_GIT_HOOKS: '1' })).toBe('');
      expect(run(dir)).toBe('.githooks');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
