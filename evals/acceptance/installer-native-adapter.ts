import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readGatewayBoot } from '../../core/gateway/control-socket.js';
import { EXIT_STOPPED } from '../../core/gateway/service.js';
import { resolveSystemdIdentity } from '../../core/gateway/systemd-identity.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const stock = 'muffin-gateway.service';
const ctl = '/usr/bin/systemctl';
const file = (path: string) => lstatSync(path, { throwIfNoEntry: false });

const blocked = (why: string): never => {
  throw new Error(`BLOCKED: ${why}`);
};

function pathForShell(path: string) {
  if (!/^\/[A-Za-z0-9_./-]+$/.test(path)) blocked('unsupported fixture path');
  return path;
}

export function attestInstallerRunner(expectedTree: string) {
  const env = process.env;
  const uid = process.getuid?.() ?? 0;
  const runtime = `/run/user/${uid}`;
  if (
    process.platform !== 'linux' ||
    uid <= 0 ||
    env.GITHUB_ACTIONS !== 'true' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    env.RUNNER_OS !== 'Linux' ||
    env.GITHUB_REPOSITORY !== 'muffin-project/muffin-agent' ||
    env.GITHUB_REPOSITORY_ID !== '1328296446' ||
    env.GITHUB_JOB !== 'accettazione-shard' ||
    env.GITHUB_EVENT_NAME !== 'pull_request' ||
    env.GITHUB_RUN_ATTEMPT !== '1' ||
    !/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID ?? '') ||
    env.XDG_RUNTIME_DIR !== runtime ||
    env.SYSTEMCTL_FORCE_BUS
  )
    blocked('requires a fresh GitHub-hosted Linux PR shard');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  if (
    !/^[a-f0-9]{40}$/.test(expectedTree) ||
    git('rev-parse', 'HEAD^{tree}') !== expectedTree ||
    git('diff', '--name-only', 'HEAD', '--')
  )
    blocked('checkout differs from the approved tree');
  try {
    const receipt = execFileSync(
      '/usr/bin/python3',
      ['-I', '-B', join(repo, 'scripts/ci/systemd_user_preflight.py')],
      { encoding: 'utf8', timeout: 15_000 },
    ).trim();
    if (!receipt.startsWith(`ATTESTED: manager_uid=${uid} manager_pid=`))
      blocked('invalid preflight receipt');
    console.log(receipt);
  } catch (error) {
    const detail = (error as { stdout?: string }).stdout?.trim();
    if (detail?.startsWith('BLOCKED:')) throw new Error(detail);
    throw error;
  }
  console.log(
    `CHECKOUT #1259: ${git('show', '-s', '--format=%H %P', 'HEAD')} tree=${expectedTree} run=${env.GITHUB_RUN_ID} job=${env.GITHUB_JOB}`,
  );

  const manager = {
    PATH: '/usr/bin:/bin',
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
  };
  const control = (...args: string[]) =>
    execFileSync(ctl, ['--user', ...args], {
      env: manager,
      encoding: 'utf8',
      timeout: 5_000,
    }).trim();
  const show = (name: string, prop: string) => {
    const args = ['show', `--property=${prop}`, '--value', '--', name];
    try {
      return control(...args);
    } catch (error) {
      // systemctl may return nonzero when querying LoadState of a missing unit.
      if (prop === 'LoadState' && (error as { stdout?: string }).stdout?.trim() === 'not-found')
        return 'not-found';
      throw error;
    }
  };
  const owned = (path: string, directory = false) => {
    const stat = file(path);
    if (
      !stat ||
      (directory ? !stat.isDirectory() : !stat.isFile()) ||
      stat.uid !== uid ||
      stat.mode & 0o022 ||
      realpathSync(path) !== path
    )
      blocked(`unverified fixture path ${path}`);
    return stat;
  };
  const units = join(runtime, 'systemd/user');
  const unitA = join(units, stock);
  const wants = join(units, 'default.target.wants');
  const linkA = join(wants, stock);
  owned(dirname(units), true);
  const hadUnits = Boolean(file(units));
  const hadWants = Boolean(file(wants));
  if (hadUnits) owned(units, true);
  if (hadWants) owned(wants, true);
  const scoped = () => readdirSync(units).filter((name) => /^muffin-gateway[.-]/.test(name));
  if (
    (hadUnits && scoped().length) ||
    file(linkA) ||
    show(stock, 'LoadState') !== 'not-found' ||
    control('list-unit-files', '--no-legend', 'muffin-gateway*.service') ||
    control('list-units', '--all', '--plain', '--no-legend', 'muffin-gateway*.service')
  ) {
    blocked('fixture unit slots are not empty');
  }
  return {
    runtime,
    manager,
    units,
    unitA,
    owned,
    show,
    control,
    scoped,
    hadUnits,
    hadWants,
    wants,
    linkA,
  };
}

