// Self-installing pre-push hook, run by `npm run prepare` (so `npm ci` in a
// fresh clone is enough; nobody has to remember `git config core.hooksPath`).
//
// It is a convenience for contributors, never a gate: it can only help, so it
// never fails the install and it never overrides a choice that was made.
// It does nothing when
//   - CI is set, or MUFFIN_SKIP_GIT_HOOKS is set (explicit opt-out);
//   - the package is not the top level of a git work tree (an npm tarball);
//   - the package lives under `.releases/` (a worktree `muffin update` built);
//   - Git metadata is outside this checkout, as in a linked worktree;
//   - there is no `.githooks/pre-push` to point at;
//   - a default-path hook is already present;
//   - `core.hooksPath` is already set, locally or globally (husky, lefthook or
//     a deliberate setting stay in charge).
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * @param {{env: Record<string, string | undefined>, root: string, topLevel: string | null, standalone: boolean, hasDefaultHooks: boolean, hasHook: boolean, hooksPath: string | null}} s
 * @returns {{install: boolean, reason: string}}
 */
export function decide(s) {
  if (s.env.CI) return { install: false, reason: 'CI is set' };
  if (s.env.MUFFIN_SKIP_GIT_HOOKS)
    return { install: false, reason: 'MUFFIN_SKIP_GIT_HOOKS is set' };
  if (!s.topLevel || s.topLevel !== s.root)
    return { install: false, reason: 'not the top level of a git work tree' };
  if (s.root.split(sep).includes('.releases'))
    return { install: false, reason: 'inside a muffin update release' };
  if (!s.standalone) return { install: false, reason: 'Git metadata is outside this checkout' };
  if (s.hasDefaultHooks) return { install: false, reason: 'a default-path hook already exists' };
  if (!s.hasHook) return { install: false, reason: 'no .githooks/pre-push' };
  if (s.hooksPath) return { install: false, reason: `core.hooksPath is already ${s.hooksPath}` };
  return { install: true, reason: 'ok' };
}

function git(root, ...args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function main() {
  const root = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..'));
  const top = git(root, 'rev-parse', '--show-toplevel');
  const gitDir = join(root, '.git');
  const standalone = lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() === true;
  const defaultHooks = join(gitDir, 'hooks');
  const state = {
    env: process.env,
    root,
    topLevel: top ? realpathSync(top) : null,
    standalone,
    hasDefaultHooks:
      standalone &&
      existsSync(defaultHooks) &&
      readdirSync(defaultHooks).some((name) => !name.endsWith('.sample')),
    hasHook: existsSync(join(root, '.githooks', 'pre-push')),
    hooksPath: git(root, 'config', '--get', 'core.hooksPath') || null,
  };
  const { install, reason } = decide(state);
  if (!install) return;
  if (git(root, 'config', '--local', 'core.hooksPath', '.githooks') !== null) {
    console.log(
      'muffin: pre-push hook enabled (core.hooksPath=.githooks). Opt out: git config --unset core.hooksPath',
    );
  } else {
    console.log(
      `muffin: could not enable the pre-push hook (${reason}); run: git config core.hooksPath .githooks`,
    );
  }
}

try {
  if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    main();
  }
} catch {
  // A hook helper must never fail an install.
}
