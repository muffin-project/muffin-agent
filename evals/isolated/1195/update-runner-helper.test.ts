import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, onTestFinished } from 'vitest';

const helper = fileURLToPath(new URL('./update-runner-helper.py', import.meta.url));
const run = promisify(execFile);
const python = '/usr/bin/python3';
const previous = 'a'.repeat(32);
const next = 'b'.repeat(32);
const local = process.platform === 'linux' && (process.getuid?.() ?? 0) > 0 && existsSync(python);

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'muffin-1195-barrier-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

describe.skipIf(!local)('isolated native-update startup barrier', () => {
  it('leaves the initial startup free and holds a replacement until this fixture releases it', async () => {
    const root = fixture();
    const env = { MUFFIN_1195_LEASE: '1'.repeat(32), INVOCATION_ID: next };
    const args = ['-I', '-B', helper, 'hold', root];
    execFileSync(python, args, { env });
    const entered = join(root, 'restart-entered');
    expect(existsSync(entered)).toBe(false);
    writeFileSync(join(root, 'restart-armed'), previous);
    let returned = false;
    const pending = run(python, args, { env, timeout: 5_000 }).then(() => {
      returned = true;
    });
    try {
      const deadline = Date.now() + 3_000;
      while (!existsSync(entered) && Date.now() < deadline) await pause(20);
      expect(readFileSync(entered, 'utf8')).toBe(next);
      expect(returned).toBe(false);
    } finally {
      writeFileSync(join(root, 'restart-released'), 'release');
      await pending;
    }
    expect(returned).toBe(true);
  });

  it('refuses the stale invocation without recording a replacement', async () => {
    const root = fixture();
    writeFileSync(join(root, 'restart-armed'), previous);
    await expect(
      run(python, ['-I', '-B', helper, 'hold', root], {
        env: { MUFFIN_1195_LEASE: '1'.repeat(32), INVOCATION_ID: previous },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('update fixture identity or lifecycle guard rejected'),
    });
    expect(existsSync(join(root, 'restart-entered'))).toBe(false);
  });
});