export type InstallerManager = ReturnType<typeof attestInstallerRunner>;

// Use the existing harness and its synthetic provider. Only the installed
// executable is wrapped, to scrub the manager environment and bound its lifetime.
export function nativeCli(bin: string) {
  const node = pathForShell(process.execPath);
  const entry = pathForShell(join(bin, 'dist/cli/main.js'));
  const compiled = join(dirname(entry), 'fixture-real.js');
  const deadline = join(bin, 'deadline.cjs');
  cpSync(join(repo, 'dist'), join(bin, 'dist'), { recursive: true });
  cpSync(join(repo, 'package.json'), join(bin, 'package.json'));
  symlinkSync(join(repo, 'node_modules'), join(bin, 'node_modules'));
  renameSync(entry, compiled);
  writeFileSync(deadline, `setTimeout(() => process.exit(${EXIT_STOPPED}), 90000).unref();\n`);
  const fixture = pathForShell(join(bin, 'gateway.env'));
  writeFileSync(
    entry,
    `#!/bin/sh
set -eu
. '${fixture}'
test "$MUFFIN_HOME" = "$fixture_home"
exec /usr/bin/env -i HOME="$fixture_home" MUFFIN_HOME="$fixture_home" XDG_CONFIG_HOME="$fixture_config" \\
 PATH='${dirname(node)}:/usr/bin:/bin' NOTIFY_SOCKET="\${NOTIFY_SOCKET:-}" WATCHDOG_USEC="\${WATCHDOG_USEC:-}" \\
 '${node}' --require '${deadline}' '${compiled}' "$@"
`,
    { mode: 0o700 },
  );
  return {
    entry,
    compiled,
    bind(home: string, config: string) {
      writeFileSync(
        fixture,
        `fixture_home='${pathForShell(home)}'\nfixture_config='${pathForShell(config)}'\n`,
        { mode: 0o600 },
      );
    },
  };
}

export function nativeTransport(bin: string, runtime: string, requests: string, program = ctl) {
  const trace = pathForShell(join(bin, 'native-reads'));
  const activate = pathForShell(join(bin, 'allow-runtime-enable'));
  pathForShell(runtime);
  pathForShell(program);
  writeFileSync(join(bin, 'loginctl'), '#!/bin/sh\nexit 42\n', { mode: 0o700 });
  writeFileSync(
    join(bin, 'systemctl'),
    `#!/bin/sh
test "$XDG_RUNTIME_DIR" = '${runtime}' || exit 91
test "$DBUS_SESSION_BUS_ADDRESS" = 'unix:path=${runtime}/bus' || exit 91
for arg do case "$arg" in ''|*[!A-Za-z0-9_.=,-]*) exit 92 ;; esac; done
case "$# $*" in
  '5 --user show --property=WorkingDirectory --value ${stock}'|'6 --user show --all --property=Id,LoadState,FragmentPath,NeedDaemonReload,DropInPaths,WorkingDirectory,Environment,UnsetEnvironment,PAMName,EnvironmentFiles -- ${stock}')
    printf '%s\\n' "$*" >> '${trace}' || exit 90; exec ${program} "$@" ;;
  '2 --user daemon-reload'|'4 --user enable --now ${stock}')
    printf '%s\\n' "$*" >> '${pathForShell(requests)}' || exit 90
    test -f '${activate}' || exit 92
    if [ "$2" = enable ]; then exec ${program} --user --runtime enable --now -- ${stock}; fi
    exec ${program} "$@" ;;
  *) printf '%s\\n' "$*" >> '${requests}'; exit 92 ;;
esac
`,
    { mode: 0o700 },
  );
  return { trace, activate };
}

