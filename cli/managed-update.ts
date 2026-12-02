import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from '../core/config/config.js';
import { ensurePrivateDir } from '../core/config/private-fs.js';
import { openDb } from '../core/db/open.js';
import { readGatewayBoot } from '../core/gateway/control-socket.js';
import { readInstalledBuildSha } from '../core/gateway/installed-build.js';
import { SERVICE_NAME } from '../core/gateway/unit.js';
import {
  type DeliverUpdateResult,
  deliverUpdateResults,
} from '../core/maintenance/update-notify.js';
import { updateOwnerIsCurrent } from '../core/maintenance/update-owner.js';
import { type SubmitUpdate, UpdateRequestStore } from '../core/maintenance/update-requests.js';
import { executeUpdateRequest } from '../core/maintenance/update-worker.js';
import {
  acquireUpdateLifecycle,
  findCheckoutRoot,
  restartCommand,
  restartSupervisedGateway,
  run,
  runningInContainerImage,
  runUpdate,
} from './update.js';

const SYSTEMCTL = '/usr/bin/systemctl';
const SYSTEMD_RUN = '/usr/bin/systemd-run';
const SERVICE = `${SERVICE_NAME}.service`;
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PROBE_MS = 2_000;

export type ManagedInstallation = {
  pid: number;
  launcher: string;
  entry: string;
  codeSha: string;
};

export type RunSupervisor = typeof run;

function properties(raw: string): Map<string, string> {
  return new Map(
    raw.split('\n').flatMap((line): [string, string][] => {
      const equals = line.indexOf('=');
      return equals < 0 ? [] : [[line.slice(0, equals), line.slice(equals + 1)]];
    }),
  );
}

