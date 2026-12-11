import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveSystemdIdentity } from '../../../core/gateway/systemd-identity.js';
import { type Install, install } from '../harness.js';
import {
  attestInstallerRunner,
  checkNativeReady,
  cleanupInstaller,
  type InstallerManager,
  nativeCli,
  nativeTransport,
} from '../installer-native-adapter.js';

function snapshot(path: string) {
  const { ino, mode, uid, mtimeMs } = statSync(path);
  return { bytes: readFileSync(path), ino, mode, uid, mtimeMs };
}

function supervisor(out: string) {
  return (
    JSON.parse(out) as { checks: { name: string; level: string; detail: string }[] }
  ).checks.find((check) => check.name === 'supervisore');
}

function homeEntries(home: string) {
  // SQLite readback can create its auxiliary files without registering a unit.
  return readdirSync(home)
    .filter((name) => name !== 'muffin.db-shm' && name !== 'muffin.db-wal')
    .sort();
}

const legacyName = 'muffin-gateway.service';
const write = ['gateway', 'install', '--write'];
const plan = ['gateway', 'install'];
const doctor = ['doctor', '--json'];

async function interruptRegistration(
  inst: Install,
  home: string,
  homeB: string,
  units: string,
  failure: string,
) {
  writeFileSync(failure, 'kill-once');
  const killed = await inst.muffinAt(home, write);
  expect(killed.code).toBe(-1);
  expect(killed.err).toContain('[spawn] ucciso da SIGKILL');
  const { id, home: recordedHome } = JSON.parse(readFileSync(`${failure}.killed`, 'utf8')) as {
    id: string;
    home: string;
  };
  expect(recordedHome).toBe(realpathSync(homeB));
  expect(id).toMatch(/^[0-9a-f]{32}$/);
  const binding = { kind: 'verified', home: inst.home } as const;
  const pending = resolveSystemdIdentity(homeB, binding);
  expect(pending).toEqual({
    kind: 'pending',
    home: recordedHome,
    serviceName: `muffin-gateway-${id}.service`,
  });
  const path = join(units, `muffin-gateway-${id}.service`);
  expect(readFileSync(path, 'utf8')).toContain(`WorkingDirectory=${recordedHome}\n`);
  return { bindingBefore: pending, path, recordedHome };
}

async function retryRegistration(
  inst: Install,
  home: string,
  homeB: string,
  units: string,
  path: string,
) {
  const published = snapshot(path);
  const retry = await inst.muffinAt(home, write);
  expect([0, 1], retry.err).toContain(retry.code);
  const chosen = resolveSystemdIdentity(homeB, { kind: 'verified', home: inst.home });
  if (chosen.kind !== 'registered') throw new Error('retry did not register Home B');
  const chosenUnit = join(units, chosen.serviceName);
  expect(chosenUnit).toBe(path);
  expect(snapshot(chosenUnit)).toEqual(published);
  return { chosen, chosenUnit };
}

