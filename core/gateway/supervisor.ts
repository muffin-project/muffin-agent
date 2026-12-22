import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { isAbsolute } from 'node:path';
import { readSystemdUnit, withSystemdIdentity } from './systemd-identity.js';
import { planUnit, type UnitOptions, type UnitPlan } from './unit.js';

/**
 * "Is the supervisor actually holding this up" — `doctor`'s missing half.
 *
 * `readGateway` (lock.ts) answers "is a gateway process alive right now",
 * which a bare `muffin gateway run` typed into a terminal also makes true.
 * ADR-0035's own words, owner, A1: continuity belongs to Muffin, not to that
 * pid. A gateway with no supervisor behind it dies the moment the terminal
 * does, does not come back at boot, and does not survive a Linux logout
 * without linger — and before this file `doctor` had no way to tell that
 * gateway from a properly supervised one; both read "attivo · pid …".
 *
 * Pure core, injected probes — the same split `unit.ts` already uses for
 * `planUnit`/`resolveLauncher`: `doctor` runs on the owner's real machine and
 * has to reach a real `systemctl`/`loginctl`/`launchctl`, a test must reach
 * none of them. Every probe is optional so a test only supplies the one it is
 * exercising — a Linux-shaped test has no business stubbing `launchdLoaded`,
 * and an absent probe degrades to "not confirmed" rather than throwing.
 *
 * **Never `fail`.** A missing supervisor is a real gap the owner should close
 * before trusting Muffin to survive a reboot, but it is not the class of
 * broken `doctor` reserves `fail` for (config missing, root of trust
 * refusing) — the gateway, if one happens to be running, still works today.
 */

export type SupervisorProbes = {
  /** Is the unit/plist file where `planUnit` would write it? */
  unitFileExists: (path: string) => boolean;
  /** Linux doctor: read back the Home binding, or return undefined when unverified. */
  systemdHome?: (home: string, unit: string) => { directory: string; matches: boolean } | undefined;
  /** Confirm the loaded fragment and effective environment before claiming this service. */
  systemdBindingLoaded?: (home: string, unit: string, path: string) => boolean;
  /** Linux: `systemctl --user is-enabled <service>` exited 0. */
  systemdEnabled?: (unit: string) => boolean;
  /**
   * Linux: `systemctl --user is-failed <service>` exited 0 — note the polarity,
   * that command answers *yes it is failed* with a zero exit.
   *
   * `is-enabled` answers a question about the **future** (will systemd start
   * this at boot), and until this probe existed it was the only question asked.
   * A unit can be enabled and dead at the same time, and on this unit that is
   * not a transient: `RestartPreventExitStatus` (unit.ts) deliberately keeps
   * systemd from restarting a permanent failure, so `failed` means *nothing is
   * coming back on its own*. That is exactly the state `doctor` existed to
   * catch, and it was reporting it green.
   */
  systemdFailed?: (unit: string) => boolean;
  /** Linux: `loginctl show-user <user> -p Linger` says `Linger=yes` — without it the user unit dies at logout. */
  lingerEnabled?: () => boolean;
  /** macOS: `launchctl print gui/$(id -u)/<label>` exited 0. */
  launchdLoaded?: (label: string) => boolean;
};

export type SupervisorStatus =
  | { engaged: true; detail: string; serviceName?: string }
  | { engaged: false; detail: string; remedy: string };

/**
 * The pure check. `home`/`homeDir`/`configHome` feed `planUnit` for the exact
 * path `muffin gateway install` would use — the same computation, not a
 * second one that could drift from it.
 */
