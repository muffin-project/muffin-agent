import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DRAIN_BUDGET_MS, EXIT_STOPPED } from './service.js';

/**
 * The supervisor's half, generated rather than pasted from a README.
 *
 * ADR-0035's research section is the specification, and one paragraph of it is
 * the reason this file has tests instead of being a template literal:
 *
 * > se l'unit punta `WorkingDirectory` a un checkout che poi si sposta, systemd
 * > fallisce allo CHDIR **prima che Python parta**, quindi l'auto-riparazione
 * > all'avvio non gira mai e *"`Restart=always` crash-loopa per sempre su una
 * > directory morta"*.
 *
 * So everything here is anchored to `~/.muffin`, which does not move, and the
 * one line that must name an executable — `ExecStart` — prefers the launcher
 * symlink `install.sh` creates over the file inside the build, because a
 * symlink can be re-pointed after a move and a baked path cannot.
 *
 * ## What is deliberately not here
 *
 * `StartLimitIntervalSec=0`. Hermes sets it and restarts forever; the ADR
 * refuses it by name. A Muffin that cannot read its own config has to stay down
 * and say so, so the unit keeps systemd's default rate limit *and* names the
 * exit codes that must never be retried.
 *
 * ## The three exits, and what each supervisor is asked to do with them
 *
 * | exit | means | systemd | launchd |
 * |---|---|---|---|
 * | 0 | drained, restart me (SIGUSR1) | restarts | restarts |
 * | `EXIT_STOPPED` | told to stop | stays down | **restarts** — see the warning |
 * | `EXIT_PERMANENT` | will not fix itself | stays down | **restarts** — see the warning |
 * | anything else | crash | restarts | restarts |
 *
 * The row that used to be wrong in both directions is the middle one. With
 * `Restart=always` and nothing else, a drained `muffin gateway stop` came back
 * `RestartSec` later — stop did not stop, on the Linux VPS that is production.
 * With launchd's `SuccessfulExit: false`, the SIGUSR1 drain-restart exited 0
 * and the agent stayed down, which is the opposite failure and defeats the
 * signal's only purpose. The bottom row is the property neither fix is allowed
 * to cost: **a crash still restarts on both.**
 *
 * `RestartPreventExitStatus` does not disarm the supervisor's own verbs:
 * `systemctl stop` and `systemctl restart` are explicit jobs, and the setting
 * governs what systemd does *on its own* when the process exits.
 */

/**
 * How long systemd waits for a watchdog ping. The gateway pings at half of it
 * (`notify.ts`), so this is the ceiling on "up but wedged" going unnoticed.
 * A minute: long enough that a slow model call inside a tick cannot trip it,
 * short enough that a stuck gateway is restarted before the next hourly job.
 */
export const WATCHDOG_SEC = 60;

/** Pause between restarts. Long enough that a crash loop is visible as a loop. */
export const RESTART_SEC = 5;

/**
 * The supervisor must outlast our own drain, or it SIGKILLs in the middle of
 * the shutdown it asked for — losing exactly the turn the drain protects.
 * Derived, never typed twice.
 */
export const STOP_TIMEOUT_SEC = Math.ceil(DRAIN_BUDGET_MS / 1000) + 15;

/**
 * EX_CONFIG. The gateway exits with this when the failure will not fix itself
 * by retrying, and the unit tells systemd not to restart on it. This pair is
 * the "transitorio contro non si risolve riprovando" distinction the ADR
 * requires — either half alone does nothing.
 */
export const EXIT_PERMANENT = 78;

export const SERVICE_NAME = 'muffin-gateway';
export const LAUNCHD_LABEL = 'ai.muffin.gateway';

