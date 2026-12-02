import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  diagnoseDefaultsDrift,
  recordCopied,
  shippedPathOf,
} from '../core/config/defaults-drift.js';
import { sha256 } from '../core/rot/verify.js';
import { findCurrentWorktreeRoot } from './git-root.js';
import { resolveShippedDefaultSources } from './shipped-defaults-root.js';

it('plans from packaged defaults outside Git using recorded provenance only', () => {
  const install = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-packaged-defaults-')));
  try {
    const packageRoot = join(install, 'dist');
    const moduleDir = join(packageRoot, 'cli');
    const home = join(install, 'home');
    mkdirSync(moduleDir, { recursive: true });
    mkdirSync(join(packageRoot, 'defaults', 'skills'), { recursive: true });
    mkdirSync(home);
    writeFileSync(shippedPathOf(packageRoot, 'skills/new.md'), 'new skill');
    writeFileSync(shippedPathOf(packageRoot, 'tracked.md'), 'new version');
    writeFileSync(shippedPathOf(packageRoot, 'untracked.md'), 'new version');
    writeFileSync(shippedPathOf(packageRoot, 'edited.md'), 'new version');
    writeFileSync(shippedPathOf(packageRoot, 'matched.md'), 'same version');
    writeFileSync(join(home, 'tracked.md'), 'old version');
    writeFileSync(join(home, 'untracked.md'), 'unverified content');
    writeFileSync(join(home, 'edited.md'), 'owner edit');
    writeFileSync(join(home, 'matched.md'), 'same version');
    const copied = Buffer.from('old version');
    recordCopied(home, [
      { path: 'tracked.md', content: copied },
      { path: 'edited.md', content: copied },
    ]);

    const sources = resolveShippedDefaultSources(moduleDir);
    expect(sources).toEqual({ checkoutRoot: null, sourceRoot: packageRoot });
    const drift = diagnoseDefaultsDrift(home, sources.checkoutRoot, undefined, sources.sourceRoot);
    expect(drift).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'skills/new.md', status: 'missing' }),
        expect.objectContaining({
          path: 'tracked.md',
          status: 'adoptable',
          copyFingerprint: {
            installed: sha256(copied),
            shipped: sha256(Buffer.from('new version')),
          },
        }),
        expect.objectContaining({ path: 'untracked.md', status: 'unknown' }),
        expect.objectContaining({ path: 'edited.md', status: 'owner-modified' }),
        expect.objectContaining({ path: 'matched.md', status: 'up-to-date' }),
      ]),
    );
    expect(
      drift.filter((entry) => entry.adoptCommand !== undefined).map((entry) => entry.path),
    ).toEqual(['tracked.md']);
  } finally {
    rmSync(install, { recursive: true, force: true });
  }
});

it('keeps packaged defaults separate from a real consumer Git history', () => {
  const consumer = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-consumer-defaults-')));
  try {
    const install = join(consumer, 'node_modules', 'muffin-agent');
    const packageRoot = join(install, 'dist');
    const moduleDir = join(packageRoot, 'cli');
    const home = join(consumer, 'home');
    mkdirSync(moduleDir, { recursive: true });
    mkdirSync(join(packageRoot, 'defaults'), { recursive: true });
    mkdirSync(join(consumer, 'defaults', 'rot'), { recursive: true });
    mkdirSync(home);
    const manifest = JSON.stringify({ name: 'muffin-agent' });
    writeFileSync(join(consumer, 'package.json'), manifest);
    writeFileSync(join(install, 'package.json'), manifest);
    writeFileSync(shippedPathOf(packageRoot, 'legacy.md'), 'package release');
    writeFileSync(shippedPathOf(consumer, 'legacy.md'), 'same as owner');
    writeFileSync(shippedPathOf(consumer, 'rot/budgets.json'), '{}');
    writeFileSync(join(home, 'legacy.md'), 'same as owner');
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: consumer, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
    };
    git('init', '-q');
    git('add', 'defaults', 'package.json');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-qm',
      'Fixture',
    );

    expect(findCurrentWorktreeRoot(moduleDir)).toBe(consumer);
    expect(diagnoseDefaultsDrift(home, consumer, undefined, packageRoot)[0]?.status).toBe(
      'adoptable',
    );
    const sources = resolveShippedDefaultSources(moduleDir);
    expect(sources).toEqual({ checkoutRoot: null, sourceRoot: packageRoot });
    expect(
      diagnoseDefaultsDrift(home, sources.checkoutRoot, undefined, sources.sourceRoot)[0]?.status,
    ).toBe('unknown');
    expect(resolveShippedDefaultSources(moduleDir, 'rot/budgets.json')).toEqual({
      checkoutRoot: null,
      sourceRoot: null,
    });

    // Both genuine module locations use the source checkout as fallback when needed.
    mkdirSync(join(consumer, 'cli'));
    mkdirSync(join(consumer, 'dist', 'cli'), { recursive: true });
    symlinkSync(join(consumer, 'dist', 'cli'), join(consumer, 'cli-alias'), 'dir');
    for (const directory of ['cli', 'dist/cli', 'cli-alias']) {
      expect(resolveShippedDefaultSources(join(consumer, directory), 'rot/budgets.json')).toEqual({
        checkoutRoot: consumer,
        sourceRoot: consumer,
      });
    }

    // A Git root with the expected layout still needs Muffin's manifest.
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'consumer-service' }));
    expect(resolveShippedDefaultSources(join(consumer, 'dist', 'cli'), 'rot/budgets.json')).toEqual(
      {
        checkoutRoot: null,
        sourceRoot: null,
      },
    );
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
});