export function checkSupervisor(
  platform: NodeJS.Platform,
  home: string,
  gatewayRunning: boolean,
  probes: SupervisorProbes,
  homeDir: string = homedir(),
  configHome: string | undefined = process.env['XDG_CONFIG_HOME'],
): SupervisorStatus {
  // `exec`'s content never reaches `.path` (systemdPlan/launchdPlan in
  // unit.ts compute it from platform/home/homeDir/configHome alone) — a
  // placeholder here cannot make this check look at the wrong file.
  let options: UnitOptions;
  try {
    options = withSystemdIdentity({
      platform,
      home,
      exec: ['muffin', 'gateway', 'run'],
      homeDir,
      ...(configHome ? { configHome } : {}),
    });
  } catch {
    return {
      engaged: false,
      detail: `identità del servizio non verificabile per la Home ${home}`,
      remedy: 'verifica il registro del servizio prima di riprovare',
    };
  }
  const plan = planUnit(options);

  if (!probes.unitFileExists(plan.path)) {
    return gatewayRunning
      ? {
          engaged: false,
          detail: `nessuna unit/plist in ${plan.path}: questo gateway vive finché il terminale che l'ha lanciato vive`,
          remedy: '`muffin gateway install --write`, poi i comandi che stampa per attivarla',
        }
      : {
          engaged: false,
          detail: `nessuna unit/plist in ${plan.path}: il gateway non riparte da solo al boot`,
          remedy: '`muffin gateway install --write`',
        };
  }

  const { serviceName } = plan;
  if (plan.kind === 'launchd') {
    if (probes.launchdLoaded?.(serviceName) ?? false) {
      return { engaged: true, detail: `${plan.path} — launchd lo tiene caricato` };
    }
    return {
      engaged: false,
      detail: `${plan.path} esiste ma launchd non lo ha (ancora) caricato`,
      remedy: `launchctl bootstrap gui/$(id -u) ${plan.path}`,
    };
  }

  const failedRemedy = `systemctl --user status ${serviceName}, e journalctl --user -u ${serviceName} -n 50 per il perché`;
  let boundHome = options.home;
  if (probes.systemdHome !== undefined) {
    const binding = probes.systemdHome(home, serviceName);
    const readbackRemedy = `verifica con systemctl --user show --property=WorkingDirectory ${serviceName}`;
    if (!binding) {
      const detail = `WorkingDirectory di ${serviceName} non verificabile per la Home ${home}`;
      // A failed state is evidence about the unit name even without its Home binding.
      if (probes.systemdFailed?.(serviceName)) {
        return {
          engaged: false,
          detail: `${serviceName} è in stato failed. ${detail}`,
          remedy: failedRemedy,
        };
      }
      return { engaged: false, detail, remedy: readbackRemedy };
    }
    if (!binding.matches) {
      return {
        engaged: false,
        detail: `${serviceName} ha WorkingDirectory=${binding.directory}, diversa dalla Home ${home}`,
        remedy: readbackRemedy,
      };
    }
    // Older units may have been installed via an alias. Registered units
    // always name the canonical Home recorded during installation.
    if (options.systemdServiceName === undefined) boundHome = binding.directory;
  }

  if (
    (options.systemdServiceName !== undefined || probes.systemdBindingLoaded !== undefined) &&
    !probes.systemdBindingLoaded?.(boundHome, serviceName, plan.path)
  ) {
    return {
      engaged: false,
      detail: `unità ${serviceName} non verificabile per la Home ${home}`,
      remedy: `verifica FragmentPath, WorkingDirectory e MUFFIN_HOME con systemctl --user show ${serviceName}`,
    };
  }

  if (!(probes.systemdEnabled?.(serviceName) ?? false)) {
    return {
      engaged: false,
      detail: `${plan.path} esiste ma il servizio non è enabled`,
      remedy: `systemctl --user enable --now ${serviceName}`,
    };
  }
  // Prima del linger, di proposito: «è giù adesso e non torna» batte «morirà
  // al prossimo logout». Un servizio failed è già il guasto che l'altro
  // controllo si limita a prevedere.
  if (probes.systemdFailed?.(serviceName) ?? false) {
    return {
      engaged: false,
      detail:
        `${plan.path} è enabled ma il servizio è in stato failed — ` +
        `su questa unit non riparte da solo (RestartPreventExitStatus), quindi resta giù finché non lo si guarda`,
      remedy: failedRemedy,
    };
  }
  if (!(probes.lingerEnabled?.() ?? false)) {
    return {
      engaged: false,
      detail: `${plan.path} enabled, ma senza linger muore al logout`,
      remedy: 'loginctl enable-linger "$USER"',
    };
  }
  return { engaged: true, detail: `${plan.path} — enabled, linger attivo`, serviceName };
}

/** The generated Linux unit sets WorkingDirectory to its data Home. */
export function readSystemdHome(
  home: string,
  unit: string,
  env?: NodeJS.ProcessEnv,
): { directory: string; matches: boolean } | undefined {
  const result = spawnSync(
    'systemctl',
    ['--user', 'show', '--property=WorkingDirectory', '--value', unit],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, env },
  );
  if (result.error || result.status !== 0) return undefined;
  const directory = result.stdout.replace(/\r?\n$/, '');
  if (!isAbsolute(directory) || /[\r\n]/.test(directory)) return undefined;
  if (directory === home) return { directory, matches: true };
  try {
    return { directory, matches: realpathSync(directory) === realpathSync(home) };
  } catch {
    return undefined;
  }
}

/** Only a stock unit with a matching, current manager definition can be started. */
export function isPlannedSystemdUnitLoaded(
  home: string,
  plan: UnitPlan,
  env?: NodeJS.ProcessEnv,
): boolean {
  return (
    plan.kind === 'systemd' &&
    matchesSystemdBinding(home, plan.serviceName, plan.path, plan.text, env)
  );
}