export type UnitPlan = {
  kind: 'systemd' | 'launchd';
  /** Full systemd unit name or bare launchd label, without the launchd domain. */
  serviceName: string;
  /** Where the file belongs on this platform. */
  path: string;
  text: string;
  /**
   * What the owner reads to make it live — prose, for a terminal.
   *
   * Not a program: the list carries a comment line, a shell substitution
   * (`$(id -u)`), a variable (`"$USER"`) and a trailing `# perché` on the
   * step people skip. Executing it verbatim is how a display list quietly
   * becomes the wrong thing. `activation` is the executable form, and the two
   * are generated side by side so they cannot drift apart.
   */
  commands: string[];
  /**
   * The same activation, as argv — what `--start` actually runs.
   *
   * Empty when the caller did not say **who** is installing (`identity`): the
   * printed form can afford `$(id -u)` because a shell expands it, and this
   * one cannot afford to guess. `--start` then refuses and says so, rather
   * than bootstrapping some other uid's agent.
   */
  activation: { argv: string[]; why: string }[];
  /** What they need to know before trusting it. */
  warnings: string[];
};

export type UnitOptions = {
  platform: NodeJS.Platform;
  /** The **data** home (`~/.muffin`). Everything anchors here. */
  home: string;
  /** argv for ExecStart — see `resolveLauncher`. */
  exec: string[];
  configHome?: string;
  homeDir?: string;
  /** Selected by the per-Home systemd identity resolver. */
  systemdServiceName?: string;
  /**
   * Chi sta installando, per la forma eseguibile dell'attivazione.
   *
   * `launchctl bootstrap gui/<uid>` e `loginctl enable-linger <user>` nominano
   * un utente: nella lista stampata lo fa la shell, qui deve farlo il chiamante.
   * Il planner resta puro, e senza questo campo `activation` è vuota invece di
   * contenere un indovinello.
   */
  identity?: { user: string; uid: number } | undefined;
  /**
   * The Muffin-owned tool bin directory (verified bubblewrap), resolved once by
   * the installer and handed to every reader — the unit, the launcher, the
   * root-managed execution — instead of each rebuilding a PATH string. It sits
   * immediately after the interpreter, so it wins over any system copy.
   *
   * The caller looks it up (`MUFFIN_TOOL_BIN`, written by `install.sh` beside
   * the launcher PATH) and passes it explicitly; the planner stays pure.
   */
  toolBinDir?: string;
  /**
   * The directory of the Node interpreter this install is running under —
   * `dirname(process.execPath)`. The caller probes, the planner stays pure.
   *
   * Found on the owner's machine during the RETURN install, and it made the
   * supervisor's whole promise false: `launchctl bootstrap` returned 0, the
   * agent never came up, and `gateway.err` said `env: node: No such file or
   * directory` — exit 127, every ten seconds. `exec` deliberately points at
   * the launcher symlink (see `resolveLauncher`), which is a script starting
   * `#!/usr/bin/env node`; neither launchd nor systemd puts a Homebrew or nvm
   * Node on the PATH it hands a service. So the unit has to say where the
   * interpreter is, or it supervises nothing.
   *
   * The system directories stay in the list: the gateway spawns other things,
   * and a PATH holding only Node would break them.
   */
  interpreterDir?: string | undefined;
  /**
   * Is `systemd-notify(1)` on PATH? The caller probes; the planner stays pure.
   *
   * It decides `Type=notify` against `Type=exec`, and getting it wrong is not a
   * degraded watchdog — it is a unit that never starts. Under `Type=notify` the
   * `READY=1` datagram is what tells systemd the service came up, and we cannot
   * send it without that binary (Node cannot open an `AF_UNIX SOCK_DGRAM`
   * socket — see `notify.ts`). So systemd waits the whole `TimeoutStartSec`
   * (90 s by default), kills it, and `Restart=always` tries again — forever,
   * without ever tripping the start rate limit, because five starts inside ten
   * seconds is impossible when each one takes a minute and a half.
   *
   * Defaults to true: the option exists so a machine without it gets a unit
   * that works, not so every caller has to think about it.
   */
  systemdNotify?: boolean;
};

