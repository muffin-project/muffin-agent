import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it } from 'vitest';
import { type Install, install } from '../harness.js';

it.runIf(process.platform === 'linux')(
  'doctor only credits the systemd gateway unit to its configured Home',
  async () => {
    const bin = mkdtempSync(join(tmpdir(), 'muffin-fake-systemd-'));
    const workingDirectory = join(bin, 'working-directory');
    const failed = join(bin, 'failed');
    writeFileSync(
      join(bin, 'systemctl'),
      `#!/bin/sh
case "$*" in
  '--user show --property=WorkingDirectory --value muffin-gateway.service')
    cat "$FIXTURE_SYSTEMD_WORKING_DIRECTORY" ;;
  '--user show --all --property='*' -- muffin-gateway.service')
    unit="$XDG_CONFIG_HOME/systemd/user/muffin-gateway.service"
    printf 'Id=muffin-gateway.service\\nLoadState=loaded\\nFragmentPath=%s\\nNeedDaemonReload=no\\nDropInPaths=\\n' "$unit"
    printf 'WorkingDirectory=%s\\n' "$(cat "$FIXTURE_SYSTEMD_WORKING_DIRECTORY")"
    printf 'Environment=%s\\nUnsetEnvironment=\\nPAMName=\\n' "$(sed -n 's/^Environment=//p' "$unit" | paste -sd ' ' -)" ;;
  '--user is-enabled --quiet muffin-gateway.service') test ! -f "$FIXTURE_SYSTEMD_FAILED" ;;
  '--user is-failed --quiet muffin-gateway.service') test -f "$FIXTURE_SYSTEMD_FAILED" ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    writeFileSync(join(bin, 'loginctl'), '#!/bin/sh\nprintf "Linger=yes\\n"\n', { mode: 0o700 });

    let inst: Install | undefined;
    try {
      inst = await install({
        compiled: true,
        env: {
          MUFFIN_EXEC_LOCAL: '',
          PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
          FIXTURE_SYSTEMD_WORKING_DIRECTORY: workingDirectory,
          FIXTURE_SYSTEMD_FAILED: failed,
        },
        main: [],
      });
      const secondHome = join(inst.workspace, 'second-home');
      const init = await inst.muffinAt(
        secondHome,
        ['init', '--provider', 'openai-compat', '--base-url', inst.provider.baseUrl],
        'sk-acceptance-fake-key',
      );
      expect(init.code, init.err).toBe(0);
      const unit = await inst.muffin(['gateway', 'install', '--write']);
      // A source checkout can warn about its direct launcher after writing the unit.
      expect([0, 1], unit.err).toContain(unit.code);
      const unitPath = join(inst.xdg, 'systemd/user/muffin-gateway.service');
      expect(unit.err).toContain(unitPath);
      const installed = readFileSync(unitPath, 'utf8');
      const configuredDirectory = /^WorkingDirectory=(.+)$/m.exec(installed)?.[1];
      expect(configuredDirectory).toBe(inst.home);

      const secondPlan = await inst.muffinAt(secondHome, ['gateway', 'install']);
      expect([0, 1], secondPlan.err).toContain(secondPlan.code);
      // Until the manager confirms the binding, B cannot claim A's unit or activate it.
      expect(secondPlan.err).not.toContain('muffin-gateway.service');
      expect(secondPlan.err).not.toMatch(/systemctl|loginctl/);
      expect(secondPlan.err).toContain('gateway install --write');
      expect(secondPlan.out).toContain(`WorkingDirectory=${secondHome}\n`);
      const secondWrite = await inst.muffinAt(secondHome, ['gateway', 'install', '--write']);
      expect(secondWrite.code, secondWrite.err).toBe(2);
      expect(readFileSync(unitPath, 'utf8')).toBe(installed);

      const doctor = ['doctor', '--json'];
      const supervisor = (out: string) =>
        (
          JSON.parse(out) as { checks: { name: string; level: string; detail: string }[] }
        ).checks.find((check) => check.name === 'supervisore');
      writeFileSync(workingDirectory, `${configuredDirectory}\n`);
      const first = await inst.muffin(doctor);
      const second = await inst.muffinAt(secondHome, doctor);
      expect(supervisor(first.out)).toMatchObject({ level: 'ok' });
      expect(supervisor(second.out)).toMatchObject({
        level: 'warn',
        detail: `muffin-gateway.service ha WorkingDirectory=${inst.home}, diversa dalla Home ${secondHome}`,
      });

      const alias = join(inst.workspace, 'home-alias');
      symlinkSync(inst.home, alias);
      writeFileSync(unitPath, installed.replaceAll(inst.home, alias));
      writeFileSync(workingDirectory, `${alias}\n`);
      const aliased = await inst.muffin(doctor);
      expect(supervisor(aliased.out)).toMatchObject({ level: 'ok' });
      writeFileSync(unitPath, installed);

      const unverifiedDetail = `WorkingDirectory di muffin-gateway.service non verificabile per la Home ${inst.home}`;
      writeFileSync(workingDirectory, `${join(inst.workspace, 'missing-directory')}\n`);
      const unresolved = await inst.muffin(doctor);
      expect.soft(supervisor(unresolved.out)).toMatchObject({
        level: 'warn',
        detail: unverifiedDetail,
      });

      rmSync(workingDirectory);
      const unavailable = await inst.muffin(doctor);
      expect(supervisor(unavailable.out)).toMatchObject({
        level: 'warn',
        detail: unverifiedDetail,
      });

      writeFileSync(failed, '');
      const failedWithoutBinding = await inst.muffin(doctor);
      expect.soft(supervisor(failedWithoutBinding.out)).toMatchObject({
        level: 'warn',
        detail: `muffin-gateway.service è in stato failed. ${unverifiedDetail}`,
        remedy: expect.stringContaining('systemctl --user status muffin-gateway.service'),
      });
      expect(inst.provider.main()).toHaveLength(0);
    } finally {
      try {
        await inst?.cleanup();
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    }
  },
  60_000,
);
