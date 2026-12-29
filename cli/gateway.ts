import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import DatabaseCtor from 'better-sqlite3';
import { makeAnchorLane } from '../agent/anchor-run.js';
import { makeCommitmentLane } from '../agent/commitment-run.js';
import { runTurn } from '../agent/loop.js';
import { buildRuntime, readMcpStartup } from '../agent/runtime.js';
import { makeJobRunner } from '../agent/scheduler-run.js';
import {
  deliverSoftwareUpdateSummary,
  enqueueSoftwareUpdateSummary,
  isSoftwareUpdateDestination,
  type SoftwareUpdateWake,
} from '../agent/software-update.js';
import {
  type AttachStream,
  type LaneDeliver,
  makeLaneRunner,
  NO_SURFACE,
} from '../agent/turn-lane.js';
import { startBackgroundNotices } from '../core/background/notify.js';
import { ConfigError, loadConfig, paths } from '../core/config/config.js';
import { ensurePrivateDir, tightenPrivateFile } from '../core/config/private-fs.js';
import {
  askRaw,
  CONTROL_PROTOCOL,
  type ControlServer,
  serveControlSocket,
} from '../core/gateway/control-socket.js';
import type { ExecutionQuery } from '../core/gateway/forward.js';
import { ForwardHost } from '../core/gateway/forward.js';
import { readInstalledBuildSha } from '../core/gateway/installed-build.js';
import { type GatewayInfo, GatewayLock, readGateway } from '../core/gateway/lock.js';
import { createNotifier, describeSupervision } from '../core/gateway/notify.js';
import {
  EXIT_ALREADY_RUNNING,
  EXIT_STOPPED,
  Gateway,
  type GatewayDeps,
} from '../core/gateway/service.js';
import {
  isSoftwareUpdateSummary,
  markSoftwareUpdateActivated,
  scanActivatedSoftwareUpdates,
} from '../core/gateway/software-update.js';
import {
  checkSupervisor,
  isPlannedSystemdUnitLoaded,
  readSystemdHome,
  realSupervisorProbes,
  type SupervisorProbes,
} from '../core/gateway/supervisor.js';
import {
  readSystemdUnit,
  registerSystemdIdentity,
  systemdRegistrationPending,
  withSystemdIdentity,
} from '../core/gateway/systemd-identity.js';
import {
  EXIT_PERMANENT,
  type InterpreterProbes,
  LAUNCHD_LABEL,
  planUnit,
  resolveInterpreterDir,
  resolveLauncher,
  SERVICE_NAME,
  STOP_TIMEOUT_SEC,
  type UnitOptions,
  type UnitPlan,
} from '../core/gateway/unit.js';
import {
  clearGatewayClaim,
  type GatewayClaim,
  judgeGatewayUnlock,
} from '../core/gateway/unlock.js';
import { CONSOLIDATION_TENANT, consolidationBootLine } from '../core/memory/consolidator.js';
import { reviewBootLine } from '../core/memory/maintenance.js';
import { Pausa } from '../core/runtime/pausa.js';
import { inQuietHours } from '../core/scheduler/proactivity.js';
import { type Deliver, Scheduler } from '../core/scheduler/scheduler.js';
import { makeTraceRetentionTick } from '../core/scheduler/trace-retention.js';
import { writeCliLine } from '../core/surface/cli.js';
import type { SaluteSuperfici } from '../core/surface/salute.js';
import { notDelivered } from '../core/surface/types.js';
import { type LaneEvent, TurnLane } from '../core/turns/lane.js';
import { ModelLane } from '../core/turns/model-lane.js';
import { attachSendFile, connectSurfaces } from './surface.js';
import { detachedSystemStatusReporter, liveSystemStatus, sanitizeReason } from './system-status.js';
import {
  currentGatewayPid,
  describeBuild,
  type GatewayRestartOptions,
  restartCommand,
  restartSupervisedGateway,
  run,
  softwareUpdateAtBoot,
  waitForGatewayPid,
} from './update.js';

/**
 * `muffin gateway` — the process that lives, and the three verbs around it.
 *
 * `run` is not a verb for a human: it is the `ExecStart` line. The owner reads
 * the command list and reasonably asks whether they have to type it to keep
 * Muffin alive — they do not, and the USAGE in `main.ts` says so where it is
 * listed. What the owner types is `install` (offered by `muffin init`), then
 * `status` and `stop`.
 *
 * ## Exit codes, and why they are the supervisor's business
 *
 * ADR-0035 refuses `StartLimitIntervalSec=0`: a Muffin that dies on a bad API
 * key has to stay down and say so. That requires the process to distinguish
 * *transient* from *will not fix itself by retrying*, so the codes here are
 * load-bearing, not decoration:
 *
 *  - **78** (EX_CONFIG): no config, no key, a root of trust that refuses. The
 *    unit's `RestartPreventExitStatus` names this one, so systemd leaves it down.
 *  - **75** (EX_TEMPFAIL): another gateway holds the lock. Retrying is correct.
 *  - **2**: anything else that stopped the boot — restarted, because we do not
 *    know that it is permanent.
 */

export async function cmdGatewayTurn(home: string, id: string): Promise<number> {
  /**
   * L'esito di un turno per id, dopo un disconnect o un cancel ambiguo.
   *
   * Prima il socket (il gateway vivo sa anche delle execution appena finite,
   * oltre la riga), poi la riga letta direttamente — che resta vera anche a
   * gateway spento. Mai una riesecuzione: questa è una domanda, non un turno.
   */
  const viaSocket = (await askRaw(home, { verb: 'query', id })) as ExecutionQuery | null;
  const esito: ExecutionQuery | null =
    viaSocket ??
    (() => {
      const file = paths(home).db;
      if (!existsSync(file)) return null;
      const db = new DatabaseCtor(file, { readonly: true });
      try {
        const row = db
          .prepare(`SELECT id, status, turn_outcome AS outcome FROM turns WHERE id = ?`)
          .get(id) as { id: string; status: string; outcome: string | null } | undefined;
        if (!row) return { found: false } as ExecutionQuery;
        if (row.status === 'done') {
          return {
            found: true,
            status: 'done',
            stopped: row.outcome,
            text: null,
            turnId: row.id,
          } as ExecutionQuery;
        }
        return {
          found: true,
          status: row.status,
          stopped: null,
          text: null,
          turnId: row.id,
        } as ExecutionQuery;
      } catch {
        return null;
      } finally {
        db.close();
      }
    })();
  if (!esito || !esito.found) {
    process.stderr.write(`nessun turno ${id}\n`);
    return 1;
  }
  if (esito.stopped) {
    process.stdout.write(`turno ${id.slice(0, 12)}: ${esito.stopped}\n`);
    if (esito.text) process.stdout.write(`${esito.text.slice(0, 2000)}\n`);
    return 0;
  }
  process.stdout.write(
    `turno ${id.slice(0, 12)}: ${esito.status} — esito non ancora noto, non rimandare alla cieca\n`,
  );
  return 0;
}

export const GATEWAY_USAGE = `usage:
  muffin gateway status         attivo? da quando? cosa sta facendo?
  muffin gateway turn <id>      esito di un turno (dopo un disconnect ambiguo)
  muffin gateway stop           drena i turni in volo e lo ferma — e lo tiene
                                giù, anche su macOS
  muffin gateway start          lo riaccende dopo uno stop
  muffin gateway restart        kickstart/systemctl restart e verifica lo stato
                                dopo (pid cambiato), non l'exit code del comando
  muffin gateway install        genera la unit del supervisore (stdout)
                                [--write] scrivila al suo posto [--force]
                                [--start] e poi accendila davvero (implica
                                --write); esce 3 se il file c'è e il
                                servizio no
  muffin gateway run            il processo stesso — lo lancia il supervisore,
                                non tu (vedi \`muffin gateway install\`)
  muffin gateway unlock         mostra il claim di gateway_lock, senza scrivere
            [--confirm]         lo rilascia, solo se l'incarnazione non è tenuta
                                da un processo vivo
`;

/**
 * Where `gateway install` would have put the LaunchAgent — the same path the
 * planner computes, derived here rather than passed, because `stop` has no plan.
 * Its existence is the only local evidence that launchd, and not a terminal, is
 * what will decide whether the gateway comes back.
 */
function launchAgentPath(): string {
  return join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
}

/**
 * What `stop` still has to admit after it succeeded, or null when nothing.
 *
 * On Linux the verb is true end to end: the drain exits `EXIT_STOPPED` and the
 * unit names that code in `RestartPreventExitStatus`. launchd has no per-code
 * exemption and the plist must keep `KeepAlive: true` — otherwise the SIGUSR1
 * drain-restart, which exits 0, would leave the agent down. So on macOS
 * "fermato" means *this process*, and launchd starts another one.
 *
 * A pure function because the branch it guards cannot be reached from the
 * suite: driving a real `gateway stop` means SIGTERMing the pid on the claim,
 * and the only pid a fixture can honestly put there is the test runner's.
 */
export function stopCaveat(platform: NodeJS.Platform, agentInstalled: boolean): string | null {
  if (platform !== 'darwin' || !agentInstalled) return null;
  // Non più un avvertimento: un promemoria. La frase che stava qui — «launchd
  // lo riavvia entro Ns» — era vera e ora non lo è più, ed è la ragione per
  // cui questa funzione esiste ancora invece di essere stata cancellata: chi
  // ha fermato il gateway deve sapere che resta fermo, altrimenti al prossimo
  // riavvio del Mac si chiede perché i job non girano.
  return `il semaforo di stop resta finché non fai \`muffin gateway start\` — anche dopo un riavvio\n`;
}