export async function checkNativeReady(manager: InstallerManager, home: string) {
  const deadline = Date.now() + 20_000;
  do {
    const boot = await readGatewayBoot(home, 250);
    if (boot?.ready) {
      assert.equal(boot.home, home);
      assert.equal(manager.show(stock, 'MainPID'), String(boot.pid));
      assert.equal(manager.show(stock, 'UnitFileState'), 'enabled-runtime');
      return;
    }
    await pause(100);
  } while (Date.now() < deadline);
  throw new Error('legacy fixture did not become ready');
}

const teardownFields = [
  'Id',
  'LoadState',
  'FragmentPath',
  'ActiveState',
  'SubState',
  'MainPID',
  'ControlPID',
  'Job',
  'ControlGroup',
] as const;

function teardownState(control: InstallerManager['control'], name: string) {
  const output = control('show', '--all', `--property=${teardownFields.join(',')}`, '--', name);
  const fields = new Map<string, string>();
  for (const line of output.split('\n')) {
    const separator = line.indexOf('=');
    const key = line.slice(0, separator);
    assert.ok(
      separator > 0 && teardownFields.some((field) => field === key) && !fields.has(key),
      `invalid teardown readback for ${name}`,
    );
    fields.set(key, line.slice(separator + 1));
  }
  assert.equal(fields.size, teardownFields.length, `incomplete teardown readback for ${name}`);
  const get = (key: (typeof teardownFields)[number]) => {
    const value = fields.get(key);
    assert.ok(value !== undefined, `missing ${key} for ${name}`);
    return value;
  };
  assert.equal(get('Id'), name);
  const load = get('LoadState');
  assert.ok(load === 'loaded' || load === 'not-found', `unknown load state for ${name}`);
  const fragment = get('FragmentPath');
  const group = get('ControlGroup');
  const inactive =
    get('ActiveState') === 'inactive' &&
    get('SubState') === 'dead' &&
    get('MainPID') === '0' &&
    get('ControlPID') === '0' &&
    get('Job') === '';
  const running =
    load === 'loaded' &&
    get('ActiveState') === 'active' &&
    get('SubState') === 'running' &&
    /^[1-9][0-9]*$/.test(get('MainPID')) &&
    get('ControlPID') === '0' &&
    get('Job') === '' &&
    group !== '';
  assert.ok(inactive || running, `unverified process or activation state for ${name}`);
  if (load === 'not-found')
    assert.ok(inactive && !fragment && !group, `contradictory absent unit state for ${name}`);
  return { loaded: load === 'loaded', fragment, group, inactive };
}