// Restart uses the installed unit, which can refer to an earlier build's
// launcher. Installation and start additionally require the planned bytes.
function matchesSystemdBinding(
  home: string,
  serviceName: string,
  path: string,
  expectedText?: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (!isAbsolute(path) || /[\r\n]/.test(path)) return false;
  let text: string | undefined;
  try {
    text = readSystemdUnit(path);
  } catch {
    return false;
  }
  if (text === undefined || (expectedText !== undefined && text !== expectedText)) return false;
  const directives = text.split('\n');
  const directories = directives.filter((line) => line.startsWith('WorkingDirectory='));
  if (directories.length !== 1 || directories[0] !== `WorkingDirectory=${home}`) return false;
  const environment = directives
    .filter((line) => line.startsWith('Environment='))
    .map((line) => line.slice('Environment='.length));
  // A second assignment on one line could override the registered Home.
  if (environment.some((assignment) => /\s/.test(assignment))) return false;
  const homes = environment.filter((assignment) => assignment.startsWith('MUFFIN_HOME='));
  if (homes.length !== 1 || homes[0] !== `MUFFIN_HOME=${home}`) return false;
  const required = {
    Id: serviceName,
    LoadState: 'loaded',
    FragmentPath: path,
    NeedDaemonReload: 'no',
    DropInPaths: '',
    WorkingDirectory: home,
    Environment: environment.join(' '),
    UnsetEnvironment: '',
    PAMName: '',
  };
  const properties = [...Object.keys(required), 'EnvironmentFiles'];
  const result = spawnSync(
    'systemctl',
    ['--user', 'show', '--all', `--property=${properties.join(',')}`, '--', serviceName],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, env },
  );
  if (result.error || result.status !== 0) return false;
  const lines = result.stdout.replace(/\n$/, '').split('\n');
  // Some systemctl versions omit the empty array even with --all.
  const emptyFiles = lines.indexOf('EnvironmentFiles=');
  if (emptyFiles !== -1) lines.splice(emptyFiles, 1);
  return (
    lines.length === Object.keys(required).length &&
    Object.entries(required).every(([key, value]) => lines.includes(`${key}=${value}`))
  );
}

/**
 * What `doctor` actually asks the OS. Never a hard failure of its own: every
 * probe is wrapped so a missing binary, a non-zero exit or a hang (`timeout`,
 * short — this runs inside a command an owner is waiting on) all collapse to
 * "not confirmed" rather than taking `doctor` down or making it wait. Not
 * `spawnSync('which', …)` for existence — `unitFileExists` is a plain
 * `existsSync`, the same PATH-free check `cli/gateway.ts`'s own
 * `hasSystemdNotify` uses and for the same reason.
 */
export function realSupervisorProbes(): SupervisorProbes {
  const ok = (cmd: string, args: string[]): boolean => {
    try {
      const result = spawnSync(cmd, args, { stdio: 'ignore', timeout: 2000 });
      return result.error === undefined && result.status === 0;
    } catch {
      return false;
    }
  };
  return {
    unitFileExists: (path) => existsSync(path),
    systemdHome: readSystemdHome,
    systemdBindingLoaded: matchesSystemdBinding,
    systemdEnabled: (unit) => ok('systemctl', ['--user', 'is-enabled', '--quiet', unit]),
    // Polarità invertita rispetto a tutte le altre sonde: `is-failed` esce 0
    // **quando è fallito**. Quindi qui `ok(...) === true` significa "rotto", e
    // il collasso a `false` di una sonda che non parte resta la lettura
    // prudente giusta — non confermato, non "sicuramente sano".
    systemdFailed: (unit) => ok('systemctl', ['--user', 'is-failed', '--quiet', unit]),
    lingerEnabled: () => {
      try {
        // `userInfo().username` e non `process.env['USER']`: sotto il gestore
        // systemd `USER` può non esserci affatto — la unit esporta solo
        // MUFFIN_HOME e PATH (unit.ts) — e `loginctl show-user ""` fallisce,
        // che questa sonda leggeva come "linger assente". Cioè `doctor`
        // lanciato da un job diceva all'owner di abilitare il linger su una
        // macchina dove era già attivo.
        const result = spawnSync(
          'loginctl',
          ['show-user', process.env['USER'] || userInfo().username, '-p', 'Linger'],
          {
            timeout: 2000,
          },
        );
        return (
          result.error === undefined &&
          result.status === 0 &&
          /Linger=yes/.test(result.stdout?.toString() ?? '')
        );
      } catch {
        return false;
      }
    },
    launchdLoaded: (label) =>
      ok('launchctl', ['print', `gui/${process.getuid?.() ?? ''}/${label}`]),
  };
}