/** Verify the standard user-unit's current process and the actual launcher it executes. */
export function readManagedLinuxInstallation(
  home: string,
  pid: number,
  runCommand: RunSupervisor = run,
): ManagedInstallation | null {
  try {
    const result = runCommand(
      SYSTEMCTL,
      [
        '--user',
        'show',
        SERVICE,
        '--property=MainPID',
        '--property=ActiveState',
        '--property=LoadState',
        '--property=ExecStart',
      ],
      home,
      PROBE_MS,
    );
    if (result.status !== 0) return null;
    const unit = properties(result.stdout);
    if (
      unit.get('MainPID') !== String(pid) ||
      unit.get('LoadState') !== 'loaded' ||
      !['active', 'activating'].includes(unit.get('ActiveState') ?? '')
    ) {
      return null;
    }
    const exec = /^\{ path=([^;]+) ; argv\[\]=([^;]+) ;/.exec(unit.get('ExecStart') ?? '');
    const launcher = exec?.[1];
    if (
      launcher === undefined ||
      !isAbsolute(launcher) ||
      !['muffin', 'muffin-agent'].includes(basename(launcher)) ||
      exec?.[2] !== `${launcher} gateway run` ||
      !lstatSync(launcher).isSymbolicLink()
    ) {
      return null;
    }
    return inspectManagedLauncher(launcher, pid, runCommand);
  } catch {
    return null;
  }
}

export function inspectManagedLauncher(
  launcher: string,
  pid: number,
  runCommand: RunSupervisor = run,
): ManagedInstallation | null {
  try {
    if (
      !isAbsolute(launcher) ||
      !['muffin', 'muffin-agent'].includes(basename(launcher)) ||
      !lstatSync(launcher).isSymbolicLink()
    )
      return null;
    const entry = realpathSync(launcher);
    const cliDir = dirname(entry);
    if (
      basename(entry) !== 'main.js' ||
      basename(cliDir) !== 'cli' ||
      basename(dirname(cliDir)) !== 'dist' ||
      findCheckoutRoot(cliDir, (args, cwd) => runCommand('git', args, cwd)) === null
    )
      return null;
    const codeSha = readInstalledBuildSha(cliDir);
    return codeSha === null ? null : { pid, launcher, entry, codeSha };
  } catch {
    return null;
  }
}

export function isUpdateRequestId(id: string): boolean {
  return UUID.test(id);
}
function openRequests(home: string): { store: UpdateRequestStore; close: () => void } {
  const dir = join(home, 'maintenance');
  if (!ensurePrivateDir(dir)) throw new Error('La directory di manutenzione non è privata.');
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new Error('La directory di manutenzione non appartiene a questa installazione.');
  }
  const file = join(dir, 'update-requests.sqlite');
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing !== undefined && (!existing.isFile() || existing.uid !== process.getuid?.())) {
    throw new Error('Il registro di aggiornamento non appartiene a questa installazione.');
  }
  const db = openDb(file);
  try {
    return { store: new UpdateRequestStore(db), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

function platformAvailable(platform: NodeJS.Platform): boolean {
  return platform === 'linux' && !runningInContainerImage();
}

async function observeManagedInstallation(
  home: string,
  pid?: number,
  requireDispatcher = false,
): Promise<ManagedInstallation | null> {
  const boot = await readGatewayBoot(home, PROBE_MS);
  if (
    boot === null ||
    !boot.ready ||
    !boot.verifiedBuild ||
    boot.codeSha === null ||
    (pid !== undefined && boot.pid !== pid) ||
    (requireDispatcher && boot.managedUpdates !== true)
  )
    return null;
  try {
    if (realpathSync(boot.home) !== realpathSync(home)) return null;
  } catch {
    return null;
  }
  const installation = readManagedLinuxInstallation(home, boot.pid);
  return installation?.codeSha === boot.codeSha ? installation : null;
}

function workerUnit(id: string): string {
  return `muffin-update-${id}.service`;
}

/** A transient service leaves the gateway's cgroup before it requests its replacement. */
export function managedWorkerArgv(home: string, entry: string, node: string, id: string): string[] {
  if (!UUID.test(id)) throw new Error('Invalid update request identifier');
  return [
    '--user',
    '--collect',
    `--unit=${workerUnit(id)}`,
    '--property=Type=exec',
    `--setenv=MUFFIN_HOME=${home}`,
    '--',
    node,
    join(dirname(entry), 'managed-update-entry.js'),
    id,
  ];
}

function workerState(home: string, id: string): 'active' | 'stopped' | 'unknown' {
  const outcome = run(
    SYSTEMCTL,
    ['--user', 'show', workerUnit(id), '--property=LoadState', '--property=ActiveState'],
    home,
    PROBE_MS,
  );
  const unit = properties(outcome.stdout);
  const loaded = unit.get('LoadState');
  const active = unit.get('ActiveState');
  if (loaded === 'not-found' && active === 'inactive') return 'stopped';
  if (outcome.status !== 0 || loaded !== 'loaded') return 'unknown';
  if (active === 'failed' || active === 'inactive') return 'stopped';
  return ['active', 'activating', 'deactivating', 'reloading'].includes(active ?? '')
    ? 'active'
    : 'unknown';
}

async function readInstalledAndRunning(home: string, launcher: string) {
  let activeLauncherSha: string | null = null;
  try {
    activeLauncherSha = readInstalledBuildSha(dirname(realpathSync(launcher)));
  } catch {
    // A missing binding cannot settle a partially executed update.
  }
  const boot = await readGatewayBoot(home, PROBE_MS);
  let runningReadySha: string | null = null;
  try {
    if (boot?.ready && boot.verifiedBuild && realpathSync(boot.home) === realpathSync(home)) {
      runningReadySha = boot.codeSha;
    }
  } catch {
    // A stale or inaccessible Home is not a verified observation.
  }
  return { activeLauncherSha, runningReadySha };
}

export async function runManagedUpdateWorker(home: string, id: string): Promise<number> {
  if (!platformAvailable(process.platform) || !UUID.test(id)) return 78;
  const installation = await observeManagedInstallation(home);
  if (installation === null || dirname(installation.entry) !== MODULE_DIR) return 1;
  const release = await acquireUpdateLifecycle(MODULE_DIR);
  let requests: ReturnType<typeof openRequests> | undefined;
  try {
    requests = openRequests(home);
    const { store } = requests;
    await executeUpdateRequest(store, id, {
      ownerIsCurrent: (origin) => updateOwnerIsCurrent(home, origin),
      observeInstallation: () => readInstalledAndRunning(home, installation.launcher),
      install: (channel, beforeApply) =>
        runUpdate({
          home,
          channel,
          managed: {
            launcher: installation.launcher,
            beforeApply,
            beforeFlip: () => {
              const current = store.byId(id);
              const live = readManagedLinuxInstallation(home, installation.pid);
              if (
                current?.state !== 'running' ||
                !updateOwnerIsCurrent(home, current.origin) ||
                live?.entry !== installation.entry
              ) {
                throw new Error(
                  'Il proprietario o il servizio che ha chiesto l’aggiornamento è cambiato.',
                );
              }
            },
          },
        }),
      restart: async (targetSha) => {
        const outcome = await restartSupervisedGateway(home, restartCommand('linux'), {
          expectedSha: targetSha,
        });
        return outcome.restarted ? targetSha : null;
      },
    });
    const state = requests.store.byId(id)?.state;
    return state === 'succeeded' || state === 'unchanged' ? 0 : 1;
  } finally {
    requests?.close();
    release();
  }
}

/** A REPL can enqueue only when the verified gateway can dispatch the same durable queue. */
export async function openManagedReplUpdates(home: string): Promise<{
  submit: SubmitUpdate;
  close: () => void;
  results: (deliver: DeliverUpdateResult) => Promise<void>;
} | null> {
  if (
    !platformAvailable(process.platform) ||
    (await observeManagedInstallation(home, undefined, true)) === null
  )
    return null;
  const { store, close } = openRequests(home);
  return {
    submit: (origin, channel) => store.submit(origin, channel),
    results: (deliver) => deliverUpdateResults(store, true, deliver),
    close,
  };
}

/** The gateway consumes durable requests; an unsupervised process serves no write route. */
export function startManagedGatewayUpdates(
  home: string,
  pid: number,
  log: (line: string) => void,
): {
  submit: SubmitUpdate;
  stop: () => void;
  attachDelivery: (deliver: DeliverUpdateResult) => void;
} | null {
  if (!platformAvailable(process.platform)) return null;
  const installation = readManagedLinuxInstallation(home, pid);
  if (installation === null || dirname(installation.entry) !== MODULE_DIR) return null;
  const { store, close } = openRequests(home);
  let dispatching = false;
  let stopping = false;
  let deliver: DeliverUpdateResult | undefined;
  const pass = async (): Promise<void> => {
    if (dispatching || stopping) return;
    dispatching = true;
    try {
      if (deliver !== undefined) await deliverUpdateResults(store, false, deliver);
      if (stopping) return;
      const receipt = store.active();
      if (receipt === null) return;
      const state = workerState(home, receipt.id);
      if (state !== 'stopped') return;
      if (receipt.state !== 'queued') {
        const observed = await readInstalledAndRunning(home, installation.launcher);
        if (!stopping) store.recoverStoppedWorker(receipt.id, observed);
        return;
      }
      if ((await observeManagedInstallation(home, pid)) === null || stopping) return;
      if (!updateOwnerIsCurrent(home, receipt.origin)) {
        store.fail(receipt.id);
        return;
      }
      if (!store.reserveLaunch(receipt.id)) {
        store.fail(receipt.id);
        log('Aggiornamento: il supervisore non ha avviato il lavoro dopo più tentativi.');
        return;
      }
      const result = run(
        SYSTEMD_RUN,
        managedWorkerArgv(home, installation.entry, process.execPath, receipt.id),
        home,
        PROBE_MS,
      );
      if (result.status !== 0 && workerState(home, receipt.id) === 'stopped') {
        log('Aggiornamento: il supervisore non ha avviato il lavoro.');
      }
    } catch (error) {
      log(`Aggiornamento: ${(error as Error).message}`);
    } finally {
      dispatching = false;
      if (stopping) close();
    }
  };
  const timer = setInterval(() => void pass(), PROBE_MS);
  timer.unref();
  return {
    submit: (origin, channel) => (stopping ? { kind: 'denied' } : store.submit(origin, channel)),
    attachDelivery: (next) => {
      deliver = next;
    },
    stop: () => {
      if (stopping) return;
      stopping = true;
      clearInterval(timer);
      if (!dispatching) close();
    },
  };
}

export function installedHome(): string {
  return paths().home;
}