export function cleanupInstaller(
  manager: Pick<
    InstallerManager,
    'units' | 'unitA' | 'linkA' | 'wants' | 'hadUnits' | 'hadWants' | 'owned' | 'control' | 'scoped'
  >,
  a: string,
  b: string,
  expectedA: string,
  inode?: number,
) {
  const { units, unitA, linkA, wants, hadUnits, hadWants, owned, control, scoped } = manager;
  owned(units, true);
  if (file(wants)) owned(wants, true);
  const stockFile = file(unitA);
  const link = file(linkA);
  const first = teardownState(control, stock);
  const { loaded } = first;
  assert.ok(!loaded || stockFile, 'loaded legacy unit has no verified fixture file');
  const checkStock = () => {
    assert.equal(owned(unitA)?.ino, inode ?? stockFile?.ino);
    assert.equal(readFileSync(unitA, 'utf8'), expectedA);
  };
  if (stockFile) checkStock();
  if (loaded) assert.equal(first.fragment, unitA);
  if (link) {
    assert.ok(loaded && link.isSymbolicLink() && realpathSync(linkA) === unitA);
  }

  const removable = stockFile ? [unitA] : [];
  const verifyB: Array<() => void> = [];
  const identity = resolveSystemdIdentity(b, { kind: 'verified', home: a });
  const assertNoLink = (name: string) => {
    assert.ok(!file(join(wants, name)), `fixture enablement link for ${name} remains`);
  };
  const assertAbsent = (name: string) => {
    assert.ok(!teardownState(control, name).loaded, `fixture unit ${name} remains loaded`);
    assertNoLink(name);
  };
  if (identity.kind === 'pending' || identity.kind === 'registered') {
    const { serviceName } = identity;
    const record = JSON.parse(readFileSync(join(b, 'gateway-service.json'), 'utf8'));
    const unit = join(units, serviceName);
    assert.equal(record.unitPath, unit);
    const inodes = new Map<string, number>();
    for (const path of [unit, `${unit}.pending`]) {
      if (!file(path)) continue;
      const stat = owned(path);
      assert.ok(stat, `unverified fixture path ${path}`);
      inodes.set(path, stat.ino);
    }
    const check = () => {
      for (const [path, inodeB] of inodes) {
        assert.equal(owned(path)?.ino, inodeB);
        assert.equal(createHash('sha256').update(readFileSync(path)).digest('hex'), record.digest);
      }
      const state = teardownState(control, serviceName);
      assert.ok(state.inactive && !state.group, `fixture unit ${serviceName} is not quiescent`);
      if (state.loaded)
        assert.ok(
          inodes.has(unit) && state.fragment === unit,
          `unverified fragment for ${serviceName}`,
        );
      assertNoLink(serviceName);
    };
    check();
    verifyB.push(check);
    removable.push(...inodes.keys());
  }
  assert.deepEqual(scoped().sort(), removable.map((path) => basename(path)).sort());

  if (loaded) {
    const { group } = first;
    const groupPath = group ? controlGroupPath(group) : undefined;
    if (link) control('--runtime', 'disable', '--now', '--', stock);
    else if (!first.inactive) control('stop', '--', stock);
    const stopped = teardownState(control, stock);
    assert.ok(stopped.inactive, 'fixture has not stopped');
    if (stopped.loaded) assert.equal(stopped.fragment, unitA);
    assert.ok(!stopped.group || stopped.group === group, 'fixture process group changed');
    if (groupPath && file(groupPath)) {
      assert.equal(realpathSync(groupPath), groupPath);
      assert.match(readFileSync(join(groupPath, 'cgroup.events'), 'utf8'), /^populated 0$/m);
    }
  }
  assert.ok(!file(linkA), 'fixture enablement link remains');
  if (stockFile) checkStock();
  for (const verify of verifyB) verify();
  for (const path of removable) rmSync(path);
  assert.deepEqual(scoped(), []);
  control('daemon-reload');
  assertAbsent(stock);
  if (identity.kind === 'pending' || identity.kind === 'registered')
    assertAbsent(identity.serviceName);
  if (!hadWants && file(wants)) rmdirSync(wants);
  if (!hadUnits) rmdirSync(units);
}

function controlGroupPath(group: string) {
  const parts = group.split('/');
  assert.ok(parts.shift() === '' && parts.at(-1) === stock);
  assert.ok(
    parts.every((part) => /^[A-Za-z0-9_@.-]+$/.test(part) && part !== '.' && part !== '..'),
  );
  return join('/sys/fs/cgroup', ...parts);
}

export async function finishInstallerFixture(
  verifyNative: (() => void) | undefined,
  fixture:
    | {
        home: string;
        workspace: string;
        cleanup(): Promise<void>;
        provider: { close(): Promise<void> };
      }
    | undefined,
  bin: string,
) {
  try {
    verifyNative?.();
  } catch (error) {
    const retained = new Error(
      `Native teardown unverified; preserved fixture Home ${fixture?.home}, workspace ${fixture?.workspace} and launcher ${bin}`,
      { cause: error },
    );
    try {
      await fixture?.provider.close();
    } catch (closeError) {
      throw new AggregateError([retained, closeError], retained.message);
    }
    throw retained;
  }
  try {
    await fixture?.cleanup();
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}