async function withTwoHomes(
  check: (fixture: {
    inst: Install;
    homeB: string;
    units: string;
    legacy: string;
    marker: string;
    unexpected: string;
    failure: string;
    requests: string;
    readback: string;
    runtimePresent: string;
    bin: string;
  }) => Promise<void>,
  recoverSession = false,
  manager?: InstallerManager,
) {
  const bin = mkdtempSync(join(tmpdir(), 'muffin-legacy-and-second-home-'));
  const unexpected = join(bin, 'unexpected-supervisor-command');
  const failure = join(bin, 'fail-registration');
  const requests = join(bin, 'requests');
  const readback = join(bin, 'readback');
  const runtimePresent = join(bin, 'runtime-present');
  const runtime = recoverSession ? `/run/user/${process.getuid?.()}` : '';
  const preload = join(bin, 'fail-registration.cjs');
  writeFileSync(
    preload,
    `
const fs = require('node:fs');
const { join, basename } = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const rename = fs.renameSync;
const exists = fs.existsSync;
fs.existsSync = (path) =>
  process.env.FIXTURE_MANAGER_RUNTIME && path === process.env.FIXTURE_MANAGER_RUNTIME
    ? exists(process.env.FIXTURE_RUNTIME_PRESENT)
    : exists(path);
fs.renameSync = (source, target) => {
  if (basename(target) === 'gateway-service.json' && fs.existsSync(process.env.FIXTURE_FAIL_REGISTRATION)) {
    const { id, home } = JSON.parse(fs.readFileSync(source, 'utf8'));
    const unit = join(process.env.XDG_CONFIG_HOME, 'systemd/user', 'muffin-gateway-' + id + '.service');
    if (!fs.existsSync(unit)) throw new Error('fixture expected unit publication first');
    const pending = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (pending.phase !== 'pending' || pending.id !== id || pending.home !== home) {
      throw new Error('fixture expected a durable pending registration');
    }
    if (fs.readFileSync(process.env.FIXTURE_FAIL_REGISTRATION, 'utf8') === 'kill-once') {
      fs.writeFileSync(process.env.FIXTURE_FAIL_REGISTRATION + '.killed', JSON.stringify({ id, home }), { flag: 'wx' });
      fs.unlinkSync(process.env.FIXTURE_FAIL_REGISTRATION);
      process.kill(process.pid, 'SIGKILL');
    }
    throw new Error('fixture refused registration after unit publication');
  }
  return rename(source, target);
};
syncBuiltinESMExports();
`,
  );
  writeFileSync(
    join(bin, 'systemctl'),
    `#!/bin/sh
if [ -n "$FIXTURE_MANAGER_RUNTIME" ]; then
  test "$XDG_RUNTIME_DIR" = "$FIXTURE_MANAGER_RUNTIME" || exit 1
  test "$DBUS_SESSION_BUS_ADDRESS" = "unix:path=$FIXTURE_MANAGER_RUNTIME/bus" || exit 1
fi
case "$1 $2 $3 $4" in
  '--user show --all --property='*)
    case "$6" in muffin-*.service) ;; *) exit 1 ;; esac
    case "$6" in */*) exit 1 ;; esac
    unit="$XDG_CONFIG_HOME/systemd/user/$6"
    test -f "$unit" || exit 1
    printf 'Id=%s\nLoadState=loaded\nFragmentPath=%s\nNeedDaemonReload=no\nDropInPaths=\n' "$6" "$unit"
    sed -n '/^WorkingDirectory=/p' "$unit"
    printf 'Environment=%s\nUnsetEnvironment=\nPAMName=\n' "$(sed -n 's/^Environment=//p' "$unit" | paste -sd ' ' -)"
    ;;
  '--user show --property=WorkingDirectory --value')
    case "$5" in muffin-*.service) ;; *) exit 1 ;; esac
    case "$5" in */*) exit 1 ;; esac
    if [ -f "$FIXTURE_READBACK" ]; then
      value=$(cat "$FIXTURE_READBACK")
      if [ "$value" = missing ]; then exit 1; fi
      printf '%s\n' "$value"
      exit 0
    fi
    sed -n 's/^WorkingDirectory=//p' "$XDG_CONFIG_HOME/systemd/user/$5"
    ;;
  '--user is-enabled --quiet 'muffin-*.service) exit 0 ;;
  '--user is-failed --quiet 'muffin-*.service) exit 1 ;;
  '--user daemon-reload  ')
    printf '%s\n' "$*" >> "$FIXTURE_REQUESTS"
    if [ -n "$FIXTURE_MANAGER_RUNTIME" ]; then exit 0; fi
    exit 42 ;;
  '--user enable --now 'muffin-*.service)
    printf '%s\n' "$*" >> "$FIXTURE_REQUESTS"; exit 42 ;;
  '--user start 'muffin-*.service' '|'--user restart 'muffin-*.service' ')
    printf '%s\\n' "$*" >> "$FIXTURE_REQUESTS"; exit 42 ;;
  *) printf '%s\\n' "$*" >> "$FIXTURE_UNEXPECTED_SUPERVISOR"; exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(bin, 'loginctl'),
    `#!/bin/sh
if [ "$1" = show-user ] && [ "$3" = -p ] && [ "$4" = Linger ]; then
  printf 'Linger=yes\\n'
else
  printf '%s\\n' "$*" >> "$FIXTURE_UNEXPECTED_SUPERVISOR"; exit 1
fi
`,
    { mode: 0o700 },
  );

  let inst: Install | undefined;
  let cleanupNative: (() => void) | undefined;
  let legacyInode: number | undefined;
  try {
    const launcher = manager && nativeCli(bin);
    if (manager) nativeTransport(bin, manager.runtime, requests);
    inst = await install({
      ...(launcher ? { fixtureEntry: launcher.compiled } : { compiled: true }),
      env: {
        MUFFIN_EXEC_LOCAL: '',
        PATH: manager
          ? `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`
          : `${bin}${delimiter}${process.env.PATH ?? ''}`,
        XDG_RUNTIME_DIR: recoverSession ? '' : bin,
        ...(recoverSession ? { DBUS_SESSION_BUS_ADDRESS: '' } : {}),
        FIXTURE_UNEXPECTED_SUPERVISOR: unexpected,
        FIXTURE_FAIL_REGISTRATION: failure,
        FIXTURE_REQUESTS: requests,
        FIXTURE_READBACK: readback,
        FIXTURE_MANAGER_RUNTIME: runtime,
        FIXTURE_RUNTIME_PRESENT: runtimePresent,
        NODE_OPTIONS: `--require=${preload}`,
      },
      main: [],
    });
    const units = manager?.units ?? join(inst.xdg, 'systemd', 'user');
    const legacy = join(units, legacyName);
    const writeLegacy = async () => {
      const first = await inst?.muffin(write);
      expect([0, 1], first?.err).toContain(first?.code);
      expect(first?.err).toContain(legacy);
    };
    if (!manager) await writeLegacy();
    const marker = join(inst.home, 'gateway.stopped');
    writeFileSync(marker, 'legacy fixture stopped\n', { mode: 0o600 });
    const homeB = join(inst.workspace, 'second-home');
    const init = await inst.muffinAt(
      homeB,
      ['init', '--provider', 'openai-compat', '--base-url', inst.provider.baseUrl],
      'sk-acceptance-fake-key',
    );
    expect(init.code, init.err).toBe(0);
    if (manager && launcher) {
      const harness = inst;
      launcher.bind(harness.home, harness.xdg);
      const at = harness.muffinAt;
      // Ordinary B writes use the attested manager. Activation calls explicitly
      // remove the session variables below to exercise the CLI's own recovery.
      harness.muffinAt = (home, args, stdin, env) =>
        at(home, args, stdin, {
          ...manager.manager,
          PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
          XDG_CONFIG_HOME: manager.runtime,
          ...env,
        });
      harness.muffin = (args, stdin) => harness.muffinAt(harness.home, args, stdin);
      const planned = (await harness.muffin(plan)).out;
      expect(planned).toContain(`ExecStart=${launcher.entry} gateway run\n`);
      expect(planned.split('\n[Install]\n').at(1)).toBe('WantedBy=default.target\n');
      if (!manager.hadUnits) mkdirSync(units, { mode: 0o700 });
      cleanupNative = () => cleanupInstaller(manager, harness.home, homeB, planned, legacyInode);
    }
    if (manager) {
      await writeLegacy();
      legacyInode = manager.owned(legacy)?.ino;
      manager.control('daemon-reload');
      expect(manager.show(legacyName, 'FragmentPath')).toBe(legacy);
    }
    await check({
      inst,
      homeB,
      units,
      legacy,
      marker,
      unexpected,
      failure,
      requests,
      readback,
      runtimePresent,
      bin,
    });
  } finally {
    try {
      try {
        cleanupNative?.();
      } finally {
        await inst?.cleanup();
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }
}

it.runIf(process.env.MUFFIN_1259_TREE !== undefined)(
  '#1259 native attested installer',
  async () => {
    const manager = attestInstallerRunner(process.env.MUFFIN_1259_TREE ?? '');
    await withTwoHomes(
      async ({ inst, homeB, units, legacy, marker, requests, failure, bin }) => {
        const opts = { XDG_RUNTIME_DIR: undefined, DBUS_SESSION_BUS_ADDRESS: undefined };
        const activate = [...write, '--start', '--force'];
        const original = readFileSync(legacy, 'utf8');
        const markerB = join(homeB, 'gateway.stopped');
        writeFileSync(markerB, 'fixture B stopped\n', { mode: 0o600 });
        writeFileSync(legacy, `${original}# staged fixture edit\n`);
        try {
          expect(manager.show(legacyName, 'NeedDaemonReload')).toBe('yes');
          const prior = [legacy, marker, markerB].map(snapshot);
          const entriesB = homeEntries(homeB);
          const rejected = await inst.muffinAt(homeB, activate, '', opts);
          expect(rejected.code, rejected.err).toBe(2);
          expect(rejected.err).toContain('Home della unità');
          expect(readFileSync(join(bin, 'native-reads'), 'utf8').trim()).toBe(
            `--user show --property=WorkingDirectory --value ${legacyName}`,
          );
          expect(existsSync(requests)).toBe(false);
          expect(manager.show(legacyName, 'MainPID')).toBe('0');
          expect([legacy, marker, markerB].map(snapshot)).toEqual(prior);
          expect(homeEntries(homeB)).toEqual(entriesB);
          expect(manager.scoped()).toEqual([legacyName]);
        } finally {
          writeFileSync(legacy, original);
          manager.control('daemon-reload');
        }
        console.log('PASS #1259 binding-refusal');

        rmSync(marker);
        const allow = join(bin, 'allow-runtime-enable');
        writeFileSync(allow, '', { flag: 'wx' });
        const trace = join(bin, 'native-reads');
        const readsBefore = readFileSync(trace, 'utf8').length;
        const accepted = await inst
          .muffinAt(inst.home, activate, '', opts)
          .finally(() => rmSync(allow));
        expect(accepted.code, accepted.err).toBe(3); // Fixture refuses linger after native enable.
        expect(accepted.err).toContain('questa shell non aveva XDG_RUNTIME_DIR');
        expect(accepted.err).toMatch(/si è fermato qui: loginctl enable-linger/);
        const reads = readFileSync(trace, 'utf8').slice(readsBefore).trim().split('\n');
        expect(reads).toHaveLength(2);
        expect(reads[0]).toBe(`--user show --property=WorkingDirectory --value ${legacyName}`);
        expect(reads[1]).toMatch(/^--user show --all /);
        expect(readFileSync(requests, 'utf8')).toBe(
          `--user daemon-reload\n--user enable --now ${legacyName}\n`,
        );
        await checkNativeReady(manager, inst.home);
        console.log('PASS #1259 session-recovery');

        writeFileSync(marker, 'fixture A marker for retry\n', { mode: 0o600 });
        const prior = [legacy, marker, markerB].map(snapshot);
        const requestsBefore = readFileSync(requests, 'utf8');
        const { path } = await interruptRegistration(inst, homeB, homeB, units, failure);
        expect((await inst.muffinAt(homeB, ['gateway', 'start'])).code).toBe(1);
        const first = await retryRegistration(inst, homeB, homeB, units, path);
        const registry = join(homeB, 'gateway-service.json');
        const saved = snapshot(registry);
        expect(await retryRegistration(inst, homeB, homeB, units, path)).toEqual(first);
        expect(snapshot(registry)).toEqual(saved);
        expect([legacy, marker, markerB].map(snapshot)).toEqual(prior);
        expect(manager.scoped().sort()).toEqual([legacyName, first.chosen.serviceName].sort());
        expect(readdirSync(homeB).some((name) => name.startsWith('.gateway-service.json.'))).toBe(
          false,
        );
        expect(readFileSync(requests, 'utf8')).toBe(requestsBefore);
        console.log('PASS #1259 interrupted-B');
      },
      false,
      manager,
    );
    console.log('CLEANUP #1259');
  },
  120_000,
);

