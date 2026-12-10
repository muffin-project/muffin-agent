import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { GatewayLock } from '../../../core/gateway/lock.js';
import { type Install, install } from '../harness.js';

async function whileDraining(home: string, check: () => Promise<void>) {
  const db = new Database(join(home, 'muffin.db'));
  try {
    const lock = new GatewayLock(db);
    lock.claim(new Date(), 'in attesa');
    expect(lock.markDraining()).toBe(1);
    try {
      await check();
    } finally {
      lock.release();
    }
  } finally {
    db.close();
  }
}

it.runIf(process.platform === 'linux')(
  'starts only the installed systemd gateway attested to the selected Home',
  async () => {
    const bin = mkdtempSync(join(tmpdir(), 'muffin-start-binding-'));
    const report = join(bin, 'show');
    const starts = join(bin, 'starts');
    writeFileSync(
      join(bin, 'systemctl'),
      `#!/bin/sh
case "$*" in
  '--user show --all --property='*' -- muffin-gateway.service') cat "$FIXTURE_SYSTEMD_REPORT" ;;
  '--user start '*) printf '%s\\n' "$*" >> "$FIXTURE_SYSTEMD_STARTS"; exit 42 ;;
  *) exit 1 ;;
esac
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
          FIXTURE_SYSTEMD_REPORT: report,
          FIXTURE_SYSTEMD_STARTS: starts,
        },
        main: [],
      });
      const home = inst.home;
      const otherHome = join(inst.workspace, 'second-home');
      mkdirSync(otherHome);
      const installUnit = await inst.muffin(['gateway', 'install', '--write']);
      expect([0, 1], installUnit.err).toContain(installUnit.code);
      const unit = join(inst.xdg, 'systemd/user/muffin-gateway.service');
      const installed = readFileSync(unit, 'utf8');
      const environment = [...installed.matchAll(/^Environment=(.+)$/gm)]
        .map((match) => match[1])
        .join(' ');
      expect(environment).toContain(`MUFFIN_HOME=${home}`);

      const stray = join(dirname(home), '.config', 'systemd', 'user', 'ai.muffin.gateway.service');
      mkdirSync(dirname(stray), { recursive: true });
      writeFileSync(stray, '# unrelated fixture\n');

      const verified = {
        Id: basename(unit),
        LoadState: 'loaded',
        FragmentPath: unit,
        NeedDaemonReload: 'no',
        DropInPaths: '',
        WorkingDirectory: home,
        Environment: environment,
        UnsetEnvironment: '',
        PAMName: '',
      };
      const writeReport = (properties: Record<string, string>) => {
        writeFileSync(
          report,
          `${Object.entries(properties)
            .map(([key, value]) => `${key}=${value}`)
            .join('\n')}\n`,
        );
      };
      const command = ['gateway', 'start'];
      const marker = join(home, 'gateway.stopped');
      writeFileSync(marker, 'stopped A');
      writeReport(verified);
      const selected = await inst.muffin(command);
      expect(selected.code, selected.err).toBe(2);
      expect(selected.err).toContain('uscita 42');
      expect(readFileSync(starts, 'utf8')).toBe(`--user start ${basename(unit)}\n`);
      expect(existsSync(marker)).toBe(false);
      rmSync(starts);

      const otherMarker = join(otherHome, 'gateway.stopped');
      writeFileSync(otherMarker, 'stopped B');
      const other = await inst.muffinAt(otherHome, command);
      expect(other.code, other.err).toBe(1);
      expect(readFileSync(otherMarker, 'utf8')).toBe('stopped B');
      expect(existsSync(starts)).toBe(false);

      const fixture = inst;
      await whileDraining(otherHome, async () => {
        const status = await fixture.muffinAt(otherHome, ['gateway', 'status']);
        expect(status.out).toContain('drenaggio');
        const draining = await fixture.muffinAt(otherHome, command);
        const markerBytes = existsSync(otherMarker) ? readFileSync(otherMarker, 'utf8') : null;
        expect
          .soft({ code: draining.code, marker: markerBytes, startSent: existsSync(starts) })
          .toEqual({ code: 1, marker: 'stopped B', startSent: false });
        expect.soft(draining.err).toContain('avvio rifiutato');
      });

      await whileDraining(home, async () => {
        writeFileSync(marker, 'stopped A');
        writeReport({ ...verified, NeedDaemonReload: 'yes' });
        const unverifiable = await fixture.muffin(command);
        const markerBytes = existsSync(marker) ? readFileSync(marker, 'utf8') : null;
        expect
          .soft({ code: unverifiable.code, marker: markerBytes, startSent: existsSync(starts) })
          .toEqual({ code: 1, marker: 'stopped A', startSent: false });

        writeFileSync(marker, 'stopped A');
        writeReport(verified);
        const draining = await fixture.muffin(command);
        expect(draining.code, draining.err).toBe(0);
        expect(draining.out).toContain('drenaggio');
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(starts)).toBe(false);

        writeReport({ ...verified, NeedDaemonReload: 'yes' });
        const withoutMarker = await fixture.muffin(command);
        expect(withoutMarker.code, withoutMarker.err).toBe(0);
        expect(withoutMarker.out).toContain('drenaggio');
        expect(existsSync(starts)).toBe(false);
      });

      writeFileSync(marker, 'stopped A');
      for (const invalid of [
        { Id: 'other.service' },
        { LoadState: 'masked' },
        { FragmentPath: stray },
        { NeedDaemonReload: 'yes' },
        { DropInPaths: join(bin, 'override.conf') },
        { Environment: environment.replace(home, otherHome) },
        { EnvironmentFiles: join(bin, 'override.env') },
        { UnsetEnvironment: 'MUFFIN_HOME' },
      ]) {
        writeReport({ ...verified, ...invalid });
        const refused = await inst.muffin(command);
        expect(refused.code, JSON.stringify(invalid)).toBe(1);
        expect(refused.err).toContain('avvio rifiutato');
        expect(readFileSync(marker, 'utf8')).toBe('stopped A');
        expect(existsSync(starts)).toBe(false);
      }

      writeReport(verified);
      writeFileSync(unit, `${installed}\n# edited fixture unit\n`);
      expect((await inst.muffin(command)).code).toBe(1);
      expect(readFileSync(marker, 'utf8')).toBe('stopped A');
      expect(existsSync(starts)).toBe(false);
      writeFileSync(unit, installed);

      rmSync(report);
      expect((await inst.muffin(command)).code).toBe(1);
      expect(readFileSync(marker, 'utf8')).toBe('stopped A');
      expect(existsSync(starts)).toBe(false);
      expect(readFileSync(unit, 'utf8')).toBe(installed);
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
