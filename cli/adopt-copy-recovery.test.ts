import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { paths } from '../core/config/config.js';
import {
  diagnoseDefaultsDrift,
  readDefaultsRegistry,
  recordCopied,
  recordDefaultCopyIntent,
} from '../core/config/defaults-drift.js';
import { sha256 } from '../core/rot/verify.js';
import { cmdAdopt, reconcileDefaults } from './adopt.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

const roots: string[] = [];
afterEach(() => {
  vi.mocked(renameSync).mockReset();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'muffin-adopt-recovery-'));
  roots.push(root);
  const home = join(root, 'home');
  const checkoutRoot = join(root, 'build');
  mkdirSync(home);
  mkdirSync(join(checkoutRoot, 'defaults'), { recursive: true });
  const installed = join(home, 'persona.md');
  const shipped = join(checkoutRoot, 'defaults', 'persona.md');
  writeFileSync(installed, 'v1\n');
  writeFileSync(shipped, 'v2\n');
  recordCopied(home, [
    { path: 'persona.md', content: Buffer.from('v1\n') },
    { path: 'voice.md', content: Buffer.from('unrelated\n') },
  ]);
  const manifest = paths(home).defaultsManifest;
  const contents = JSON.parse(readFileSync(manifest, 'utf8'));
  contents.files.push({ unknown: 'legacy entry' });
  writeFileSync(manifest, JSON.stringify(contents));
  return { home, checkoutRoot, installed, shipped, manifest };
}

async function failManifestWrite(
  manifest: string,
  match: (json: string) => boolean,
): Promise<void> {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(renameSync).mockImplementation((from, to) => {
    if (to === manifest && match(readFileSync(from, 'utf8'))) {
      throw new Error('injected registry write failure');
    }
    fs.renameSync(from, to);
  });
}

const v2 = sha256('v2\n');
const creditsV2 = (json: string): boolean => json.includes(`"sha256": "${v2}"`);

const secondOwner = `
  import { cmdAdopt, reconcileDefaults } from './cli/adopt.ts';
  const [home, sourceRoot, path] = process.argv.slice(1);
  if (path === 'new.md') {
    const report = reconcileDefaults(home, sourceRoot);
    for (const { why } of report.falliti) process.stdout.write(why + '\\n');
    process.exitCode = report.falliti.length === 0 ? 0 : 1;
  } else {
    process.exitCode = cmdAdopt(home, [path], {
      checkoutRoot: null, sourceRoot, out: (line) => process.stdout.write(line + '\\n'),
    });
  }
`;

it.each(['persona.md', 'new.md'])(
  'serializes a competing release for %s during intent publication',
  async (path) => {
    const { home, checkoutRoot, installed, manifest } = fixture();
    const otherRelease = join(checkoutRoot, 'next');
    mkdirSync(join(otherRelease, 'defaults'), { recursive: true });
    writeFileSync(join(otherRelease, 'defaults', path), 'v3\n');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const runSecond = () =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', secondOwner, home, otherRelease, path],
        {
          encoding: 'utf8',
          timeout: 15_000,
        },
      );
    let concurrent: ReturnType<typeof runSecond> | undefined;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (
        to === manifest &&
        concurrent === undefined &&
        readFileSync(from, 'utf8').includes('"pendingCopy"')
      ) {
        // The old ledger was read and staged. Let a second release reach its
        // own writer while the first cannot proceed to publication.
        concurrent = runSecond();
      }
      fs.renameSync(from, to);
    });

    expect(cmdAdopt(home, ['persona.md'], { checkoutRoot, out() {} })).toBe(0);
    expect(concurrent?.error).toBeUndefined();
    expect(concurrent?.status).toBe(1);
    expect(concurrent?.stdout).toContain('Un altro processo');
    expect(readFileSync(installed, 'utf8')).toBe('v2\n');
    expect(
      readDefaultsRegistry(home)?.files.find((entry) => entry.path === 'persona.md')?.sha256,
    ).toBe(v2);

    const retried = runSecond();
    expect(retried.error).toBeUndefined();
    expect(retried.status).toBe(0);
    expect(readFileSync(join(home, path), 'utf8')).toBe('v3\n');
    const registry = readDefaultsRegistry(home)?.files;
    expect(registry?.find((entry) => entry.path === 'persona.md')?.sha256).toBe(
      path === 'persona.md' ? sha256('v3\n') : v2,
    );
    expect(registry?.find((entry) => entry.path === path)?.sha256).toBe(sha256('v3\n'));
  },
);