/** Read-only view of the gateway, for the three commands that only look. */
function inspect(home: string): GatewayInfo | null {
  const file = paths(home).db;
  if (!existsSync(file)) return null;
  // Readonly: looking at the gateway must never create a database, and must
  // work while the gateway itself is writing to it (WAL allows the reader).
  const db = new DatabaseCtor(file, { readonly: true });
  try {
    return readGateway(db);
  } finally {
    db.close();
  }
}

function describe(info: GatewayInfo): string {
  const since = info.since.toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'medium' });
  const beat = Math.round((Date.now() - info.lastBeat.getTime()) / 1000);
  return `attivo · pid ${info.pid} · dal ${since} · ${info.status} · ultimo battito ${beat}s fa`;
}

/**
 * The real answers behind `resolveInterpreterDir`. Kept here, next to the one
 * caller, for the reason the planner states: the caller probes, the planner
 * stays pure.
 *
 * Every probe degrades to "no" rather than throwing: this runs during
 * `gateway install`, and a PATH entry that cannot be read is a reason to skip
 * that entry, never a reason to fail the install.
 */
const REAL_INTERPRETER_PROBES: InterpreterProbes = {
  pathEntries: () => (process.env['PATH'] ?? '').split(delimiter).filter((d) => d !== ''),
  realpath: (path) => {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  },
};

export function cmdGatewayStatus(home: string): number {
  const info = inspect(home);
  if (!info) {
    // **Fermo di proposito non è «non c'è».** `doctor` questa distinzione la
    // faceva già da #217; qui no, e questo è il comando che uno prova per
    // primo. Il risultato, misurato sulla macchina dell'owner il 28/08/2026
    // subito dopo un `gateway stop` riuscito: «nessun gateway attivo →
    // `muffin gateway install`». Il rimedio è sbagliato due volte — è già
    // installato, e installarlo di nuovo non lo riaccende. Un rimedio
    // sbagliato è peggio di nessun rimedio: si esegue.
    if (existsSync(paths(home).gatewayStopped)) {
      process.stdout.write(`fermo di proposito (\`muffin gateway stop\`)\n`);
      process.stderr.write(
        `→ \`muffin gateway start\` lo riaccende — resta giù anche dopo un riavvio\n`,
      );
      // Sempre 1: la domanda scriptabile è «è su?», e la risposta è no
      // qualunque sia la ragione. Il perché sta nel testo, non nell'exit code.
      return 1;
    }
    process.stdout.write(`nessun gateway attivo\n`);
    process.stderr.write(`→ \`muffin gateway install\` per farlo partire da solo all'avvio\n`);
    // 1 and not 0: `muffin gateway status` is the scriptable "is it up", the
    // shape `systemctl is-active` has. Zero would make a dead gateway succeed.
    return 1;
  }
  process.stdout.write(`${describe(info)}\n`);
  return 0;
}

export type GatewayUnlockIo = {
  out: (text: string) => void;
  err: (text: string) => void;
  /**
   * Runs after the probe has allowed a clear and before the fenced write.
   * The production command does not set it. Tests use it to re-take the row
   * in that window: the clear must then match nothing.
   */
  beforeClear?: (claim: GatewayClaim) => void;
};

function claimLines(claim: GatewayClaim): string {
  return [
    `  pid: ${String(claim.pid)}`,
    `  holder_id: ${claim.holderId ?? '(nessuno)'}`,
    `  taken_at: ${claim.takenAt ?? '(vuoto)'}`,
    `  since: ${claim.since ?? '(vuoto)'}`,
    `  status: ${claim.status ?? '(vuoto)'}`,
  ].join('\n');
}

/**
 * `muffin gateway unlock` — clear a gateway claim by hand.
 *
 * Without `--confirm` it only says what it would remove. With `--confirm`
 * it removes the claim when the incarnation is not held, and refuses when
 * it is. The refusal is the same either way: a dry run must not look like
 * permission to evict a live holder.
 */
export function cmdGatewayUnlock(home: string, args: string[], io?: GatewayUnlockIo): number {
  const out = io?.out ?? ((text: string) => process.stdout.write(text));
  const err = io?.err ?? ((text: string) => process.stderr.write(text));
  if (args.includes('--help') || args.includes('-h') || args.some((arg) => arg !== '--confirm')) {
    err(GATEWAY_USAGE);
    return 78;
  }
  const file = paths(home).db;
  if (!existsSync(file)) {
    err(`nessun database in ${file}\n`);
    return 1;
  }
  const confirm = args.includes('--confirm');
  const db = new DatabaseCtor(file, confirm ? {} : { readonly: true });
  try {
    const verdict = judgeGatewayUnlock(db);
    if (verdict.action === 'absent') {
      out('nessun claim su gateway_lock\n');
      return 0;
    }
    if (verdict.action === 'refuse') {
      err(`GATEWAY UNLOCK: rifiutato.\n${verdict.reason}\n${claimLines(verdict.claim)}\n`);
      return EXIT_ALREADY_RUNNING;
    }
    if (!confirm) {
      out(
        'GATEWAY UNLOCK: non ho scritto nulla. Con --confirm rimuoverei questo claim ' +
          `(la riga resta, pid e holder_id no):\n${claimLines(verdict.claim)}\n`,
      );
      return 0;
    }
    io?.beforeClear?.(verdict.claim);
    const changes = clearGatewayClaim(db, verdict.claim);
    if (changes === 0) {
      err(
        'GATEWAY UNLOCK: non ho rimosso nulla. La riga è cambiata dopo il controllo ' +
          `(pid o holder_id diversi).\n${claimLines(verdict.claim)}\n`,
      );
      return 1;
    }
    err(
      'GATEWAY UNLOCK: claim rimosso da gateway_lock. La riga resta, il detentore no.\n' +
        `${claimLines(verdict.claim)}\n` +
        '  incarnazione: non tenuta da un processo vivo\n',
    );
    out('gateway_lock: claim rimosso\n');
    return 0;
  } finally {
    db.close();
  }
}

/**
 * `muffin gateway start` — l'inverso esatto di `stop`.
 *
 * Non esisteva, e finché `stop` non teneva davvero giù niente non serviva:
 * launchd riaccendeva da solo entro dieci secondi. Ora che `stop` scrive un
 * semaforo che lo tiene giù, serve il verbo che lo toglie — altrimenti
 * l'owner si ritrova con un gateway fermo e nessun modo di rialzarlo che non
 * sia ricordarsi il nome di un file.
 *
 * Due passi, e il secondo è quello che si dimentica: togliere il semaforo non
 * riaccende niente da solo. Il supervisore va toccato — `launchctl kickstart`
 * su macOS, `systemctl --user start` su Linux — perché il PathState riarma il
 * KeepAlive per il *futuro*, non fa partire un processo adesso.
 */
export async function cmdGatewayStart(
  home: string,
  deps: {
    run?: StepRunner;
    /** «Chi sta servendo, adesso?» — reale `currentGatewayPid(home)` di default, una coda in test. */
    readGatewayPid?: () => number | null;
    /** Timer reali di default; istantaneo nei test — vedi `waitForGatewayPid` (`cli/update.ts`). */
    sleep?: (ms: number) => Promise<void>;
    verifyAttempts?: number;
    verifyIntervalMs?: number;
  } = {},
): Promise<number> {
  const semaforo = paths(home).gatewayStopped;
  const cera = existsSync(semaforo);
  const linux = process.platform === 'linux';
  if (cera && !linux) rmSync(semaforo, { force: true });

  const gia = inspect(home);
  // A draining gateway still has a live claim. Clearing its stop marker on
  // Linux rearms the installed service and requires the same Home proof as start.
  const verifyRearm = linux && cera;
  const supervisore = !gia || verifyRearm ? supervisorStart(home) : null;
  if (gia && (!verifyRearm || supervisore !== null)) {
    if (cera && linux) rmSync(semaforo, { force: true });
    process.stdout.write(`${describe(gia)}\n`);
    if (cera) process.stderr.write(`(il semaforo di stop è stato tolto)\n`);
    return 0;
  }

  if (supervisore === null) {
    process.stderr.write(
      linux
        ? `avvio rifiutato: unità del supervisore systemd mancante o non verificabile per la Home ${home}\n` +
            `→ \`muffin gateway install\` per mostrare l'unità attesa\n`
        : `semaforo tolto, ma non c'è un supervisore installato su questa macchina\n` +
            `→ \`muffin gateway install --write --start\`\n`,
    );
    return 1;
  }

  if (cera && linux) rmSync(semaforo, { force: true });
  const run = deps.run ?? REAL_RUNNER;
  const esito = run(supervisore);
  if (esito.status !== 0) {
    process.stderr.write(
      `${supervisore.join(' ')} → ${esito.status === null ? 'non eseguibile' : `uscita ${String(esito.status)}`}` +
        `${esito.stderr ? `: ${esito.stderr.trim()}` : ''}\n`,
    );
    return 2;
  }

  // Regola della casa, la stessa di `restartVerdict` (`cli/update.ts`): il
  // successo lo decide lo STATO — un pid comparso — mai l'exit status del
  // comando che ha appena toccato il supervisore. Prima di questa riga
  // `launchctl kickstart`/`systemctl --user start` uscito 0 bastava a
  // stampare "gateway riacceso", anche quando il servizio falliva ad
  // avviarsi un istante dopo (unit rotta, porta occupata, build che non
  // parte) — `kickstart`/`start` sono asincroni per natura: dicono "ricevuto
  // l'ordine", non "è in piedi". `cli/update.ts` già faceva questa verifica
  // per il riavvio; questo comando, che accende lo stesso servizio, no.
  const readGatewayPid = deps.readGatewayPid ?? ((): number | null => currentGatewayPid(home));
  const pid = await waitForGatewayPid(readGatewayPid, null, {
    ...(deps.verifyAttempts !== undefined ? { attempts: deps.verifyAttempts } : {}),
    ...(deps.verifyIntervalMs !== undefined ? { intervalMs: deps.verifyIntervalMs } : {}),
    ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
  });
  if (pid === null) {
    process.stderr.write(
      `${supervisore.join(' ')} è uscito 0, ma nessun gateway risulta attivo entro il tempo di attesa\n` +
        `→ \`muffin gateway status\` per il dettaglio, i log del supervisore (\`journalctl --user -u muffin\`/Console.app) per il perché\n`,
    );
    return 2;
  }
  process.stdout.write(`gateway riacceso — pid ${pid}\n`);
  return 0;
}

