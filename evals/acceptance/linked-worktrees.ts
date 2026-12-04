import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { STERILE_GIT_CONFIG_ENV } from '../../core/sandbox/executor.js';

export function linkedWorktrees(onTestFinished: (cleanup: () => void) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-project-worktree-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const seed = join(root, 'seed');
  const bare = join(root, 'shared.git');
  const worktree = join(root, 'linked');
  const other = join(root, 'other');
  const alias = join(root, 'chosen');
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ...STERILE_GIT_CONFIG_ENV },
    }).trimEnd();
  git('init', '-q', seed);
  writeFileSync(join(seed, 'note.txt'), 'fixture original\n');
  git('-C', seed, 'add', 'note.txt');
  git(
    '-C',
    seed,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '-qm',
    'Fixture',
  );
  git('clone', '-q', '--bare', seed, bare);
  git('--git-dir', bare, 'worktree', 'add', '-qb', 'fixture-edit', worktree);
  git('--git-dir', bare, 'worktree', 'add', '-qb', 'fixture-owner', other);
  writeFileSync(join(other, 'note.txt'), 'owner uncommitted change\n');
  symlinkSync(worktree, alias, 'dir');
  expect(git('--git-dir', bare, 'rev-parse', '--is-bare-repository')).toBe('true');
  expect(git('-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(bare);
  expect(git('-C', other, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(bare);
  const commonConfig = readFileSync(join(bare, 'config'));
  const refs = () =>
    git('--git-dir', bare, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)');
  const commonRefs = refs();
  const commonHead = readFileSync(join(bare, 'HEAD'));
  const status = () => git('--no-optional-locks', '-C', other, 'status', '--porcelain');
  expect(status()).toBe(' M note.txt');
  return {
    bare,
    checkout: seed,
    worktree,
    other,
    alias,
    assertSharedUnchanged() {
      expect(readFileSync(join(other, 'note.txt'), 'utf8')).toBe('owner uncommitted change\n');
      expect(status()).toBe(' M note.txt');
      expect(readFileSync(join(bare, 'config'))).toEqual(commonConfig);
      expect(refs()).toBe(commonRefs);
      expect(readFileSync(join(bare, 'HEAD'))).toEqual(commonHead);
    },
  };
}
