import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [, , root, output, candidate, tree, target, mode] = process.argv;
assert.ok(root && output && candidate && tree && target);
const checkout = join(root, 'installed');
const launcher = join(root, 'bin', 'muffin');
const home = join(root, 'muffin-home');
const dist = join(checkout, 'dist');
const localImport = (path: string) => import(pathToFileURL(join(checkout, path)).href);
const { startFakeProvider } = await localImport('evals/acceptance/provider.ts');
const { startFakeTelegram, privateMessage } = await localImport('evals/acceptance/telegram.ts');
const { writeInstalledBuildSha, readInstalledBuildSha } = await localImport(
  'dist/core/gateway/installed-build.js',
);
const { readGatewayBoot } = await localImport('dist/core/gateway/control-socket.js');
const { updateOwnerIsCurrent } = await localImport('dist/core/maintenance/update-owner.js');
const Database = createRequire(join(checkout, 'package.json'))('better-sqlite3');

function invoke(command: string, args: string[]): string {
  return execFileSync(command, args, {
    cwd: checkout,
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function control(...args: string[]): string {
  return invoke('/usr/bin/systemctl', ['--user', ...args]);
}

function cli(args: string[], input?: string): Promise<string> {
  // The fake endpoints live in this event loop. A synchronous CLI would deadlock.
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, args, { cwd: checkout, stdio: 'pipe' });
    let text = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), 30_000);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        text += chunk;
      });
    }
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(text);
      else reject(new Error(`Fixture CLI ${args.slice(0, 2).join(' ')} returned ${code}`));
    });
    child.stdin.end(input);
  });
}
type Snapshot = {
  unit: string;
  pid: number;
  invocation_id: string;
  cgroup: string;
  observed_us: number;
};
function sample(unit: string): Snapshot | undefined {
  const keys = ['MainPID', 'InvocationID', 'ControlGroup', 'ActiveState', 'LoadState'];
  let raw: string;
  try {
    raw = control('show', '--all', ...keys.map((key) => `--property=${key}`), unit);
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout?.split('\n').includes('LoadState=not-found')) return undefined;
    throw error;
  }
  const values = Object.fromEntries(raw.split('\n').map((line) => line.split('=', 2)));
  const pid = Number(values.MainPID);
  if (
    values.ActiveState !== 'active' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    !values.InvocationID ||
    !values.ControlGroup
  )
    return undefined;
  return {
    unit,
    pid,
    invocation_id: values.InvocationID,
    cgroup: values.ControlGroup,
    observed_us: Number(process.hrtime.bigint() / 1_000n),
  };
}

type Request = {
  id: string;
  state: string;
  notice: string;
  direct_address: string;
  target_sha: string | null;
  restart_requested: number;
  launch_attempts: number;
};
function request(): Request | undefined {
  const file = join(home, 'maintenance', 'update-requests.sqlite');
  if (!existsSync(file)) return undefined;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const entries: Request[] = db.prepare('SELECT * FROM update_requests').all();
    assert.ok(entries.length <= 1, 'fixture admitted multiple updates');
    return entries[0];
  } finally {
    db.close();
  }
}

class Blocked extends Error {}
async function wait<T>(
  ms: number,
  attempt: () => T | undefined | Promise<T | undefined>,
): Promise<T | undefined> {
  const deadline = performance.now() + ms;
  do {
    const value = await attempt();
    if (value !== undefined) return value;
    await sleep(50);
  } while (performance.now() < deadline);
  return undefined;
}

