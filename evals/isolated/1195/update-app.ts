import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { readGatewayBoot } from '../../../core/gateway/control-socket.js';
import {
  readInstalledBuildSha,
  writeInstalledBuildSha,
} from '../../../core/gateway/installed-build.js';
import { updateOwnerIsCurrent } from '../../../core/maintenance/update-owner.js';
import { isUpdateRequestId } from '../../../core/maintenance/update-requests.js';
import {
  type FixtureProcess,
  type FixtureWorker,
  interruptAtNextStart,
} from '../../acceptance/native-update-adapter.js';
import { startFakeProvider } from '../../acceptance/provider.js';
import { privateMessage, startFakeTelegram } from '../../acceptance/telegram.js';
import type { FixtureUpdateOrigin } from './update-worker-scope.js';

type ServiceSnapshot = FixtureProcess & { cgroup: string };
type WorkerSnapshot = FixtureWorker & { cgroup: string };
type HeldStartWitness = { gatewayUnit: string; requestId: string; invocation_id: string };

/**
 * Only A0 owns the disposable manager, service definitions and exact-unit cleanup.
 * A probe must throw on an unknown state. Null means confirmed inactive or absent.
 */
export type UpdateAppSupervisor = {
  startGateway(input: { launcher: string; home: string; env: NodeJS.ProcessEnv }): Promise<void>;
  gateway(): Promise<ServiceSnapshot | null>;
  worker(id: string): Promise<WorkerSnapshot | null>;
  holdNextGatewayStart(origin: FixtureUpdateOrigin): Promise<{
    entered(timeoutMs: number): Promise<HeldStartWitness>;
    release(): Promise<void>;
  }>;
  interruptWorkerIfCurrent(worker: FixtureWorker): Promise<boolean>;
  stop(): Promise<void>;
};

type Installation = {
  root: string;
  candidate: string;
  tree: string;
  target: string;
  env: NodeJS.ProcessEnv;
};

export type AttestedUpdateManager = Readonly<{ uid: number; pid: number; runtime: string }>;

type UpdateAppMode =
  | { kind: 'fallback' }
  | {
      kind: 'success' | 'interrupted';
      a0Checkout: string;
      supervisor: (manager: AttestedUpdateManager) => UpdateAppSupervisor;
    };

/** The invoking acceptance job must propagate this status without running or retrying a case. */
export class UpdateAppBlocked extends Error {
  readonly exitCode = 2;
}

type Receipt = {
  id: string;
  state: string;
  target_sha: string | null;
  direct_address: string;
  restart_requested: number;
  launch_attempts: number;
  notice: string;
};

const owner = { id: 7001195, name: 'Fixture owner' };
const successText = 'Aggiornamento completato. Muffin è ripartito con la nuova versione.';
const marker = 'A marker from the pre-existing update Home.\n';

export async function attestNativeManager(
  a0Checkout: string,
  env: NodeJS.ProcessEnv,
): Promise<AttestedUpdateManager> {
  const cwd = realpathSync(a0Checkout);
  const entry = join(cwd, 'evals', 'acceptance', 'native-systemd-fixture.ts');
  const run = promisify(execFile);
  let stdout: string;
  try {
    ({ stdout } = await run(process.execPath, ['--import', 'tsx', entry, 'native-attest'], {
      cwd,
      timeout: 30_000,
    }));
  } catch (error) {
    const result = error as { code?: number; stderr?: string };
    if (result.code === 2) {
      throw new UpdateAppBlocked(result.stderr?.trim() || 'BLOCKED: A0 did not attest the manager');
    }
    throw error;
  }
  const uid = process.getuid?.();
  assert.ok(uid !== undefined && uid > 0);
  const witness = new RegExp(`^ATTESTED: manager_uid=${uid} manager_pid=([1-9][0-9]*) `).exec(
    stdout,
  );
  assert.ok(witness, 'A0 manager identity missing');
  const pid = Number(witness[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  const runtime = `/run/user/${uid}`;
  assert.equal(env.XDG_RUNTIME_DIR, runtime, 'Fixture must use the attested runtime');
  assert.ok(
    !env.DBUS_SESSION_BUS_ADDRESS && !env.SYSTEMCTL_FORCE_BUS,
    'Fixture must use the attested direct manager transport',
  );
  process.stdout.write(stdout);
  return { uid, pid, runtime };
}

async function waitFor<T>(
  description: string,
  timeoutMs: number,
  read: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(`Timed out: ${description}`);
}

function runCLI(launcher: string, cwd: string, home: string, env: NodeJS.ProcessEnv) {
  return (args: string[], input = '') =>
    new Promise<string>((resolve, reject) => {
      const child = spawn(launcher, args, { cwd, env: { ...env, MUFFIN_HOME: home } });
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (text: string) => (output += text));
      child.stderr.setEncoding('utf8').on('data', (text: string) => (output += text));
      child.on('error', reject);
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(output);
        else reject(new Error(`Fixture command ${args[0]} exited ${code}`));
      });
      child.stdin.on('error', reject);
      child.stdin.end(input);
    });
}