/** Resolve the supervisor command before rearming a stopped Linux gateway. */
function supervisorStart(home: string): string[] | null {
  if (process.platform === 'darwin') {
    return existsSync(launchAgentPath())
      ? ['launchctl', 'kickstart', `gui/${String(userInfo().uid)}/${LAUNCHD_LABEL}`]
      : null;
  }
  if (process.platform !== 'linux') return null;
  try {
    const options = withSystemdIdentity(gatewayUnitOptions(home, currentLauncher().argv, {}));
    const plan = gatewayUnitPlan(options);
    if (!isPlannedSystemdUnitLoaded(options.home, plan)) return null;
    return ['systemctl', '--user', 'start', plan.serviceName];
  } catch {
    return null;
  }
}

export async function cmdGatewayStop(home: string): Promise<number> {
  const info = inspect(home);
  if (!info) {
    process.stderr.write(`nessun gateway attivo\n`);
    return 1;
  }

  // Scritto **prima** del segnale, e l'ordine è la cosa che funziona: launchd
  // reagisce alla morte del processo, quindi il semaforo deve già esserci
  // quando quella morte arriva. Scriverlo dopo lascerebbe una finestra in cui
  // launchd vede un processo uscito e nessun file, cioè esattamente il caso
  // «riportalo su» che questo evita.
  //
  // Un crash non passa di qui e non scrive niente: è così che «fermato» e
  // «morto» restano due cose diverse per il supervisore. Senza parent
  // privato verificato niente semaforo e niente segnale: scrivere altrove
  // ricreerebbe l'escape.
  if (!ensurePrivateDir(home)) {
    process.stderr.write(
      `non posso fermare il gateway: la directory privata ${home} non è stata stabilita (symlink sulla catena)\n`,
    );
    return 1;
  }
  writeFileSync(paths(home).gatewayStopped, `${new Date().toISOString()}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  tightenPrivateFile(paths(home).gatewayStopped);

  try {
    // SIGTERM, which the gateway turns into a drain — not SIGKILL. The whole
    // point of the drain is that a turn in flight finishes.
    //
    // The residual risk, named rather than papered over: this signals a pid read
    // from a row, and a pid can be reused. `readGateway` has already required
    // the claim to be live *and* refreshed within ten heartbeats, so the window
    // is "the gateway died and the OS handed its pid to something else, inside
    // five minutes" — the same hazard sendlock.ts documents, with a horizon 12×
    // tighter because a gateway beats and a send does not. It is not zero. What
    // keeps it small enough to accept is that the only escalation here is
    // SIGTERM: we never SIGKILL, so the worst case is a polite signal to an
    // unrelated process of this same user.
    process.kill(info.pid, 'SIGTERM');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      // It died between the read and the signal. The claim goes stale on its
      // own, so there is nothing to repair and nothing to apologise for.
      process.stderr.write(`il gateway (pid ${info.pid}) era già uscito\n`);
      return 1;
    }
    process.stderr.write(`non posso fermare il pid ${info.pid}: ${code ?? String(error)}\n`);
    return 2;
  }

  process.stderr.write(`SIGTERM al pid ${info.pid} — sto aspettando che dreni…\n`);
  const deadline = Date.now() + STOP_TIMEOUT_SEC * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    if (!inspect(home)) {
      process.stdout.write(`gateway fermato\n`);
      // Said at the moment it stops being true, and only when a LaunchAgent is
      // really installed: a gateway started by hand in a terminal has nothing
      // watching it, and would get a false alarm.
      const caveat = stopCaveat(process.platform, existsSync(launchAgentPath()));
      if (caveat) process.stderr.write(caveat);
      return 0;
    }
  }
  // Reported, never escalated to SIGKILL: killing a turn mid-write is the thing
  // the drain exists to avoid, and the supervisor's TimeoutStopSec is the layer
  // that owns that decision.
  process.stderr.write(
    `il gateway (pid ${info.pid}) non è uscito entro ${STOP_TIMEOUT_SEC}s — sta ancora drenando, oppure è piantato\n`,
  );
  return 1;
}

/**
 * `muffin gateway restart` — l'owner l'ha chiesto testuale: *«mettiamo anche
 * muffin gateway restart, cosi da non dover fare due comandi ogni volta»*.
 * Prima erano due passi a mano: `launchctl kickstart -k …` (o `systemctl
 * --user restart …`) e poi guardare `muffin gateway status` per credergli.
 *
 * Standalone restart shares the supervisor request and PID verification with
 * the restart offered by `muffin update`.
 */
export async function cmdGatewayRestart(
  home: string,
  deps: {
    platform?: NodeJS.Platform;
    supervisorProbes?: Partial<SupervisorProbes>;
  } & GatewayRestartOptions = {},
): Promise<number> {
  const platform = deps.platform ?? process.platform;
  const readGatewayPid = deps.readGatewayPid ?? (() => currentGatewayPid(home));

  // #1333: a /riavvia from the owner's DM left a live status message in
  // the home state; this detached process outlives the gateway and owns
  // its phases/final delivery. A terminal restart has no such state.
  const live = liveSystemStatus(home, 'restart');
  const reporter = live === null ? null : detachedSystemStatusReporter(home);

  const status = checkSupervisor(platform, home, readGatewayPid() !== null, {
    ...realSupervisorProbes(),
    ...deps.supervisorProbes,
  });
  if (!status.engaged) {
    process.stderr.write(`nessun gateway supervisionato: ${status.detail}\n  → ${status.remedy}\n`);
    if (reporter !== null && live !== null)
      await reporter.advance(
        'failed',
        {
          reason: sanitizeReason(`nessun gateway supervisionato: ${status.detail}`),
          remedy: sanitizeReason(status.remedy),
        },
        { kind: 'restart', id: live.id },
      );
    return 1;
  }

  if (reporter !== null && live !== null)
    await reporter.advance('restarting', {}, { kind: 'restart', id: live.id });
  const verdict = await restartSupervisedGateway(
    home,
    restartCommand(platform, status.serviceName),
    {
      ...deps,
      readGatewayPid,
    },
  );
  if (verdict.restarted) {
    process.stdout.write(`${verdict.line}\n`);
    if (reporter !== null && live !== null)
      await reporter.advance(
        'done',
        { note: 'il gateway è tornato e risponde.' },
        { kind: 'restart', id: live.id },
      );
    return 0;
  }
  process.stderr.write(`${verdict.line}\n`);
  if (reporter !== null && live !== null)
    await reporter.advance(
      'timeout',
      {
        reason: sanitizeReason(verdict.line),
        remedy:
          'controlla sul computer con `muffin gateway status`; se torna, aggiorno questo messaggio',
      },
      { kind: 'restart', id: live.id },
    );
  return 1;
}

/**
 * Come `--start` esegue un passo di attivazione.
 *
 * Iniettabile perché la cosa che fa è accendere un servizio sulla macchina di
 * chi lo chiama: un test che la esegue davvero scrive un LaunchAgent vero nel
 * `~/Library` di qualcuno — è già successo una volta a questo file, e la nota
 * su `homeDir` più sotto è la cicatrice.
 */
export type StepRunner = (argv: string[]) => { status: number | null; stderr: string };

const REAL_RUNNER = (argv: string[], env?: NodeJS.ProcessEnv): ReturnType<StepRunner> => {
  const [cmd, ...rest] = argv;
  const r = spawnSync(cmd ?? '', rest, { encoding: 'utf8', env });
  // `spawnSync` non lancia quando il binario non c'è: mette l'errore in `error`
  // e `status` a null. Un `systemctl` assente dentro un container è esattamente
  // questo caso, e senza questa riga si legge come un successo silenzioso.
  if (r.error) return { status: null, stderr: r.error.message };
  return { status: r.status, stderr: r.stderr ?? '' };
};

function gatewayUnitOptions(
  home: string,
  exec: string[],
  location: Pick<UnitOptions, 'configHome' | 'homeDir'> & { platform?: NodeJS.Platform },
  identity?: UnitOptions['identity'],
): UnitOptions {
  const configHome = location.configHome ?? (process.env['XDG_CONFIG_HOME'] || undefined);
  return {
    platform: location.platform ?? process.platform,
    home,
    exec,
    systemdNotify: hasSystemdNotify(),
    // Explicit even in fixtures: unit files belong to the account's config
    // directory, which is distinct from the selected Muffin data Home.
    homeDir: location.homeDir ?? homedir(),
    interpreterDir: resolveInterpreterDir(process.execPath, REAL_INTERPRETER_PROBES),
    ...(process.env['MUFFIN_TOOL_BIN'] ? { toolBinDir: process.env['MUFFIN_TOOL_BIN'] } : {}),
    ...(identity ? { identity } : {}),
    ...(configHome !== undefined ? { configHome } : {}),
  };
}

// Environment= and ExecStart= split unquoted values. Check the actual Home
// used by a reservation too, even when the caller supplied a simple alias.
function gatewayUnitPlan(options: UnitOptions): UnitPlan {
  if (options.platform === 'linux') {
    const values = [options.home, ...options.exec, options.interpreterDir, options.toolBinDir];
    if (lstatSync(options.home, { throwIfNoEntry: false })) values.push(realpathSync(options.home));
    if (
      !isAbsolute(options.home) ||
      !isAbsolute(options.exec[0] ?? '') ||
      values.some((value) => value !== undefined && /[^\p{L}\p{N}_.:/+@-]/u.test(value))
    ) {
      throw new Error(
        'Per systemd usa percorsi assoluti senza spazi o caratteri speciali per la Home, il launcher e il PATH.',
      );
    }
  }
  return planUnit(options);
}

/** Esce 3 quando la unit è al suo posto e il servizio no: né rifiuto (2) né avvertenza (1). */
export const EXIT_NOT_ACTIVATED = 3;

function unverifiedSystemdInstall(plan: UnitPlan): Error {
  return new Error(
    `Home della unità ${plan.path} non verificabile. Verifica WorkingDirectory e MUFFIN_HOME nel supervisore dell’utente, poi riprova dalla Home associata. Anche --force richiede questa verifica.`,
  );
}

function readInstallUnit(plan: UnitPlan): string | undefined {
  if (plan.kind === 'systemd') {
    try {
      return readSystemdUnit(plan.path);
    } catch {
      throw unverifiedSystemdInstall(plan);
    }
  }
  return existsSync(plan.path) ? readFileSync(plan.path, 'utf8') : undefined;
}

function verifiedLegacyOwner(
  options: UnitOptions,
  directory: string,
  env: NodeJS.ProcessEnv,
): string {
  const home = realpathSync(directory);
  const plan = gatewayUnitPlan({ ...options, home });
  if (!isPlannedSystemdUnitLoaded(home, plan, env)) throw unverifiedSystemdInstall(plan);
  return home;
}

export async function cmdGatewayInstall(
  home: string,
  argv: string[],
  deps: {
    run?: StepRunner;
    /** Read back the unit the user manager actually loaded after daemon-reload. */
    unitLoaded?: typeof isPlannedSystemdUnitLoaded;
    identity?: { user: string; uid: number };
    platform?: NodeJS.Platform;
    /**
     * Dove finisce la unit. Il commento su `homeDir` qui sotto racconta la
     * cicatrice: un test scrisse un LaunchAgent vero nel `~/Library` di
     * qualcuno. Finora l'unico modo di evitarlo era passare da un processo
     * figlio con `HOME` riscritto — il che rendeva il percorso in-process
     * impossibile da provare senza rischiare la macchina che lo prova.
     */
    homeDir?: string;
    configHome?: string;
    /** «Chi sta servendo, adesso?» — reale `currentGatewayPid(home)` di default, una coda in test. */
    readGatewayPid?: () => number | null;
    /** Timer reali di default; istantaneo nei test — vedi `waitForGatewayPid` (`cli/update.ts`). */
    sleep?: (ms: number) => Promise<void>;
    verifyAttempts?: number;
    verifyIntervalMs?: number;
    /** Environment for the supervisor probes and activation steps. */
    env?: NodeJS.ProcessEnv;
    /** Whether `/run/user/<uid>` exists — i.e. a user systemd instance is up (login or linger). */
    runtimeDirExists?: (path: string) => boolean;
  } = {},
): Promise<number> {
  let values: { write?: boolean; force?: boolean; start?: boolean };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        write: { type: 'boolean' },
        force: { type: 'boolean' },
        start: { type: 'boolean' },
      },
      allowPositionals: false,
    }));
  } catch {
    process.stderr.write(GATEWAY_USAGE);
    return 78;
  }
  // Non si accende un file che non c'è: `--start` implica `--write`, e il
  // rifiuto di sovrascrivere (uscita 2) vale identico — accendere una unit
  // diversa da quella che l'owner ha in mano sarebbe peggio, non meglio.
  const write = values.write === true || values.start === true;

  const launcher = currentLauncher();
  // Only the real activation sequence needs an explicit user identity.
  const identity = values.start
    ? (deps.identity ?? { user: userInfo().username, uid: userInfo().uid })
    : undefined;
  const options = gatewayUnitOptions(home, launcher.argv, deps, identity);
  const env = deps.env ?? { ...process.env };
  let noUserBus: string | null = null;
  // A login or lingering manager may be reachable even from su - or sudo -i.
  // Use the same resolved environment for binding checks and activation.
  if (options.platform === 'linux' && identity && !env.XDG_RUNTIME_DIR) {
    const runtimeDir = `/run/user/${identity.uid}`;
    if ((deps.runtimeDirExists ?? existsSync)(runtimeDir)) {
      env.XDG_RUNTIME_DIR = runtimeDir;
      if (!env.DBUS_SESSION_BUS_ADDRESS)
        env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${runtimeDir}/bus`;
      process.stderr.write(
        `\nquesta shell non aveva XDG_RUNTIME_DIR (su -, sudo): uso ${runtimeDir}\n`,
      );
    } else {
      noUserBus =
        `nessun bus systemd per l'utente ${identity.user} in questa shell (tipico di \`su -\`/\`sudo -i\`), e ${runtimeDir} non esiste: ` +
        `lo crea solo root con \`loginctl enable-linger ${identity.user}\` — poi rilancia \`muffin gateway install --write --start\` da questa stessa shell.`;
    }
  }
  const planCandidate = (candidate: { home: string; serviceName: string }) =>
    gatewayUnitPlan({
      ...options,
      home: candidate.home,
      systemdServiceName: candidate.serviceName,
    });
  let plan: UnitPlan;
  let selected: UnitOptions;
  let existing: string | undefined;
  try {
    const resuming = write && options.platform === 'linux' && systemdRegistrationPending(home);
    if (resuming) {
      const stock = gatewayUnitPlan(options);
      if (readInstallUnit(stock) !== undefined) {
        const binding = readSystemdHome(home, stock.serviceName, env);
        if (!binding) throw unverifiedSystemdInstall(stock);
        registerSystemdIdentity(
          home,
          { kind: 'verified', home: verifiedLegacyOwner(options, binding.directory, env) },
          planCandidate,
        );
      } else {
        registerSystemdIdentity(home, { kind: 'missing' }, planCandidate);
      }
    }
    selected = withSystemdIdentity(options);
    plan = gatewayUnitPlan(selected);
    if (write || (plan.kind === 'systemd' && plan.serviceName === `${SERVICE_NAME}.service`))
      existing = readInstallUnit(plan);
    if (resuming && existing !== plan.text) throw unverifiedSystemdInstall(plan);
    if (
      write &&
      !resuming &&
      plan.kind === 'systemd' &&
      existing !== undefined &&
      (existing !== plan.text || values.start)
    ) {
      const binding = readSystemdHome(home, plan.serviceName, env);
      if (!binding) throw unverifiedSystemdInstall(plan);
      if (!binding.matches && plan.serviceName === `${SERVICE_NAME}.service`) {
        registerSystemdIdentity(
          home,
          { kind: 'verified', home: verifiedLegacyOwner(options, binding.directory, env) },
          planCandidate,
        );
        selected = withSystemdIdentity(options);
        plan = gatewayUnitPlan(selected);
        existing = readInstallUnit(plan);
        if (existing !== plan.text) throw unverifiedSystemdInstall(plan);
      } else if (
        !binding.matches ||
        !isPlannedSystemdUnitLoaded(binding.directory, { ...plan, text: existing }, env)
      ) {
        throw unverifiedSystemdInstall(plan);
      }
    }
  } catch (error) {
    process.stderr.write(`installazione del supervisore rifiutata — ${String(error)}\n`);
    if (noUserBus !== null) process.stderr.write(`\n! ${noUserBus}\n`);
    return 2;
  }

  if (write) {
    if (existing !== undefined && !values.force) {
      if (existing !== plan.text) {
        // Never silently overwrite: the owner is expected to hand-edit these
        // (a different WatchdogSec, an extra Environment line), and a
        // regenerated unit that eats those edits is a bad trade for one saved
        // flag.
        process.stderr.write(`${plan.path} esiste già ed è diverso da quello che genererei.\n`);
        process.stderr.write(
          `→ guardalo, poi \`muffin gateway install --write --force\` per sovrascriverlo\n`,
        );
        // 2 and not 1: the command did not do what it was asked. 1 below means
        // "the unit is written, with a caveat", and a script has to be able to
        // tell "I refused" from "done, but read this".
        return 2;
      }
    }
    if (plan.kind !== 'systemd' || existing !== plan.text) {
      mkdirSync(dirname(plan.path), { recursive: true });
      writeFileSync(plan.path, plan.text, 'utf8');
    }
    process.stderr.write(`scritto ${plan.path}\n`);
  } else {
    // stdout is the result (house rule), so `muffin gateway install > file`
    // works and everything explanatory goes to stderr.
    process.stdout.write(plan.text);
    // An occupied legacy slot may belong to another Home. Only --write can
    // verify the binding and reserve a separate name. Never suggest acting on it.
    if (existing !== undefined && existing !== plan.text) {
      process.stderr.write(
        '\nSolo anteprima. Usa `muffin gateway install --write` per verificare la Home e determinare il nome della unità prima di attivarla.\n',
      );
      if (launcher.warning) process.stderr.write(`\n! ${launcher.warning}\n`);
      return launcher.warning ? 1 : 0;
    }
    process.stderr.write(`\n→ questa unit va in ${plan.path}\n`);
    process.stderr.write(`  \`muffin gateway install --write\` la scrive lì per te\n`);
  }

  if (values.start === true) {
    if (plan.activation.length === 0) {
      process.stderr.write(`\nnon so con quale utente attivarla, quindi non la attivo.\n`);
      for (const c of plan.commands) process.stderr.write(`  ${c}\n`);
      return EXIT_NOT_ACTIVATED;
    }
    const run = deps.run ?? ((argv: string[]) => REAL_RUNNER(argv, env));
    process.stderr.write(`\nl'accendo:\n`);
    for (const step of plan.activation) {
      // Reload may have selected a different fragment or a drop-in. The
      // written bytes alone cannot establish the Home that enable would start.
      if (
        plan.kind === 'systemd' &&
        step.argv[2] === 'enable' &&
        !(deps.unitLoaded ?? isPlannedSystemdUnitLoaded)(selected.home, plan, env)
      ) {
        process.stderr.write(`\n! ${unverifiedSystemdInstall(plan).message}\n`);
        return EXIT_NOT_ACTIVATED;
      }
      // Stampato PRIMA di eseguirlo, non dopo: se il passo si pianta (systemctl
      // che attende un bus che non c'è) l'owner vede su cosa, non un cursore.
      process.stderr.write(`  ${step.argv.join(' ')}   # ${step.why}\n`);
      const r = run(step.argv);
      if (r.status !== 0) {
        // Ci si ferma al primo: `enable --now` dopo un `daemon-reload` fallito
        // abiliterebbe una unit che systemd non ha riletto, e il risultato
        // sarebbe un servizio che c'è e non è quello scritto.
        process.stderr.write(`\n! si è fermato qui: ${step.argv.join(' ')}\n`);
        const detail = r.stderr.trim();
        if (detail !== '') process.stderr.write(`  ${detail.split('\n').join('\n  ')}\n`);
        if (noUserBus !== null) process.stderr.write(`\n! ${noUserBus}\n`);
        process.stderr.write(
          `\nla unit è scritta in ${plan.path}; il servizio no. I passi rimasti:\n`,
        );
        for (const c of plan.commands) process.stderr.write(`  ${c}\n`);
        for (const w of plan.warnings) process.stderr.write(`\n! ${w}\n`);
        return EXIT_NOT_ACTIVATED;
      }
    }
    // Regola della casa, la stessa di `restartVerdict` (`cli/update.ts`) e di
    // `cmdGatewayStart` qui sopra: ogni passo di `plan.activation` è uscito 0
    // (altrimenti si sarebbe già tornati sopra), ma `enable --now`/`load` è
    // "ho dato l'ordine", non "il processo gira" — un `ExecStart` sbagliato o
    // una porta occupata fa fallire l'avvio un istante dopo, exit 0 di
    // `systemctl`/`launchctl` compreso. Verificato con lo STATO — un pid
    // comparso — prima di dire che il gateway è un servizio adesso.
    const readGatewayPid = deps.readGatewayPid ?? ((): number | null => currentGatewayPid(home));
    const pid = await waitForGatewayPid(readGatewayPid, null, {
      ...(deps.verifyAttempts !== undefined ? { attempts: deps.verifyAttempts } : {}),
      ...(deps.verifyIntervalMs !== undefined ? { intervalMs: deps.verifyIntervalMs } : {}),
      ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
    });
    if (pid === null) {
      process.stderr.write(
        `\nogni passo è uscito 0, ma nessun gateway risulta attivo entro il tempo di attesa.\n` +
          `la unit è scritta e caricata in ${plan.path}; il processo no — \`muffin gateway status\` per il dettaglio, ` +
          `i log del supervisore (\`journalctl --user -u muffin\`/Console.app) per il perché.\n`,
      );
      for (const w of plan.warnings) process.stderr.write(`\n! ${w}\n`);
      return EXIT_NOT_ACTIVATED;
    }
    process.stderr.write(
      `\nil gateway è un servizio adesso — pid ${pid}, \`muffin gateway status\` lo vede.\n`,
    );
    for (const w of plan.warnings) process.stderr.write(`\n! ${w}\n`);
    if (launcher.warning) {
      process.stderr.write(`\n! ${launcher.warning}\n`);
      return 1;
    }
    return 0;
  }

  process.stderr.write(`\npoi, per attivarla:\n`);
  for (const c of plan.commands) process.stderr.write(`  ${c}\n`);
  for (const w of plan.warnings) process.stderr.write(`\n! ${w}\n`);
  if (launcher.warning) {
    process.stderr.write(`\n! ${launcher.warning}\n`);
    // Exit 1 only for the actionable one. The platform notes above are true on
    // every macOS install and would make a healthy `install` always look broken.
    return 1;
  }
  return 0;
}