/**
 * What the caller has to be able to answer to find a stable interpreter
 * directory. Injected so the test can build a Homebrew, a distro and an nvm
 * machine without being on one.
 */
export type InterpreterProbes = {
  /** The directories on the PATH this install was launched with. */
  pathEntries: () => string[];
  /** What the path resolves to, or `null` when it does not resolve. */
  realpath: (path: string) => string | null;
};

/**
 * The directory to put on the unit's PATH so `#!/usr/bin/env node` finds an
 * interpreter — **next month too**.
 *
 * `dirname(process.execPath)` is the obvious answer and it is the one that
 * expires. Node resolves `execPath` through symlinks, so on the owner's
 * machine it is `/opt/homebrew/Cellar/node@22/22.22.2_2/bin` — a directory
 * whose name carries a version *and a revision*, and which Homebrew deletes on
 * the next `brew upgrade`. The unit then points at a path that no longer
 * exists, `env node` exits 127, and launchd retries every ten seconds forever.
 *
 * That is the exact failure this option was added to fix (see `interpreterDir`
 * above, found during the RETURN install): the repair replaced "no node on the
 * PATH" with "a node path with an expiry date", and `gateway.err` on that same
 * machine carries both episodes.
 *
 * The discriminant is not a list of package managers: it is **another way to
 * reach this same interpreter**. The first PATH directory whose `node`
 * resolves to exactly `execPath` wins; otherwise nothing changes and the
 * interpreter's own directory is used, as before.
 *
 * A directory other than the interpreter's own can only resolve there through
 * a link — on the file, or on the directory holding it — and a link is the
 * package manager's own indirection point, its standing promise to keep
 * pointing at a working interpreter. The versioned directory it points *at* is
 * the artefact, and the artefact is what gets removed.
 *
 * The first draft of this also demanded that `node` itself be a symlink. That
 * check was worse than redundant: where `/usr/local/bin` is a symlinked
 * *directory*, `node` inside it is an ordinary file, and the check rejected
 * exactly the stable path it was meant to find.
 *
 * This makes it a strict improvement where a stable link exists (Homebrew,
 * MacPorts, a distro that links into `/usr/local/bin`) and a no-op where none
 * does (nvm, a hand-built Node) — never a guess.
 */
export function resolveInterpreterDir(execPath: string, probes: InterpreterProbes): string {
  const own = dirname(execPath);
  for (const dir of probes.pathEntries()) {
    if (dir === '' || dir === own) continue;
    // Equality with `execPath`, not merely "a node is here". A link to a
    // *different* interpreter would run the unit under a Node this install was
    // never tested on, and it would do it silently.
    if (probes.realpath(join(dir, 'node')) !== execPath) continue;
    return dir;
  }
  return own;
}

/** The system directories a service still needs, after the interpreter's own. */
const SYSTEM_PATH = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/**
 * `PATH` for the unit, or `null` when the caller did not say where Node is.
 *
 * The Muffin tool bin dir, when the installer provisioned one, comes right
 * after the interpreter and before every system directory: the verified
 * bubblewrap is the one the sandbox probe and the runtime must select.
 */
function unitPath(interpreterDir: string | undefined, toolBinDir?: string): string | null {
  if (interpreterDir === undefined || interpreterDir === '') return null;
  const owned = toolBinDir !== undefined && toolBinDir !== '' ? [toolBinDir] : [];
  return [
    interpreterDir,
    ...owned,
    ...SYSTEM_PATH.filter((d) => d !== interpreterDir && d !== toolBinDir),
  ].join(':');
}

export function planUnit(options: UnitOptions): UnitPlan {
  return options.platform === 'darwin' ? launchdPlan(options) : systemdPlan(options);
}

