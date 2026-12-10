import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it } from 'vitest';
import { type Install, install } from '../harness.js';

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

it.runIf(process.platform === 'linux')(
  'installs a second Home without changing the legacy unit',
  async () => {
    const bin = mkdtempSync(join(tmpdir(), 'muffin-legacy-and-second-home-'));
    const unexpected = join(bin, 'unexpected-supervisor-command');
    writeFileSync(
      join(bin, 'systemctl'),
      `#!/bin/sh
case "$1 $2 $3 $4" in
  '--user show --property=WorkingDirectory --value')
    case "$5" in muffin-*.service) ;; *) exit 1 ;; esac
    case "$5" in */*) exit 1 ;; esac
    sed -n 's/^WorkingDirectory=//p' "$XDG_CONFIG_HOME/systemd/user/$5"
    ;;
  '--user is-enabled --quiet 'muffin-*.service) exit 0 ;;
  '--user is-failed --quiet 'muffin-*.service) exit 1 ;;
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
    try {
      inst = await install({
        compiled: true,
        env: {
          MUFFIN_EXEC_LOCAL: '',
          PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
          FIXTURE_UNEXPECTED_SUPERVISOR: unexpected,
        },
        main: [],
      });
      const legacyName = 'muffin-gateway.service';
      const units = join(inst.xdg, 'systemd', 'user');
      const legacy = join(units, legacyName);
      const write = ['gateway', 'install', '--write'];
      const plan = ['gateway', 'install'];
      const doctor = ['doctor', '--json'];
      const first = await inst.muffin(write);
      expect([0, 1], first.err).toContain(first.code);
      expect(first.err).toContain(legacy);
      const marker = join(inst.home, 'gateway.stopped');
      writeFileSync(marker, 'legacy fixture stopped\n', { mode: 0o600 });
      const prior = { unit: snapshot(legacy), marker: snapshot(marker) };

      const homeB = join(inst.workspace, 'second-home');
      const init = await inst.muffinAt(
        homeB,
        ['init', '--provider', 'openai-compat', '--base-url', inst.provider.baseUrl],
        'sk-acceptance-fake-key',
      );
      expect(init.code, init.err).toBe(0);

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
      expect(bytes).toContain(`WorkingDirectory=${homeB}\n`);
      expect(supervisor((await inst.muffinAt(homeB, doctor)).out)).toMatchObject({
        level: 'ok',
        detail: expect.stringContaining(other),
      });
      const repeated = await inst.muffinAt(homeB, write);
      expect([0, 1], repeated.err).toContain(repeated.code);
      expect(repeated.err).toContain(other);
      expect(readFileSync(other, 'utf8')).toBe(bytes);
      expect(readdirSync(units).sort()).toEqual([legacyName, ...otherNames].sort());
      expect(snapshot(legacy)).toEqual(prior.unit);
      expect(snapshot(marker)).toEqual(prior.marker);
      expect(existsSync(unexpected)).toBe(false);
      expect(inst.provider.main()).toHaveLength(0);
    } finally {
      try {
        await inst?.cleanup();
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    }
  },
  90_000,
);