/**
 * Is the one binary the whole `Type=notify` unit depends on actually here?
 *
 * A PATH walk and not `spawnSync('which')`: `muffin gateway install` should not
 * fork a shell to answer a question `existsSync` answers, and `which` is not
 * guaranteed to exist on a minimal container image — the exact kind of host
 * where `systemd-notify` is missing in the first place.
 *
 * Only meaningful on Linux, and only consulted there (`planUnit` routes darwin
 * to launchd before this reaches anything). The honest limit is written into
 * the warning the planner emits: this is the PATH of the shell running
 * `install`, and systemd starts the service with its own.
 */
function hasSystemdNotify(): boolean {
  if (process.platform !== 'linux') return true;
  const path = process.env['PATH'] ?? '';
  return path
    .split(':')
    .filter((d) => d.length > 0)
    .some((d) => existsSync(join(d, 'systemd-notify')));
}

/**
 * What this build can ask a supervisor to execute.
 *
 * `install.sh` links `dist/cli/main.js` into `~/.local/bin`, so the launcher is
 * a symlink *into the checkout*. That is as close to ADR-0035's cure as an
 * ExecStart can get: the unit names the symlink, and re-running `install.sh`
 * after a move re-points it without touching the unit.
 *
 * The fallback `entry` is only a real file on the built path. Run under `tsx`
 * from a source checkout — which is where `muffin init` also offers to install
 * the unit — `here` is `<checkout>/cli` and `main.js` is not there at all;
 * `resolveLauncher` checks and says so, because a unit naming a file that does
 * not exist fails at exec rather than degrading.
 */
