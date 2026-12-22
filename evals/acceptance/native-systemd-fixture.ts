import assert from 'node:assert/strict';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readGatewayBoot } from '../../core/gateway/control-socket.js';
import { EXIT_STOPPED } from '../../core/gateway/service.js';
import { SERVICE_NAME } from '../../core/gateway/unit.js';
import { startFakeProvider } from './provider.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const systemctl = '/usr/bin/systemctl';
const systemdRun = '/usr/bin/systemd-run';
const legacy = `${SERVICE_NAME}.service`;
const mode = process.argv[2];
const local = mode === 'local-two';

class Blocked extends Error {}

function fileAt(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv, stdin = '', cwd?: string) {
  return new Promise<{ code: number | string; stdout: string; stderr: string }>((done) => {
    const child = execFile(file, args, { env, cwd, timeout: 30_000 }, (error, stdout, stderr) => {
      done({ code: error?.code ?? (error ? 'failed' : 0), stdout, stderr });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin);
  });
}

async function nativeRuntime(): Promise<string> {
  if (
    process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    process.env.GITHUB_JOB !== 'accettazione-shard' ||
    !['pull_request', 'merge_group'].includes(process.env.GITHUB_EVENT_NAME ?? '')
  ) {
    throw new Blocked('requires the ordinary Ubuntu acceptance shard');
  }
  const script = join(repo, 'scripts/ci/systemd_user_preflight.py');
  if (!existsSync(script)) throw new Blocked('requires the reviewed #1251 preflight');
  const result = await run('/usr/bin/python3', ['-I', '-B', script], process.env);
  if (result.code === 2) throw new Blocked(result.stdout.trim());
  assert.equal(result.code, 0, 'native preflight failed unexpectedly');
  const uid = process.getuid?.();
  assert.match(result.stdout, new RegExp(`^ATTESTED: manager_uid=${uid} manager_pid=[1-9][0-9]* `));
  process.stdout.write(result.stdout);
  const runtime = `/run/user/${uid}`;
  assert.equal(process.env.XDG_RUNTIME_DIR, runtime);
  return runtime;
}

function launcher(root: string, a: string, b: string, config: string) {
  // The stock installer still emits the normal entry path. This copy scrubs
  // the service's inherited environment before running the compiled gateway.
  for (const path of [root, a, b, config, process.execPath]) {
    assert.match(path, /^\/[A-Za-z0-9_./-]+$/);
  }
  cpSync(join(repo, 'dist'), join(root, 'dist'), { recursive: true });
  cpSync(join(repo, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'));
  const entry = join(root, 'dist/cli/main.js');
  const realEntry = join(root, 'dist/cli/fixture-real.js');
  const deadline = join(root, 'deadline.mjs');
  renameSync(entry, realEntry);
  writeFileSync(deadline, `setTimeout(() => process.exit(${EXIT_STOPPED}), 90000).unref();\n`);
  writeFileSync(
    entry,
    `#!/bin/sh
case "\${MUFFIN_HOME:-}" in '${a}'|'${b}') ;; *) exit 78 ;; esac
exec /usr/bin/env -i PATH='${dirname(process.execPath)}:/usr/bin:/bin' HOME='${root}' \\
  XDG_CONFIG_HOME='${config}' MUFFIN_HOME="$MUFFIN_HOME" NOTIFY_SOCKET="\${NOTIFY_SOCKET:-}" \\
  WATCHDOG_USEC="\${WATCHDOG_USEC:-}" WATCHDOG_PID="\${WATCHDOG_PID:-}" \\
  '${process.execPath}' --import '${deadline}' '${realEntry}' "$@"
`,
    { mode: 0o700 },
  );
  return { entry, realEntry };
}

async function waitFor<T>(check: () => Promise<T | null>, label: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== null) return value;
    await pause(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function fixture(runtime: string | undefined) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'muffin-native-fixture-'));
  const a = join(root, 'a');
  const b = join(root, 'b');
  const config = join(root, 'xdg');
  const trace = join(root, 'starts');
  const bin = join(root, 'bin');
  const unitDir = runtime ? join(runtime, 'systemd/user') : '';
  const unitPath = join(unitDir, legacy);
  const units = new Map<string, string>();
  const children = new Map<ChildProcess, Promise<void>>();
  let createdFile: ReturnType<typeof fileAt>;
  let createdUnitDir = false;
  let provider: Awaited<ReturnType<typeof startFakeProvider>> | undefined;
  let receipt: string;
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
    XDG_CONFIG_HOME: config,
    ...(runtime ? { XDG_RUNTIME_DIR: runtime } : {}),
  };
  const ctl = (...args: string[]) => run(systemctl, ['--user', ...args], env);
  const show = async (name: string, property: string) => {
    const result = await ctl('show', '--property', property, '--value', '--', name);
    assert.equal(result.code, 0, `cannot read ${property} for ${name}`);
    return result.stdout.trim();
  };
  const requireEmpty = async (name: string) => {
    // An uninstalled unit may make show exit non-zero. Require its exact state.
    const state = await ctl('show', '--property=LoadState', '--value', '--', name);
    if (state.stdout.trim() !== 'not-found' || fileAt(join(unitDir, name))) {
      throw new Blocked(`fixture slot is not empty: ${name}`);
    }
  };
  const waitUntilUnloaded = (name: string) =>
    waitFor(async () => {
      const state = await ctl('show', '--property=LoadState', '--value', '--', name);
      return state.stdout.trim() === 'not-found' ? true : null;
    }, `unload of ${name}`);
  const cleanup = async () => {
    const failures: unknown[] = [];
    for (const [name, fragment] of units) {
      try {
        const state = await ctl('show', '--property=LoadState', '--value', '--', name);
        if (state.stdout.trim() === 'not-found') continue;
        assert.equal(
          await show(name, 'FragmentPath'),
          fragment,
          `unexpected fixture binding for ${name}`,
        );
        assert.equal((await ctl('stop', '--', name)).code, 0);
        if (name !== legacy) await waitUntilUnloaded(name);
      } catch (error) {
        failures.push(error);
      }
    }
    if (createdFile) {
      try {
        const file = fileAt(unitPath);
        assert.equal(file?.ino, createdFile.ino);
        assert.equal(file?.dev, createdFile.dev);
        rmSync(unitPath);
        assert.equal((await ctl('daemon-reload')).code, 0);
        await requireEmpty(legacy);
      } catch (error) {
        failures.push(error);
      }
    }
    if (createdUnitDir) {
      try {
        rmdirSync(unitDir);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const child of children.keys()) child.kill('SIGTERM');
    const exited = Promise.all(children.values());
    await Promise.race([exited, pause(3_000, undefined, { ref: false })]);
    for (const child of children.keys()) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await exited;
    if (failures.length) throw new AggregateError(failures, 'fixture cleanup failed');
  };

  try {
    for (const path of [a, b, config, bin]) mkdirSync(path, { mode: 0o700 });
    const { entry, realEntry } = launcher(root, a, b, config);
    // Observe the real systemctl argv without replacing its manager transport.
    writeFileSync(
      join(bin, 'systemctl'),
      `#!/bin/sh
if [ "$1" = --user ] && [ "$2" = start ]; then printf '%s\\n' "$*" >> '${trace}' || exit 1; fi
exec '${systemctl}' "$@"
`,
      { mode: 0o700 },
    );
    provider = await startFakeProvider({ main: [] });
    const cli = (home: string, args: string[], xdg = config, stdin = '') =>
      run(
        process.execPath,
        [realEntry, ...args],
        { ...env, MUFFIN_HOME: home, XDG_CONFIG_HOME: xdg },
        stdin,
        root,
      );
    for (const home of [a, b]) {
      const init = await cli(
        home,
        ['init', '--provider', 'openai-compat', '--base-url', provider.baseUrl],
        config,
        'sk-fixture-only',
      );
      assert.equal(init.code, 0, init.stderr);
    }
    const boot = (home: string) =>
      waitFor(async () => {
        const status = await readGatewayBoot(home, 250);
        return status?.ready ? status : null;
      }, `ready gateway in ${home}`);

    if (mode === 'native-home-binding') {
      assert.ok(runtime);
      await requireEmpty(legacy);
      if (!fileAt(unitDir)) {
        mkdirSync(unitDir, { mode: 0o700 });
        createdUnitDir = true;
      }
      assert.equal(realpathSync(unitDir), unitDir);
      const directory = lstatSync(unitDir);
      assert.ok(
        directory.isDirectory() &&
          directory.uid === process.getuid?.() &&
          (directory.mode & 0o022) === 0,
      );
      const install = await cli(a, ['gateway', 'install', '--write'], runtime);
      const created = fileAt(unitPath);
      if (created?.isFile() && created.uid === process.getuid?.()) {
        createdFile = created;
        units.set(legacy, unitPath);
      }
      assert.ok(createdFile && [0, 1].includes(Number(install.code)), install.stderr);
      const original = readFileSync(unitPath);
      assert.ok(original.toString().split('\n').includes(`ExecStart=${entry} gateway run`));
      assert.equal((await ctl('daemon-reload')).code, 0);
      assert.equal(await show(legacy, 'FragmentPath'), unitPath);
      assert.equal(await show(legacy, 'MainPID'), '0');
      const marker = join(b, 'gateway.stopped');
      const stoppedMarker = Buffer.from('fixture B is stopped\n');
      writeFileSync(marker, stoppedMarker);
      const wrong = await cli(b, ['gateway', 'start'], runtime);
      assert.equal(wrong.code, 1, wrong.stderr);
      assert.match(wrong.stderr, /avvio rifiutato/);
      assert.equal(existsSync(trace), false, 'wrong Home attempted a systemd start');
      assert.equal(await show(legacy, 'MainPID'), '0');
      assert.deepEqual(readFileSync(marker), stoppedMarker);
      const correct = await cli(a, ['gateway', 'start'], runtime);
      assert.equal(correct.code, 0, correct.stderr);
      const started = await boot(a);
      assert.equal(started.home, a);
      assert.equal(String(started.pid), await show(legacy, 'MainPID'));
      assert.equal(readFileSync(trace, 'utf8'), `--user start ${legacy}\n`);
      assert.equal(await readGatewayBoot(b, 250), null);
      assert.deepEqual(readFileSync(marker), stoppedMarker);
      assert.deepEqual(readFileSync(unitPath), original);
      receipt = 'PASS #1246: one native start for A; zero for B; B marker unchanged';
    } else {
      const names = ['a', 'b'].map(
        (suffix) => `muffin-${root.split('/').at(-1)}-${suffix}.service`,
      );
      for (const [index, home] of [a, b].entries()) {
        if (local) {
          const child = spawn(entry, ['gateway', 'run'], {
            cwd: home,
            env: { ...env, MUFFIN_HOME: home },
            stdio: 'ignore',
          });
          children.set(
            child,
            new Promise((done) => {
              child.once('error', () => done());
              child.once('exit', () => done());
            }),
          );
        } else {
          assert.ok(runtime);
          const name = names[index] as string;
          await requireEmpty(name);
          units.set(name, join(runtime, 'systemd/transient', name));
          const started = await run(
            systemdRun,
            [
              '--user',
              `--unit=${name}`,
              '--collect',
              '--property=Type=exec',
              '--property=RuntimeMaxSec=90s',
              `--working-directory=${home}`,
              `--setenv=MUFFIN_HOME=${home}`,
              '--',
              entry,
              'gateway',
              'run',
            ],
            env,
          );
          assert.equal(started.code, 0, started.stderr);
        }
      }
      const before = await boot(a);
      const other = await boot(b);
      assert.equal(before.home, a);
      assert.equal(other.home, b);
      assert.notEqual(before.pid, other.pid);
      if (runtime) {
        assert.equal(String(before.pid), await show(names[0] as string, 'MainPID'));
        assert.equal(String(other.pid), await show(names[1] as string, 'MainPID'));
      }
      const stopped = await cli(b, ['gateway', 'stop']);
      assert.equal(stopped.code, 0, stopped.stderr);
      assert.equal(await readGatewayBoot(b, 250), null);
      assert.equal((await boot(a)).pid, before.pid);
      if (runtime) {
        await waitUntilUnloaded(names[1] as string);
        assert.equal(String(before.pid), await show(names[0] as string, 'MainPID'));
      }
      receipt = runtime
        ? 'PASS A0 fixture: two transient units; A still responds after stopping B'
        : 'LOCAL: two disposable gateways; A still responds after stopping B';
    }
    assert.equal(provider.main().length, 0, 'fixture made an unexpected provider request');
  } finally {
    try {
      await cleanup();
    } finally {
      try {
        await provider?.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
  console.log(receipt);
}

try {
  if (mode === 'native-attest') {
    await nativeRuntime();
  } else {
    assert.ok(
      local || mode === 'native-two' || mode === 'native-home-binding',
      'choose local-two, native-attest, native-two or native-home-binding',
    );
    await fixture(local ? undefined : await nativeRuntime());
  }
} catch (error) {
  if (error instanceof Blocked) {
    console.error(`BLOCKED: ${error.message.replace(/^BLOCKED: /, '')}`);
    process.exitCode = 2;
  } else {
    console.error(error);
    process.exitCode = 1;
  }
}
