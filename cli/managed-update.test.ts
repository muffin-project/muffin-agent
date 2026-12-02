import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { writeInstalledBuildSha } from '../core/gateway/installed-build.js';
import { managedWorkerArgv, readManagedLinuxInstallation } from './managed-update.js';

const codeSha = 'a'.repeat(40);
const requestId = 'c347f13c-230e-4e16-9fad-94c7b5ca3c95';

describe('host supervisor update handoff', () => {
  it('only accepts the running unit at its exact stamped launcher', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-managed-update-')));
    try {
      const entry = join(root, 'release', '.releases', 'abcd', 'dist', 'cli', 'main.js');
      const launcher = join(root, 'bin', 'muffin');
      mkdirSync(dirname(entry), { recursive: true });
      mkdirSync(dirname(launcher), { recursive: true });
      writeFileSync(entry, '// compiled fixture');
      writeInstalledBuildSha(dirname(dirname(entry)), codeSha);
      symlinkSync(entry, launcher);
      const run = vi.fn((command: string) => ({
        status: 0,
        stderr: '',
        stdout:
          command === 'git'
            ? `worktree ${join(root, 'release')}\n`
            : [
                'MainPID=405',
                `ExecStart={ path=${launcher} ; argv[]=${launcher} gateway run ; ignore_errors=no ; }`,
                'LoadState=loaded',
                'ActiveState=active',
              ].join('\n'),
      }));
      expect(readManagedLinuxInstallation(root, 405, run)).toEqual({
        pid: 405,
        launcher,
        entry,
        codeSha,
      });
      expect(readManagedLinuxInstallation(root, 406, run)).toBeNull();
      expect(
        readManagedLinuxInstallation(root, 405, () => ({
          status: 1,
          stderr: 'No user bus',
          stdout: '',
        })),
      ).toBeNull();
      writeFileSync(entry, '// changed after installation');
      expect(readManagedLinuxInstallation(root, 405, run)).toBeNull();
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('starts a separately collected service with a fixed worker and receipt', () => {
    expect(
      managedWorkerArgv('/one Home', '/release/dist/cli/main.js', '/bin/node', requestId),
    ).toEqual([
      '--user',
      '--collect',
      `--unit=muffin-update-${requestId}.service`,
      '--property=Type=exec',
      '--setenv=MUFFIN_HOME=/one Home',
      '--',
      '/bin/node',
      '/release/dist/cli/managed-update-entry.js',
      requestId,
    ]);
    expect(() =>
      managedWorkerArgv('/x', '/main.js', '/bin/node', '--property=User=root'),
    ).toThrow();
  });
});