function systemdPlan({
  home,
  exec,
  configHome,
  homeDir,
  systemdNotify = true,
  interpreterDir,
  toolBinDir,
  identity,
  systemdServiceName,
}: UnitOptions): UnitPlan {
  const dir = join(configHome ?? join(homeDir ?? homedir(), '.config'), 'systemd', 'user');
  const serviceName = systemdServiceName ?? `${SERVICE_NAME}.service`;
  const path = join(dir, serviceName);
  const supervision = systemdNotify
    ? `# notify e non simple: READY=1 distingue "il processo è partito" da "sta
# servendo", e WATCHDOG=1 è l'unica cosa che vede un processo su ma piantato.
Type=notify
# Il datagram di notifica lo manda systemd-notify, cioè un figlio: senza questa
# riga systemd lo ignora "for security reasons" e il watchdog non viene mai
# alimentato — cioè uccide un gateway sano ogni WatchdogSec. Vedi notify.ts.
NotifyAccess=all
WatchdogSec=${WATCHDOG_SEC}`
    : // Niente Type=notify senza systemd-notify sulla macchina: READY=1 non
      // partirebbe mai, systemd ucciderebbe il servizio a TimeoutStartSec e
      // Restart=always ci riproverebbe all'infinito. E niente WatchdogSec: con
      // Type=exec un watchdog dichiarato e mai alimentato uccide comunque un
      // processo sano. Vedi la nota in fondo a `muffin gateway install`.
      `# systemd-notify non è su PATH su questa macchina: Type=exec, che considera
# il servizio avviato quando il binario parte. Nessun watchdog — un processo
# "su ma piantato" qui non lo vede nessuno.
Type=exec`;
  const text = `[Unit]
Description=Muffin — runtime dell'agente personale
Documentation=https://github.com/muffin-project/muffin-agent
# La rete serve al primo turno, non all'avvio: Wants e non Requires, così un
# boot senza rete lascia comunque partire lo scheduler.
Wants=network-online.target
After=network-online.target

[Service]
${supervision}

ExecStart=${exec.join(' ')}
# Ancorato alla home dei dati, MAI al checkout del codice: un checkout che si
# sposta fa fallire systemd allo CHDIR prima ancora che il runtime carichi, e
# Restart=always va in crash-loop su una directory morta (ADR-0035).
WorkingDirectory=${home}
Environment=MUFFIN_HOME=${home}${
    unitPath(interpreterDir, toolBinDir) === null
      ? ''
      : `
Environment=PATH=${unitPath(interpreterDir, toolBinDir)}`
  }

Restart=always
RestartSec=${RESTART_SEC}
# Due uscite che systemd NON deve riavviare, e sono cose diverse:
#   ${EXIT_PERMANENT}  non si risolve riprovando — config assente o illeggibile, un
#       secret che manca, il root of trust che rifiuta. Misurato: sono questi
#       tre a uscire ${EXIT_PERMANENT}. Una chiave API *sbagliata* non è fra loro — viene
#       passata al provider e il 401 arriva dentro un turno, quindi il gateway
#       parte e resta su. Un fallimento di autenticazione a turno non è un
#       fallimento di avvio, e questa riga non lo copre.
#   ${EXIT_STOPPED} gliel'ha chiesto qualcuno (\`muffin gateway stop\`, SIGTERM). Senza
#       questa riga il drenaggio finiva e Restart=always lo riportava su dopo
#       ${RESTART_SEC}s: "stop" che non ferma niente.
# Non tocca \`systemctl stop|restart\`: quelli sono job espliciti, e questa riga
# governa solo cosa fa systemd di sua iniziativa quando il processo esce.
# Il rate limit di systemd NON è disabilitato, di proposito (ADR-0035): è
# l'ultima rete sotto questa riga.
RestartPreventExitStatus=${EXIT_PERMANENT} ${EXIT_STOPPED}
# ${EXIT_STOPPED} qui e NON ${EXIT_PERMANENT}, ed è la riga che decide cosa vede chi guarda.
# \`RestartPreventExitStatus\` dice a systemd di non riavviare; non dice che
# l'uscita andava bene. Senza questa riga un normale \`muffin gateway stop\`
# lascia la unit in stato \`failed\`: \`systemctl --user --failed\` la elenca e
# \`doctor\` — che da questa slice chiede davvero \`is-failed\` — allarmerebbe a
# ogni arresto voluto, che è il modo più rapido per insegnare a ignorarlo.
# ${EXIT_PERMANENT} resta fuori di proposito: config assente, secret mancante o root of
# trust che rifiuta *sono* un guasto, e devono restare rossi in systemd finché
# qualcuno li guarda.
SuccessExitStatus=${EXIT_STOPPED}
# I figli — server MCP, sandbox — li chiude il cgroup, non il parent.
KillMode=mixed
# Più lungo del nostro budget di drenaggio (${Math.round(DRAIN_BUDGET_MS / 1000)}s), o systemd
# SIGKILLa proprio il turno che il drenaggio esisteva per salvare.
TimeoutStopSec=${STOP_TIMEOUT_SEC}

[Install]
WantedBy=default.target
`;

  return {
    kind: 'systemd',
    serviceName,
    path,
    text,
    commands: [
      `mkdir -p ${dir}`,
      `muffin gateway install --write`,
      `systemctl --user daemon-reload`,
      `systemctl --user enable --now ${serviceName}`,
      `systemctl --user status ${serviceName}`,
      // Named because a user unit without it dies at logout, which presents as
      // "il gateway si ferma da solo ogni tanto" (ADR-0035).
      `loginctl enable-linger "$USER"   # senza questo la unit utente muore al logout`,
    ],
    // Senza `mkdir` e senza `gateway install --write`: quei due passi `--start`
    // li ha già fatti quando arriva qui. Restano i tre che trasformano un file
    // in un servizio, nell'ordine in cui la lista sopra li nomina.
    activation:
      identity === undefined
        ? []
        : [
            {
              argv: ['systemctl', '--user', 'daemon-reload'],
              why: 'perché systemd rilegga la unit appena scritta',
            },
            {
              argv: ['systemctl', '--user', 'enable', '--now', serviceName],
              why: "abilita all'avvio e la fa partire adesso",
            },
            {
              // Il passo che si salta, e il suo sintomo è il più difficile da
              // ricollegare alla causa: "il gateway si ferma da solo ogni
              // tanto" (ADR-0035). In una lista da copiare è l'ultima riga e
              // ha un commento in coda; qui non è saltabile.
              argv: ['loginctl', 'enable-linger', identity.user],
              why: 'senza, la unit utente muore al logout',
            },
          ],
    warnings: systemdNotify
      ? []
      : [
          `\`systemd-notify\` non è su PATH: la unit usa Type=exec e **non ha watchdog**. Resta il riavvio se il processo muore; non c'è niente che veda un gateway su ma piantato. Installa il pacchetto che porta systemd-notify (di solito \`systemd\` stesso) e rigenera la unit con \`muffin gateway install --write --force\`.`,
          `Il controllo guarda il PATH di questa shell. systemd avvia il servizio con un PATH suo: se lì il binario c'è, Type=notify andrebbe bene lo stesso — ma un Type=notify senza il mittente non degrada, non parte proprio (TimeoutStartSec, poi crash-loop), quindi in dubbio si sceglie quello che parte.`,
        ],
  };
}