it.runIf(process.platform === 'linux')(
  'recovers the user bus before attesting an existing legacy Home',
  async () =>
    withTwoHomes(
      async ({ inst, homeB, units, legacy, marker, requests, readback, runtimePresent }) => {
        const prior = [legacy, marker].map(snapshot);
        const entriesA = homeEntries(inst.home);
        const entriesB = homeEntries(homeB);
        const activate = ['gateway', 'install', '--write', '--start', '--force'];

        const noRuntime = await inst.muffin(activate);
        expect(noRuntime.code, noRuntime.err).toBe(2);
        expect(noRuntime.err).toContain('Home della unità');
        expect(noRuntime.err).toContain('loginctl enable-linger');
        expect(existsSync(requests)).toBe(false);

        writeFileSync(runtimePresent, '');
        writeFileSync(readback, 'missing');
        for (const home of [inst.home, homeB]) {
          const unknown = await inst.muffinAt(home, activate);
          expect(unknown.code, unknown.err).toBe(2);
          expect(unknown.err).toContain('Home della unità');
          expect(existsSync(requests)).toBe(false);
          expect([legacy, marker].map(snapshot)).toEqual(prior);
          expect(readdirSync(units)).toEqual([legacyName]);
        }

        rmSync(readback);
        const verified = await inst.muffin(activate);
        expect(verified.code, verified.err).toBe(3);
        expect(verified.err).toContain('questa shell non aveva XDG_RUNTIME_DIR');
        expect(readFileSync(requests, 'utf8')).toBe(
          `--user daemon-reload\n--user enable --now ${legacyName}\n`,
        );
        expect([legacy, marker].map(snapshot)).toEqual(prior);
        expect(homeEntries(inst.home)).toEqual(entriesA);
        expect(homeEntries(homeB)).toEqual(entriesB);
        expect(readdirSync(units)).toEqual([legacyName]);
      },
      true,
    ),
  90_000,
);