function assertLoopback(endpoint: string): void {
  assert.ok(['127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname));
}

const fixtureUid = 7001195;
const provider = await startFakeProvider({ main: [] });
const telegram = await startFakeTelegram();
const gatewayUnit = 'muffin-gateway.service';
async function pairOwner(code: string): Promise<void> {
  telegram.deliver(privateMessage({ id: fixtureUid }, code));
  const paired = await wait(30_000, () =>
    updateOwnerIsCurrent(home, {
      surface: 'telegram',
      ownerId: String(fixtureUid),
      directAddress: String(fixtureUid),
    })
      ? true
      : undefined,
  );
  assert.ok(paired, 'synthetic owner did not complete pairing');
}
let unitFile: string | undefined;
let dropIn: string | undefined;
let workerUnit: string | undefined;
try {
  writeInstalledBuildSha(dist, candidate);
  assert.equal(readInstalledBuildSha(join(dist, 'cli')), candidate);
  assertLoopback(provider.baseUrl);
  assertLoopback(telegram.url);
  await cli(
    ['init', '--provider', 'openai-compat', '--base-url', provider.baseUrl],
    'fixture-api-value',
  );
  await cli(['secret', 'set', 'telegram_token'], '123456:fixture-telegram-value');
  const enabled = await cli(['surface', 'enable', 'telegram', '--api-base', telegram.url]);
  const pairing = /\n\s{6}([A-Z0-9-]{4,})\n/.exec(enabled)?.[1];
  assert.ok(pairing, 'synthetic pairing code missing');
  const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(cfg.surfaces.telegram.apiBase, telegram.url);

  if (mode === 'prepare-only') {
    const foreground = spawn(launcher, ['gateway', 'run'], { cwd: checkout, stdio: 'ignore' });
    const exited = new Promise((resolve) => foreground.once('close', resolve));
    try {
      const boot = await wait(30_000, async () => {
        const state = await readGatewayBoot(home, 250);
        return state?.ready ? state : undefined;
      });
      assert.ok(boot?.verifiedBuild);
      assert.equal(boot.codeSha, candidate);
      assert.notEqual(boot.managedUpdates, true);
      await pairOwner(pairing);
      telegram.deliver(privateMessage({ id: fixtureUid }, '/update dev'));
      const fallback = await wait(20_000, () =>
        telegram
          .messages()
          .find(
            ({ chatId, text }: { chatId: number; text: string }) =>
              chatId === fixtureUid && text.includes('puoi aggiornare Muffin dal terminale'),
          ),
      );
      assert.ok(fallback, 'unmanaged gateway did not return the terminal fallback');
      assert.equal(request(), undefined);
      assert.equal(provider.requests.length, 0);
      console.log(
        JSON.stringify({
          mode,
          candidate,
          tree,
          target,
          loopback: true,
          compiled: true,
          fallback: true,
        }),
      );
    } finally {
      foreground.kill('SIGTERM');
      const kill = setTimeout(() => foreground.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(kill);
    }
  } else {
    const runtime = process.env.XDG_RUNTIME_DIR;
    assert.ok(runtime && runtime === `/run/user/${process.getuid?.()}`);
    const unitDir = join(runtime, 'systemd', 'user');
    mkdirSync(unitDir, { recursive: true });
    const env = Object.entries({
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      MUFFIN_HOME: home,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      npm_config_cache: process.env.npm_config_cache,
      npm_config_offline: 'true',
      npm_config_userconfig: process.env.npm_config_userconfig,
      npm_config_globalconfig: process.env.npm_config_globalconfig,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    })
      .map(([name, value]) => {
        assert.ok(
          value && /^[A-Za-z0-9_./:-]+$/.test(value),
          `invalid fixture environment ${name}`,
        );
        return `Environment=${name}=${value}`;
      })
      .join('\n');

    // The drop-in affects only update fixture units in this disposable user manager.
    const dropInDir = join(unitDir, 'muffin-update-.service.d');
    mkdirSync(dropInDir);
    dropIn = dropInDir;
    writeFileSync(join(dropIn, 'fixture.conf'), `[Service]\n${env}\n`, { flag: 'wx' });
    const gatewayPath = join(unitDir, gatewayUnit);
    writeFileSync(
      gatewayPath,
      `[Service]\nType=exec\nExecStart=${launcher} gateway run\nWorkingDirectory=${home}\n${env}\n`,
      { flag: 'wx' },
    );
    unitFile = gatewayPath;
    control('daemon-reload');
    control('start', gatewayUnit);
    assert.equal(control('show', '--property=FragmentPath', '--value', gatewayUnit), unitFile);

    const oldBoot = await wait(30_000, async () => {
      const boot = await readGatewayBoot(home, 250);
      return boot?.ready ? boot : undefined;
    });
    assert.ok(
      oldBoot?.verifiedBuild && oldBoot.managedUpdates,
      'native dispatcher never became ready',
    );
    assert.equal(oldBoot.codeSha, candidate);
    assert.equal(realpathSync(oldBoot.home), home);
    const oldGateway = sample(gatewayUnit);
    assert.ok(oldGateway);
    assert.equal(oldGateway.pid, oldBoot.pid);

    await pairOwner(pairing);
    telegram.deliver(privateMessage({ id: fixtureUid }, '/update dev'));
    const admitted = await wait(30_000, request);
    assert.ok(
      admitted && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(admitted.id),
      'update request not recorded',
    );
    const requestUnit = `muffin-update-${admitted.id}.service`;
    workerUnit = requestUnit;

    // systemd-run --collect may unload the worker as soon as it completes.
    // Capture its identity while it spans the two gateway invocations.
    let firstWorker: Snapshot | undefined;
    const overlap = await wait(9 * 60_000, () => {
      const row = request();
      assert.ok(row && row.state !== 'failed', 'update failed before handoff');
      const gateway = sample(gatewayUnit);
      if (!gateway) return undefined;
      const worker = sample(requestUnit);
      if (firstWorker && worker) {
        assert.equal(worker.invocation_id, firstWorker.invocation_id, 'worker was relaunched');
        assert.equal(worker.pid, firstWorker.pid, 'worker PID changed before completion');
      }
      if (gateway.pid === oldGateway.pid) {
        if (worker && sample(gatewayUnit)?.pid === oldGateway.pid) firstWorker ??= worker;
        return undefined;
      }
      if (worker && firstWorker) return { gateway, worker, firstWorker };
      if (row.state === 'succeeded') throw new Blocked('native worker overlap was not observed');
      return undefined;
    });
    if (!overlap) throw new Blocked('native worker overlap was not observed before deadline');
    assert.equal(overlap.firstWorker.cgroup, overlap.worker.cgroup);
    assert.notEqual(overlap.worker.cgroup, oldGateway.cgroup);
    assert.notEqual(overlap.worker.cgroup, overlap.gateway.cgroup);
    console.log(
      JSON.stringify({
        gateway_before: oldGateway,
        gateway_after: overlap.gateway,
        worker_before: overlap.firstWorker,
        worker_after: overlap.worker,
      }),
    );

    const newBoot = await wait(30_000, async () => {
      const boot = await readGatewayBoot(home, 250);
      return boot?.ready ? boot : undefined;
    });
    assert.ok(newBoot?.verifiedBuild && newBoot.managedUpdates);
    assert.equal(newBoot.pid, overlap.gateway.pid);
    assert.equal(newBoot.codeSha, target);
    const resolvedLauncher = realpathSync(launcher);
    const launcherSha = readInstalledBuildSha(dirname(resolvedLauncher));
    const launcherTree = invoke('git', [
      '-C',
      dirname(resolvedLauncher),
      'rev-parse',
      'HEAD^{tree}',
    ]);
    const finalText = 'Aggiornamento completato. Muffin è ripartito con la nuova versione.';
    const delivered = () =>
      telegram.messages().filter(({ text }: { text: string }) => text === finalText);
    // Completion and delivery come from the reopened store and loopback capture,
    // which remain available after systemd has collected the worker unit.
    const row = await wait(30_000, () => {
      const record = request();
      if (record?.state === 'failed') throw new Error('native update failed');
      return record?.notice === 'sent' && delivered().length > 0 ? record : undefined;
    });
    assert.ok(row, 'durable completion or loopback delivery absent');
    assert.equal(row.id, admitted.id);
    assert.equal(row.target_sha, target);
    assert.equal(row.launch_attempts, 1);
    assert.equal(row.restart_requested, 1);

    // The dispatcher repeats every two seconds. Keep the endpoint live across two more passes.
    await sleep(4_500);
    assert.equal(provider.requests.length, 0);
    const reopened = request();
    assert.deepEqual(reopened, row);
    const deliveries = delivered();
    const summary = {
      mode: 'linux-user-systemd',
      request_id: row.id,
      candidate: { sha: candidate, tree },
      target_sha: target,
      target_tree: tree,
      gateway_before: { ...oldGateway, code_sha: candidate },
      gateway_after: {
        ...overlap.gateway,
        ready: newBoot.ready,
        verified_build: newBoot.verifiedBuild,
        code_sha: newBoot.codeSha,
        launcher_sha: launcherSha,
        launcher_tree: launcherTree,
        readback_pid: newBoot.pid,
        fixture_home_matches: realpathSync(newBoot.home) === home,
      },
      worker_before: overlap.firstWorker,
      worker_after: overlap.worker,
      delivery: {
        transport: 'loopback-fixture',
        request_id: row.id,
        request_state: row.state,
        persisted_state: row.notice,
        count_after_repeat: deliveries.length,
        same_origin:
          row.direct_address === String(fixtureUid) &&
          deliveries.every(({ chatId }: { chatId: number }) => chatId === fixtureUid),
      },
    };
    writeFileSync(output, JSON.stringify(summary), { flag: 'wx' });
  }
} catch (error) {
  if (!(error instanceof Blocked)) throw error;
  console.error(`BLOCKED: ${error.message}`);
  process.exitCode = 2;
} finally {
  try {
    if (unitFile) {
      // Stop the dispatcher first, then only the known fixture worker.
      control('stop', gatewayUnit);
      if (workerUnit && sample(workerUnit)) control('stop', workerUnit);
    }
  } finally {
    if (unitFile) rmSync(unitFile);
    if (dropIn) {
      rmSync(join(dropIn, 'fixture.conf'), { force: true });
      rmdirSync(dropIn);
    }
    try {
      if (unitFile || dropIn) control('daemon-reload');
    } finally {
      await Promise.all([telegram.close(), provider.close()]);
    }
  }
}
