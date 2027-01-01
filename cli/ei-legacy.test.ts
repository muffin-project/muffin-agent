import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cmdEiLegacy } from './ei-legacy.js';
import { runInit } from './init.js';

describe('muffin ei-legacy', () => {
  it('prints usage for --help and refuses stage without --yes', async () => {
    expect(await cmdEiLegacy(['--help'])).toBe(0);
    expect(
      await cmdEiLegacy(['stage', '--backup', 'x', '--target', 'y', '--approval-id', 'z']),
    ).toBe(1);
  });

  it('backs up a stopped Home and verifies the manifest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'muffin-ei-legacy-cli-'));
    const home = join(root, 'home');
    const backup = join(root, 'backup');
    runInit({ home, apiKey: 'sk-ei-legacy-cli-never-used' });
    try {
      expect(await cmdEiLegacy(['backup', '--home', home, '--out', backup])).toBe(0);
      expect(existsSync(join(backup, 'MANIFEST.json'))).toBe(true);
      expect(await cmdEiLegacy(['verify-backup', '--backup', backup])).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