function launchdPlan({
  home,
  exec,
  homeDir,
  interpreterDir,
  toolBinDir,
  identity,
}: UnitOptions): UnitPlan {
  const serviceName = LAUNCHD_LABEL;
  const path = join(homeDir ?? homedir(), 'Library', 'LaunchAgents', `${serviceName}.plist`);
  const args = exec.map((a) => `      <string>${xml(a)}</string>`).join('\n');
  const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(serviceName)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(home)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MUFFIN_HOME</key>
    <string>${xml(home)}</string>${
      unitPath(interpreterDir, toolBinDir) === null
        ? ''
        : `
    <key>PATH</key>
    <string>${xml(unitPath(interpreterDir, toolBinDir) as string)}</string>`
    }
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <!-- Vivo finché quel file NON esiste (launchd.plist(5): PathState a false
       tiene vivo il job nella condizione inversa). È il modo di dire a launchd
       una cosa che con KeepAlive non si può dire.

       KeepAlive: true riportava su il gateway anche quando era stato l'owner a
       fermarlo — misurato sulla sua macchina il 28/08/2026. Le altre due forme
       erano peggio: {SuccessfulExit: false} riavvia solo su uscita ≠ 0, e il
       drenaggio da SIGUSR1 esce 0, quindi l'agente sarebbe restato giù proprio
       nel caso per cui quel segnale esiste; {SuccessfulExit: true} non
       rialzerebbe un crash.

       Il semaforo lo scrive "muffin gateway stop" e lo toglie "muffin gateway
       start". Un crash non lo scrive, quindi un crash torna su come prima.

       Il man page avverte che guardare il filesystem è race-prone: per quello
       il file lo controlla anche "gateway run" all'avvio, e se lo trova esce
       subito. Le due difese coprono buchi diversi — launchd evita il respawn,
       il controllo interno chiude la finestra in cui launchd non se n'è ancora
       accorto. -->
  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict>
      <key>${xml(join(home, 'gateway.stopped'))}</key>
      <false/>
    </dict>
  </dict>
  <key>ThrottleInterval</key>
  <integer>${RESTART_SEC * 2}</integer>
  <key>ExitTimeOut</key>
  <integer>${STOP_TIMEOUT_SEC}</integer>
  <key>StandardOutPath</key>
  <string>${xml(join(home, 'gateway.out'))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(home, 'gateway.err'))}</string>