it('allows a retry after the process holding the Home defaults lock is killed', async () => {
  const { home, checkoutRoot, installed } = fixture();
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { withDefaultsRegistryWrite } from './core/config/defaults-drift.ts';
       withDefaultsRegistryWrite(process.argv[1], () => {
         process.stdout.write('locked');
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
       });`,
      home,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = once(child, 'exit');
  try {
    const state = await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => String(chunk)),
      exited.then(() => 'exited before locking'),
    ]);
    expect(state).toBe('locked');
    child.kill('SIGKILL');
    await exited;
    expect(cmdAdopt(home, ['persona.md'], { checkoutRoot, out() {} })).toBe(0);
    expect(readFileSync(installed, 'utf8')).toBe('v2\n');
    expect(
      readDefaultsRegistry(home)?.files.find((entry) => entry.path === 'persona.md')?.sha256,
    ).toBe(v2);
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
});

it('finishes interrupted default provenance on a same-release retry and credits it in the next release', async () => {
  const { home, checkoutRoot, installed, shipped, manifest } = fixture();
  const out: string[] = [];
  const run = () => cmdAdopt(home, ['persona.md'], { checkoutRoot, out: (line) => out.push(line) });
  await failManifestWrite(manifest, creditsV2);

  expect(run()).toBe(1);
  expect(out.join('\n')).toContain('injected registry write failure');
  expect(readFileSync(installed, 'utf8')).toBe('v2\n');
  expect(
    readDefaultsRegistry(home)?.files.find((entry) => entry.path === 'persona.md')?.sha256,
  ).toBe(sha256('v1\n'));

  vi.mocked(renameSync).mockReset();
  expect(run()).toBe(0);
  expect(vi.mocked(renameSync).mock.calls.map(([, destination]) => destination)).toEqual([
    manifest,
  ]);
  expect(readFileSync(installed, 'utf8')).toBe('v2\n');
  const recorded = JSON.parse(readFileSync(manifest, 'utf8')).files;
  expect(recorded).toEqual([
    { path: 'persona.md', sha256: v2 },
    { path: 'voice.md', sha256: sha256('unrelated\n') },
    { unknown: 'legacy entry' },
  ]);

  writeFileSync(shipped, 'v3\n');
  expect(
    diagnoseDefaultsDrift(home, checkoutRoot).find((entry) => entry.path === 'persona.md')?.status,
  ).toBe('adoptable');
  expect(run()).toBe(0);
  expect(readFileSync(installed, 'utf8')).toBe('v3\n');
});

it('does not publish a file when the copy intent cannot be stored', async () => {
  const { home, checkoutRoot, installed, manifest } = fixture();
  const before = readFileSync(manifest);
  await failManifestWrite(manifest, (json) => json.includes('"pendingCopy"'));

  expect(cmdAdopt(home, ['persona.md'], { checkoutRoot, out() {} })).toBe(1);
  expect(readFileSync(installed, 'utf8')).toBe('v1\n');
  expect(readFileSync(manifest)).toEqual(before);
});

it.each([true, false])(
  'can register a published copy omitted by the active source (source present: %s)',
  (hasSource) => {
    const { home, checkoutRoot, manifest } = fixture();
    const sourceRoot = hasSource ? checkoutRoot : null;
    const content = 'shipped by the earlier release\n';
    const intent = { path: 'retired.md', previous: null, proposed: sha256(content) };
    recordDefaultCopyIntent(home, intent);
    recordDefaultCopyIntent(home, { ...intent, path: 'never-published.md' });
    const installed = join(home, intent.path);
    writeFileSync(installed, content);
    expect(readDefaultsRegistry(home)?.files.some((entry) => entry.path === intent.path)).toBe(
      false,
    );

    const drift = diagnoseDefaultsDrift(home, null, undefined, sourceRoot);
    expect(drift.find((entry) => entry.path === intent.path)?.pendingCopy).toEqual(intent);
    expect(drift.find((entry) => entry.path === 'never-published.md')).toBeUndefined();

    const copy = vi.fn();
    expect(cmdAdopt(home, [intent.path], { checkoutRoot: null, sourceRoot, copy, out() {} })).toBe(
      0,
    );
    expect(copy).not.toHaveBeenCalled();
    expect(readFileSync(installed, 'utf8')).toBe(content);
    const registry = JSON.parse(readFileSync(manifest, 'utf8'));
    expect(registry.files).toContainEqual({ path: intent.path, sha256: intent.proposed });
    expect(registry.files).toContainEqual({
      pendingCopy: { ...intent, path: 'never-published.md' },
    });
  },
);

it('does not give a different owner edit the provenance of a pending copy', async () => {
  const { home, checkoutRoot, installed, shipped, manifest } = fixture();
  await failManifestWrite(manifest, creditsV2);
  expect(cmdAdopt(home, ['persona.md'], { checkoutRoot, out() {} })).toBe(1);
  vi.mocked(renameSync).mockReset();
  writeFileSync(installed, 'owner edit\n');
  writeFileSync(shipped, 'v3\n');

  const entry = diagnoseDefaultsDrift(home, checkoutRoot).find((row) => row.path === 'persona.md');
  expect(entry?.status).toBe('owner-modified');
  expect(entry?.pendingCopy).toBeUndefined();
  expect(cmdAdopt(home, ['persona.md'], { checkoutRoot, out() {} })).toBe(1);
  expect(readFileSync(installed, 'utf8')).toBe('owner edit\n');
});

it('does not infer an intent merely because an existing file matches the shipped bytes', () => {
  const { home, checkoutRoot, installed, shipped } = fixture();
  writeFileSync(installed, 'v2\n');
  expect(
    diagnoseDefaultsDrift(home, checkoutRoot).find((row) => row.path === 'persona.md')?.pendingCopy,
  ).toBeUndefined();
  writeFileSync(shipped, 'v3\n');
  expect(
    diagnoseDefaultsDrift(home, checkoutRoot).find((row) => row.path === 'persona.md')?.status,
  ).toBe('owner-modified');
});

it('lets update finish provenance with a newer release without installing over a present file', async () => {
  const { home, checkoutRoot, installed, shipped, manifest } = fixture();
  rmSync(installed);
  await failManifestWrite(manifest, creditsV2);
  const failed = reconcileDefaults(home, checkoutRoot);
  expect(failed.falliti.map((row) => row.path)).toEqual(['persona.md']);
  expect(readFileSync(installed, 'utf8')).toBe('v2\n');

  vi.mocked(renameSync).mockReset();
  writeFileSync(shipped, 'v3\n');
  const retried = reconcileDefaults(home, checkoutRoot);
  expect(retried.registrati).toEqual(['persona.md']);
  expect(retried.installati).toEqual([]);
  expect(readFileSync(installed, 'utf8')).toBe('v2\n');
  expect(
    diagnoseDefaultsDrift(home, checkoutRoot).find((row) => row.path === 'persona.md')?.status,
  ).toBe('adoptable');
});
