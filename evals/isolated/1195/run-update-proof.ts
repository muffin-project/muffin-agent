import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attestNativeManager, runUpdateAppCase, UpdateAppBlocked } from './update-app.js';
import { mapOwnedUpdateFixture } from './update-fixture-transport.js';
import { ownedRunnerPort } from './update-runner-port.js';

const source = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));

async function main() {
  const [kind, candidate, a0Checkout, cache, ...extra] = process.argv.slice(2);
  assert.ok(kind === 'fallback' || kind === 'success' || kind === 'interrupted');
  assert.ok(candidate && /^[0-9a-f]{40}$/.test(candidate) && extra.length === 0);
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (kind !== 'fallback') {
    assert.ok(
      a0Checkout && cache,
      'Native proof requires the reviewed A0 checkout and warmed job cache',
    );
    await attestNativeManager(a0Checkout, { XDG_RUNTIME_DIR: runtime });
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'muffin-1195-proof-'));
  let finished = false;
  try {
    const checkout = join(root, 'installed');
    const origin = join(root, 'origin.git');
    const home = join(root, 'muffin-home');
    const env: NodeJS.ProcessEnv = {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: join(root, 'account-home'),
      XDG_CONFIG_HOME: join(root, 'config'),
      TMPDIR: join(root, 'tmp'),
      MUFFIN_HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      npm_config_userconfig: join(root, 'user.npmrc'),
      npm_config_globalconfig: join(root, 'global.npmrc'),
      npm_config_cache: join(root, 'npm-cache'),
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      ...(kind !== 'fallback' && runtime ? { XDG_RUNTIME_DIR: runtime } : {}),
    };
    for (const path of [env.HOME, env.XDG_CONFIG_HOME, env.TMPDIR, home, join(root, 'bin')]) {
      if (path) mkdirSync(path, { mode: 0o700 });
    }
    for (const path of ['user.npmrc', 'global.npmrc'])
      writeFileSync(join(root, path), '', { flag: 'wx' });
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 }).trim();
    git(source, 'merge-base', '--is-ancestor', candidate, 'HEAD');
    // The reviewed product commit has no test transport content. In fallback
    // mode the compiled production paths must match that commit exactly.
    git(
      source,
      'diff',
      '--quiet',
      candidate,
      'HEAD',
      '--',
      'cli',
      'core',
      'agent',
      'connectors',
      'defaults',
      'package.json',
      'package-lock.json',
      'tsconfig.build.json',
    );
    const tree = git(source, 'rev-parse', `${candidate}^{tree}`);
    git(root, 'clone', '--quiet', '--shared', '--no-checkout', source, checkout);
    git(checkout, 'switch', '--quiet', '--detach', candidate);
    const target = git(
      checkout,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'commit.gpgsign=false',
      'commit-tree',
      tree,
      '-p',
      candidate,
      '-m',
      'Fixture target',
    );
    git(checkout, 'update-ref', 'refs/heads/dev', target);
    git(root, 'clone', '--quiet', '--bare', '--single-branch', '--branch', 'dev', checkout, origin);
    git(checkout, 'remote', 'set-url', 'origin', origin);

    if (kind === 'fallback') {
      cpSync(join(source, 'dist'), join(checkout, 'dist'), { recursive: true });
      symlinkSync(join(source, 'node_modules'), join(checkout, 'node_modules'));
    } else {
      assert.ok(cache);
      cpSync(realpathSync(cache), join(root, 'npm-cache'), { recursive: true });
      execFileSync(join(dirname(process.execPath), 'npm'), ['ci', '--offline'], {
        cwd: checkout,
        env,
        timeout: 540_000,
        stdio: 'inherit',
      });
    }
    const entry = join(checkout, 'dist/cli/main.js');
    chmodSync(entry, 0o700);
    symlinkSync(entry, join(root, 'bin/muffin'));
    const receipt = await runUpdateAppCase(
      { root, candidate, tree, target, env },
      kind === 'fallback'
        ? { kind }
        : {
            kind,
            a0Checkout: a0Checkout ?? '',
            supervisor(manager) {
              const lease = { id: randomBytes(16).toString('hex'), root, manager };
              return mapOwnedUpdateFixture(manager, lease, ownedRunnerPort(lease));
            },
          },
    );
    console.log(JSON.stringify(receipt));
    finished = true;
  } finally {
    // A failed native case might still need runner-side cleanup. Keep its
    // fixture root until the disposable runner is retired.
    if (finished || kind === 'fallback') rmSync(root, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof UpdateAppBlocked) {
    console.error(error.message);
    process.exitCode = error.exitCode;
  } else {
    throw error;
  }
}