it.runIf(process.platform === 'linux')(
  'requires a verified legacy Home before forced writes or activation',
  async () =>
    withTwoHomes(async ({ inst, homeB, units, legacy, marker, unexpected, requests, readback }) => {
      const markerB = join(homeB, 'gateway.stopped');
      writeFileSync(markerB, 'second fixture stopped\n');
      const prior = [legacy, marker, markerB].map(snapshot);
      const entriesB = homeEntries(homeB);

      for (const readbackValue of ['missing', homeB]) {
        writeFileSync(readback, readbackValue);
        for (const flags of [
          write,
          [...write, '--force'],
          ['gateway', 'install', '--start', '--force'],
        ]) {
          const rejected = await inst.muffinAt(homeB, flags);
          expect(rejected.code, rejected.err).toBe(2);
          expect(rejected.err).toContain(legacy);
          expect(rejected.err).toContain('Verifica WorkingDirectory e MUFFIN_HOME');
          expect([legacy, marker, markerB].map(snapshot)).toEqual(prior);
          expect(homeEntries(homeB)).toEqual(entriesB);
          expect(readdirSync(units)).toEqual([legacyName]);
          expect(existsSync(requests)).toBe(false);
          expect(existsSync(unexpected)).toBe(false);
        }
      }

      rmSync(readback);
      const original = readFileSync(legacy, 'utf8');
      const edited = `${original}# fixture owner edit\n`;
      writeFileSync(legacy, edited);
      const preservesEdit = await inst.muffin(write);
      expect(preservesEdit.code).toBe(2);
      expect(preservesEdit.err).toContain('gateway install --write --force');
      expect(readFileSync(legacy, 'utf8')).toBe(edited);
      const forced = await inst.muffin([...write, '--force']);
      expect([0, 1], forced.err).toContain(forced.code);
      expect(readFileSync(legacy, 'utf8')).toBe(original);
      expect([marker, markerB].map(snapshot)).toEqual(prior.slice(1));
      expect(homeEntries(homeB)).toEqual(entriesB);
      expect(readdirSync(units)).toEqual([legacyName]);
      expect(existsSync(requests)).toBe(false);

      const activation = await inst.muffin(['gateway', 'install', '--start']);
      expect(activation.code, activation.err).toBe(3);
      expect(readFileSync(requests, 'utf8')).toBe('--user daemon-reload\n');
      expect(existsSync(unexpected)).toBe(false);
    }),
  90_000,
);