</dict>
</plist>
`;

  return {
    kind: 'launchd',
    serviceName,
    path,
    text,
    commands: [
      `muffin gateway install --write`,
      `launchctl bootstrap gui/$(id -u) ${path}`,
      `launchctl print gui/$(id -u)/${serviceName}`,
      `# per fermarlo: launchctl bootout gui/$(id -u)/${serviceName}`,
    ],
    // `print` non c'è: è una verifica per gli occhi, non un passo. E il
    // `bootout` è un commento nella lista stampata proprio perché non va
    // eseguito ora — eseguirlo qui spegnerebbe ciò che si sta accendendo.
    activation:
      identity === undefined
        ? []
        : [
            {
              argv: ['launchctl', 'bootstrap', `gui/${identity.uid}`, path],
              why: 'registra il LaunchAgent e lo avvia',
            },
          ],
    warnings: [
      // The divergence, recorded rather than merely suffered.
      `launchd non ha un equivalente di RestartPreventExitStatus: un fallimento permanente (uscita ${EXIT_PERMANENT}: config o secret mancanti, root of trust che rifiuta) non lo tiene giù — riparte, al più ogni ${RESTART_SEC * 2}s. Il motivo finisce in ${join(home, 'gateway.err')}.`,
      `Uno stop **chiesto** invece lo tiene giù: \`muffin gateway stop\` scrive ${join(home, 'gateway.stopped')} e il KeepAlive di questo plist è condizionato a quel file (PathState). \`muffin gateway start\` lo toglie e lo riaccende. Un crash non scrive niente, quindi un crash torna su come prima.`,
      `launchd non ha watchdog: READY=1 e WATCHDOG=1 non hanno un ascoltatore su macOS, quindi qui la supervisione è "riavvia se muore", non "riavvia se si pianta".`,
    ],
  };
}

