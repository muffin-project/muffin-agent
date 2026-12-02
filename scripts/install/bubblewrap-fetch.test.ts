import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The bubblewrap download is the one network step of the CI sandbox
// prerequisite and of the installer. It must retry transient failures (HTTP
// 5xx, resets) and still refuse anything that does not match the pinned
// sha256. A `curl` shim on PATH stands in for the network.
describe.skipIf(process.platform !== 'linux')('bubblewrap.sh download', () => {
  it('retries a failing download a bounded number of times and then fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bwrap-fetch-'));
    try {
      const log = join(dir, 'curl.log');
      const shim = join(dir, 'curl');
      writeFileSync(shim, `#!/usr/bin/env bash\necho "$*" >> "${log}"\nexit 22\n`);
      chmodSync(shim, 0o755);
      const out = spawnSync('bash', ['scripts/install/bubblewrap.sh', 'build', join(dir, 'dest')], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, BWRAP_RETRY_SLEEP: '0' },
      });
      expect(out.status).not.toBe(0);
      expect(out.stderr).toContain('could not fetch a verified bubblewrap-');
      const calls = readFileSync(log, 'utf8').trim().split('\n');
      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(call).toContain('--retry 5');
        expect(call).toContain('--retry-all-errors');
        expect(call).toContain('--fail');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an archive whose checksum does not match the pin', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bwrap-fetch-'));
    try {
      const shim = join(dir, 'curl');
      // Writes a wrong payload to the --output path and reports success.
      writeFileSync(
        shim,
        '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done\necho not-bubblewrap > "$out"\n',
      );
      chmodSync(shim, 0o755);
      const out = spawnSync('bash', ['scripts/install/bubblewrap.sh', 'build', join(dir, 'dest')], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, BWRAP_RETRY_SLEEP: '0' },
      });
      expect(out.status).not.toBe(0);
      expect(out.stderr).toContain('download or checksum failed (attempt 3 of 3)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