it.runIf(process.platform === 'linux')(
  'installs a second Home without changing the legacy unit',
  async () =>
    withTwoHomes(async ({ inst, homeB, units, legacy, marker, unexpected, requests }) => {
      const prior = { unit: snapshot(legacy), marker: snapshot(marker) };
      const priorEntries = homeEntries(homeB);
      const planA = await inst.muffin(plan);
      const planB = await inst.muffinAt(homeB, plan);
      expect(planA.err).toContain(legacy);
      expect(planA.out).toBe(prior.unit.bytes.toString());
      expect(planB.out).toContain(`WorkingDirectory=${homeB}\n`);
      const doctorA = supervisor((await inst.muffin(doctor)).out);
      expect(doctorA).toMatchObject({ level: 'ok', detail: expect.stringContaining(legacy) });
      expect(supervisor((await inst.muffinAt(homeB, doctor)).out)).toMatchObject({ level: 'warn' });
      expect(homeEntries(homeB)).toEqual(priorEntries);
      expect(readdirSync(units)).toEqual([legacyName]);

      const second = await inst.muffinAt(homeB, write);
      // These assertions run even on the fixed-label baseline, which refuses B.
      expect(snapshot(legacy)).toEqual(prior.unit);
      expect(snapshot(marker)).toEqual(prior.marker);
      expect(supervisor((await inst.muffin(doctor)).out)).toEqual(doctorA);
      expect(existsSync(unexpected)).toBe(false);
      expect([0, 1], `second Home must install a distinct unit: ${second.err}`).toContain(
        second.code,
      );

      const otherNames = readdirSync(units).filter(
        (name) => name.endsWith('.service') && name !== legacyName,
      );
      expect(otherNames).toHaveLength(1);
      const other = join(units, otherNames[0] as string);
      const bytes = readFileSync(other, 'utf8');
      const registration = join(homeB, 'gateway-service.json');
      const recorded = snapshot(registration);
      expect(bytes).toContain(`WorkingDirectory=${homeB}\n`);
      expect(supervisor((await inst.muffinAt(homeB, doctor)).out)).toMatchObject({
        level: 'ok',
        detail: expect.stringContaining(other),
      });
      const aliasB = join(inst.workspace, 'alias-b');
      symlinkSync(homeB, aliasB);
      const repeated = await inst.muffinAt(aliasB, write);
      expect([0, 1], repeated.err).toContain(repeated.code);
      expect(repeated.err).toContain(other);
      expect(readFileSync(other, 'utf8')).toBe(bytes);
      expect(snapshot(registration)).toEqual(recorded);
      expect(readdirSync(units).sort()).toEqual([legacyName, ...otherNames].sort());
      const markerB = join(homeB, 'gateway.stopped');
      writeFileSync(markerB, 'second fixture stopped\n');
      const started = await inst.muffinAt(aliasB, ['gateway', 'start']);
      expect(started.err).toContain('uscita 42');
      expect(existsSync(markerB)).toBe(false);
      const restarted = await inst.muffinAt(aliasB, ['gateway', 'restart']);
      expect(restarted.code).toBe(1);
      expect(readFileSync(requests, 'utf8')).toBe(
        `--user start ${otherNames[0]}\n--user restart ${otherNames[0]}\n`,
      );
      expect(snapshot(legacy)).toEqual(prior.unit);
      expect(snapshot(marker)).toEqual(prior.marker);
      expect(existsSync(unexpected)).toBe(false);
      expect(inst.provider.main()).toHaveLength(0);
    }),
  90_000,
);

