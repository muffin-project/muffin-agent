import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const hook = resolve('.githooks/pre-push');
const compiler = resolve('node_modules/typescript');
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const cacheName = (dir: string) => `muffin-pre-push-${hash(realpathSync(dir))}.tsbuildinfo`;
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: cleanEnv, stdio: 'ignore' });

describe('pre-push incremental graph with physically shared dependencies', () => {
  it('keeps A and B caches independent and catches a changed imported type', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-pre-push-cache-'));
    const a = join(dir, 'checkout A');
    const b = join(dir, 'checkout B');
    const alias = join(dir, 'alias A');
    const modules = join(dir, 'shared-node_modules');
    const cache = join(modules, '.cache');
    const env = {
      ...cleanEnv,
      npm_config_offline: 'true',
      npm_config_cache: join(dir, 'npm-cache'),
    };
    const run = (cwd: string) => {
      const result = spawnSync('bash', [hook], { cwd, env, encoding: 'utf8', timeout: 30_000 });
      if (result.error) throw result.error;
      return result;
    };
    const sum = (name: string) => hash(readFileSync(join(cache, name)));
    try {
      mkdirSync(a);
      git(a, 'init', '--quiet');
      git(
        a,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--allow-empty',
        '--no-gpg-sign',
        '-qm',
        'fixture',
      );
      git(a, 'worktree', 'add', '--detach', '--quiet', b);
      symlinkSync(a, alias, 'dir');
      mkdirSync(join(modules, '.bin'), { recursive: true });
      symlinkSync(compiler, join(modules, 'typescript'), 'dir');
      symlinkSync(join(compiler, 'bin', 'tsc'), join(modules, '.bin', 'tsc'));
      for (const path of [a, b]) {
        symlinkSync(modules, join(path, 'node_modules'), 'dir');
        writeFileSync(
          join(path, 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: { strict: true, noEmit: true, types: [], target: 'ES2022' },
            include: ['*.ts'],
          }),
        );
        writeFileSync(
          join(path, 'entry.ts'),
          "import { value } from './model'; export const checked: number = value;\n",
        );
      }
      writeFileSync(join(a, 'model.ts'), 'export const value = 1;\n');
      writeFileSync(join(b, 'model.ts'), 'export const value = 2;\n');
      const [aDeps, bDeps] = [a, b].map((path) => statSync(join(path, 'node_modules')));
      expect([aDeps?.dev, aDeps?.ino]).toEqual([bDeps?.dev, bDeps?.ino]);
      const ka = cacheName(a),
        kb = cacheName(b);
      expect(ka).not.toBe(kb);
      expect(cacheName(alias)).toBe(ka);
      const first = run(a);
      expect(first.status, first.stdout + first.stderr).toBe(0);
      const aHash = sum(ka);
      const second = run(b);
      expect(second.status, second.stdout + second.stderr).toBe(0);
      const bHash = sum(kb);
      expect(bHash).not.toBe(aHash);
      expect(sum(ka)).toBe(aHash);
      const third = run(alias);
      expect(third.status, third.stdout + third.stderr).toBe(0);
      expect(sum(ka)).toBe(aHash);
      expect(sum(kb)).toBe(bHash);
      expect(readdirSync(cache).sort()).toEqual([ka, kb].sort());
      console.info(
        `Shared cache inode ${aDeps?.dev}:${aDeps?.ino}; A=${aHash}; B=${bHash}; A/B unchanged after A→B→A alias`,
      );
      writeFileSync(join(b, 'model.ts'), "export const value = 'wrong';\n");
      const bad = run(b);
      expect(bad.status).not.toBe(0);
      expect(bad.stdout + bad.stderr).toContain('TS2322');
      expect(sum(ka)).toBe(aHash);
      expect(sum(kb)).not.toBe(bHash);
      const again = run(a);
      expect(again.status, again.stdout + again.stderr).toBe(0);
      expect(sum(ka)).toBe(aHash);
      writeFileSync(join(b, 'model.ts'), 'export const value = 2;\n');
      expect(run(b).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