function fixtureRow(file: string): Receipt | undefined {
  if (!existsSync(file)) return undefined;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const rows = db.prepare('SELECT * FROM update_requests').all() as Receipt[];
    assert.ok(rows.length <= 1, 'One owner command must produce at most one receipt');
    return rows[0];
  } finally {
    db.close();
  }
}

export async function runUpdateAppCase(installation: Installation, mode: UpdateAppMode) {
  const manager =
    mode.kind === 'fallback' ? null : await attestNativeManager(mode.a0Checkout, installation.env);
  const supervisor = manager !== null && mode.kind !== 'fallback' ? mode.supervisor(manager) : null;
  const root = realpathSync(installation.root);
  const home = join(root, 'muffin-home');
  const checkout = join(root, 'installed');
  const origin = join(root, 'origin.git');
  const launcher = join(root, 'bin', 'muffin');
  const entry = join(checkout, 'dist', 'cli', 'main.js');
  const env: NodeJS.ProcessEnv = { ...installation.env, MUFFIN_HOME: home };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8' }).trim();
  assert.equal(realpathSync(home), home);
  assert.equal(realpathSync(checkout), checkout);
  assert.equal(realpathSync(launcher), entry);
  assert.equal(realpathSync(origin), origin);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), installation.candidate);
  assert.equal(git(checkout, 'rev-parse', 'HEAD^{tree}'), installation.tree);
  assert.equal(git(checkout, 'remote', 'get-url', 'origin'), origin);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/dev'), installation.target);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/dev^{tree}'), installation.tree);
  assert.notEqual(installation.candidate, installation.target);
  assert.equal(realpathSync(env.HOME ?? ''), join(root, 'account-home'));
  if (mode.kind !== 'fallback') assert.equal(env.npm_config_offline, 'true');
  const getReceipt = () => fixtureRow(join(home, 'maintenance', 'update-requests.sqlite'));
  assert.equal(getReceipt(), undefined, 'Each case requires a separate clean receipt store');

  writeInstalledBuildSha(join(checkout, 'dist'), installation.candidate);
  const telegram = await startFakeTelegram();
  const provider = await startFakeProvider({ main: [] });
  const cli = runCLI(launcher, checkout, home, env);
  let stop = async () => {};
  try {
    for (const url of [telegram.url, provider.baseUrl]) {
      assert.ok(['127.0.0.1', '[::1]'].includes(new URL(url).hostname));
    }
    await cli(
      ['init', '--provider', 'openai-compat', '--base-url', provider.baseUrl],
      'fixture-value',
    );
    await cli(['secret', 'set', 'telegram_token'], '123456:fixture-telegram');
    const enabled = await cli(['surface', 'enable', 'telegram', '--api-base', telegram.url]);
    await cli(['surface', 'default', 'cli']);
    const pairing = /\n\s{6}([A-Z0-9-]{4,})\n/.exec(enabled)?.[1];
    assert.ok(pairing, 'Fixture pairing code missing');
    const note = join(home, 'update-app-marker.txt');
    writeFileSync(note, marker, { flag: 'wx', mode: 0o600 });

    if (supervisor === null) {
      const child = spawn(launcher, ['gateway', 'run'], { cwd: checkout, env, stdio: 'ignore' });
      const exited = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      stop = async () => {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
        await exited;
        clearTimeout(timer);
      };
    } else {
      stop = () => supervisor.stop();
      await supervisor.startGateway({ launcher, home, env });
    }

    const boot = await waitFor('initial compiled gateway readiness', 30_000, async () => {
      const state = await readGatewayBoot(home, 250);
      return state?.ready ? state : undefined;
    });
    assert.equal(boot.codeSha, installation.candidate);
    assert.ok(boot.verifiedBuild);
    const origin = {
      surface: 'telegram',
      ownerId: String(owner.id),
      directAddress: String(owner.id),
    } as const;
    telegram.deliver(privateMessage(owner, pairing));
    await waitFor('persisted fixture owner pairing', 30_000, () =>
      updateOwnerIsCurrent(home, origin) ? true : undefined,
    );

    const dbFile = join(home, 'muffin.db');
    const db = new Database(dbFile, { fileMustExist: true });
    try {
      db.exec('CREATE TABLE update_fixture_marker (value TEXT NOT NULL)');
      db.prepare('INSERT INTO update_fixture_marker VALUES (?)').run(marker);
    } finally {
      db.close();
    }
    function assertExistingHome() {
      assert.equal(readFileSync(note, 'utf8'), marker);
      assert.ok(updateOwnerIsCurrent(home, origin));
      const reopened = new Database(dbFile, { readonly: true, fileMustExist: true });
      try {
        assert.deepEqual(reopened.prepare('SELECT value FROM update_fixture_marker').all(), [
          { value: marker },
        ]);
      } finally {
        reopened.close();
      }
      assert.equal(provider.requests.length, 0);
    }

    const command = privateMessage(owner, '/update dev');
    const ownReplies = () => telegram.messages().filter(({ chatId }) => chatId === owner.id);
    if (supervisor === null) {
      assert.notEqual(boot.managedUpdates, true);
      telegram.deliver(command);
      await waitFor('actual Telegram fallback', 20_000, () =>
        ownReplies().find(({ text }) => text.includes('dal terminale con `muffin update`')),
      );
      assert.equal(getReceipt(), undefined);
      assertExistingHome();
      return {
        mode: mode.kind,
        candidate: installation.candidate,
        ownerFallback: true,
        providerCalls: 0,
      };
    }

    assert.ok(boot.managedUpdates, 'The fixture manager did not activate the update dispatcher');
    const firstGateway = await supervisor.gateway();
    assert.ok(firstGateway);
    assert.equal(firstGateway.pid, boot.pid);
    const message = command.message as { message_id?: unknown } | undefined;
    assert.ok(typeof message?.message_id === 'number');
    // The loopback Telegram fixture advertises bot ID 42 through getMe.
    const gate = await supervisor.holdNextGatewayStart({
      ownerId: String(owner.id),
      eventId: `42:${owner.id}:${message.message_id}`,
    });
    let releasePromise: Promise<void> | undefined;
    const release = () => (releasePromise ??= Promise.resolve().then(() => gate.release()));
    const successReplies = () => telegram.messages().filter(({ text }) => text === successText);
    let waiting: Receipt;
    let worker: WorkerSnapshot;
    let held: HeldStartWitness;
    try {
      telegram.deliver(command);
      held = await gate.entered(9 * 60_000);
      waiting = await waitFor('durable restart intent with replacement held', 10_000, () => {
        const row = getReceipt();
        return row?.state === 'pending_restart' && row.restart_requested === 1 ? row : undefined;
      });
      assert.ok(isUpdateRequestId(waiting.id));
      assert.equal(held.gatewayUnit, firstGateway.unit);
      assert.equal(held.requestId, waiting.id);
      assert.ok(held.invocation_id && held.invocation_id !== firstGateway.invocation_id);
      assert.equal(waiting.target_sha, installation.target);
      assert.equal(waiting.launch_attempts, 1);
      const sampled = await supervisor.worker(waiting.id);
      assert.ok(sampled);
      worker = sampled;
      assert.equal(worker.requestId, waiting.id);
      assert.notEqual(worker.cgroup, firstGateway.cgroup);
      assert.notEqual((await readGatewayBoot(home, 250))?.codeSha, installation.target);
      assert.deepEqual(successReplies(), []);
      assertExistingHome();
      if (mode.kind === 'interrupted') {
        await interruptAtNextStart(
          { requestId: waiting.id, gatewayUnit: firstGateway.unit, workerUnit: worker.unit },
          {
            // The first gateway was observed before we armed the replacement barrier.
            observeGateway: async () => firstGateway,
            observeWorker: async () => (await supervisor.worker(waiting.id)) ?? undefined,
            // Reuse the armed barrier so the request cannot race another start.
            holdNextStart: async () => ({
              wait: async (signal) => {
                signal.throwIfAborted();
                return held;
              },
              release,
            }),
            interruptWorkerIfCurrent: async (identity) => {
              assert.equal(identity.pid, worker.pid);
              assert.equal(identity.invocation_id, worker.invocation_id);
              const stopped = await supervisor.interruptWorkerIfCurrent(identity);
              if (stopped) {
                assert.equal(await supervisor.worker(waiting.id), null);
                assert.equal(getReceipt()?.state, 'pending_restart');
                assert.deepEqual(successReplies(), []);
              }
              return stopped;
            },
          },
        );
      }
    } finally {
      await release();
    }

    let spanningWorker: ServiceSnapshot | null = null;
    const replacement = await waitFor(
      'replacement gateway with exact ready build',
      30_000,
      async () => {
        if (mode.kind === 'success') {
          const gateway = await supervisor.gateway();
          const running = await supervisor.worker(waiting.id);
          if (running && gateway && gateway.pid !== boot.pid) {
            assert.deepEqual(running, worker, 'Worker was replaced during the gateway restart');
            assert.notEqual(running.cgroup, gateway.cgroup);
            spanningWorker = running;
          }
        }
        const state = await readGatewayBoot(home, 250);
        return state?.ready && state.verifiedBuild && state.codeSha === installation.target
          ? state
          : undefined;
      },
    );
    if (mode.kind === 'success') {
      assert.ok(spanningWorker, 'Native worker overlap was not observed');
    }
    assert.notEqual(replacement.pid, boot.pid);
    assert.equal(realpathSync(replacement.home), home);
    const newGateway = await supervisor.gateway();
    assert.equal(newGateway?.pid, replacement.pid);
    assert.equal(newGateway?.invocation_id, held.invocation_id);
    const resolvedLauncher = realpathSync(launcher);
    assert.equal(readInstalledBuildSha(dirname(resolvedLauncher)), installation.target);
    assert.equal(git(dirname(resolvedLauncher), 'rev-parse', 'HEAD^{tree}'), installation.tree);

    const settled = await waitFor('persisted and delivered native result', 30_000, () => {
      const row = getReceipt();
      if (row?.state === 'failed') throw new Error('Native update failed');
      return row?.notice === 'sent' && successReplies().length > 0 ? row : undefined;
    });
    assert.equal(settled.id, waiting.id);
    assert.equal(settled.state, 'succeeded');
    assert.equal(settled.target_sha, installation.target);
    assert.equal(settled.launch_attempts, 1);
    assert.equal(settled.restart_requested, 1);
    assert.equal(settled.direct_address, String(owner.id));
    telegram.deliver(command);
    await delay(4_500);
    assert.deepEqual(getReceipt(), settled);
    assert.deepEqual(
      successReplies().map(({ chatId }) => chatId),
      [owner.id],
    );
    assertExistingHome();
    return {
      mode: mode.kind,
      candidate: installation.candidate,
      target: installation.target,
      tree: installation.tree,
      beforePid: boot.pid,
      afterPid: replacement.pid,
      worker,
      requestId: settled.id,
      deliveries: successReplies().length,
      homePreserved: true,
    };
  } finally {
    try {
      await stop();
    } finally {
      await Promise.all([telegram.close(), provider.close()]);
    }
  }
}