it.runIf(process.platform === 'linux')(
  'recovers a second Home after abrupt interruption before registration',
  async () =>
    withTwoHomes(async ({ inst, homeB, units, legacy, marker, unexpected, failure, requests }) => {
      const foreignName = 'muffin-gateway-unrelated-fixture.service';
      const foreignUnit = join(units, foreignName);
      writeFileSync(foreignUnit, '# unrelated fixture\n');
      const markerB = join(homeB, 'gateway.stopped');
      writeFileSync(markerB, 'second fixture stopped\n', { mode: 0o600 });
      const prior = [legacy, marker, markerB, foreignUnit].map(snapshot);
      const entriesA = homeEntries(inst.home);
      const entriesB = homeEntries(homeB);
      const doctorA = supervisor((await inst.muffin(doctor)).out);
      expect(doctorA).toMatchObject({ level: 'ok', detail: expect.stringContaining(legacy) });
      const binding = { kind: 'verified', home: inst.home } as const;
      const aliasB = join(inst.workspace, 'crash-home-alias');
      symlinkSync(homeB, aliasB);

      const {
        path: pending,
        bindingBefore,
        recordedHome,
      } = await interruptRegistration(inst, aliasB, homeB, units, failure);
      expect(supervisor((await inst.muffinAt(aliasB, doctor)).out)).toMatchObject({
        level: 'warn',
      });
      expect((await inst.muffinAt(aliasB, ['gateway', 'start'])).code).toBe(1);
      expect((await inst.muffinAt(aliasB, ['gateway', 'restart'])).code).toBe(1);

      const reopened = await inst.muffin(write);
      expect([0, 1], reopened.err).toContain(reopened.code);
      expect(reopened.err).toContain(legacy);
      expect(supervisor((await inst.muffin(doctor)).out)).toEqual(doctorA);
      expect([legacy, marker, markerB, foreignUnit].map(snapshot)).toEqual(prior);
      expect(existsSync(requests)).toBe(false);

      // An external edit of B's fixture unit is an ambiguous binding, not cleanup authority.
      const unitText = readFileSync(pending, 'utf8');
      writeFileSync(pending, `${unitText}\n# fixture edit\n`);
      const changed = snapshot(pending);
      const refused = await inst.muffinAt(aliasB, write);
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('binding conflicts');
      expect(snapshot(pending)).toEqual(changed);
      expect(resolveSystemdIdentity(homeB, binding)).toEqual(bindingBefore);
      expect([legacy, marker, markerB, foreignUnit].map(snapshot)).toEqual(prior);
      writeFileSync(pending, unitText);
      const { chosen, chosenUnit } = await retryRegistration(inst, aliasB, homeB, units, pending);
      expect(resolveSystemdIdentity(aliasB, binding)).toEqual(chosen);
      expect(readFileSync(chosenUnit, 'utf8')).toContain(`WorkingDirectory=${recordedHome}\n`);
      expect((await inst.muffinAt(aliasB, plan)).err).toContain(chosenUnit);
      expect(supervisor((await inst.muffinAt(aliasB, doctor)).out)).toMatchObject({
        level: 'ok',
        detail: expect.stringContaining(chosenUnit),
      });
      const record = join(homeB, 'gateway-service.json');
      const committed = [chosenUnit, record].map(snapshot);
      const again = await inst.muffinAt(homeB, write);
      expect([0, 1], again.err).toContain(again.code);
      expect(again.err).toContain(chosenUnit);
      expect([chosenUnit, record].map(snapshot)).toEqual(committed);
      expect([legacy, marker, markerB, foreignUnit].map(snapshot)).toEqual(prior);
      expect(homeEntries(inst.home)).toEqual(entriesA);
      expect(existsSync(requests)).toBe(false);
      expect(existsSync(unexpected)).toBe(false);
      expect
        .soft(readdirSync(units).sort())
        .toEqual([legacyName, foreignName, chosen.serviceName].sort());
      expect.soft(homeEntries(homeB)).toEqual([...entriesB, 'gateway-service.json'].sort());

      // The retry itself sent no requests. This explicit synthetic restart
      // proves the command also resolves the registered B through the alias.
      const restarted = await inst.muffinAt(aliasB, ['gateway', 'restart']);
      expect(restarted.code).toBe(1);
      expect(readFileSync(requests, 'utf8')).toBe(`--user restart ${chosen.serviceName}\n`);
    }),
  90_000,
);

