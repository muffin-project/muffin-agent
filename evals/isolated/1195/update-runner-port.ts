import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { SERVICE_NAME } from '../../../core/gateway/unit.js';
import { isUpdateRequestId } from '../../../core/maintenance/update-requests.js';
import type { OwnedUpdateFixturePort } from './update-fixture-transport.js';
import {
  configureFixtureWorker,
  holdFixtureWorkerLaunch,
  queuedFixtureRequest,
} from './update-worker-scope.js';

const run = promisify(execFile);
const gateway = `${SERVICE_NAME}.service`;
const workerPrefix = 'muffin-update-';
const invocationPattern = /^[a-f0-9]{32}$/;
const helper = fileURLToPath(new URL('./update-runner-helper.py', import.meta.url));
type Lease = Parameters<OwnedUpdateFixturePort['start']>[0];

function instanceFromUnit(unit: string): string | null {
  const id = unit.slice(workerPrefix.length, -'.service'.length);
  return unit === `${workerPrefix}${id}.service` && isUpdateRequestId(id) ? id : null;
}

/** The #1195 port owns one runtime slot and workers from one private request journal. */
export function ownedRunnerPort(lease: Lease): OwnedUpdateFixturePort {
  const { root, manager, id } = lease;
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.equal(process.env.GITHUB_JOB, 'accettazione-shard');
  assert.ok(['pull_request', 'merge_group'].includes(process.env.GITHUB_EVENT_NAME ?? ''));
  assert.equal(manager.uid, process.getuid?.());
  assert.equal(manager.runtime, process.env.XDG_RUNTIME_DIR);
  assert.equal(realpathSync(root), root);
  assert.equal(lstatSync(root).uid, manager.uid);
  assert.equal(lstatSync(root).mode & 0o777, 0o700);
  assert.match(id, invocationPattern);
  for (const path of [root, helper]) assert.match(path, /^\/[A-Za-z0-9_./-]+$/);

  const unitDir = join(manager.runtime, 'systemd/user');
  const gatewayFile = join(unitDir, gateway);
  const arm = join(root, 'restart-armed');
  const entered = join(root, 'restart-entered');
  const released = join(root, 'restart-released');
  const env = { LC_ALL: 'C', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: manager.runtime };
  const files = new Map<string, { dev: number; ino: number }>();
  let workerSettings: string | undefined;
  let workerDropIn: string | undefined;
  let scopedRequest: string | undefined;
  let createdUnitDir = false;

  const checkLease = (actual: Lease) => assert.deepEqual(actual, lease);
  const ctl = (...args: string[]) =>
    run('/usr/bin/systemctl', ['--user', '--no-pager', ...args], { env, timeout: 30_000 });

  const journal = join(root, 'muffin-home/maintenance/update-requests.sqlite');
  function openJournal(readonly: boolean) {
    assert.equal(realpathSync(journal), journal);
    const file = lstatSync(journal);
    assert.ok(file.isFile() && file.uid === manager.uid, 'Foreign fixture journal');
    return new Database(journal, { readonly, fileMustExist: true });
  }

  function receipt() {
    if (!existsSync(journal)) return null;
    const db = openJournal(true);
    try {
      const rows = db.prepare('SELECT id, state, restart_requested FROM update_requests').all() as {
        id: string;
        state: string;
        restart_requested: number;
      }[];
      assert.ok(rows.length < 2);
      return rows[0] ?? null;
    } finally {
      db.close();
    }
  }

  async function show(unit: string) {
    const fields = [
      'LoadState',
      'ActiveState',
      'FragmentPath',
      'MainPID',
      'InvocationID',
      'ControlGroup',
      'DropInPaths',
      'WorkingDirectory',
    ];
    let raw: string;
    try {
      ({ stdout: raw } = await ctl('show', '--all', '--property', fields.join(','), '--', unit));
    } catch (error) {
      const failure = error as { code?: number; stdout?: string };
      if (failure.code !== 1 || !failure.stdout) throw error;
      raw = failure.stdout;
      assert.match(raw, /^LoadState=not-found$/m);
    }
    const values = new Map(
      raw
        .trimEnd()
        .split('\n')
        .map((line) => {
          const equals = line.indexOf('=');
          assert.ok(equals > 0);
          return [line.slice(0, equals), line.slice(equals + 1)] as const;
        }),
    );
    for (const field of fields) assert.ok(values.has(field), `Missing unit property ${field}`);
    return values;
  }

  function writeOwned(path: string, content: string) {
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
    files.set(path, lstatSync(path));
  }

  function assertOwned(path: string) {
    const original = files.get(path);
    assert.ok(original, 'Fixture never created this file');
    const current = lstatSync(path);
    assert.ok(current.isFile() && current.dev === original.dev && current.ino === original.ino);
  }

  async function observe(actual: Lease, unit: string) {
    checkLease(actual);
    const requested = instanceFromUnit(unit);
    assert.ok(unit === gateway || (requested !== null && scopedRequest === requested));
    const value = await show(unit);
    if (value.get('LoadState') === 'not-found' && value.get('ActiveState') === 'inactive')
      return null;
    assert.equal(value.get('LoadState'), 'loaded');
    const fragment =
      unit === gateway ? gatewayFile : join(manager.runtime, 'systemd/transient', unit);
    assert.equal(value.get('FragmentPath'), fragment);
    if (unit === gateway) {
      assertOwned(gatewayFile);
    } else {
      assert.ok(workerDropIn);
      const exactDropIn = join(workerDropIn, '1195-fixture.conf');
      assertOwned(exactDropIn);
      assert.ok(value.get('DropInPaths')?.split(/\s+/).includes(exactDropIn));
    }
    assert.equal(value.get('WorkingDirectory'), join(root, 'muffin-home'));
    const pid = Number(value.get('MainPID'));
    if (pid === 0 && ['inactive', 'failed', 'activating'].includes(value.get('ActiveState') ?? ''))
      return null;
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    const invocation_id = value.get('InvocationID') ?? '';
    assert.match(invocation_id, invocationPattern);
    const cgroup = value.get('ControlGroup') ?? '';
    const processDir = `/proc/${pid}`;
    assert.equal(lstatSync(processDir).uid, manager.uid);
    const processEnv = readFileSync(join(processDir, 'environ'), 'utf8').split('\0');
    assert.ok(
      processEnv.includes(`MUFFIN_1195_LEASE=${id}`) &&
        processEnv.includes(`INVOCATION_ID=${invocation_id}`),
    );
    assert.ok(
      readFileSync(join(processDir, 'cgroup'), 'utf8').split('\n').includes(`0::${cgroup}`),
    );
    return { unit, pid, invocation_id, uid: manager.uid, cgroup, fragment, leaseId: id };
  }

  async function waitFor<T>(limit: number, poll: () => Promise<T | null>): Promise<T> {
    const deadline = performance.now() + limit;
    do {
      const value = await poll();
      if (value !== null) return value;
      await pause(50);
    } while (performance.now() < deadline);
    throw new Error('Scoped fixture observation timed out');
  }

  return {
    async start(actual, input) {
      checkLease(actual);
      assert.equal(input.launcher, join(root, 'bin/muffin'));
      assert.equal(input.home, join(root, 'muffin-home'));
      assert.equal((await show(gateway)).get('LoadState'), 'not-found');
      assert.equal(
        (
          await ctl('list-units', '--all', '--plain', '--no-legend', `${workerPrefix}*.service`)
        ).stdout.trim(),
        '',
      );
      assert.ok(
        !existsSync(gatewayFile) && !existsSync(join(unitDir, `${workerPrefix}.service.d`)),
      );
      // Stage environment for the gateway and, after admission, its exact worker.
      const settings =
        [
          'HOME',
          'XDG_CONFIG_HOME',
          'MUFFIN_HOME',
          'PATH',
          'TMPDIR',
          'XDG_RUNTIME_DIR',
          'npm_config_cache',
          'npm_config_offline',
          'npm_config_userconfig',
          'npm_config_globalconfig',
          'npm_config_audit',
          'npm_config_fund',
          'GIT_CONFIG_GLOBAL',
          'GIT_CONFIG_SYSTEM',
          'GIT_TERMINAL_PROMPT',
        ]
          .map((key) => {
            const value = input.env[key] ?? '';
            assert.match(value, /^[A-Za-z0-9_./:-]+$/);
            return `Environment=${key}=${value}\n`;
          })
          .join('') + `Environment=MUFFIN_1195_LEASE=${id}\n`;
      if (!existsSync(unitDir)) {
        mkdirSync(unitDir);
        createdUnitDir = true;
      }
      assert.equal(realpathSync(unitDir), unitDir);
      workerSettings = `[Service]\n${settings}WorkingDirectory=${input.home}\nRuntimeMaxSec=600\n`;
      writeOwned(
        gatewayFile,
        `[Service]\nType=exec\nWorkingDirectory=${input.home}\n` +
          `ExecStartPre=/usr/bin/python3 -I -B ${helper} hold ${root}\n` +
          `ExecStart=${input.launcher} gateway run\nRuntimeMaxSec=900\n${settings}`,
      );
      await ctl('daemon-reload');
      await ctl('start', '--', gateway);
    },
    observe,
    async hold(actual, first, origin) {
      checkLease(actual);
      assert.deepEqual(first, await observe(actual, gateway));
      const db = openJournal(false);
      try {
        holdFixtureWorkerLaunch(db);
      } finally {
        db.close();
      }
      writeOwned(arm, first.invocation_id);
      return {
        entered: async (limit) => {
          const deadline = performance.now() + limit;
          const journal = openJournal(false);
          try {
            await waitFor(Math.min(limit, 30_000), () =>
              Promise.resolve(queuedFixtureRequest(journal, origin)),
            );
            scopedRequest = await configureFixtureWorker(
              journal,
              origin,
              unitDir,
              async (unit, directory) => {
                assert.deepEqual(first, await observe(actual, gateway));
                const slot = await show(unit);
                assert.equal(slot.get('LoadState'), 'not-found');
                assert.equal(slot.get('ActiveState'), 'inactive');
                assert.ok(workerSettings);
                mkdirSync(directory);
                workerDropIn = directory;
                writeOwned(join(directory, '1195-fixture.conf'), workerSettings);
                await ctl('daemon-reload');
              },
            );
          } finally {
            journal.close();
          }
          return waitFor(Math.max(0, deadline - performance.now()), async () => {
            if (!existsSync(entered)) return null;
            const invocation_id = readFileSync(entered, 'utf8');
            assert.match(invocation_id, invocationPattern);
            const state = await show(gateway);
            assert.equal(state.get('FragmentPath'), gatewayFile);
            assert.equal(state.get('InvocationID'), invocation_id);
            const row = receipt();
            if (!row || row.state !== 'pending_restart' || row.restart_requested !== 1) return null;
            assert.equal(row.id, scopedRequest);
            return {
              uid: manager.uid,
              leaseId: id,
              gatewayUnit: gateway,
              previousInvocation: first.invocation_id,
              requestId: row.id,
              invocation_id,
            };
          });
        },
        async release() {
          writeOwned(released, 'release');
        },
      };
    },
    async interruptIfCurrent(actual, worker, barrier) {
      checkLease(actual);
      const row = receipt();
      if (
        barrier.leaseId !== id ||
        barrier.uid !== manager.uid ||
        barrier.gatewayUnit !== gateway ||
        row?.id !== barrier.requestId ||
        row.state !== 'pending_restart' ||
        row.restart_requested !== 1 ||
        instanceFromUnit(worker.unit) !== row.id ||
        existsSync(released) ||
        readFileSync(entered, 'utf8') !== barrier.invocation_id
      )
        return false;
      assertOwned(gatewayFile);
      const gatewayState = await show(gateway);
      if (
        gatewayState.get('InvocationID') !== barrier.invocation_id ||
        gatewayState.get('FragmentPath') !== gatewayFile
      )
        return false;
      if (JSON.stringify(await observe(actual, worker.unit)) !== JSON.stringify(worker))
        return false;
      await run(
        '/usr/bin/python3',
        [
          '-I',
          '-B',
          helper,
          'interrupt',
          root,
          id,
          String(manager.pid),
          row.id,
          String(worker.pid),
          worker.invocation_id,
          worker.cgroup,
          barrier.invocation_id,
        ],
        { env, timeout: 8_000 },
      );
      await waitFor(10_000, async () => {
        const state = await show(worker.unit);
        return state.get('LoadState') === 'not-found' && state.get('ActiveState') === 'inactive'
          ? true
          : null;
      });
      return true;
    },
    async stop(actual) {
      checkLease(actual);
      if (files.has(gatewayFile)) {
        assertOwned(gatewayFile);
        const state = await show(gateway);
        if (state.get('LoadState') !== 'not-found') {
          assert.equal(state.get('FragmentPath'), gatewayFile);
          await ctl('stop', '--', gateway);
        }
      }
      if (scopedRequest !== undefined) {
        const unit = `${workerPrefix}${scopedRequest}.service`;
        if (await observe(actual, unit)) await ctl('stop', '--', unit);
      }
      for (const file of files.keys()) {
        assertOwned(file);
        unlinkSync(file);
      }
      if (workerDropIn !== undefined) rmdirSync(workerDropIn);
      if (createdUnitDir) rmdirSync(unitDir);
      if (files.has(gatewayFile)) {
        await ctl('daemon-reload');
        assert.equal((await show(gateway)).get('LoadState'), 'not-found');
      }
    },
  };
}