function currentLauncher(): { argv: string[]; warning: string | null } {
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/cli/ when compiled, cli/ under tsx — one level up either way.
  const buildRoot = dirname(here);
  const entry = join(here, 'main.js');
  const bindirs = [
    process.env['MUFFIN_BINDIR'],
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const candidates = bindirs
    .filter((d): d is string => typeof d === 'string' && d.length > 0)
    .flatMap((d) => [join(d, 'muffin'), join(d, 'muffin-agent')]);
  return resolveLauncher({ buildRoot, entry, candidates });
}

/**
 * The only way to speed up `Gateway`'s beat without editing the source:
 * `gatewayOverrides.tickMs` is an in-process seam `cli/gateway.test.ts` reaches
 * by importing `cmdGatewayRun` directly, and `evals/acceptance/` cannot do that
 * — it spawns the real binary as a child process, which is the whole point of
 * that suite. Without this, an acceptance scenario waiting on a second beat
 * (a due job, then a separately-armed suspended turn) pays the real
 * `HEARTBEAT_MS` interval, thirty seconds a tick. Unset in every real
 * install — nobody sets this env var by hand — so production keeps the
 * default cadence; a non-numeric or non-positive value is ignored rather than
 * crashing a supervised process over a typo in the environment.
 */
export function tickMsFromEnv(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * The process. Invoked by the supervisor, and by `muffin gateway run` when the
 * owner wants to watch it in a terminal.
 */
export async function cmdGatewayRun(
  home = paths().home,
  /**
   * Test-only seam into the one `Gateway` this function builds for real.
   *
   * `core/gateway/service.test.ts` drives `Gateway` directly with a fake
   * `signals`/`tickMs`/`sleep`, and that is real coverage of the class — but
   * nothing exercised *this* assembly: whether `cmdGatewayRun` actually threads
   * `recordDelivery` into the `Scheduler` it builds, and the `SurfaceRegistry`
   * from `connectSurfaces` into the `deliver` the scheduler calls. A day-one
   * regression there (drop the last constructor argument, say) would compile,
   * every existing test would stay green, and a job on any real surface would
   * go back to advancing its schedule on a delivery nobody recorded — silently,
   * because nothing here called it. Verified: commenting out that argument left
   * `cli/gateway.test.ts` and `core/gateway/service.test.ts` fully green.
   */
  gatewayOverrides: Pick<
    GatewayDeps,
    'signals' | 'tickMs' | 'sleep' | 'now' | 'pid' | 'drainBudgetMs'
  > = {},
  /**
   * Test-only: called once, the moment `turnLane` and `lock` exist below,
   * before `Gateway.start` ever ticks either.
   *
   * `TurnLane`'s own `stillOwner` check (a few lines below) only ever runs on
   * a tick where `Gateway.tick`'s own `lock.beat()` — the *same* `lock` — has
   * just succeeded, moments earlier, in the same synchronous call: a `beat()`
   * failure drains the whole process (`core/gateway/service.ts`'s `tick`)
   * before `turnLane.tick()` can run again. So a black-box test that steals
   * the claim and waits for `cmdGatewayRun` to react cannot tell this
   * parameter existing from it being deleted — both drain on the gateway's
   * own heartbeat, for a reason that has nothing to do with `stillOwner`.
   * Verified: `cli/gateway.test.ts`'s own claim-heist test still passed with
   * `stillOwner` deleted from the construction below. Calling `turnLane.tick`
   * here directly, at a moment of the test's choosing, is the only way to ask
   * the *lane* the question `stillOwner` exists to answer, independent of
   * when the gateway's heartbeat would ask it (judge, round 2, R1).
   */
  onAssembled?: (parts: { turnLane: TurnLane; lock: GatewayLock; modelLane: ModelLane }) => void,
): Promise<number> {
  // Il semaforo, prima di qualunque cosa. È la seconda delle due difese: il
  // `PathState` del plist dice a launchd di non riavviare, questo chiude la
  // finestra in cui launchd non se n'è ancora accorto (launchd.plist(5)
  // avverte che guardare il filesystem è race-prone). Su Linux non serve —
  // `RestartPreventExitStatus` c'era già — ma renderlo uguale sulle due
  // macchine costa tre righe e toglie una differenza da ricordare.
  if (existsSync(paths(home).gatewayStopped)) {
    process.stderr.write(
      `il gateway è stato fermato di proposito (${paths(home).gatewayStopped})\n` +
        `→ \`muffin gateway start\` per riaccenderlo\n`,
    );
    return EXIT_STOPPED;
  }
  let runtime: ReturnType<typeof buildRuntime>;
  try {
    /**
     * No cwd argument, and that is now a decision rather than an omission.
     *
     * Under launchd/systemd `process.cwd()` **is** `~/.muffin` — the unit pins
     * `WorkingDirectory` there on purpose (ADR-0035: a unit anchored to a
     * checkout that moves fails at CHDIR before the runtime loads, and
     * `Restart=always` crash-loops on a dead directory), measured on the
     * owner's live gateway on 2026-09-03. `buildRuntime` refuses that cwd and
     * works in `muffinWorkspace(home)` instead (ADR-0059).
     *
     * An earlier draft named the workspace here, so the gateway would not
     * depend on that guard firing. It was wrong, and the acceptance suite said
     * so: `muffin gateway run` also runs in a terminal, in a directory the
     * owner chose by standing in it, and naming the workspace here overrode
     * that choice — `b-parita-superfici` and `b-una-conversazione` both went
     * red because the turn read `dati.txt` somewhere the test had not put it.
     * One door decides where a turn works, for every surface, and a second
     * spelling of the same rule is a second rule.
     */
    runtime = buildRuntime(home);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof ConfigError) {
      process.stderr.write(`→ ${error.remedy}\n`);
      // Permanent: retrying with the same config produces the same failure, and
      // the unit's RestartPreventExitStatus is keyed to this code.
      return EXIT_PERMANENT;
    }
    // A root of trust that refuses lands here as a plain Error. It is equally
    // permanent, and equally not something a restart repairs.
    return /root of trust/i.test(error instanceof Error ? error.message : '') ? EXIT_PERMANENT : 2;
  }

  const lock = new GatewayLock(runtime.db);
  const notify = createNotifier();
  /**
   * One model lane for the two things that use the model.
   *
   * Constructed **here**, where both are built, because this is the only place
   * that knows they run on the same beat: `Gateway.tick` drives the scheduler
   * and then the turn lane, and with a private flag each they would both start
   * work in the same tick against one provider and one budget — while both
   * files documented that they could not. One token cannot be half-connected.
   */
  const modelLane = new ModelLane();

  /**
   * Il terminale come cliente, non come secondo runtime (#533).
   *
   * Quando il gateway è vivo è l'unico execution owner: un `muffin` in un
   * terminale non ricostruisce provider/model/profile/budget in proprio, ma
   * chiede `run` sul socket di controllo. L'esecuzione avviene qui, sulla
   * stessa `ModelLane` di scheduler e turn lane — un turno del terminale e
   * uno di Telegram non chiamano mai il modello insieme. L'autorità non si
   * muove: il kernel decide come prima, il gateway esegue soltanto.
   */
  const forward = new ForwardHost({
    modelLane,
    ...(runtime.deps.resolveProjectSelection === undefined
      ? {}
      : { resolveProjectSelection: runtime.deps.resolveProjectSelection }),
    stillOwner: () => lock.isCurrentClaim(),
    turns: runtime.deps.turns,
    openSession: (id) => runtime.deps.sessions.open(id),
    execute: (input) => runTurn(runtime.deps, input),
    model: () => runtime.config.models.main,
    log: (line) => process.stderr.write(`${line}\n`),
  });
  /**
   * Le domande del kernel per i turni `cli` che questo gateway esegue per un
   * terminale: instradate per turnId all'execution viva, sullo stesso socket.
   * Senza execution viva resta `unavailable` — il comportamento di prima per
   * il gateway, che un approvatore `cli` non l'ha mai avuto.
   */
  runtime.approvers.set('cli', (request, where) => forward.approve(request, where));

  /**
   * Attach delivery only after winning the claim and starting the surfaces.
   * A job that fires during startup gets an explicit disconnected outcome.
   */
  let deliverToChannel: Deliver | null = null;
  /**
   * Assegnato dopo, letto pigramente dal socket: il canale di controllo si apre
   * **prima** delle superfici di proposito (vedi `serveControlSocket` qui
   * sotto), quindi la risposta deve leggere il registro nel momento in cui la
   * domanda arriva, non nel momento in cui il gestore viene costruito.
   */
  let saluteSuperfici: SaluteSuperfici | null = null;
  const deliver: Deliver = async (channel, text, turn) =>
    deliverToChannel === null
      ? notDelivered('le superfici non sono ancora connesse')
      : deliverToChannel(channel, text, turn);

  const pausa = new Pausa(runtime.db);
  /**
   * ADR-0060: la promessa datata, sulla stessa battuta dei job.
   *
   * `deliver` è la stessa indirezione che riceve lo scheduler — quindi una
   * consegna tentata prima che le superfici siano su torna `{ delivered: false }`
   * e l'ancora resta aperta, che è esattamente la regola su cui gira
   * `cli/observe.ts`: si brucia solo ciò che è arrivato all'owner.
   */
  const commitments = makeCommitmentLane(runtime, deliver, {
    /**
     * Il gateway gira in due modi e la risposta e' diversa: `muffin gateway
     * run` in un terminale ha davvero l'owner davanti; sotto launchd o systemd
     * stdout **e' il journal**. E' lo stesso segnale che `cliSurface` legge per
     * decidere se lo streaming ha un senso, letto qui perche' e' qui che si sa
     * come questo processo e' stato avviato.
     */
    hasTerminal: () => process.stdout.isTTY === true,
    onEvent: (e) => {
      if (e.kind === 'undelivered') {
        process.stderr.write(`impegno ${e.anchor}: non consegnato — ${e.why}\n`);
      } else if (e.kind === 'unreachable') {
        // Una volta per ancora, non una ogni trenta secondi (vedi
        // `CommitmentEvent`). La promessa resta dovuta: quando l'owner cambia
        // la superficie predefinita, arriva — in ritardo, e dicendolo.
        process.stderr.write(
          `impegno ${e.anchor}: scaduto, ma "${e.channel}" non arriva a nessuno da qui — ` +
            `resta in attesa\n→ ${e.remedy}\n`,
        );
      } else if (e.kind === 'failed') {
        // Il processo e' vivo: e' questo il punto della riga.
        process.stderr.write(`corsia impegni: giro fallito — ${e.error}\n`);
      }
    },
  });
  const scheduler = new Scheduler(
    runtime.jobs,
    makeJobRunner(
      runtime.deps,
      runtime.jobFires,
      runtime.executor,
      { cwd: runtime.workspace },
      runtime.budget,
    ),
    deliver,
    // ALWAYS_IDLE by omission, and it is a decision: a gateway has no terminal,
    // so there is no foreground to lose the lane to. When a surface turn becomes
    // able to say "the owner is talking right now" — the `queue`/`steer` slice —
    // this is the seam it plugs into, and the gate stops being a constant.
    undefined,
    (e) => {
      if (e.kind === 'delivery_failed') {
        process.stderr.write(`job ${e.job.id.slice(0, 8)}: consegna fallita (${e.error})\n`);
      } else if (e.kind === 'delivery_uncertain') {
        process.stderr.write(`job ${e.job.id.slice(0, 8)}: consegna incerta (${e.error})\n`);
      } else if (e.kind === 'yielded') {
        // P21 (1b)/(2) MEDIUM: an aborted job retries every tick and a job
        // whose fire was declined by `stillOwner` mid-run both used to reach
        // no surface at all — under a supervisor, `journalctl` was the only
        // way to learn a job was stuck in a retry loop or lost a takeover race.
        process.stderr.write(`job ${e.job.id.slice(0, 8)}: ceduto — riproverà al prossimo giro\n`);
      } else if (e.kind === 'not_recorded') {
        // P21 (3) MEDIUM: `markRan`/`recordDelivery` threw. The fire still
        // happened and the schedule still advanced (see `settle`'s own
        // comment); this is the one place that says so.
        process.stderr.write(`job ${e.job.id.slice(0, 8)}: esito non registrato — ${e.error}\n`);
      }
    },
    undefined,
    undefined,
    // The outcome lands on the turn's row, so "did the 08:00 brief arrive" is a
    // query and not an inference from whether anyone was reading stderr.
    (turnId, state) => runtime.deps.turns.delivered(turnId, state),
    // The same token the turn lane gets below, which is the whole point of
    // building it above rather than letting each lane default to its own.
    modelLane,
    // P20: a fresh read of this gateway's own claim, re-verified before a job
    // starts and again before delivery — `standDown` alone gives this
    // scheduler no protection, since it always answers "no, I own it".
    () => lock.isCurrentClaim(),
    // B7: the last write before `markRan`, every time `markRan` is about to
    // run — never a required rewire, just the one thing this store still
    // needed to know before advancing a schedule it also gates. Forwards the
    // S4 silent receipt (#598) on the same write: a fire the delivery policy
    // closed without messaging settles with its receipt, not as a delivery.
    (job, opts) => runtime.jobFires.settle(job.id, job.nextFireAt.toISOString(), opts),
    // ADR-0054 §4: `/pause` da qualunque superficie, letta dal database che
    // tutti i processi condividono.
    () => pausa.attiva(),
    // ADR-0060: l'unico produttore di `commitment_due`. Passato allo scheduler
    // e non chiamato da `Gateway.tick`, perché le due condizioni che devono
    // zittirlo — handover e `/pause` — sono già risolte lì dentro.
    commitments,
    // #838: la retention provata (`JsonlExporter.pruneOlderThan`, la stessa che
    // `agent/runtime.ts` chiama al boot) sul battito dello scheduler — un
    // processo che vive di settimane pota comunque le vecchie tracce senza
    // alcun riavvio. Stesse condizioni di `commitments` qui sopra: nessun
    // cambio di policy, solo un secondo chiamante accanto a quello del boot.
    makeTraceRetentionTick(home, runtime.config.traces.retentionDays),
    // #1311 anchors on the same beat, same silencing as commitments.
    makeAnchorLane(runtime, deliver),
    // #1311: the deviation ledger's delivered fact, after the real attempt.
    (job, turnId, delivered) => {
      if (turnId !== null) runtime.deps.routineJudgment?.markDeliveredForTurn(turnId, delivered);
      else
        runtime.deps.routineJudgment?.markDelivered(
          job.id,
          job.nextFireAt.toISOString(),
          delivered,
        );
    },
  );

  /**
   * The turn lane, on the gateway's own beat.
   *
   * This is the process that lives, so it is the one that owes a suspended turn
   * its wake-up and an interrupted one its resume. The REPL deliberately does
   * not get one: it stands down for the gateway (ADR-0035), and two lanes over
   * one database would race for the same rows. `TurnStore.claim` makes that race
   * *safe* rather than *right* — one owner is the property worth having.
   *
   * Delivery goes through the surfaces this process actually connected, and it
   * is late-bound because they come up after the lock is taken: a resumed turn's
   * answer has no stack to return to, only the `replyTo` on its row. That
   * indirection is the seam B2's two-phase delivery attaches to.
   */
  let deliverFromLane: LaneDeliver = NO_SURFACE;
  let softwareUpdateDestination: () => 'telegram' | 'discord' | null = () => null;
  /**
   * Late-bound for the same reason `deliverFromLane` is, immediately above:
   * the surfaces this call attaches to do not exist until `connectSurfaces`
   * runs, further down. Absent (`undefined`) until then means the same thing
   * `NO_SURFACE` means for delivery — a resumed turn in that window runs
   * silent, never throws.
   */
  let attachStreamFromLane: AttachStream | undefined;
  const laneLog = (e: LaneEvent): void => {
    if (e.kind === 'refused') {
      process.stderr.write(`turno ${e.turnId.slice(0, 8)}: ripresa rifiutata — ${e.why}\n`);
    } else if (e.kind === 'failed') {
      process.stderr.write(`turno ${e.turnId.slice(0, 8)}: ripresa fallita — ${e.error}\n`);
    } else if (e.kind === 'undeliverable') {
      // Said with the answer in it, because there is nowhere else it can go.
      // Under a supervisor this is the journal, which is the honest home for a
      // reply nobody was there to receive.
      process.stderr.write(
        `turno ${e.turnId.slice(0, 8)} su ${e.surface}: nessun indirizzo di risposta sulla riga, ` +
          `la risposta resta qui\n${e.text}\n`,
      );
    }
  };
  const turnLane = new TurnLane({
    turns: runtime.deps.turns,
    // A Telegram decision may commit before the Work suspends or the
    // callback wakes it. Recheck that exact barrier on subsequent ticks.
    ...(runtime.deps.approvals ? { approvals: runtime.deps.approvals } : {}),
    pendingReply: () =>
      runtime.jobFires.pendingScheduledReply() ??
      runtime.deps.turns.pendingOwnerQuestionFinal()?.id ??
      (softwareUpdateDestination() === null
        ? undefined
        : runtime.deps.turns.pendingSoftwareUpdateDelivery()?.id),
    run: makeLaneRunner(
      runtime.deps,
      (turn, text, recovered) => deliverFromLane(turn, text, recovered),
      laneLog,
      (record) => attachStreamFromLane?.(record),
      // The spend counter behind autonomous continuation grants (#598 S2):
      // without it the lane cannot verify a scheduler turn's per-job ceiling
      // and refuses to grant (fail closed). Same ledger the fire-time gate in
      // `agent/scheduler-run.ts` reads — one counter, two readers.
      {
        jobCap: (jobId) => runtime.jobs.get(jobId)?.perJobUsd ?? null,
        jobMonthUsd: (jobId) => runtime.budget.jobMonthUsd(jobId),
      },
    ),
    onEvent: laneLog,
    // The same token the scheduler got, which is the whole point of building it
    // above rather than letting each lane default to its own.
    modelLane,
    // The same check the scheduler gets, and for the same reason (P20): this
    // lane has no `standDown` of its own here either, so without this a
    // takeover mid-resume would go uncaught until the next tick's `due()`
    // simply found nothing left to claim.
    stillOwner: () => lock.isCurrentClaim(),
    paused: () => pausa.attiva(),
  });
  // Foreground wins (#1325): when a job (or a turn) frees the model
  // lane, queued owner work starts immediately instead of waiting for
  // the next gateway tick.
  modelLane.onRelease = () => turnLane.tick();
  onAssembled?.({ turnLane, lock, modelLane });

  let stopSurfaces: ((budgetMs: number) => Promise<void>) | null = null;
  let stopNotices: (() => void) | null = null;
  let controlSocket: ControlServer | undefined;
  const avviatoAlle = new Date().toISOString();
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const installedShaAtBoot = readInstalledBuildSha(moduleDir);
  const codeShaAtBoot = installedShaAtBoot ?? describeBuild(moduleDir)?.sha ?? null;
  let wakeSoftwareUpdate: (now: Date) => void = () => {};
  const envTickMs = tickMsFromEnv(process.env['MUFFIN_GATEWAY_TICK_MS']);
  const gateway = new Gateway({
    ...(envTickMs === undefined ? {} : { tickMs: envTickMs }),
    ...gatewayOverrides,
    lock,
    notify,
    scheduler: {
      isRunning: () => scheduler.isRunning(),
      tick: (now, afterWork) => {
        wakeSoftwareUpdate(now ?? new Date());
        scheduler.tick(now, afterWork);
      },
    },
    turnLane,
    jobs: runtime.jobs,
    close: async (remainingMs) => {
      // Il socket per primo: da qui in poi nessuno deve poterci parlare, e il
      // file rimosto dalla chiusura pulita e' meta' del contratto — quello che
      // resta e' sempre e solo il socket di un morto (`control-socket.ts`).
      void controlSocket?.close();
      // Surfaces first, then the runtime: the connector must stop polling
      // before the database under it goes away (the REPL's order, same reason).
      //
      // **Awaited, not fired and forgotten.** Until 03/09/2026 `stopSurfaces`
      // only *signalled* — synchronous, `() => void` — and `runtime.close()`
      // ran the very next line, closing the database while a `getUpdates`
      // already in flight (Telegram's long poll, up to 65s) or a turn a
      // connector's own drain was still writing (never tracked by `Gateway`'s
      // `busy()` — those run outside `turnLane`) was still going. It landed on
      // the owner's real gateway: `~/.muffin/gateway.err` showed `telegram:
      // update 99665860 fallito — The database connection is not open`
      // followed by `telegram: polling fallito (The database connection is
      // not open)`, both after `gateway: SIGTERM — drenaggio…` had already
      // printed. `remainingMs` is what is left of `Gateway.drain`'s own
      // budget after its busy-wait — not a second budget invented here, so the
      // "fino a Xs" the owner already read stays true of the whole shutdown,
      // comfortably inside `unit.ts`'s `TimeoutStopSec` margin.
      stopNotices?.();
      await stopSurfaces?.(remainingMs);
    },
    log: (line) => process.stderr.write(`${line}\n`),
  });

  // The claim before the expensive half of boot: a second gateway must not
  // spawn MCP children or start polling Telegram before it finds out it lost.
  const started = gateway.start();
  if (!started.started) {
    process.stderr.write(`${started.held}\n→ ${started.remedy}\n`);
    runtime.close();
    return EXIT_ALREADY_RUNNING;
  }

  if (runtime.safeMode) {
    process.stderr.write(
      `! safe mode: root of trust diverged (${runtime.safeMode.reason}) — capability sopra il rischio basso negate\n`,
    );
  }

  // No ingress (including the forwarding socket) may accept work before EI
  // has opened its store. Keep the claim while checking, so a second gateway
  // cannot race the same startup. An incompatible Home needs operator action.
  const mcpStartup = await readMcpStartup(runtime, home);
  if (!mcpStartup.ok) {
    process.stderr.write(`${mcpStartup.refusal.message}\n`);
    try {
      lock.completeDrain(
        process.pid,
        new Date().toISOString(),
        'event-intelligence-legacy-startup',
      );
    } finally {
      runtime.close();
    }
    return EXIT_PERMANENT;
  }
  const mcpLines = mcpStartup.lines;

  /**
   * Il socket di controllo, aperto **dopo** il claim e prima delle surface.
   *
   * Dopo il claim perche' un secondo gateway che ha gia' perso non deve
   * nemmeno provare a servirlo; prima delle surface perche' da qui in avanti
   * ogni fallimento di boot passa da `close()`, che e' dove il socket viene
   * tolto.
   *
   * Un errore qui **non ferma il gateway**: v1 e' sola osservazione, e un
   * canale diagnostico che impedisce l'avvio del processo che deve
   * diagnosticare e' la coda che scodinzola il cane.
   */
  try {
    controlSocket = await serveControlSocket(
      home,
      (verb, body) => {
        if (verb === 'identify') {
          return {
            protocol: CONTROL_PROTOCOL,
            pid: process.pid,
            home,
            codeSha: codeShaAtBoot,
            startedAt: avviatoAlle,
            ready: gateway.isServing() && lock.isCurrentClaim(),
            verifiedBuild: installedShaAtBoot !== null,
          };
        }
        if (verb === 'superfici') {
          // La domanda che nessuno sapeva fare: una superficie abilitata sta
          // rispondendo adesso? Il gateway e' l'unico processo che lo sa, e la
          // risposta non sopravvive a lui — per questo si chiede qui e non a una
          // riga nel database. Prima che le superfici siano su, `null` dice
          // «non ancora», che e' diverso da «nessuna».
          return saluteSuperfici === null ? null : { superfici: saluteSuperfici.stato() };
        }
        if (verb === 'status') {
          // Risposto dal processo stesso, race-free: e' la differenza fra questo
          // e leggere una riga che puo' essere sopravvissuta a chi l'ha scritta.
          // I modelli sono letti dall'oggetto config vivo — quello che
          // refreshMainModel/refreshLightModel tengono aggiornato a ogni turno
          // (#500) — mai da uno snapshot del boot.
          const info = readGateway(runtime.db);
          return {
            pid: process.pid,
            since: info?.since ?? avviatoAlle,
            status: info?.status ?? 'unknown',
            models: { main: runtime.config.models.main, light: runtime.config.models.light },
          };
        }
        if (verb === 'query') {
          // L'esito di un'execution per id: la risposta a «ha fatto o no?»
          // dopo un disconnect, senza rieseguire niente.
          const id = body.id;
          if (typeof id !== 'string' || id === '') return null;
          return forward.query(id);
        }
        return null;
      },
      {
        // Un `run` non si risponde: si esegue, in streaming, sulla stessa
        // connessione — vedi `core/gateway/forward.ts`.
        onStream: (sock, first) => forward.handleRun(sock, first),
      },
    );
  } catch (error) {
    process.stderr.write(
      `socket di controllo non aperto: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }

  // La spinta alla corsia: quando l'owner risponde a un'approvazione da
  // Telegram, il turno riparte subito invece che al prossimo battito.
  // La stessa istanza di scheduler, turn lane, turni in arrivo (`runWork`)
  // e turni inoltrati dal terminale (`forward`): una Home, una corsia (#533).
  const surfaces = connectSurfaces(runtime, home, modelLane, gatewayCliWrite, () => {
    turnLane.tick();
  });
  stopSurfaces = surfaces.stop;
  // Bound now that the surfaces exist. Before this line a resumed turn would be
  // recorded `failed:` rather than sent nowhere quietly — the window is the boot
  // sequence, and the honest direction inside it is "undelivered", not "sent".
  softwareUpdateDestination = () => {
    if (inQuietHours(new Date(), runtime.quietHours)) return null;
    try {
      const { enabled, default: channel } = loadConfig(home).surfaces;
      return isSoftwareUpdateDestination(channel) &&
        enabled.includes(channel) &&
        surfaces.registry.find(channel) !== null
        ? channel
        : null;
    } catch {
      return null;
    }
  };
  deliverFromLane = async (turn, text, recovered) => {
    if (!isSoftwareUpdateSummary(turn)) return surfaces.deliver(turn, text, recovered);
    const channel = softwareUpdateDestination();
    if (channel === null || !lock.isCurrentClaim()) return 'deferred';
    return deliverSoftwareUpdateSummary(
      runtime.deps.turns,
      turn.id,
      channel,
      text,
      surfaces.deliverToChannel,
    );
  };
  attachStreamFromLane = surfaces.attachStream;
  // The scheduler has been holding an indirection to this since before the
  // claim; from here on a due job reaches whatever is actually connected.
  deliverToChannel = surfaces.deliverToChannel;
  // ADR-0118 U3: work that outlives its turn tells the chat it came from, once,
  // when it ends. Started only now that a channel can actually be reached, and
  // swept first: a task still `queued`/`running` in the ledger belongs to a
  // previous process, whose children died with it (they are the sandbox's, bound
  // to the gateway) — so it is `lost`, said out loud, not awaited forever. A
  // producer that outlives the gateway (F8/F12) replaces this predicate.
  const lostTasks = runtime.background.sweep(() => false);
  if (lostTasks.length > 0) {
    process.stderr.write(
      `background: ${lostTasks.length} lavori di un avvio precedente segnati come persi\n`,
    );
  }
  const notices = startBackgroundNotices(runtime.background, deliver, (line) =>
    process.stderr.write(`${line}\n`),
  );
  stopNotices = notices.stop;
  void notices.pass();
  saluteSuperfici = surfaces.salute;
  // DAY-1 requirement B14, same as runRepl: a file the model produces during a job's
  // turn can reach the owner as a real attachment. I canali `forward:<id>` non
  // appartengono a nessuna superficie: li serve l'execution che il terminale
  // ha chiesto, con un frame al client invece di una consegna nel journal.
  attachSendFile(runtime, home, surfaces.registry, (channel, file) =>
    forward.ownsChannel(channel)
      ? forward.deliverFile(channel, file)
      : surfaces.registry.deliverFile(channel, file),
  );
  // `runtime.bootLines` below was rendered inside `buildRuntime`, before
  // `readMcpStartup`/`attachSendFile` registered anything — the tool
  // most at risk of a silent cut (`send_file`, DAY-1 B14) is exactly the one
  // that could never appear in that frozen array. `recomputeExposure` redoes
  // `profile.maxToolsExposed`'s cut against what is registered *now* and
  // returns the lines to print alongside it, rather than trusting a snapshot
  // that predates this gateway's own two `attach*` calls.
  const exposureLines = runtime.recomputeExposure();

  // The first serving tick happens after readiness and a successful claim.
  // The same beat can pick up an owner destination configured after boot.
  let updateReceiptCursor: string | null = null;
  let updateWakeInFlight = false;
  const reportedUpdateWaits = new Set<SoftwareUpdateWake | 'unreadable'>();
  const reportUpdateWait = (result: SoftwareUpdateWake | 'unreadable') => {
    if (reportedUpdateWaits.has(result)) return;
    if (result === 'pending-destination') {
      process.stderr.write(
        'aggiornamento attivo: riepilogo in attesa di una destinazione privata dell’owner\n',
      );
    } else if (result === 'unreadable') {
      process.stderr.write('aggiornamento: riepilogo in attesa di verifica della ricevuta\n');
    }
    reportedUpdateWaits.add(result);
  };
  wakeSoftwareUpdate = (now) => {
    if (updateWakeInFlight || installedShaAtBoot === null) return;
    updateWakeInFlight = true;
    void (async () => {
      try {
        const intent = softwareUpdateAtBoot(home, moduleDir, () => installedShaAtBoot);
        if (intent !== null) markSoftwareUpdateActivated(home, intent, now);
      } catch {
        reportUpdateWait('unreadable');
      }
      const page = scanActivatedSoftwareUpdates(home, updateReceiptCursor);
      updateReceiptCursor = page.next;
      if (page.unreadable) reportUpdateWait('unreadable');
      for (const activated of page.receipts) {
        if (!lock.isCurrentClaim()) return;
        const result = await enqueueSoftwareUpdateSummary(
          activated,
          runtime.defaultChannel(),
          (channel) => surfaces.registry.find(channel) !== null,
          runtime.deps,
        );
        reportUpdateWait(result);
        if (result === 'queued') break;
      }
    })()
      .catch(() => {
        reportUpdateWait('unreadable');
      })
      .finally(() => {
        updateWakeInFlight = false;
      });
  };

  // Only when there is something to decide — see `reviewBootLine`.
  const review = reviewBootLine(runtime.db, CONSOLIDATION_TENANT);

  process.stderr.write(
    `muffin gateway · pid ${process.pid} · ${runtime.config.models.main}\n` +
      surfaces.lines.map((l) => `${l}\n`).join('') +
      mcpLines.map((l) => `${l}\n`).join('') +
      runtime.bootLines.map((l) => `${l}\n`).join('') +
      exposureLines.map((l) => `! ${l}\n`).join('') +
      // Said here too, and not only in the REPL: under a supervisor this line
      // is the journal entry that proves the memory lane exists in the process
      // that has no terminal — which is the one that was never going to be
      // watched.
      `${consolidationBootLine()}\n` +
      (review === null ? '' : `${review}\n`) +
      `supervisione: ${describeSupervision(process.env, process.platform)}\n`,
  );

  try {
    return await gateway.serve();
  } finally {
    // Gateway publishes the fenced departure after connector drain and needs
    // the still-open runtime connection for that final write.
    runtime.close();
  }
}

/**
 * Where the CLI surface writes inside a gateway.
 *
 * stdout, which under a supervisor is the journal — visible with
 * `journalctl --user -u muffin-gateway`, and the honest place for a message
 * nobody was there to read.
 *
 * **What used to be here was the bug this slice exists to remove.** A whole
 * `Deliver` lived at this spot: `cli` wrote to stdout, and every other channel
 * wrote *"consegna remota da cablare"* to stderr and **returned normally**. A
 * normal return meant "delivered", so `markRan` advanced the schedule and the
 * job reported success — model paid, next fire moved, message never sent, and
 * nothing anywhere saying so. It is riga B8 of `docs/status/day1/requirements-status.md` and
 * it survived three separate reviews because nothing about a `Promise<void>`
 * looks wrong.
 *
 * It is not replaced by a more careful version of itself. It is replaced by not
 * existing: delivery comes from `connectSurfaces`' registry, so the channels
 * that are real are the surfaces that are actually connected, and one that is
 * not returns `{ delivered: false }` — a value, from one place, that the
 * scheduler cannot read as success.
 */
const gatewayCliWrite = (text: string, confirm?: true) => writeCliLine(`⏰ ${text}\n`, confirm);