it.runIf(process.platform === 'linux')(
  'registers only the new Home and reopens the legacy Home after rollback',
  async () =>
    withTwoHomes(async ({ inst, homeB, units, legacy, marker, unexpected, failure, requests }) => {
      const markerB = join(homeB, 'gateway.stopped');
      writeFileSync(markerB, 'second fixture stopped\n', { mode: 0o600 });
      const prior = {
        unit: snapshot(legacy),
        marker: snapshot(marker),
        markerB: snapshot(markerB),
      };
      const entriesA = homeEntries(inst.home);
      const entriesB = homeEntries(homeB);
      const doctorA = supervisor((await inst.muffin(doctor)).out);
      expect(doctorA).toMatchObject({ level: 'ok', detail: expect.stringContaining(legacy) });
      const binding = { kind: 'verified', home: inst.home } as const;
      const legacyIdentity = {
        kind: 'legacy',
        home: realpathSync(inst.home),
        serviceName: legacyName,
      };
      const before = await inst.muffin(plan);
      expect(before.out).toBe(prior.unit.bytes.toString());
      const aliasB = join(inst.workspace, 'second-home-alias');
      symlinkSync(homeB, aliasB);

      expect(resolveSystemdIdentity(aliasB, binding)).toEqual({
        kind: 'new',
        home: realpathSync(homeB),
      });
      expect(homeEntries(homeB)).toEqual(entriesB);
      writeFileSync(failure, 'armed');
      const refused = await inst.muffinAt(aliasB, write);
      expect(refused.code, refused.err).toBe(2);
      expect(refused.err).toContain('fixture refused registration after unit publication');
      rmSync(failure);
      const pending = resolveSystemdIdentity(homeB, binding);
      if (pending.kind !== 'pending') throw new Error('failed commit lost the pending reservation');
      const unit = join(units, pending.serviceName);
      const published = snapshot(unit);
      expect(resolveSystemdIdentity(inst.home, binding)).toEqual(legacyIdentity);
      const refusedRestart = await inst.muffinAt(aliasB, ['gateway', 'restart']);
      expect(refusedRestart.code).toBe(1);
      expect(refusedRestart.err).toContain('identità del servizio non verificabile');
      expect(existsSync(requests)).toBe(false);

      const reopened = await inst.muffin(plan);
      expect(reopened.err).toContain(legacy);
      expect(reopened.out).toBe(before.out);
      expect(supervisor((await inst.muffin(doctor)).out)).toEqual(doctorA);
      expect(readdirSync(units).sort()).toEqual([legacyName, pending.serviceName].sort());
      const rewrittenA = await inst.muffin(write);
      expect([0, 1], rewrittenA.err).toContain(rewrittenA.code);
      expect(homeEntries(inst.home)).toEqual(entriesA);
      expect(snapshot(legacy)).toEqual(prior.unit);
      expect(snapshot(marker)).toEqual(prior.marker);
      expect(snapshot(markerB)).toEqual(prior.markerB);

      const retry = await inst.muffinAt(aliasB, write);
      expect([0, 1], retry.err).toContain(retry.code);
      const second = resolveSystemdIdentity(homeB, binding);
      expect(second).toMatchObject({ kind: 'registered', home: realpathSync(homeB) });
      expect(second).toEqual({ ...pending, kind: 'registered' });
      expect(snapshot(unit)).toEqual(published);
      expect(resolveSystemdIdentity(aliasB, binding)).toEqual(second);
      expect(homeEntries(homeB)).toEqual([...entriesB, 'gateway-service.json'].sort());
      expect(snapshot(markerB)).toEqual(prior.markerB);
      expect(snapshot(legacy)).toEqual(prior.unit);
      expect(snapshot(marker)).toEqual(prior.marker);
      expect(existsSync(unexpected)).toBe(false);
      expect(inst.provider.main()).toHaveLength(0);
    }),
  90_000,
);