/** The five XML predefined entities. A `&` in a path is legal and breaks a plist. */
function xml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export type LauncherProbe = {
  /** Root of this build (the directory holding package.json). */
  buildRoot: string;
  /** The file the supervisor would otherwise have to name. */
  entry: string;
  candidates: string[];
  /** Injected for the test; `realpathSync` in production. */
  realpath?: (path: string) => string | null;
  /**
   * Does `entry` exist? Injected for the test; `existsSync` in production.
   *
   * Not paranoia: run from a source checkout under `tsx`, the entry is
   * `<checkout>/cli/main.js` and the source next to it is `main.ts` — only
   * `dist/cli/main.js` ever exists. `install.sh` makes the sanctioned path fine,
   * but `muffin init` offers the install on the dev path too, and a unit
   * pointing at a file that is not there does not degrade: systemd fails at
   * exec and crash-loops on a name.
   */
  entryExists?: (path: string) => boolean;
};

export type Launcher = { argv: string[]; warning: string | null };

/**
 * What `ExecStart` may point at.
 *
 * `ExecStart` has to name an executable, so it cannot be anchored to the data
 * home the way everything else is. The next best thing is the launcher symlink
 * `install.sh` writes into `~/.local/bin`: if the checkout moves, re-running
 * `install.sh` re-points the symlink and the unit keeps working untouched.
 *
 * A candidate counts only when it actually resolves **into this build** — the
 * same identity test `install.sh` performs, and for the same reason: Linux Mint
 * ships `/usr/bin/muffin`, the Cinnamon window manager (ADR-0012). Matching on
 * the name would hand systemd a window manager to supervise.
 */
export function resolveLauncher(probe: LauncherProbe): Launcher {
  const resolve =
    probe.realpath ??
    ((path: string): string | null => {
      try {
        return realpathSync(path);
      } catch {
        return null;
      }
    });

  for (const candidate of probe.candidates) {
    const target = resolve(candidate);
    if (target !== null && target.startsWith(probe.buildRoot)) {
      return { argv: [candidate, 'gateway', 'run'], warning: null };
    }
  }

  // "Foreign" means a candidate resolved to something outside this build, not
  // that we looked at some paths: the list always has entries (`/usr/local/bin`
  // and friends are unconditional), so counting it said "quelli trovati sono di
  // un altro programma" on a machine where nothing had been found at all.
  const foreign = probe.candidates.some((c) => resolve(c) !== null);
  const exists = (probe.entryExists ?? existsSync)(probe.entry);
  const missing = exists
    ? ''
    : ` **E ${probe.entry} non esiste**: sotto \`tsx\` da un checkout il sorgente è \`main.ts\`, il \`.js\` sta solo in \`dist/\`. Così com'è, il supervisore fallisce l'exec e riprova su un nome che non c'è.`;
  return {
    // The entry is executable only when it is the built `dist/cli/main.js`,
    // which `install.sh` chmod +x's along with the shebang the build keeps. The
    // source-checkout entry beside this file is a `.ts` and is neither — hence
    // the existence check above, which is what turns "ExecStart is fragile"
    // into "ExecStart is wrong".
    argv: [probe.entry, 'gateway', 'run'],
    warning: foreign
      ? `nessun launcher su PATH punta a questa build (quelli trovati sono di un altro programma: su Linux Mint \`muffin\` è il window manager di Cinnamon). L'unit punta direttamente a ${probe.entry}: se sposti il checkout, il supervisore fallisce prima ancora di caricare il runtime.${missing} Esegui \`./install.sh\` e rigenera.`
      : `l'unit punta direttamente a ${probe.entry}, dentro il checkout del codice. Se lo sposti, il supervisore fallisce allo CHDIR prima che il runtime carichi e va in crash-loop su una directory morta.${missing} Esegui \`./install.sh\` e rigenera l'unit.`,
  };
}

/**
 * Lines from `systemd-analyze verify` that are about this unit.
 *
 * systemd also walks host units. Ubuntu 26.04 warns that `CPUAccounting=`
 * was removed from xfs_scrub and the guest agent; those lines name another
 * absolute path and do not say this unit was rejected. A line that names no
 * file still counts: a parse failure is not someone else's unit.
 */
export function systemdDiagnosticsForUnit(unitPath: string, output: string): string {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && (line.includes(unitPath) || !line.startsWith('/')))
    .join('\n');
}
