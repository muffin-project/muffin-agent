/**
 * Every test worker starts without the caller's `GIT_*` environment.
 *
 * Git exports `GIT_DIR` (absolute, for a linked worktree) and friends to the
 * hooks it runs. The pre-push hook runs this suite, and dozens of fixtures
 * spawn `git init`, `git config` and `git commit` inside a temp directory
 * with the inherited environment — so with `GIT_DIR` set they operated on
 * the *real* repository instead: `core.bare = true`, `user.name = t`, a
 * moved `main`, junk branches (measured 2026-11-25 on a shared clone).
 *
 * A fixture that wants Git config passes it explicitly in its own `env`;
 * nothing a test asserts depends on where the runner itself was started.
 * Cleared twice: as the first `globalSetup` (the main process, before the
 * capability probes in `vitest.capabilities.ts` run the sandbox's Git-hook
 * self-test) and in `setupFiles` (inside each worker, before any test file
 * loads), so every child process inherits the scrubbed copy.
 */
export function clearGitEnv(env: NodeJS.ProcessEnv): string[] {
  const removed = Object.keys(env).filter((key) => key.startsWith('GIT_'));
  for (const key of removed) delete env[key];
  return removed;
}

clearGitEnv(process.env);

/** `globalSetup` entry point; the import above has already scrubbed the main process. */
export function setup(): void {
  clearGitEnv(process.env);
}

// TRACE TEMPORANEO (scratch, non da unire): i test rossi nel log della CI.
import { afterEach as __afterEach } from 'vitest';
__afterEach((ctx) => {
  const r = ctx.task.result;
  if (r?.state === 'fail') {
    process.stderr.write(`\nTRACE-FAIL ${ctx.task.file?.name} :: ${ctx.task.name} :: ${(r.errors ?? []).map((e) => String(e.message).slice(0, 400)).join(' | ')}\n`);
  }
});
