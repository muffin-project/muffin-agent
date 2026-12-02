import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  diagnoseDefaultsDrift,
  recordCopied,
  shippedPathOf,
} from '../core/config/defaults-drift.js';
import { sha256 } from '../core/rot/verify.js';
import { findShippedDefaultsRoot } from './shipped-defaults-root.js';

it('plans from packaged defaults outside Git using recorded provenance only', () => {
  const install = mkdtempSync(join(tmpdir(), 'muffin-packaged-defaults-'));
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

    const sourceRoot = findShippedDefaultsRoot(moduleDir, null);
    expect(sourceRoot).toBe(packageRoot);
    const drift = diagnoseDefaultsDrift(home, null, undefined, sourceRoot);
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
