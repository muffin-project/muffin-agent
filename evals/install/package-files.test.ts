import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';

it('excludes the retired CLI abort module from incremental packages', () => {
  const root = mkdtempSync(join(tmpdir(), 'muffin-package-files-'));
  const staging = join(root, 'package');
  const retained = ['dist/cli/abort/receipt.js', 'dist/cli/main.js', 'dist/cli/run.js'];
  const retired = 'dist/cli/abort.js';
  try {
    mkdirSync(staging);
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    );
    // This fixture represents compiled output. npm 10 can run prepare even with --ignore-scripts.
    delete manifest.scripts;
    writeFileSync(join(staging, 'package.json'), JSON.stringify(manifest));
    for (const path of [...retained, retired]) {
      const file = join(staging, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'export {};\n');
    }

    // Model the files left by compilation and let npm select the package entries.
    const output = execFileSync(
      'npm',
      [
        'pack',
        '--dry-run',
        '--ignore-scripts',
        '--offline',
        '--json',
        '--cache',
        join(root, 'cache'),
      ],
      { cwd: staging, encoding: 'utf8' },
    );
    const [{ files }] = JSON.parse(output) as [{ files: Array<{ path: string }> }];
    const packaged = files.map(({ path }) => path);
    expect(packaged).toEqual(expect.arrayContaining(retained));
    expect(packaged).not.toContain(retired);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
