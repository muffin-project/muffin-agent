import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import DatabaseCtor from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import {
  type IdentityLayers,
  resolveIdentityLayers,
  USER_OVERLAY_TOKEN_BUDGET,
} from '../agent/context/identity.js';
import { CONTINUATION_TTL_MS } from '../agent/loop.js';
import {
  CONSERVATIVE,
  loadEffectiveProfiles,
  ownerProfilesDir,
  selectSourcedProfile,
} from '../agent/profiles/profile.js';
import { configuredAudio, configuredProvider, voiceTarget } from '../agent/providers/configured.js';
import { immagineAccettata } from '../agent/providers/modalita.js';
import { discoverOpenAICompatModels } from '../agent/providers/models-discovery.js';
import {
  speaksReasoningEffort,
  speaksXai,
  wantsExplicitCache,
} from '../agent/providers/openai-compat.js';
import { type VerificationResult, verifyInferenceRoute } from '../agent/providers/verify.js';
import { baseToolOrder } from '../agent/runtime.js';
import { diagnoseConfiguredSearch } from '../agent/search-readiness.js';
import {
  type PrerequisitoSintesi,
  prerequisitiSintesi,
  type SmokeSintesi,
  smokeSintesi,
} from '../core/audio/sintetizza.js';
import {
  type Prerequisito,
  prerequisitiTrascrizione,
  type SmokeTrascrizione,
  smokeTrascrizione,
} from '../core/audio/trascrivi.js';
import {
  describeVoiceOutcome,
  describeVoiceOutOutcome,
  readVoiceOutcome,
  readVoiceOutOutcome,
} from '../core/audio/voice-stats.js';
import { assessBrowser } from '../core/browser/doctor.js';
import { calendarAgendaStatus } from '../core/calendar/agenda.js';
import { SHIPPED_CATALOG } from '../core/capabilities/catalog.js';
import {
  assessCapabilities,
  type DoctorFinding,
  renderFindingsPlain,
} from '../core/capabilities/doctor.js';
import { verifyInstalledFiles } from '../core/capabilities/installer.js';
import type { Manifest } from '../core/capabilities/manifest.js';
import { readState } from '../core/capabilities/store.js';
import { diagnoseAuxiliary } from '../core/config/auxiliary-doctor.js';
import { ChatGPTConnection } from '../core/config/chatgpt-oauth.js';
import {
  type Config,
  type ConfigError,
  type InferenceLane,
  inferenceChain,
  inferenceProvider,
  loadConfig,
  locateSecretAll,
  paths,
  readSecret,
} from '../core/config/config.js';
import { type DefaultDrift, diagnoseDefaultsDrift } from '../core/config/defaults-drift.js';
import { endpointLocality } from '../core/config/local-endpoint.js';
import { diagnoseRoutingStaleness } from '../core/config/model-resolve.js';
import { ALL_API_KEY_NAMES } from '../core/config/providers.js';
import { describeWorkspace } from '../core/config/workspace.js';
import { XAI_OAUTH_REF, XaiOAuthConnection } from '../core/config/xai-oauth.js';
import { currentSchemaVersion, schemaVersionOf } from '../core/db/migrate.js';
import { askGateway } from '../core/gateway/control-socket.js';
import { readGateway, readGatewayDeparture } from '../core/gateway/lock.js';
import {
  checkSupervisor,
  readSystemdHome,
  realSupervisorProbes,
  type SupervisorProbes,
} from '../core/gateway/supervisor.js';
import { githubReadStatus } from '../core/github/read.js';
import { gmailMetadataStatus } from '../core/gmail/metadata.js';
import {
  futureLockCheckName,
  futureLockClaims,
  futureLockDetail,
  futureLockRemedy,
} from '../core/lock/future-claim.js';
import { readConsolidation } from '../core/memory/consolidator.js';
import { type Embedder, makeEmbedder, OllamaEmbedder } from '../core/memory/embed.js';
import { readOpenContradictions } from '../core/memory/maintenance.js';
import { quantiNonIndicizzati } from '../core/memory/vectors.js';
import { type EgressPolicy, loadEgress } from '../core/net/egress.js';
import { loadPolicyMatrix } from '../core/policy/matrix.js';
import type { TrustTier } from '../core/policy/types.js';
import { loadSealedBudgets } from '../core/rot/budgets.js';
import { loadSealedOwner } from '../core/rot/owner.js';
import { checkRotReaders } from '../core/rot/readers.js';
import { hardeningHolds, verify } from '../core/rot/verify.js';
import { readBubblewrapVersion } from '../core/sandbox/bubblewrap-version.js';
import { SandboxExecutor } from '../core/sandbox/executor.js';
import {
  SANDBOX_TMPDIR_OVERHEAD,
  type SandboxProbe,
  TMPDIR_SUN_PATH_LIMIT,
  tmpdirBreaksSandboxSockets,
} from '../core/sandbox/probe.js';
import { assessShellBoundary } from '../core/sandbox/shell-boundary.js';
import type { StatoSuperficie } from '../core/surface/salute.js';
import { describeInterrupted, readTurnHealth, readUndelivered } from '../core/turns/store.js';
import { Vault, type VaultAudit, type VaultStore } from '../core/vault/vault.js';
import { describeChain } from './fallback.js';
import { displayInHome } from './home-display.js';
import { secretStoreHint } from './prompt.js';
import { resolveShippedDefaultSources } from './shipped-defaults-root.js';
import { PLAIN, type Style } from './ui.js';
import { type BuildStamp, describeBuild } from './update.js';

/**
 * Diagnosis that executes instead of assuming.
 *
 * Every check here answers "does it work", never "does it exist". The
 * difference is not pedantry: on the previous production host `bwrap` existed
 * in PATH and the sandbox contained nothing for two months, because Ubuntu
 * 24.04 blocks the user namespace it needs. A PATH check would have printed a
 * green line every day of it.
 */

export type CheckLevel = 'ok' | 'warn' | 'fail';

export type Check = {
  name: string;
  level: CheckLevel;
  detail: string;
  /** Present whenever the user has something to do about it. */
  remedy?: string;
};

export type DoctorReport = {
  checks: Check[];
  exitCode: 0 | 1 | 2;
  /**
   * The plain-words layer (#1323): ready / can-fix / needs-owner, with the
   * tappable action when Muffin can fix it after one explicit yes. The
   * technical checks above remain the evidence; this is what the owner
   * reads first. Present on every report that got past config loading.
   */
  findings?: DoctorFinding[];
};

export type DoctorOptions = {
  online?: boolean;
  /** Test-only: overrides the shipped `agent/profiles/` directory. */
  profilesDir?: string;
  /**
   * Test-only: overrides the real OS probes `checkSupervisor` reaches for
   * (`realSupervisorProbes`) — `systemctl`, `loginctl`, `launchctl`. Merged
   * over the real ones, so a test only has to name the probe it is driving.
   */
  supervisorProbes?: Partial<SupervisorProbes>;
  /**
   * Test-only: overrides `process.platform` for the TMPDIR-length check
   * below, so the Linux branch's logic runs in the suite regardless of which
   * OS is actually running it — the same reason `core/sandbox/probe.test.ts`
   * mocks `node:os` to exercise bubblewrap from macOS.
   */
  platform?: NodeJS.Platform;
  /**
   * Test-only: overrides the running worktree lookup (`cli/git-root.ts`)
   * resolution the defaults-drift check below runs — `null` exercises the
   * declared-unknown path (rule 3) without needing a process actually
   * running outside a Git checkout.
   */
  checkoutRoot?: string | null;
  /**
   * Test-only: sostituisce la lettura vera del commit. `null` esercita il caso «non è un checkout». */
  build?: BuildStamp | null;
  /**
   * Test-only: overrides `bwrap --version` for the shared shell-boundary
   * patch posture (#642), so the suite decides that gate by fixture instead
   * of by which host runs it — `null` exercises the unreadable path, a
   * string ≥ 0.12.0 is a declared fixture, never a host claim.
   */
  bubblewrapVersion?: string | null;
  /**
   * Test-only: sostituisce la sonda vera dell'embedder, così la suite non
   * chiama `localhost:11434` millenovecento volte. Un rifiuto sta per
   * «l'embedder non risponde», con il messaggio che l'owner leggerà.
   */
  embedderProbe?: () => Promise<void>;
  /**
   * Test-only: the two probes of the `note vocali` check — whether the
   * configured model accepts audio (a question to the provider, see
   * `agent/providers/modalita.ts`) and the PATH the transcription binaries
   * are looked up in. A test that let the real PATH answer would be proving
   * the developer's machine, not the product.
   */
  voce?: {
    accettaAudio?: () => Promise<boolean | undefined>;
    path?: string;
    /** Test-only: replaces the real transcription smoke. */
    smoke?: () => Promise<SmokeTrascrizione>;
    /** Test-only: replaces the real synthesis smoke. */
    smokeOut?: () => Promise<SmokeSintesi>;
  };
  /**
   * Come `voce.accettaAudio`: tri-stato (`true` vede, `false` non vede,
   * `undefined` non misurabile), con lo stesso tetto di `probeAudio`, perché
   * anche qui un provider che non risponde non deve tenere `doctor` appeso.
   */
  vista?: { vedeImmagini?: (modello: string) => Promise<boolean | undefined> };
  /**
   * Test-only: overrides the real `hardeningHolds(home)` probe for the
   * owner-binding remedy below, so the hardened branch runs in the suite
   * without needing a rot/ owned by another OS user — the same reason
   * `supervisorProbes` exists above. `undefined` means the real probe.
   */
  hardened?: boolean;
  /**
   * Test-only: replaces the real inference-verification probe
   * (`agent/providers/verify.ts`) behind `doctor --online`, so the suite can
   * assert the wiring without spending the owner's money. Plain `doctor`
   * never calls it either way.
   */
  verifyInference?: (lane?: InferenceLane) => Promise<VerificationResult>;
  /** Test-only: replaces the shipped capability catalog (#1323). */
  capabilityCatalog?: readonly Manifest[];
};

/**
 * Sotto quanto un guasto e' ancora un lampo.
 *
 * La soglia sta qui e non nel registro perche' e' una domanda su chi legge, non
 * su cosa e' successo: il connettore registra i fatti, `doctor` decide cosa
 * merita di svegliare l'owner. Il battito ritenta ogni 5 secondi, quindi un
 * minuto sono gia' una dozzina di tentativi andati a vuoto — largo abbastanza
 * da non allarmare per un `ECONNRESET` fra due long poll, stretto abbastanza da
 * non lasciar passare in silenzio niente che l'owner chiamerebbe un guasto.
 *
 * La soglia esiste perche' il caso vero non si sapeva classificare: 3187
 * fallimenti registrati e nessun modo di dire se fossero una tempesta di blip o
 * un'interruzione, dato che `gateway.err` conta i fallimenti e non li data.
 * `da` risponde a quella domanda, e questa costante decide dove sta il confine.
 */
export const GUASTO_DOPO_MS = 60_000;

/**
 * Oltre quanto un avvio smette di essere un avvio.
 *
 * `inAvvio` e' un silenzio, ed era l'unico dei tre senza limite superiore: una
 * superficie che entra in avvio e non emette mai ne' `connessa` ne' `caduta`
 * resterebbe invisibile per sempre. Oggi i timeout di `fetch` la limitano quasi
 * ovunque — Telegram ~131s (65s piu' un ritentativo di trasporto), Discord 30s
 * per due chiamate — tranne un segmento: fra `gatewayUrl()` riuscita e HELLO,
 * `connectOnce` si risolve solo su `close` o `error`, e il `WebSocket` di Node
 * non impone un timeout di upgrade. Un handshake che stalla li' non produce
 * nessuna riga, mai.
 *
 * Tre minuti stanno sopra ogni stretta di mano legittima e sotto qualunque cosa
 * l'owner chiamerebbe «sta partendo». Il rimedio non e' riavviare — riavviare
 * rifa' partire proprio l'handshake che non finisce: e' guardarlo.
 */
export const AVVIO_TROPPO_LUNGO_MS = 180_000;

/**
 * L'unico modo per accorciare quella soglia senza toccare il sorgente.
 *
 * Stessa forma e stessa disciplina di `tickMsFromEnv` (`cli/gateway.ts`), e per
 * la stessa ragione: `evals/acceptance/` non importa `runDoctor`, lancia il
 * binario vero come processo figlio. Senza questa manopola uno scenario che
 * verifica la soglia dovrebbe **aspettare un minuto vero**, e uno scenario che
 * costa un minuto e' uno scenario che prima o poi qualcuno toglie.
 *
 * Non c'e' installazione reale che la imposti: un valore assente, non numerico
 * o non positivo lascia il default, invece di far uscire `doctor` per un refuso
 * nell'ambiente.
 */
export function guastoDopoMsDaEnv(raw: string | undefined): number {
  if (!raw) return GUASTO_DOPO_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : GUASTO_DOPO_MS;
}

/**
 * Da quanto dura uno stato, in parole.
 *
 * Serve a una distinzione sola, ed e quella che decide se la riga vale la pena
 * di essere letta: un lampo di rete e un guasto che dura non devono
 * somigliarsi. Grana grossa di proposito — «19 ore» dice tutto quello che
 * serve, «19 ore 3 minuti 12 secondi» chiede al lettore di fare la sottrazione.
 */
export function quantoDura(daIso: string, ora: Date): string {
  const inizio = new Date(daIso).getTime();
  if (Number.isNaN(inizio)) return 'un tempo non registrato';
  const secondi = Math.max(0, Math.round((ora.getTime() - inizio) / 1000));
  if (secondi < 60) return 'meno di un minuto';
  const minuti = Math.floor(secondi / 60);
  if (minuti < 60) return `${String(minuti)} ${minuti === 1 ? 'minuto' : 'minuti'}`;
  const ore = Math.floor(minuti / 60);
  if (ore < 48) return `${String(ore)} ${ore === 1 ? 'ora' : 'ore'}`;
  return `${String(Math.floor(ore / 24))} giorni`;
}

/**
 * Renders the inference-verification result (#523) as doctor checks.
 *
 * `working` is the only green: the route answered a real request with a
 * structurally valid probe tool call. `incompatible` is its own verdict —
 * reachable prose is not working inference — and never reads as reachable.
 * Auth/config failures are `fail` (the route cannot work until the owner
 * acts); transient network/provider failures are `warn` (nothing is proven
 * either way). Details come verbatim from the primitive's redacted
 * diagnostic, so no secret can leak through this renderer.
 */
export function renderInferenceCheck(
  ok: (name: string, detail: string) => void,
  warn: (name: string, detail: string, remedy: string) => void,
  fail: (name: string, detail: string, remedy: string) => void,
  verification: VerificationResult,
): void {
  const route =
    verification.resolvedModel === undefined ||
    verification.resolvedModel === verification.requestedModel
      ? verification.requestedModel
      : `${verification.requestedModel} (served as ${verification.resolvedModel})`;
  const ms = `${String(verification.durationMs)}ms`;
  switch (verification.status) {
    case 'working':
      ok('inference', `${route} — probe tool call pass in ${ms}: ${verification.diagnostic}`);
      return;
    case 'incompatible':
      fail(
        'inference',
        `${route} — incompatible in ${ms}: ${verification.diagnostic}`,
        verification.remedy ?? 'pick a route that supports tool calls',
      );
      return;
    case 'misconfigured':
    case 'auth_failed':
      fail(
        'inference',
        `${route} — ${verification.status} in ${ms}: ${verification.diagnostic}`,
        verification.remedy ?? 'set the key',
      );
      return;
    case 'unreachable':
    case 'timeout':
    case 'provider_error':
      warn(
        'inference',
        `${route} — ${verification.status} in ${ms}: ${verification.diagnostic}`,
        verification.remedy ?? 'retry later',
      );
      return;
  }
}

export async function runDoctor(
  home = paths().home,
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const p = paths(home);
  const checks: Check[] = [];
  const ok = (name: string, detail: string) => checks.push({ name, level: 'ok', detail });
  const warn = (name: string, detail: string, remedy?: string) =>
    checks.push({ name, level: 'warn', detail, ...(remedy === undefined ? {} : { remedy }) });
  const fail = (name: string, detail: string, remedy: string) =>
    checks.push({ name, level: 'fail', detail, remedy });

  // Prima riga di tutte, perché è la prima domanda di qualunque diagnosi:
  // *quale build sto guardando?* Il 27/08 la risposta si otteneva interrogando
  // i sottocomandi (`muffin trace --help` non aveva `turn`, questa riga non
  // esisteva) e deducendo l'età da ciò che mancava.
  const build =
    options.build === undefined
      ? describeBuild(dirname(fileURLToPath(import.meta.url)))
      : options.build;
  if (build === null) {
    warn(
      'build',
      'nessun checkout Git: non so quale commit stia girando',
      'installa da un clone Git, o dillo tu nel riportare un problema',
    );
  } else if (build.dirty) {
    // Non un `fail`: su una macchina di sviluppo è lo stato normale. Ma neanche
    // un `ok` silenzioso — quel SHA non descrive ciò che sta girando.
    warn(
      'build',
      `${build.sha.slice(0, 12)} del ${build.date}, con modifiche non committate sopra`,
      'quel commit non descrive ciò che gira: committa o riporta anche il diff',
    );
  } else {
    ok('build', `${build.sha.slice(0, 12)} del ${build.date}`);
  }

  if (!existsSync(p.home)) {
    fail('home', `${p.home} does not exist`, 'run `muffin init`');
    return report(checks);
  }
  ok('home', p.home);
  const github = githubReadStatus(home);
  if (github.blocked)
    warn(
      'GitHub read',
      github.detail,
      'open /connetti in the owner Telegram DM, or run muffin github --help',
    );
  else ok('GitHub read', github.detail);
  const calendar = calendarAgendaStatus(home);
  if (calendar.blocked)
    warn(
      'Calendar agenda',
      calendar.detail,
      'open /connetti in the owner Telegram DM, or run muffin calendar --help',
    );
  else ok('Calendar agenda', calendar.detail);
  const gmail = gmailMetadataStatus(home);
  if (gmail.blocked)
    warn(
      'Gmail metadata',
      gmail.detail,
      'open /connetti in the owner Telegram DM, or run muffin gmail --help',
    );
  else ok('Gmail metadata', gmail.detail);

  let config: Config;
  const configNotes: string[] = [];
  try {
    config = loadConfig(home, (line) => configNotes.push(line));
    // The cache dialect is inferred from the endpoint, and an inference the
    // owner cannot see is one they cannot correct: a miss pays full input
    // price on every turn, silently (ADR-0008 forbids exactly that shape).
    const cache =
      config.provider.kind === 'anthropic'
        ? 'breakpoints espliciti'
        : wantsExplicitCache(config.provider.baseUrl)
          ? 'breakpoints espliciti (endpoint riconosciuto)'
          : 'implicito (nessun breakpoint richiesto)';
    ok(
      'config',
      `schemaVersion ${config.schemaVersion}, provider ${config.provider.kind}, cache ${cache}`,
    );
  } catch (error) {
    const e = error as ConfigError;
    fail('config', e.message, e.remedy ?? 'run `muffin init`');
    return report(checks);
  }

  // ADR-0059: dove atterra il lavoro di un turno, non la casa dell'installazione
  // — sono due domande diverse da quando `resolveWorkspace` le ha separate, e
  // fino a questa riga nessuna delle due porte che l'owner guarda (un turno,
  // `muffin doctor`) rispondeva alla seconda. `describeWorkspace` legge, non
  // decide: la cartella che `resolveWorkspace` userebbe davvero, mai creata
  // qui — un `mkdirSync` dentro una diagnosi renderebbe "esiste già" e "non
  // esiste ancora" la stessa risposta. `config.workspace` entra nella
  // risposta: un `muffin doctor` che ignorasse la cartella dichiarata
  // descriverebbe un turno che non esiste.
  const workspace = describeWorkspace(home, config.workspace);
  if (workspace.configRejected) {
    warn(
      'workspace',
      `${workspace.workspace} — config.json dichiara ${workspace.configRejected.requested}, dentro l'installazione: ignorato, ` +
        'perché dentro ~/.muffin ci sono memoria, sessioni e il sigillo, non è uno spazio di lavoro e nessun turno ci scrive',
      `dichiara una cartella fuori dall'installazione con \`muffin workspace set <cartella>\``,
    );
  } else if (workspace.envRejected) {
    warn(
      'workspace',
      `${workspace.workspace} — MUFFIN_WORKSPACE puntava a ${workspace.envRejected.requested}, dentro l'installazione: ignorato, ` +
        'perché dentro ~/.muffin ci sono memoria, sessioni e il sigillo, non è uno spazio di lavoro e nessun turno ci scrive',
      `indica una cartella fuori dall'installazione con MUFFIN_WORKSPACE, oppure togli la variabile e lascia il default`,
    );
  } else if (!workspace.exists) {
    // Non un warn: non c'è niente da fare qui, e un warn senza un'azione è
    // come si insegna a scorrere oltre gli avvisi — questo repository ha già
    // pagato il prezzo del testo di sicurezza che nessuno legge più. La nota
    // resta, dentro la riga verde.
    ok(
      'workspace',
      `${workspace.workspace} — qui atterrano le scritture di un turno (si crea da sola al primo turno che ci scrive)`,
    );
  } else {
    ok('workspace', `${workspace.workspace} — qui atterrano le scritture di un turno`);
  }

  // A migration that ran in memory and said nothing would be the same class of
  // invisible fact as the cache dialect above: the file on disk still declares a
  // `budget` that no longer does anything, and the owner has no way to learn
  // that the number they raised last month stopped binding. Warn, not ok — there
  // is something for them to do (or decide not to do).
  for (const note of configNotes) {
    warn(
      'config migrata',
      note,
      'la riscrittura avviene da sé alla prossima modifica di config.json',
    );
  }

  // Which per-model profile `config.models.main` actually resolves to, and
  // whether anything was dropped getting there. `profile.ts:109` and
  // ADR-0037 both say a stale profile is "nominato in `doctor`" — that was
  // false: the problems only ever reached `bootLines` (stderr at boot, via
  // `agent/runtime.ts`), which `doctor` neither imported nor ran (D3, judge,
  // 2026-08-13). `doctor` is where an owner looks when something is wrong,
  // and a model silently falling back to the conservative floor — fewer
  // tools, a shorter horizon, every crutch on, possibly a 400 on every turn
  // (D4) — is exactly that class of thing.
  const ownerProblems: string[] = [];
  const shippedProblems: string[] = [];
  const effective = loadEffectiveProfiles(home, options.profilesDir, (line, origin) =>
    (origin === 'owner' ? ownerProblems : shippedProblems).push(line),
  );
  const sourced = selectSourcedProfile(config.models.main, effective);
  const resolvedProfile = sourced?.profile ?? CONSERVATIVE;
  const provenienza =
    sourced === undefined
      ? 'nessun profilo matcha'
      : sourced.origin === 'owner'
        ? `owner: ${sourced.file.split('/').pop()}`
        : `shipped: ${sourced.file.split('/').pop()}`;
  // The dropped file lives in exactly one of the two stores: the remedy names
  // the one(s) that spoke, never a guess.
  const cartelleCadute = [
    ...(ownerProblems.length > 0 ? [ownerProfilesDir(home)] : []),
    ...(shippedProblems.length > 0 ? ['agent/profiles/'] : []),
  ].join(' e ');
  const profileProblems = [...ownerProblems, ...shippedProblems];
  if (profileProblems.length === 0) {
    ok('model profile', `${config.models.main} -> ${resolvedProfile.name} · ${provenienza}`);
  } else if (resolvedProfile === CONSERVATIVE) {
    // D4: a problem fired AND the configured model landed on the floor
    // profile. Named with the cost, not just the fact — an owner reading
    // this should not have to go read profile.ts to know what changed.
    fail(
      'model profile',
      `${profileProblems.join(' · ')} — ${config.models.main} caduto sul profilo conservativo: ` +
        `thinking ${resolvedProfile.thinking}, sampling ${resolvedProfile.sampling}, ` +
        // Il numero di tool visibili non è più un tetto: il nucleo resta in vista
        // e il resto si carica. `maxToolCallsPerTurn` è quante *chiamate* può
        // fare; `null` lascia il conteggio libero e sono tempo e spesa a porre
        // il limite.
        `tool caricati per pertinenza, ${resolvedProfile.maxToolCallsPerTurn === null ? 'nessun tetto numerico di tool call' : `${resolvedProfile.maxToolCallsPerTurn} call/turno`}, ` +
        `stampelle [${resolvedProfile.recovery.join(', ')}]`,
      `ripara o rimuovi il profilo scartato sopra, sotto ${cartelleCadute}`,
    );
  } else {
    // Something is wrong but the model in use was not the one that paid for
    // it — still worth a line, never a fail: the owner is not degraded today.
    warn(
      'model profile',
      `${profileProblems.join(' · ')} — ${config.models.main} risolve comunque su "${resolvedProfile.name}" · ${provenienza}`,
      `ripara o rimuovi il profilo scartato sopra, sotto ${cartelleCadute}`,
    );
  }

  // The provider chains (ADR-0110): which link is serving and why the
  // others are not. Silent when a lane has no fallbacks — nothing to say.
  for (const lane of ['main', 'light'] as const) {
    if (!config.fallbacks?.[lane]?.length) continue;
    const chain = describeChain(config, lane, home);
    const detail = chain.lines.join(' | ');
    if (chain.degraded) {
      warn(
        `provider chain ${lane}`,
        `${detail} — la connessione principale non sta servendo: i messaggi vanno ai ripieghi`,
        // The composed remedy: a paused primary must not hide a broken
        // fallback's fix, and a plan limit is not fixed by a login/reset.
        chain.remedy ?? 'controlla la catena con `muffin fallback`',
      );
    } else if (chain.missing.length > 0) {
      warn(
        `provider chain ${lane}`,
        detail,
        chain.remedy ?? 'controlla la catena con `muffin fallback`',
      );
    } else {
      ok(`provider chain ${lane}`, detail);
    }
  }

  // The side jobs (rerank, compaction, extraction, judge): where each one
  // resolves, offline. `auxiliary` in config.json is optional; this line is how
  // a person finds out what "auto" picked for them.
  for (const check of diagnoseAuxiliary(config, home)) {
    if (check.level === 'ok') ok(check.name, check.detail);
    else if (check.level === 'warn') warn(check.name, check.detail, check.remedy);
    else fail(check.name, check.detail, check.remedy ?? 'correggi auxiliary in config.json');
  }

  // I pin di routing che derivano da un'altra era del modello (issue #501):
  // confronto offline contro il marcatore, senza rete. Quando non lo si può
  // provare si tace — un avviso che piange al lupo insegna a ignorare doctor.
  for (const lane of ['main', 'light'] as const) {
    const connection = inferenceProvider(config, lane);
    const name = lane === 'main' ? 'model routing' : 'model routing (light)';
    const routingDiag = diagnoseRoutingStaleness(config, lane);
    if (routingDiag !== null) warn(name, routingDiag.detail, routingDiag.remedy);
    else {
      const pins = [
        ...(connection.routing?.only ?? []),
        ...(connection.routing?.order ?? []),
        ...(connection.routing?.ignore ?? []),
      ];
      if (pins.length > 0 && connection.routingForFamily !== undefined)
        ok(name, `pin validati per la famiglia "${connection.routingForFamily}"`);
    }
  }

  // Reasoning control (#789). Silent when nothing is configured: the default
  // is "the server decides", and a line nobody asked for teaches people to skip
  // doctor. When something IS configured, say whether it can reach the wire —
  // a level on an endpoint that neither is OpenRouter nor declares a dialect is
  // omitted, which is exactly the silent no-op this line exists to name.
  if (
    config.provider.kind === 'openai-compat' &&
    (config.provider.reasoningDialect !== undefined || config.thinking !== undefined)
  ) {
    const level =
      config.thinking !== undefined &&
      config.thinking !== 'off' &&
      config.thinking !== 'adaptive' &&
      config.thinking !== 'unset';
    const reaches =
      config.provider.reasoningDialect !== undefined ||
      speaksReasoningEffort(config.provider.baseUrl) ||
      speaksXai(config.provider.baseUrl);
    if ((level || config.thinking === 'off') && !reaches) {
      warn(
        'reasoning',
        `thinking ${config.thinking} non arriva a ${config.provider.baseUrl ?? 'questo endpoint'}: fuori da OpenRouter e da api.x.ai viene omesso`,
        'imposta provider.reasoningDialect in config.json se il server capisce reasoning_effort',
      );
    } else {
      const inferred = speaksReasoningEffort(config.provider.baseUrl)
        ? "openrouter (dall'hostname)"
        : speaksXai(config.provider.baseUrl)
          ? "xai (dall'hostname)"
          : 'nessuno';
      ok(
        'reasoning',
        `thinking ${config.thinking ?? 'profilo'}, dialetto ${config.provider.reasoningDialect ?? inferred}`,
      );
    }
  }

  // Root of trust: integrity, and an honest statement of which guarantee the
  // current mode actually gives.
  const rot = verify(home, config.rot.mode);
  if (rot.ok) {
    ok('root of trust', `${rot.fileCount} files in rot/, mode ${rot.mode}`);
  } else {
    ok(
      'root of trust',
      `rot/ è configurazione dell'owner (mode ${rot.mode}); un manifest rimasto segnala ${rot.reason}` +
        (rot.diverged.length > 0 ? ` (${rot.diverged.join(', ')})` : '') +
        ' — gli edit valgono senza sigillo (ADR-0108)',
    );
  }
  ownerBindingCheck(ok, warn, fail, home, config, options.hardened);

  // Where the permission matrix came from. Same shape of invisible fact as the
  // cache dialect above: the sealed file and the compiled fallback behave
  // identically on a default install, so nothing in the agent's output tells
  // the owner which one answered — and the difference is whether their edits to
  // `rot/policy.json` mean anything.
  const matrix = loadPolicyMatrix(home);
  // The rows, not `defaultMaxTaint`: since ADR-0053 the ceiling comes from the
  // capability's effect row, and printing the class defaults here would name a
  // number that no longer decides anything — the exact shape of invisible fact
  // this check exists to remove. Three rows are shown because they are the ones
  // an owner meets: the host row is the ask they will see for an action with no
  // undo, and the other two are the refusals.
  //
  // `askAbove` used to be printed here as "host chiede sopra taint N". ADR-0074
  // removed the field: the taint no longer produces an ask, so a doctor line
  // naming a taint threshold for asking would be exactly the invisible-fact
  // defect this check exists against, one field later.
  const rows = matrix.rows;
  if (matrix.source === 'sealed') {
    ok(
      'policy matrix',
      `rot/policy.json — righe di effetto: host ${rows.host.asksForIrreversible ? 'chiede per ciò che non si annulla' : 'non chiede'} e nega sopra taint ${rows.host.denyAbove}, ` +
        `esterni (MCP) negano sopra ${rows.external.denyAbove}, outward nega sopra ${rows.outward.denyAbove}; ` +
        `${matrix.neverAtRuntime.size} mai a runtime, ${matrix.forbiddenForSystem.size} vietate agli autonomi`,
    );
  } else {
    warn(
      'policy matrix',
      `fallback ai valori compilati (${matrix.note}) — le modifiche a rot/policy.json non hanno effetto`,
      'ripristina rot/policy.json dai default del repo, oppure correggi il file; un riavvio basta, senza sigillo',
    );
  }

  /**
   * **Quali stanze ricevono qualcosa in più, per nome — ADR-0073 punto 1.**
   *
   * Un grant è l'unica cosa che questo file *allarga*, quindi è l'unica che
   * l'owner deve poter rileggere senza aprire il JSON: «cosa può fare Muffin
   * in quel gruppo» è la domanda, e finché la risposta viveva solo dentro il
   * sigillo era una manopola che nessuno poteva verificare di aver girato.
   * Stessa ragione della riga sopra sulla provenienza della matrice: un fatto
   * invisibile che decide il comportamento.
   *
   * Silenzioso quando non c'è nessun grant: un `doctor` che stampa «nessuna
   * stanza» su ogni installazione insegna a saltare la riga.
   */
  if (matrix.grants.size > 0) {
    const stanze = [...matrix.grants.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tenant, grants]) => `${tenant} → ${[...grants].sort().join(', ')}`);
    ok('stanze con grant', stanze.join(' · '));
  }

  // The RoT-readers invariant, run where an owner will see it. An invariant
  // nothing executes is the defect examining itself — and this one exists
  // precisely because a sealed file went unread for months without a single
  // check going red.
  const readers = checkRotReaders(home);
  if (readers.skipped.length > 0) {
    warn(
      'rot readers',
      readers.skipped.map((s) => `NON verificato — ${s.why}`).join('; '),
      'è un avviso di lettura, non un sigillo da rifare',
    );
  } else if (readers.violations.length === 0) {
    ok('rot readers', `${readers.fileCount} file sigillati, ognuno con un lettore dichiarato`);
  } else {
    const worst = readers.violations.some((v) => v.severity === 'error') ? fail : warn;
    worst(
      'rot readers',
      readers.violations.map((v) => `${v.id}: ${v.sample.join(', ')}`).join(' · '),
      'sembra vincolante ma non lo è, perché nessun modulo lo legge davvero: dagli un lettore, oppure toglilo da rot/ ' +
        "(è un file di confini: per toglierlo o dargli un lettore basta l'edit e un riavvio)",
    );
  }

  // Both modes get an answer, and `hardened` gets its claim tested. Before
  // this, `single-user` — the honest mode — was the only one that produced a
  // line, and its remedy told the owner to run `--hardened`, which wrote a word
  // into config.json, created no service user, and made the kernel *more*
  // permissive. The one mode that could be a lie was the one nobody checked.
  if (config.rot.mode === 'single-user') {
    ok(
      'root of trust mode',
      "rot/ è configurazione dell'owner: gli edit valgono al prossimo avvio. L'agente non può scriverci (`rot.write` è negato). Nessun sigillo da rinnovare (ADR-0108).",
    );
  } else {
    const hardening = hardeningHolds(home);
    if (hardening.holds) {
      ok(
        'root of trust mode',
        hardening.caveat
          ? `hardened: file checks passed with a limitation — ${hardening.caveat}`
          : 'hardened: the checked files passed the OS ownership and write-permission checks',
      );
    } else {
      fail(
        'root of trust mode',
        `hardened dichiarato, non vero: ${hardening.why}`,
        'il kernel sta già trattando questa installazione come single-user; per la prevenzione vera il RoT deve appartenere a un altro utente OS, altrimenti metti `rot.mode` a "single-user" e togli la pretesa',
      );
    }
  }

  // What `muffin init` copied from `defaults/` and never touches again — not
  // because `muffin update` should overwrite it (`defaults/` exists to be
  // edited by the owner, agent/context/assemble.ts), but because nothing
  // before this told the owner their copy had fallen behind. Measured on the
  // owner's own machine (docs/evidence/deriva-defaults-2026-08-26.md):
  // shipped files sat at their `init`-day content for weeks and nothing said
  // so. While ADR-0107 is unaccepted, persona.md and voice.md stay prompt
  // sources, as do the sealed identity and the skills. See defaultsDriftCheck
  // below for the two opposite verdicts this can reach and why they must
  // never be confused.
  const { checkoutRoot, sourceRoot } =
    options.checkoutRoot === undefined
      ? resolveShippedDefaultSources(dirname(fileURLToPath(import.meta.url)))
      : { checkoutRoot: options.checkoutRoot, sourceRoot: options.checkoutRoot };
  // `rot/identity.md` is the identity check's below (ADR-0112): its home
  // copy is no longer the foundation, so "HEAD moved on" is not drift there.
  const drift = diagnoseDefaultsDrift(home, checkoutRoot, undefined, sourceRoot).filter(
    (d) => d.path !== 'rot/identity.md',
  );
  if (drift.length === 0) {
    warn(
      'defaults',
      "nessun registro d'installazione (installazione precedente a questa funzione) e nessun checkout Git leggibile — " +
        "non so dire se i default dentro rot/ o le skill sono stati aggiornati dall'owner o sono rimasti al giorno di `init`",
      'esegui da un checkout Git di questo repository per un confronto affidabile',
    );
  } else {
    // Several sealed files drifting together get one grouped remedy instead
    // of the same "dentro il sigillo" paragraph once per file — see
    // `sealedDriftGroupCheck`. A single one still goes through
    // `defaultsDriftCheck`, which already produces that same shape for one
    // file.
    const sealedAdoptable = drift.filter((d) => d.sealed && d.status === 'adoptable');
    const rest =
      sealedAdoptable.length >= 2
        ? drift.filter((d) => !(d.sealed && d.status === 'adoptable'))
        : drift;
    for (const d of rest) defaultsDriftCheck(ok, warn, d);
    if (sealedAdoptable.length >= 2) sealedDriftGroupCheck(warn, sealedAdoptable);
  }

  const installedCharacter = [
    existsSync(p.persona) ? 'persona.md' : null,
    existsSync(p.voice) ? 'voice.md' : null,
  ].filter((name): name is string => name !== null);
  if (installedCharacter.length > 0) {
    ok(
      'prompt sources',
      `${installedCharacter.join(' e ')} ${installedCharacter.length === 1 ? 'è nel prompt owner' : 'sono nel prompt owner'}, insieme al patto.`,
    );
  }
  identityCheck(ok, warn, resolveIdentityLayers(home), home);

  // The caps that bind, and which file they came from. Same shape of invisible
  // fact as the policy matrix above and worse in consequence: for months the
  // sealed `budgets.json` and the unsealed `config.json` carried identical
  // numbers, so nothing anywhere distinguished "the seal is holding the cap"
  // from "the seal is holding a copy of the cap".
  const budgets = loadSealedBudgets(home);
  if (budgets.capsSource === 'sealed') {
    ok(
      'tetto di spesa',
      `rot/budgets.json — ${budgets.caps.monthlyUsd} USD/mese, ${budgets.caps.perTenantDailyUsd} USD/giorno per tenant`,
    );
  } else {
    warn(
      'tetto di spesa',
      `valori compilati (${budgets.caps.monthlyUsd}/${budgets.caps.perTenantDailyUsd} USD) — ${budgets.notes.join(' · ')}`,
      'Controlla rot/budgets.json. `muffin migrate` mostra i campi additivi disponibili e conserva il fuso impostato.',
    );
  }
  if (budgets.quietSource === 'fallback') {
    warn(
      'quiet hours',
      `finestra compilata ${budgets.quietHours.from}-${budgets.quietHours.to} ${budgets.quietHours.timezone} — ${budgets.notes.join(' · ')}`,
      'Controlla rot/budgets.json. `muffin migrate` mostra i campi additivi disponibili e conserva il fuso impostato.',
    );
  }
  // Shown only when there is something to say: declarations come from the
  // seal (with the host:port that actually matches), and a malformed section
  // warns because the calls it meant to free are being metered instead.
  if (budgets.unmetered.length > 0) {
    ok(
      'endpoint non conteggiati',
      `rot/budgets.json — ${budgets.unmetered.map((e) => (e.port === undefined ? e.host : `${e.host}:${e.port}`)).join(', ')}`,
    );
  } else if (
    budgets.unmeteredSource === 'fallback' &&
    budgets.notes.some((n) => n.includes('unmetered'))
  ) {
    // Only when this section itself failed: a missing file already warns
    // through the caps and quiet-hours checks above.
    warn(
      'endpoint non conteggiati',
      `sezione unmetered non valida (${budgets.notes.join(' · ')}) — tutto resta a consumo`,
      'correggi rot/budgets.json e riavvia; non serve un sigillo',
    );
  }

  // Key presence only. A network call costs money and needs an explicit opt-in.
  // *Which backend answered* is part of the check, not decoration: the read
  // chain has two links now, and a chain that does not say which one spoke is
  // how an install that believes it has moved its key keeps reading the old
  // copy forever. Both locations are named when both exist, because that is the
  // shadowing case and it is silent from every other angle.
  for (const lane of ['main', 'light'] as const) {
    const connection = inferenceProvider(config, lane);
    if (lane === 'light' && JSON.stringify(connection) === JSON.stringify(config.provider))
      continue;
    const label = (name: string): string => (lane === 'main' ? name : `${name} (light)`);
    const credentialOk = (name: string, detail: string): void => {
      ok(label(name), detail);
    };
    const credentialWarn = (name: string, detail: string, remedy: string): void => {
      warn(label(name), detail, remedy);
    };
    const credentialFail = (name: string, detail: string, remedy: string): void => {
      fail(label(name), detail, remedy);
    };
    if (connection.kind === 'openai-chatgpt') {
      try {
        const session = new ChatGPTConnection(home).session();
        if (session?.planLimited)
          credentialFail(
            'ChatGPT',
            `Plan usage limit reached${session.planLimitedAt === undefined ? '' : ` (last refusal ${new Date(session.planLimitedAt).toLocaleString('it-IT')})`}: replies fail until it resets. Cleared by the next successful reply.`,
            'check https://chatgpt.com/settings/usage',
          );
        else if (session?.usable)
          credentialOk(
            'ChatGPT',
            'Account connected; plan quota and credits are managed at https://chatgpt.com/settings/usage',
          );
        else if (session?.renewable)
          credentialOk(
            'ChatGPT',
            'ChatGPT will attempt to refresh the saved authorization on the next request.',
          );
        else if (session?.needsLogin)
          credentialFail(
            'ChatGPT',
            'Refresh was refused (authorization expired or revoked).',
            'muffin chatgpt login',
          );
        else if (session?.accessExpired)
          credentialFail('ChatGPT', 'Access token is expired.', 'muffin chatgpt login');
        else
          credentialFail(
            'ChatGPT',
            'Account is not connected with plan permission',
            'muffin chatgpt login',
          );
      } catch {
        credentialFail('ChatGPT', 'Saved connection is unavailable', 'muffin chatgpt login');
      }
    } else if (connection.auth === 'none') {
      // Declared by the owner, never inferred. A key-less endpoint is the
      // normal shape of a local server; on a public host it is worth a line.
      const where = endpointLocality(connection.baseUrl);
      if (where === 'remote')
        credentialWarn(
          'auth: none',
          `${connection.baseUrl ?? 'endpoint'} is not on this machine or your LAN and no key is sent`,
          "se il server vuole una chiave: `muffin secret set <nome>` e apiKeyRef al posto di auth: 'none'",
        );
      else credentialOk('auth: none', `nessuna chiave inviata (${where})`);
    } else if (connection.apiKeyRef === XAI_OAUTH_REF) {
      try {
        const status = new XaiOAuthConnection(home).status();
        if (!status.connected)
          credentialFail('xAI login', 'Not logged in.', 'muffin auth login xai');
        else if (status.needsLogin)
          credentialFail(
            'xAI login',
            'Refresh was refused (login expired or revoked).',
            'muffin auth login xai',
          );
        else
          credentialOk(
            'xAI login',
            status.usable
              ? `${XAI_OAUTH_REF}${status.email ? ` (${status.email})` : ''}, tokens never printed`
              : 'The access token will be refreshed on the next request.',
          );
      } catch {
        credentialFail('xAI login', 'Saved login is unavailable', 'muffin auth login xai');
      }
    } else
      try {
        const ref = connection.apiKeyRef ?? '';
        const key = readSecret(ref, home);
        const where = locateSecretAll(ref, home);
        const answered = where[0];
        if (key.length === 0) {
          credentialFail(
            'api key',
            'secret file is empty',
            secretStoreHint(ref.replace(/^secret:\/\//, '')),
          );
        } else if (where.length > 1) {
          credentialWarn(
            'api key',
            `${key.length} chars (mai stampata) — legge ${answered?.path}, ma esiste anche ${where[1]?.path}: la seconda non viene mai usata`,
            'cancella la copia che non vuoi, così resta una sola chiave da ruotare',
          );
        } else {
          credentialOk(
            'api key',
            `${ref} (${answered?.backend}) — ${answered?.path}, ${key.length} chars, mai stampata`,
          );
        }
      } catch (error) {
        const e = error as ConfigError;
        credentialFail('api key', e.message, e.remedy ?? 'set the key');
      }
  }
  // Una copia sotto un **altro nome**, che è il caso che il rename di
  // `provider_api_key` -> `<provider>_api_key` crea e che il controllo qui
  // sopra non può vedere: quello guarda i backend di *un* riferimento, questo
  // guarda i nomi. Una chiave dimenticata sotto un nome che nessuno legge più
  // è comunque una credenziale valida da qualche parte sul disco, ed è quella
  // che alla rotazione successiva resta indietro.
  const altriNomi = ALL_API_KEY_NAMES.filter(
    (n) =>
      ![config.provider.apiKeyRef, inferenceProvider(config, 'light').apiKeyRef].includes(
        `secret://${n}`,
      ),
  ).flatMap((n) => locateSecretAll(`secret://${n}`, home).map((l) => ({ nome: n, path: l.path })));
  if (altriNomi.length > 0) {
    warn(
      'api key (nomi)',
      `esiste una chiave anche col nome ${altriNomi.map((a) => `\`${a.nome}\` (${a.path})`).join(', ')} — ` +
        `collegamenti attivi: ${config.provider.apiKeyRef ?? 'auth: none'}, ${inferenceProvider(config, 'light').apiKeyRef ?? 'auth: none'}; altre credenziali restano disponibili per la selezione`,
      'verifica i collegamenti dal menu `muffin config`; elimina un segreto solo quando hai scelto di disconnettere quel provider',
    );
  }
  // A keyless server has no credential to inspect. Probe configured loopback
  // and LAN endpoints with GET /models. Remote probes require --online.
  if (config !== null) {
    const asked = new Set<string>();
    for (const lane of ['main', 'light'] as const) {
      for (const link of inferenceChain(config, lane)) {
        const baseUrl = link.provider.baseUrl;
        if (link.provider.auth !== 'none' || baseUrl === undefined) continue;
        if (!options.online && endpointLocality(baseUrl) === 'remote') continue;
        const key = `${baseUrl}|${link.model}`;
        if (asked.has(key)) continue;
        asked.add(key);
        const answer = await discoverOpenAICompatModels({ baseUrl, timeoutMs: 2_000 });
        const name = `server locale (${lane})`;
        if (answer.status === 'unreachable') {
          warn(
            name,
            `${baseUrl} non risponde (${answer.detail}) — la catena salta questo anello`,
            'avvia il server (ollama serve, lms server start, llama-server, vllm serve) o togli il collegamento',
          );
        } else if (answer.status === 'known' && !answer.models.includes(link.model)) {
          warn(
            name,
            `${baseUrl} risponde ma non elenca \`${link.model}\` (${answer.models.length} modelli)`,
            'scaricalo o caricalo sul server, oppure cambia modello con `muffin model`',
          );
        } else {
          ok(
            name,
            `${baseUrl} risponde${answer.status === 'known' ? `, ${link.model} presente` : ''}`,
          );
        }
      }
    }
  }
  // The inference route, proven rather than parsed. Plain `doctor` stays
  // offline and cost-free: the probe performs one real minimal model request
  // and runs ONLY behind the explicit `--online` opt-in. Doctor is a
  // renderer — every provider semantic lives in `agent/providers/verify.ts`,
  // which already returns redacted diagnostics, so nothing here touches keys,
  // bodies or prompts.
  if (options.online) {
    for (const lane of ['main', 'light'] as const) {
      // Equal model/connection does not imply equal reasoning policy: main
      // applies the owner profile, while structured light callers differ.
      const verification = await (
        options.verifyInference ??
        ((selected?: InferenceLane) => verifyInferenceRoute({ home, lane: selected ?? 'main' }))
      )(lane);
      const qualify = (name: string): string => (lane === 'main' ? name : `${name} (light)`);
      renderInferenceCheck(
        (name, detail) => ok(qualify(name), detail),
        (name, detail, remedy) => warn(qualify(name), detail, remedy),
        (name, detail, remedy) => fail(qualify(name), detail, remedy),
        verification,
      );
    }
  }

  try {
    const db = new DatabaseCtor(p.db, { readonly: true });
    const tables = db
      .prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'`)
      .get() as {
      n: number;
    };
    ok('database', `${p.db}, ${tables.n} tables`);

    const schema = schemaVersionOf(db);
    if (schema === null) {
      warn(
        'schema',
        'nessuna schema_version: database mai avviato da questo codice',
        'parte al primo avvio del runtime',
      );
    } else if (schema > currentSchemaVersion()) {
      fail(
        'schema',
        `database v${schema}, codice v${currentSchemaVersion()}`,
        'aggiorna il codice',
      );
    } else if (schema < currentSchemaVersion()) {
      // Unreachable while MIGRATIONS is empty (baseline is the ceiling), but
      // this is the tool the restore path points at — behind must never read
      // as healthy (judge #93 follow-up).
      warn(
        'schema',
        `database v${schema}, codice v${currentSchemaVersion()} — migrazione pendente`,
        'avvia il runtime (repl o gateway)',
      );
    } else {
      ok('schema', `v${schema} (codice v${currentSchemaVersion()})`);
    }

    // The semantic half of recall, checked rather than assumed. Three separate
    // defences against the vector index being silently empty were written into
    // this repository and none of them was ever *consulted* — which is the same
    // failure they were written to prevent, one layer out.
    const chunks = countOrNull(db, 'chunks');
    const vectorsDisabled = config?.embedder?.enabled === false;

    // **Prima** dei conteggi, non dentro il ramo dei conteggi coerenti.
    //
    // Il calcolo stava sotto `chunks > 0`, quindi su un'installazione fresca —
    // `chunks` esistente e vuota — il ramo `chunks === 0` scattava per primo e
    // la config non veniva mai costruita. Misurato, con `config.embedder`
    // `openai-compat` a cui manca `dimensions`: `warn | empty: recall is
    // full-text only | run \`muffin memory extract\``. La stessa home con **un**
    // chunk: `fail | mancano dimensions in config.json | correggi
    // config.embedder`.
    //
    // Ed è proprio l'installazione che questa slice dice di servire: VPS senza
    // Ollama, `makeEmbedder` lancia, `agent/runtime.ts:352` inghiotte,
    // `vectors = undefined`, quindi `chunks` resta 0 **per sempre** — e
    // `doctor` dava la colpa a «empty» prescrivendo `muffin memory extract`,
    // che ripassa da `makeEmbedder`, rilancia e non indicizza niente. Ciclo
    // permanente, causa sbagliata, rimedio inerte.
    //
    // Una config non costruibile è la causa di tutti i rami sotto, quindi si
    // dice per prima e li sostituisce: nessun rimedio più in basso può
    // funzionare finché quella riga di config.json è com'è.
    let configurato: Embedder | undefined;
    let configRotta: string | undefined;
    try {
      if (config !== null && !vectorsDisabled) {
        configurato = makeEmbedder(config.embedder, (ref) => readSecret(ref, home));
      }
    } catch (error) {
      // Una config di embedder incompleta non deve far cadere `doctor`: è
      // proprio il momento in cui serve. Ma nemmeno sparire: qui stava un
      // `catch {}` che lasciava `configurato = undefined`, e `undefined`
      // faceva cadere la sonda sul default Ollama. Su una macchina con Ollama
      // vivo la sonda rispondeva e `doctor` diceva «1 chunks, 1 vectors, in
      // sync» — verde — mentre `agent/runtime.ts:352` inghiottiva lo stesso
      // errore e girava con `vectors === undefined`.
      //
      // Il messaggio di `makeEmbedder` esiste apposta per nominare i campi che
      // mancano: qui è l'unico posto che lo legge.
      configRotta = error instanceof Error ? error.message : String(error);
    }

    if (vectorsDisabled) {
      ok('vector index', 'embedding disattivati · ricerca testuale attiva');
    } else if (configRotta !== undefined) {
      fail(
        'vector index',
        `${chunks === null ? 'nessuna tabella chunks' : `${chunks} chunks`}, e config.embedder non è ` +
          `costruibile (${configRotta}): niente viene indicizzato e il recall è solo testuale`,
        'correggi config.embedder',
      );
    } else if (chunks === null) {
      warn(
        'vector index',
        'no chunks table yet: recall is full-text only until something is indexed',
        'run `muffin memory extract` or `muffin vault reindex`',
      );
    } else {
      let vectors: number | null = null;
      try {
        sqliteVec.load(db);
        vectors = countOrNull(db, 'chunks_vec');
      } catch {
        vectors = null;
      }
      if (vectors === null) {
        fail(
          'vector index',
          `${chunks} chunks stored and the vector table could not be read: recall has silently lost half of itself`,
          'reinstall sqlite-vec (a native binary mismatch after `npm ci` does this)',
        );
      } else if (vectors !== chunks) {
        fail(
          'vector index',
          `${chunks} chunks but ${vectors} vectors: the index is out of sync`,
          'run `muffin memory extract` to drain the backlog',
        );
      } else if (chunks === 0) {
        // Indice vuoto, config valida: resta da distinguere «configurato» da
        // «raggiungibile» (#738). Con l'embedder giù, `muffin memory extract`
        // è un rimedio inerte — ripassa da `makeEmbedder` e non indicizza
        // niente — quindi la riga deve nominare la causa, non solo il sintomo.
        // La sonda è la stessa del ramo indicizzato: un embedding della parola
        // «probe» con tetto, nessun effetto su indice o memoria.
        const down = await probeEmbedder(options.embedderProbe, configurato);
        if (down !== null) {
          warn(
            'vector index',
            `empty: recall is full-text only, e l'embedder non risponde (${down}): niente di nuovo viene indicizzato`,
            rimedioEmbedder(config),
          );
        } else {
          warn('vector index', 'empty: recall is full-text only', 'run `muffin memory extract`');
        }
      } else {
        // Contare non è chiedere. I due numeri dicono che ciò che è **già**
        // indicizzato è coerente; non dicono niente su ciò che verrà, e
        // `agent/runtime.ts` lo scrive esplicitamente accanto al punto in cui
        // costruisce l'embedder: «an embedder that is not running turns
        // semantic recall into keyword search, and the difference has to be
        // visible in `doctor`». Non lo era.
        //
        // Misurato sull'installazione dell'owner il 27/08: ollama giù,
        // `memory_review` con tre righe che lo dicevano dal 25, il gateway che
        // stampava «il recall resta testuale» a ogni giro — e questa riga
        // verde, «55 chunks, 55 vectors, in sync». Tutto vero e tutto
        // fuorviante: la metà semantica del recall era spenta da due giorni.
        //
        // A tempo e non dietro `--online`. Sul default — Ollama — è una porta
        // su 127.0.0.1 che rifiuta subito quando è chiusa, e il tetto serve per
        // il caso opposto: un server che accetta la connessione e non risponde,
        // perché `doctor` è ciò che si lancia quando la macchina è già strana.
        // Con `openai-compat` in config non è più una porta locale: la sonda
        // diventa una chiamata autenticata a terzi, un embedding della parola
        // «probe» e nulla della memoria dell'owner. È la config a deciderlo, e
        // resta da decidere se meriti il flag.
        //
        // L'embedder configurato, costruito qui e non assunto: se la config
        // dice `openai-compat` e `doctor` interroga Ollama, dice «giù» su una
        // macchina sana e «su» su una rotta.
        const embedderError = await probeEmbedder(options.embedderProbe, configurato);
        // Contare `chunks` contro `chunks_vec` non è chiedere se il recall vede
        // tutto: dice solo che ciò che è **già** indicizzato è coerente. Dopo un
        // cambio di embedder il backlog si drena a scaglioni di `limit = 200`,
        // quindi «200 chunks, 200 vectors, in sync» convive benissimo con 50
        // episodi che il recall semantico non vede — misurato, su 250 episodi.
        const pendenti = quantiNonIndicizzatiSafe(db, configurato);
        if (embedderError !== null) {
          // Il rimedio segue la config, non l'abitudine. Dire «avvia ollama»
          // a chi ha configurato `openai-compat` manda a riparare la cosa
          // sbagliata, e la seconda metà era pure inerte: `makeEmbedder`
          // lascia vincere `config.embedder.baseUrl` su `OLLAMA_URL`.
          warn(
            'vector index',
            `${chunks} chunks, ${vectors} vectors coerenti, ma l'embedder non risponde (${embedderError}): ` +
              'niente di nuovo viene indicizzato e il recall è solo testuale',
            rimedioEmbedder(config),
          );
        } else if (pendenti > 0) {
          warn(
            'vector index',
            `${chunks} chunks, ${vectors} vectors coerenti, ma ${pendenti} sorgenti non hanno ancora ` +
              "un vettore per l'embedder di adesso: il recall semantico non le vede",
            'run `muffin memory extract` to drain the backlog',
          );
        } else {
          ok('vector index', `${chunks} chunks, ${vectors} vectors, in sync`);
        }
      }
    }
    // Il vault: la directory è la fonte, l'indice è derivato — e finché il
    // watcher (DT-09, `core/vault/watcher.ts`) non gira dentro un processo
    // longevo, ogni modifica a mano resta disallineata fino al prossimo
    // `reindex` esplicito. Questa riga è l'etichetta stale di quel disegno:
    // dice che il recall sta rispondendo da un indice vecchio, e con cosa lo
    // si riallinea. Solo il tenant `host`, come `muffin vault check` — il
    // drift di una stanza lo vede la stanza, non questa riga.
    await vaultDriftCheck(ok, warn, db, p.vault);
    // Has the memory lane ever run? Third of the same shape, and the one that
    // was the whole defect: `ingestPending` had a single hand-typed caller, so
    // an install could sit for weeks with 0 facts and nothing anywhere said
    // why. Zero facts is also the *correct* state of a working lane on a quiet
    // week — the measured yield is one fact per thirty turns — so the number
    // that separates the two is the run count, not the fact count.
    const consolidation = readConsolidation(db);
    if (consolidation === null) {
      warn(
        'consolidamento',
        'mai eseguito: gli episodi non diventano fatti e il recall resta solo-keyword',
        'apri `muffin` (parte da solo a fine turno) oppure `muffin memory extract`',
      );
    } else {
      const last = consolidation.last;
      const when = last.ranAt.toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
      const counts =
        `${last.episodes} ${last.episodes === 1 ? 'episodio' : 'episodi'} · ` +
        `${last.facts} ${last.facts === 1 ? 'fatto' : 'fatti'} · ` +
        `${last.indexed} indicizzati · ${consolidation.runs} run in totale`;
      // The log combines extraction, judge, indexing and maintenance errors.
      // The count cannot tell which stage failed or how many episodes failed.
      const batchErrors =
        last.errors > 0
          ? ` · ${last.errors} ${last.errors === 1 ? 'errore' : 'errori'} nel batch (fase non registrata)`
          : '';

      // `ConsolidationOutcome` is a closed union of four (`ran | budget | busy
      // | error`); a `switch` with an exhaustive `default` is what makes a
      // fifth outcome a compile error instead of a branch that silently falls
      // into whichever case happens to sit last — the same guarantee
      // `agent/loop.ts`'s `assertNever` gives its own switch, and
      // `core/policy/decide.ts`'s `switch (decl.risk)` gets for free from its
      // non-void return type; this one has to say so, since none of these
      // branches return.
      switch (last.outcome) {
        case 'budget':
          warn(
            'consolidamento',
            `fermo dal ${when}: budget mensile esaurito`,
            // The cap moved into the seal, so the remedy moved with it: telling the
            // owner to edit config.json would now send them to a field that no
            // longer exists.
            'alza `monthlyUsd` in rot/budgets.json e riavvia, o aspetta il mese nuovo',
          );
          break;
        case 'error':
          // A thrown run may have made partial progress; the row keeps the counts.
          fail(
            'consolidamento',
            `ultimo giro ${when} (${last.trigger}) fallito · ${counts}${batchErrors}`,
            'controlla i log del processo che ha eseguito il giro per il dettaglio dell’errore',
          );
          break;
        case 'ran':
        case 'busy': {
          const summary = `ultimo giro ${when} (${last.trigger}/${last.outcome}) · ${counts}`;
          // The busy count can include the lock refusal itself.
          if (last.outcome === 'ran' && batchErrors) warn('consolidamento', summary + batchErrors);
          else ok('consolidamento', summary);
          break;
        }
        default: {
          const _exhaustive: never = last.outcome;
          throw new Error(`consolidamento: esito non gestito (${_exhaustive})`);
        }
      }
    }

    // The judge's "a human should decide" outcome, which had a durable register
    // and no reader. Here rather than only in `memory stats` because this is the
    // command an owner runs when something feels wrong, and an open contradiction
    // is the one memory state that cannot resolve itself: both beliefs stay
    // current, recall keeps returning both, and nothing in the lane will ever
    // choose. Counted open — derived from the facts — not counted total, which on
    // an append-only register only ever grows.
    const open = readOpenContradictions(db, 'host');
    if (open !== null && open > 0) {
      warn(
        'memoria da decidere',
        `${open} contraddizioni aspettano te: due valori restano entrambi attivi finché non scegli`,
        'run `muffin memory review`',
      );
    }

    // Turns that a dead process was holding. `buildRuntime` announces these at
    // boot, but a boot line scrolls past and this is the command an owner runs
    // when something feels wrong — and "the answer never came and nobody said
    // why" is exactly that feeling.
    //
    // (N1, judge round 2: this used to end "Reported, never repaired: there is
    // no resume, so the honest output is what is unknown and who has to check
    // it." That sentence did not survive the slice that built the resume —
    // the remedy two branches down already says the opposite, "il gateway li
    // riprende" — and a stale comment claiming the resume does not exist is
    // exactly how a reader ends up trusting the wrong half of this file.)
    // What is still honestly unknown is narrower: a resume replays every tool
    // call whose *outcome* was recorded and declares, rather than repeats, the
    // ones that were not — so the open question below is what a declared,
    // non-replayed call may have done to the world, never whether it runs.
    const turns = readTurnHealth(
      db,
      undefined,
      new Date(Date.now() - CONTINUATION_TTL_MS).toISOString(),
    );
    if (turns === null) {
      // Not a warning. The table is created by the first runtime that opens
      // this home, so its absence means "no turn has run here yet", which on a
      // fresh install is the correct state and not a problem to report.
      ok('turni', 'nessun turno registrato su questa home');
    } else if (turns.interrupted.length > 0) {
      warn(
        'turni',
        `${turns.total} registrati · ${turns.interrupted.length} interrotti — ${describeInterrupted(turns.interrupted[0]!)}`,
        // The old text said "non esiste ancora un resume". It did not survive
        // the slice that built one, and a remedy that tells the owner to go and
        // do by hand something the runtime now does is worse than no remedy: it
        // sends them to repeat an effect the record exists to avoid repeating.
        'il gateway li riprende alla prossima corsia; una chiamata non ri-eseguibile non viene rifatta e viene dichiarata — se aveva effetti sul mondo, verificali',
      );
    } else {
      ok('turni', `${turns.total} registrati · nessuno interrotto`);
    }

    /**
     * A suspended turn is only a promise while something is running the lane.
     *
     * The two facts are useless apart, which is why they are read together: N
     * turns at `waiting` is normal and healthy on a machine with a gateway, and
     * is *work nobody will ever wake* on one without. Only the REPL and `muffin
     * run` can produce the second state — neither owns a lane (ADR-0035) — and
     * before this line nothing anywhere said so.
     */
    if (turns !== null && turns.waiting.count > 0) {
      const oldest = turns.waiting.oldestWakeAt;
      const due =
        oldest === null ? '' : ` · il più vecchio scade ${oldest.slice(0, 16).replace('T', ' ')}`;
      if (readGateway(db) === null) {
        warn(
          'turni sospesi',
          `${turns.waiting.count} in attesa e nessun gateway attivo: non li sveglia nessuno${due}`,
          'avvia il gateway (`muffin gateway install`, o `muffin gateway run` per vederlo) — la corsia dei turni gira solo lì',
        );
      } else {
        ok('turni sospesi', `${turns.waiting.count} in attesa · li riprende il gateway${due}`);
      }
    }

    /**
     * P0-B: una lease esaurita non è un guasto — è lavoro dovuto in attesa di
     * una continuazione esplicita. `ok`, non `warn`: niente si è rotto, ma
     * solo un umano che legge questo può chiuderla ("riprendi" in
     * conversazione, o `muffin resume <id>`).
     *
     * Le righe oltre la finestra di ripresa non sono più raggiungibili in
     * chat: dirle tutte "riprendibili" manderebbe l'owner a scrivere
     * "riprendi" e ricevere una conversazione ordinaria. Il conteggio le
     * separa, e la strada che resta è il comando esplicito.
     */
    if (turns !== null && turns.continuable.count > 0) {
      const oldest = turns.continuable.oldest;
      const due = oldest === null ? '' : ` · in attesa da ${oldest.slice(0, 16).replace('T', ' ')}`;
      const expired = turns.continuable.expired ?? 0;
      const live = turns.continuable.count - expired;
      const liveText =
        live > 0
          ? `${live} riprendibili con "riprendi" o \`muffin resume <id>\``
          : 'nessuna riprendibile in chat';
      const expiredText =
        expired > 0
          ? ` · ${expired} oltre la finestra di ripresa (solo \`muffin resume <id>\`)`
          : '';
      ok(
        'turni continuabili',
        `${turns.continuable.count} lease esaurite con lavoro salvato${due} · ${liveText}${expiredText}`,
      );
    }

    /**
     * D2, judge round 2: `LaneEvent.undeliverable` was emitted and reached only
     * the gateway's own stderr — real inside that one process, invisible to
     * everything else, including this command opening a fresh handle on the
     * same database. `turn-lane.ts` now writes `delivery = 'undeliverable'` on
     * the row itself, which is what makes it a fact `doctor` can read back
     * instead of a message that existed for as long as one process's terminal
     * scrollback did.
     */
    if (turns !== null && turns.undeliverable.count > 0) {
      warn(
        'turni senza indirizzo',
        `${turns.undeliverable.count} turni con risposta senza indirizzo`,
        'la riga porta la risposta ma non un indirizzo: nessuno sa a chi appartiene — controlla chi ha aperto quella sessione',
      );
    }

    // B8's own guarantee, checked here rather than only claimed: a turn that
    // finished and whose delivery never settled — `pending` on a `done` row —
    // was reported failed by the surface, or crossed the remote boundary with
    // no readable response (`possibly_sent`). D3 (judge, PR #42): `undelivered()`
    // had no caller and no test before this; a job could say "inviato" to
    // nobody, forever, with nothing anywhere reading the query built to catch
    // it. Reported only when `turns` exists — an absent table already said so
    // above, and a second "nessun turno" line would be noise repeating itself.
    if (turns !== null) {
      const undelivered = readUndelivered(db);
      if (undelivered !== null && undelivered.length > 0) {
        // #844 (#598 S4): a fire settled with the silent receipt leaves
        // `turns.delivery = pending` by design (`core/turns/*` out of scope in
        // S4) — an intentional silence, not a delivery nobody confirmed. The
        // durable receipt lives on the fire row (`job_fires.silent`), so the
        // warning excludes those turns; a genuine miss still warns exactly as
        // before. The empty-text branch settles with `silent = 0`, hence it
        // keeps warning here — no regression by construction.
        const silentIds = silentSettledTurnIds(db);
        const genuine = undelivered.filter((t) => !silentIds.has(t.id));
        const silentCount = undelivered.length - genuine.length;
        if (genuine.length > 0) {
          // `undelivered()` orders most-recent-first; the owner wants the
          // oldest unresolved one, which is what has waited longest.
          const oldest = genuine[genuine.length - 1]!;
          const when = oldest.startedAt.slice(0, 16).replace('T', ' ');
          warn(
            'consegne',
            `${genuine.length} turni con delivery non confermata nelle ultime 24h — la più vecchia: ` +
              `turno ${oldest.id.slice(0, 12)} su ${oldest.surface} (${when}), ${oldest.delivery}` +
              (silentCount > 0
                ? ` · ${silentCount} con ricevuta silenziosa (policy silent, nessuna consegna attesa)`
                : ''),
            'il lavoro è stato fatto ma la consegna non è confermata: controlla la superficie; non ritentare alla cieca uno stato possibly_sent',
          );
        } else {
          ok(
            'consegne',
            `nessuna delivery mancante nelle ultime 24h — ${silentCount} con ricevuta silenziosa (policy silent, nessuna consegna attesa)`,
          );
        }
      } else if (undelivered !== null) {
        ok('consegne', 'nessuna delivery mancante nelle ultime 24h');
      }
    }

    // Is anything running? Same shape of invisible fact as the cache dialect
    // and the policy source above: with the scheduler moved out of the REPL
    // (ADR-0035) a home with no gateway schedules *nothing*, and nothing in the
    // agent's output says so — the jobs are still listed, they simply never
    // fire. Constraint 5 of that ADR is "visibile e ammazzabile", and this is
    // the visible half.
    const gateway = readGateway(db);
    const departure = readGatewayDeparture(db);
    const uscita =
      departure === null
        ? ''
        : ` · uscito ${departure.at.slice(0, 16).replace('T', ' ')} (${departure.reason})`;
    if (gateway) {
      const since = gateway.since.toLocaleString('it-IT', {
        dateStyle: 'short',
        timeStyle: 'short',
      });
      /**
       * Il socket di controllo, chiesto **oltre** alla riga, non al suo posto.
       *
       * v1 è sola osservazione (`core/gateway/control-socket.ts`), e questa
       * riga è dove si osserva: la riga `gateway_lock` dice quello che l'ultimo
       * scrittore ha lasciato scritto, il socket risponde solo se c'è ancora
       * qualcuno. Vederli **affiancati** è il modo di scoprire il caso che
       * questa migrazione esiste per chiudere — un pid vivo che non è più il
       * nostro — prima di far dipendere qualcosa dal socket.
       *
       * Un silenzio non è un guasto: su un gateway avviato prima di questa
       * versione il socket semplicemente non c'è.
       */
      const identita = (await askGateway(home, 'identify')) as { pid?: number } | null;
      const canale =
        identita === null
          ? ' · socket muto (gateway di prima di questa versione, o non aperto)'
          : identita.pid === gateway.pid
            ? ' · socket concorde'
            : ` · socket risponde pid ${String(identita.pid)}, la riga dice ${gateway.pid}`;
      ok('gateway', `attivo · pid ${gateway.pid} · dal ${since} · ${gateway.status}${canale}`);

      /**
       * Se le superfici **abilitate** stiano rispondendo, adesso.
       *
       * Il difetto che questa riga esiste per chiudere, misurato il 30/08/2026:
       * Telegram era abilitata e aveva portato 44 turni veri, e nell'arco di
       * vita di una sola istanza del gateway il polling era fallito **3187
       * volte**. `doctor` stampava `gateway attivo · socket concorde` e
       * `nessuna delivery mancante`. Vere tutte e due, e **cieche per
       * costruzione**: una superficie che non riceve non produce turni, quindi
       * non produce consegne, quindi non ne mancano. Quei numeri restano
       * identici che il guasto duri cinque secondi o un giorno — e nemmeno
       * `gateway.err` sapeva dirlo, perche' registra solo i fallimenti e non li
       * data: conta *quanti*, mai *per quanto*.
       *
       * Si chiede al gateway e non al database perche' «sta rispondendo
       * adesso» e' una domanda che non sopravvive al processo che la risponde:
       * una riga durevole lasciata da un gateway morto direbbe com'era il
       * mondo l'ultima volta che qualcuno ha guardato — la stessa classe di
       * bugia. Un silenzio non e' un guasto: un gateway avviato prima di
       * questa versione non conosce il verbo, e le superfici salgono dopo il
       * socket.
       */
      const abilitate = config.surfaces.enabled.filter((id) => id !== 'cli');
      if (abilitate.length > 0) {
        const risposta = (await askGateway(home, 'superfici')) as {
          superfici?: StatoSuperficie[];
        } | null;
        const stato = risposta?.superfici;
        if (stato !== undefined) {
          const perId = new Map(stato.map((r) => [r.id, r]));
          const vive: string[] = [];
          for (const id of abilitate) {
            const riga = perId.get(id);
            if (riga === undefined) {
              warn(
                `superficie ${id}`,
                'abilitata, ma il gateway non ne ha notizia: non e stata nemmeno tentata',
                `controlla \`surfaces.enabled\` e riavvia il gateway`,
              );
            } else if (riga.connessa) {
              vive.push(id);
            } else if (riga.inAvvio === true) {
              // Sta aspettando il primo battito. Non e' un guasto e non e' una
              // conferma: finche' dura poco, l'unica risposta onesta e'
              // silenzio. Ma «in avvio da tre ore» non e' un «non lo so»
              // onesto — e' un guasto che ha trovato il modo di non dirsi.
              if (Date.now() - new Date(riga.da).getTime() >= AVVIO_TROPPO_LUNGO_MS) {
                warn(
                  `superficie ${id}`,
                  `in avvio da ${quantoDura(riga.da, new Date())}: non ha ancora ne risposto ne fallito, ` +
                    `quindi non riceve niente e non lo dichiara nessuno`,
                  '`muffin gateway run` in primo piano mostra a che punto si e fermata la stretta di mano — riavviare la rifa partire da capo',
                );
              }
            } else if (
              Date.now() - new Date(riga.da).getTime() >=
              guastoDopoMsDaEnv(process.env['MUFFIN_GUASTO_DOPO_MS'])
            ) {
              warn(
                `superficie ${id}`,
                `non risponde da ${quantoDura(riga.da, new Date())} (${String(riga.fallimentiDiFila)} tentativi di fila): ${riga.causa ?? 'causa non registrata'} — ` +
                  `finche dura, quello che ti scrivono di li non arriva, e ne le consegne ne i turni lo dicono: restano verdi perche non arriva niente`,
                riga.rimedio ??
                  'riavvia il gateway; se non basta, `muffin gateway run` in primo piano mostra ogni tentativo',
              );
            }
          }
          // «Connesse», non «in ascolto», perche' le due superfici invecchiano
          // in modo diverso e la parola deve reggere per la piu' debole. Per
          // Telegram `connessa` vuol dire un `getUpdates` riuscito da poco: il
          // battito successivo la conferma o la ritira. Per Discord vuol dire
          // l'ultimo READY/RESUMED senza chiusure da allora, che il rilevamento
          // zombie di `startHeartbeat` limita a circa due `heartbeat_interval`
          // — chiude il socket, e la chiusura passa da `stato(false)`. Nessuno
          // dei due ✓ puo' invecchiare senza limite, ma «in ascolto» direbbe
          // «adesso», e per Discord «adesso» ha una tolleranza di un minuto e
          // mezzo.
          if (vive.length > 0) ok('superfici', `${vive.join(', ')} — connesse`);
        }
      }
    } else if (existsSync(paths(home).gatewayStopped)) {
      // Fermo **di proposito** non è un guasto, ed è la distinzione che decide
      // se questa riga vale la pena di essere letta. Un `!` giallo su uno stato
      // che l'owner ha voluto è il modo più rapido per insegnargli a scorrere
      // oltre `doctor` — la stessa ragione per cui `stopCaveat` non allarma
      // quando nessun LaunchAgent è installato.
      //
      // `ok` e non `warn`, ma la conseguenza si dice lo stesso: chi ha fermato
      // il gateway tre settimane fa non ricorda di averlo fatto.
      ok(
        'gateway',
        'fermo di proposito (`muffin gateway stop`) — resta giù anche dopo un riavvio, ' +
          'e i job schedulati girano solo mentre una sessione `muffin` è aperta. `muffin gateway start` lo riaccende' +
          uscita,
      );
    } else {
      warn(
        'gateway',
        'nessun processo attivo' +
          uscita +
          ': i job schedulati girano solo mentre una sessione `muffin` è aperta',
        'run `muffin gateway install` (o `muffin init`, che te lo propone)',
      );
    }

    // A5's own question asked of the *supervisor* rather than the process:
    // `readGateway` above is true for a `muffin gateway run` typed by hand,
    // which is exactly the state ADR-0035 (A1, owner's words) says continuity
    // must not depend on. Never `fail` (see supervisor.ts) — a missing unit is
    // a gap to close before trusting a reboot, not a broken install today.
    const supervisor = checkSupervisor(process.platform, home, gateway !== null, {
      ...realSupervisorProbes(),
      systemdHome: readSystemdHome,
      ...options.supervisorProbes,
    });
    if (supervisor.engaged) {
      ok('supervisore', supervisor.detail);
    } else {
      warn('supervisore', supervisor.detail, supervisor.remedy);
    }

    // A future `taken_at` never crosses `heldBy`'s horizon while the holder
    // still reads as alive. Reported, not tolerated: the comparison in
    // `heldBy` stays as it is. `futureLockClaims` creates nothing.
    for (const claim of futureLockClaims(db)) {
      warn(futureLockCheckName(claim), futureLockDetail(claim), futureLockRemedy(claim));
    }
    db.close();
  } catch (error) {
    fail('database', String(error), 'run `muffin init` to create it');
  }

  // `verify()`, not `probeSandbox()` directly: the probe alone proves bwrap/
  // sandbox-exec exist and hold on ITS OWN narrow invocation, which is not the
  // same claim as "the runtime's own execution path (SandboxManager) actually
  // contains a command" — a container was found (26/08/2026) where the two
  // disagreed, with the probe green and every real job script dying on a raw
  // `bwrap: Can't mount proc` inside its own exit. `verify()` pays for a real
  // init + one contained round trip so doctor tells the truth before a session
  // starts, not after a job's output turns out to carry an unsandboxed error.
  //
  // The shared shell boundary (#642) then grades what verify() cannot: on
  // bubblewrap the deny/allow split can hold while the setup-time patch
  // posture (CVE-2026-87766, upstream 0.12.0) is unverified — same verdict
  // `agent/runtime.ts` uses to decide whether the shell tools exist, so this
  // file can never print "shell attivo" on a host where the tools are absent.
  const sandboxExecutor = new SandboxExecutor({ denyWrite: [], denyRead: [] });
  const sandbox = await sandboxExecutor.verify();
  await sandboxExecutor.close();
  const readVersion =
    options.bubblewrapVersion === undefined
      ? readBubblewrapVersion
      : () => options.bubblewrapVersion ?? null;
  const boundary = assessShellBoundary(sandbox, readVersion);
  if (sandbox.available) {
    if (boundary.usable) {
      ok('sandbox', sandboxOkDetail(sandbox));
    } else {
      // Fail closed on what containment alone cannot prove (#642): the
      // deny/allow split held, but the September 2026 symlink setup class
      // happens before anything runs, so no runtime probe observes it — and
      // Ubuntu reverted its backport (USN-8779-2), so no Ubuntu revision
      // below upstream 0.12.0 counts as patched. A green line here would
      // claim a boundary this check cannot see, and the runtime refuses the
      // shell tools on this same verdict: warn, with the patch level named.
      warn('sandbox', `${sandboxOkDetail(sandbox)} — ${boundary.reason}`, boundary.remedy);
    }
  } else {
    // Not a hard failure: the runtime still starts, execution capabilities
    // just degrade — shell tools and the job executor are absent, declared
    // here. Silently unsandboxed is the one outcome we refuse.
    warn(
      'sandbox',
      `${boundary.reason} — shell and job execution stay DISABLED until containment can be proven`,
      boundary.remedy,
    );
  }

  // `web_search`: stesso produttore di `agent/runtime.ts`, non una seconda
  // lettura. Prima di questa riga il motivo per cui il tool mancava viveva
  // solo in una riga di `gateway.err` scritta all'avvio — misurato il
  // 03/09/2026: l'owner ha riprovato tre turni contro «api.tavily.com non è
  // in rot/egress.json», ragione già presente nel log dal boot precedente, e
  // ha finito per grepparselo a mano. `diagnoseSearch` (agent/tools/
  // search.ts) è la funzione che decide anche in `buildRuntime`: un motore
  // qui e uno là sarebbero due modi di saperlo.
  let egressPerRicerca: EgressPolicy;
  try {
    egressPerRicerca = loadEgress(home);
  } catch {
    egressPerRicerca = { allow: [] };
  }
  const ricerca = diagnoseConfiguredSearch(config, egressPerRicerca, home, (ref) =>
    readSecret(ref, home),
  );
  if (config.search !== undefined) {
    if (ricerca.pause) {
      warn('capacità: web_search', ricerca.pause.reason, ricerca.pause.remedy);
    } else if (ricerca.on) {
      ok(
        'capacità: web_search',
        ricerca.backend.id === 'chatgpt'
          ? 'chatgpt — configurato localmente, raggiungibilità non verificata'
          : `${ricerca.backend.id} — attivo`,
      );
    } else if (ricerca.gap) {
      warn(
        'capacità: web_search',
        ricerca.gap.reason,
        ricerca.gap.remedy ?? 'correggi search.provider/apiKeyRef in config.json e riavvia',
      );
    }
  }

  // `shell_run`/`sys.shell`: the same boundary as the check `sandbox` above,
  // read again here only to give it a capability name — never a second choice
  // of how containment is proved. `usable` is the gate the runtime used to
  // register (or refuse) the lanes, so "attivo" and a registered tool cannot
  // disagree; an unverified patch posture reads as spent, with the CVE named.
  if (!boundary.usable) {
    warn('capacità: shell_run', boundary.reason, boundary.remedy);
  } else {
    // `attivo` è il fatto, non il confine: la corsia legge l'intero
    // filesystem dell'host tranne la deny-list (#645) — presentarla come
    // lettura di progetto a basso rischio sarebbe il silenzio che chiudeva
    // l'issue. Il confine vero sta in SECURITY.md, «Filesystem, process and
    // worker containment».
    ok(
      'capacità: shell_run',
      'attivo — legge l\u2019intero host tranne la deny-list, non solo il progetto (confine: SECURITY.md, «Filesystem, process and worker containment»)',
    );
  }

  // baseToolOrder is the native catalogue doctor counts. Each turn projects
  // that catalogue according to its authority and access to discovery.
  const ordineBase = baseToolOrder({
    sandboxAvailable: boundary.usable,
    searchOn: ricerca.on,
    sendFileAvailable: true,
  }).filter((name) => name !== 'capability_search');
  ok(
    'capacità: tool',
    `${ordineBase.length} capability native nel profilo "${resolvedProfile.name}". Quando il turno può usare capability_search, il nucleo resta visibile e le altre si caricano su richiesta. Senza la ricerca, il modello vede l'intero catalogo consentito.`,
  );

  // #213 upstream (cited in ADR-0026): on Linux the sandbox bridges its
  // egress proxy through a Unix-domain socket inside TMPDIR, and a TMPDIR
  // over ~108 characters makes that socket's path too long to bind. The
  // failure that reaches the owner is `SandboxManager.initialize` throwing a
  // generic "Sandbox failed to initialize" — nothing in it says TMPDIR, so
  // without this check the only way to learn the cause is to already know
  // it. `tmpdir()` is the exact resolution `core/sandbox/executor.ts`'s
  // `scratch()` relies on (`TMPDIR` if set, else the platform default), so
  // this checks the value that will actually reach a sandboxed command, not
  // a guess at it.
  const tmpdirValue = tmpdir();
  const effectivePlatform = options.platform ?? process.platform;
  if (tmpdirBreaksSandboxSockets(effectivePlatform, tmpdirValue)) {
    // Il conto è sul path INTERO del socket, non su TMPDIR nudo: il runtime
    // aggiunge sotto questa directory lo scratch dell'executor più il socket
    // del bridge (SANDBOX_TMPDIR_OVERHEAD, misurato componente per componente
    // in probe.ts) — è la fascia in cui la prima versione diceva `ok` su una
    // macchina che a runtime sarebbe esplosa.
    warn(
      'tmpdir',
      `${tmpdirValue} è lungo ${tmpdirValue.length} caratteri: col percorso che il sandbox costruisce ` +
        `sotto (${SANDBOX_TMPDIR_OVERHEAD} caratteri misurati) supera il limite di ${TMPDIR_SUN_PATH_LIMIT} ` +
        `dei socket Unix su Linux (#213) — il sandbox può fallire a runtime con "Sandbox failed to ` +
        `initialize", un errore che non nomina TMPDIR`,
      `esporta un TMPDIR più corto (es. /tmp) prima di avviare muffin, o rimuovilo dall'ambiente per usare il default`,
    );
  } else if (effectivePlatform === 'linux') {
    ok(
      'tmpdir',
      `${tmpdirValue} (${tmpdirValue.length} caratteri: ${tmpdirValue.length}+${SANDBOX_TMPDIR_OVERHEAD} sotto il limite di ${TMPDIR_SUN_PATH_LIMIT})`,
    );
  }

  // Report the same route and local prerequisites as the voice reader, only
  // when a surface that can carry voice notes is enabled.
  // Only Telegram ingest is wired to the voice reader; Discord attachments
  // never reach it, so a Discord-only home has no voice route to check.
  const superficiVocali = config.surfaces.enabled.filter((id) => id === 'telegram');
  // Multi-link construction is lazy. A diagnostic can read pauses without opening an account.
  const chained = (config.fallbacks?.main?.length ?? 0) > 0;
  const target = voiceTarget(
    config,
    chained && superficiVocali.length > 0
      ? configuredProvider(config, home, undefined, 'main', { persistChainState: true })
      : undefined,
  );
  const modello = target?.model ?? config.models.main;
  const ascolta =
    superficiVocali.length === 0 || config.audio?.mode === 'local'
      ? false
      : await probeAudio(options.voce?.accettaAudio, target, home);
  if (superficiVocali.length === 0) {
    ok('note vocali', 'nessuna superficie vocale abilitata (telegram): niente da preparare');
  } else if (ascolta && (config.audio?.mode === 'direct' || chained)) {
    ok('note vocali', `${modello} accetta audio: le note vocali vanno al modello`);
  } else if (ascolta === undefined) {
    warn(
      'note vocali',
      `${modello}: capacità audio non verificata. Il vocale resta senza invio né trascrizione.`,
      'Verifica la destinazione e le modalità di ingresso dichiarate dal modello, oppure dichiara audio.mode: "local" in config.json per trascrivere sempre in casa.',
    );
  } else if (config.audio?.mode === 'direct') {
    warn(
      'note vocali',
      `${modello} non accetta audio e audio.mode è "direct": il vocale resta senza invio né trascrizione.`,
      'Dichiara audio.mode: "auto" o "local" in config.json per la trascrizione in casa.',
    );
  } else if (chained) {
    warn(
      'note vocali',
      config.audio?.mode === 'local'
        ? 'audio.mode è "local" ma con più destinazioni la trascrizione in casa è sospesa: il vocale resta senza invio né trascrizione.'
        : `${modello} non accetta audio. Con più destinazioni la trascrizione automatica è sospesa.`,
      'Usa un modello che accetta audio o una sola destinazione per la trascrizione locale.',
    );
  } else {
    const capability =
      config.audio?.mode === 'local'
        ? 'audio.mode è "local"'
        : ascolta
          ? `${modello} accetta audio; un file non inviabile ricade sulla trascrizione in casa`
          : `${modello} non accetta audio`;
    const audio = config.audio;
    const prerequisiti = prerequisitiTrascrizione(
      {
        whisperModel: audio?.whisperModel ?? p.whisperModel,
        ...(audio?.whisperBin === undefined ? {} : { whisperBin: audio.whisperBin }),
        ...(audio?.ffmpegBin === undefined ? {} : { ffmpegBin: audio.ffmpegBin }),
      },
      options.voce?.path,
    );
    const mancanti = prerequisiti.filter((x): x is Extract<Prerequisito, { ok: false }> => !x.ok);
    if (mancanti.length === 0) {
      // Green means it transcribed, not that files exist: run the real chain
      // on a generated silent WAV (no owner audio involved).
      const smoke = await (
        options.voce?.smoke ??
        (() =>
          smokeTrascrizione({
            whisperModel: audio?.whisperModel ?? p.whisperModel,
            ...(audio?.whisperBin === undefined ? {} : { whisperBin: audio.whisperBin }),
            ...(audio?.ffmpegBin === undefined ? {} : { ffmpegBin: audio.ffmpegBin }),
          }))
      )();
      if (smoke.ok) {
        ok(
          'note vocali',
          `${capability}. Si trascrive in casa (prova di trascrizione riuscita: ` +
            `ffmpeg ${Math.round(smoke.timings.ffmpegMs ?? 0)}ms · whisper ${Math.round(smoke.timings.whisperMs ?? 0)}ms) — ` +
            prerequisiti.map((x) => (x.ok ? `${x.cosa} ${x.dove}` : x.cosa)).join(' · '),
        );
      } else {
        warn(
          'note vocali',
          `${capability}. I pezzi ci sono ma la prova di trascrizione fallisce: ${smoke.why} — la prima nota vocale fallirebbe`,
          smoke.rimedio,
        );
      }
    } else {
      const consenso =
        audio?.provisionModel === true
          ? ' Il consenso al download del modello è registrato: verrà scaricato al primo vocale che ne ha bisogno.'
          : '';
      warn(
        'note vocali',
        `${capability}. La trascrizione in casa non è pronta: ` +
          `${mancanti.map((x) => x.why).join(' · ')} — la prima nota vocale fallirebbe.${consenso}`,
        [
          ...mancanti.map((x) => x.rimedio),
          ...(audio?.provisionModel === true
            ? []
            : [
                'oppure: muffin surface enable telegram --download-voice-model (consenso registrato, scarica il modello ~142 MiB)',
              ]),
        ].join('\n  → '),
      );
    }
  }

  const ultimoVocale = superficiVocali.length === 0 ? null : readVoiceOutcome(home);
  if (ultimoVocale !== null) {
    if (ultimoVocale.outcome === 'failed')
      warn('ultimo vocale', describeVoiceOutcome(ultimoVocale));
    else ok('ultimo vocale', describeVoiceOutcome(ultimoVocale));
  }

  // Voice out (#1319): local Piper, owner-private only, text always beside
  // the bubble. Absent `audio.tts` is off and said here, not discovered
  // from a silent reply; present-but-incomplete names the missing piece
  // with the same remedies synthesis itself would print.
  if (superficiVocali.length > 0) {
    const tts = config.audio?.tts;
    if (tts === undefined) {
      ok(
        'voce in uscita',
        'spenta: nessun audio.tts in config.json, le risposte restano testo. ' +
          'Per accenderla dichiara audio.tts.piperModel (voce Piper locale, solo DM owner, specchio vocale o richiesta esplicita)',
      );
    } else {
      const depsSintesi = {
        ...(tts.piperModel === undefined ? {} : { piperModel: tts.piperModel }),
        ...(tts.piperBin === undefined ? {} : { piperBin: tts.piperBin }),
        ...(tts.speaker === undefined ? {} : { speaker: tts.speaker }),
        ...(config.audio?.ffmpegBin === undefined ? {} : { ffmpegBin: config.audio.ffmpegBin }),
      };
      const prerequisiti = prerequisitiSintesi(depsSintesi, options.voce?.path);
      const mancanti = prerequisiti.filter(
        (x): x is Extract<PrerequisitoSintesi, { ok: false }> => !x.ok,
      );
      if (mancanti.length > 0) {
        warn(
          'voce in uscita',
          'audio.tts è dichiarato ma la sintesi locale non è pronta: ' +
            `${mancanti.map((x) => x.why).join(' · ')} — le risposte restano testo, con la riga che lo dice`,
          mancanti.map((x) => x.rimedio).join('\n  → '),
        );
      } else {
        // Green means it spoke, not that files exist.
        const smoke = await (options.voce?.smokeOut ?? (() => smokeSintesi(depsSintesi)))();
        if (smoke.ok) {
          ok(
            'voce in uscita',
            'Piper locale pronto (prova di sintesi riuscita: ' +
              `piper ${Math.round(smoke.timings.piperMs ?? 0)}ms · ffmpeg ${Math.round(smoke.timings.ffmpegMs ?? 0)}ms) — ` +
              'solo DM owner, specchio vocale o richiesta esplicita, testo sempre accanto · ' +
              prerequisiti.map((x) => (x.ok ? `${x.cosa} ${x.dove}` : x.cosa)).join(' · '),
          );
        } else {
          warn(
            'voce in uscita',
            `i pezzi ci sono ma la prova di sintesi fallisce: ${smoke.why} — le risposte restano testo`,
            smoke.rimedio,
          );
        }
      }
    }
    const ultimaUscita = readVoiceOutOutcome(home);
    if (ultimaUscita !== null) {
      if (ultimaUscita.outcome === 'failed')
        warn('ultima voce in uscita', describeVoiceOutOutcome(ultimaUscita));
      else ok('ultima voce in uscita', describeVoiceOutOutcome(ultimaUscita));
    }
  }

  // Le foto arrivano solo da Telegram: è l'unica superficie che collega
  // `vista` (Discord non chiama mai `ingestAttachment`, quindi non descrive
  // né mostra — il suo allegato resta una riga "non indicizzato"). Stesse
  // fonti del runtime, non una copia: `immagineAccettata` è la funzione che
  // `decidiVista` chiama.
  const superficiFoto = config.surfaces.enabled.filter((id) => id === 'telegram');
  if (superficiFoto.length > 0) {
    const vede = await probeVista(options.vista?.vedeImmagini, config.provider.baseUrl, modello);
    if (vede === true) {
      ok('vista', `${modello} vede le immagini: arrivano al modello`);
    } else if (vede === false) {
      const leggera = config.models.light;
      const descrive =
        leggera === modello &&
        JSON.stringify(inferenceProvider(config, 'light')) === JSON.stringify(config.provider)
          ? false
          : await probeVista(
              options.vista?.vedeImmagini,
              inferenceProvider(config, 'light').baseUrl,
              leggera,
            );
      if (descrive === true) {
        ok(
          'vista',
          `${modello} non vede le immagini: le descrive ${leggera}, su ${inferenceProvider(config, 'light').baseUrl ?? 'endpoint light'}`,
        );
      } else {
        warn(
          'vista',
          `${modello} non vede le immagini${descrive === false ? ` e neanche ${leggera}` : ''}: le foto restano fuori dal turno`,
          'passa con /model a un modello che vede le immagini',
        );
      }
    } else {
      ok(
        'vista',
        `non so se ${modello} vede le immagini (endpoint non misurabile): vanno al modello come sempre`,
      );
    }
  }

  // Was `statSync(p.home)` with the result assigned and voided — the remains of
  // a disk-space check that was never written, which made the failure branch
  // unreachable and the check a decoration.
  if (existsSync(p.traces)) {
    ok('traces', `${p.traces}, retention ${config.traces.retentionDays} days`);
  } else {
    warn('traces', `${p.traces} does not exist yet`, 'it is created on the first turn');
  }

  // Capability plugins (#1323): the plain-words layer. Wanted = what the
  // owner declared (voice out in config); installed plugins always report.
  // The finding says who can fix it — Muffin after one yes, or the owner
  // for a real decision — instead of handing the owner a technical remedy.
  const findings = capabilityFindings(home, config, options.capabilityCatalog);
  if (findings.length === 0) {
    ok('capacità', 'nessuna capacità aggiuntiva installata o richiesta');
  } else {
    for (const finding of findings) {
      if (finding.state === 'ready') ok('capacità', finding.plain);
      else
        warn(
          'capacità',
          finding.plain,
          finding.action === undefined
            ? 'muffin capability status'
            : `${finding.action.label}: muffin capability status`,
        );
    }
  }

  return report(checks, findings);
}

function capabilityFindings(
  home: string,
  config: Config,
  catalog: readonly Manifest[] = SHIPPED_CATALOG,
): DoctorFinding[] {
  const read = readState(home);
  if (!read.ok) {
    return [
      {
        id: 'capability:state',
        title: 'Capacità',
        state: 'needs-owner',
        plain:
          'Il registro delle capacità è illeggibile: non tocco niente finché non lo guardiamo insieme.',
        technical: read.detail,
      },
    ];
  }
  const brokenIds = Object.entries(read.state.plugins)
    .filter(([id, installed]) => !verifyInstalledFiles(home, id, installed).ok)
    .map(([id]) => id);
  return [
    ...assessCapabilities({
      catalog,
      state: read.state,
      wantedIds: config.audio?.tts !== undefined ? ['piper-voice'] : [],
      brokenIds,
    }),
    assessBrowser(),
  ];
}

function report(checks: Check[], findings?: DoctorFinding[]): DoctorReport {
  const worst: CheckLevel = checks.some((c) => c.level === 'fail')
    ? 'fail'
    : checks.some((c) => c.level === 'warn')
      ? 'warn'
      : 'ok';
  return {
    checks,
    exitCode: worst === 'fail' ? 2 : worst === 'warn' ? 1 : 0,
    ...(findings === undefined ? {} : { findings }),
  };
}

export function formatReport(report: DoctorReport, style: Style = PLAIN): string {
  const glyph: Record<CheckLevel, string> = { ok: '✓', warn: '!', fail: '✗' };
  const vesti: Record<CheckLevel, (s: string) => string> = {
    ok: style.ok,
    warn: style.warn,
    fail: style.fail,
  };
  const lines = report.checks.map((c) => {
    // Il segno prende il colore, **il nome prende il grassetto, il dettaglio
    // resta nudo**: colorare anche il dettaglio farebbe venti righe verdi in cui
    // trovare l'unica gialla e' di nuovo un lavoro dell'occhio. Quello che deve
    // saltare fuori e' la colonna dei segni.
    const head = `${vesti[c.level](glyph[c.level])} ${style.bold(c.name.padEnd(18))} ${c.detail}`;
    // Il rimedio e' smorzato di proposito: e' la riga che leggi **dopo** aver
    // deciso che quella sopra ti riguarda, e a piena intensita' raddoppia il
    // rumore in un report dove la maggioranza dei check e' verde.
    return c.remedy ? `${head}\n${style.dim(`  → ${c.remedy}`)}` : head;
  });
  // The plain summary closes the report: after the evidence, what it means
  // and who acts. Only when there is a finding — an all-quiet home does not
  // need a section telling it so.
  if (report.findings !== undefined && report.findings.length > 0) {
    lines.push('', style.bold('In parole semplici'), renderFindingsPlain(report.findings));
  }
  return lines.join('\n');
}

/**
 * Say which owner files have drifted from their shipped versions and link
 * to the additive migration plan (ADR-0108).
 */
function rotDriftRemedy(paths: string[]): string {
  const names = paths.join(', ');
  return (
    `I default spediti per ${names} sono cambiati (ADR-0108). ` +
    '`muffin migrate` mostra i campi aggiungibili. `muffin rot migrate` limita il piano a rot/ e conserva il fuso e il patto esistente.'
  );
}

/**
 * Report several changed defaults under `rot/` together.
 */
function sealedDriftGroupCheck(
  warn: (name: string, detail: string, remedy: string) => void,
  group: DefaultDrift[],
): void {
  const files = group.map((d) => d.path);
  warn(
    'default rot/*',
    `${String(group.length)} file di configurazione in rot/ differiscono dai default spediti (${files.join(', ')})`,
    rotDriftRemedy(files),
  );
}

/**
 * Which layers make up the owner's identity on this home (ADR-0112), read
 * from the same resolver the prompt is built from. Informational, like every
 * identity line since ADR-0108: no safe mode, no reseal, no `cp`.
 *
 * The one ordinary warn is the legacy home copy: a hand-edited
 * `rot/identity.md` that still *replaces* the shipped foundation, so character
 * updates never reach this install. The remedy is a cut-over the owner
 * chooses (creating `user.md`), never a copy over their text.
 */
export function identityCheck(
  ok: (name: string, detail: string) => void,
  warn: (name: string, detail: string, remedy?: string) => void,
  layers: IdentityLayers,
  home: string,
): void {
  const userFile = displayInHome(home, 'user.md');
  const homeIdentity = displayInHome(home, 'rot/identity.md');
  switch (layers.mode) {
    case 'foundation':
      ok(
        'identità',
        `fondazione letta dal prodotto (defaults/rot/identity.md): gli aggiornamenti arrivano con \`muffin update\`. Nessun ${userFile}.`,
      );
      return;
    case 'foundation+user': {
      const user = layers.user;
      if (user?.overBudget) {
        warn(
          'identità',
          `${userFile} supera il tetto (${String(user.tokens)} token stimati su ${String(USER_OVERLAY_TOKEN_BUDGET)}) e non viene caricato`,
          'accorcialo: tieni solo direttive stabili su come vuoi essere aiutato; i fatti vanno in memoria',
        );
        return;
      }
      const ignored =
        layers.ignoredHomeCopy === null
          ? ''
          : ` ${homeIdentity} resta su disco ma non è più letto.`;
      ok(
        'identità',
        `fondazione dal prodotto + ${userFile} (${String(user?.tokens ?? 0)} token stimati).${ignored}`,
      );
      return;
    }
    case 'foundation+legacy-preferences':
      ok(
        'identità',
        'fondazione dal prodotto + preferenze personali dalla configurazione precedente. `muffin migrate` mostra come salvarle in user.md.',
      );
      return;
    case 'legacy-home':
      if (layers.foundationMissing) {
        warn(
          'identità',
          `questa build non contiene defaults/rot/identity.md: il patto viene solo da ${homeIdentity} e user.md non è caricato`,
          'reinstalla o aggiorna Muffin (`muffin update`): il pacchetto è incompleto',
        );
        return;
      }
      warn(
        'identità',
        `${homeIdentity} è stato modificato a mano e sostituisce la fondazione spedita: gli aggiornamenti del carattere non arrivano a questa installazione`,
        `Puoi mantenere il patto attivo oppure adottare la fondazione aggiornata scegliendo quali preferenze riportare in ${userFile} (al massimo ~4000 caratteri). ` +
          '`muffin migrate` mostra lo stato. Muffin conserva il patto finché non fai questa scelta.',
      );
      return;
    default: {
      const _exhaustive: never = layers.mode;
      throw new Error(`identità: modo non gestito (${String(_exhaustive)})`);
    }
  }
}

/**
 * One `DefaultDrift` (core/config/defaults-drift.ts) turned into one line.
 *
 * `'up-to-date'` and `'owner-modified'` are both `ok`: there is nothing to
 * do, in the second case *because* it is the owner's and must not be
 * touched — "dillo e basta", the research doc's own words. Only
 * `'adoptable'` and `'unknown'` carry a remedy — the first a real command,
 * the second an honest "I cannot tell" (ADR-0008: declared, never guessed).
 *
 * `rot/` is reported separately from ordinary defaults (ADR-0108).
 */
function defaultsDriftCheck(
  ok: (name: string, detail: string) => void,
  warn: (name: string, detail: string, remedy: string) => void,
  d: DefaultDrift,
): void {
  const name = `default ${d.path}`;
  if (d.pendingCopy !== undefined) {
    warn(
      name,
      d.detail,
      'La copia è già presente. Rivedi il piano con `muffin migrate` e completa la registrazione con `muffin migrate --apply`.',
    );
    return;
  }
  switch (d.status) {
    case 'up-to-date':
    case 'owner-modified':
      ok(name, d.detail);
      return;
    case 'missing':
      warn(
        name,
        d.detail,
        d.sealed
          ? 'Se ti serve, ripristinalo da un backup o con `muffin init` (ADR-0108).'
          : ordinaryDefaultRemedy(d),
      );
      return;
    case 'unknown':
      warn(
        name,
        d.detail,
        `confronta a mano con defaults/${d.path} nel repository, oppure ignora se preferisci gestirlo tu`,
      );
      return;
    case 'adoptable':
      warn(name, d.detail, d.sealed ? rotDriftRemedy([d.path]) : ordinaryDefaultRemedy(d));
      return;
    default: {
      const _exhaustive: never = d.status;
      throw new Error(`defaults drift: stato non gestito (${String(_exhaustive)})`);
    }
  }
}

function ordinaryDefaultRemedy(d: DefaultDrift): string {
  if (d.copyFingerprint?.shipped == null) {
    return 'Il file spedito non è disponibile. `muffin migrate` mostra il piano che si può verificare.';
  }
  return (
    'Rivedi il piano con `muffin migrate` e applicalo con `muffin migrate --apply`. ' +
    `Per questo solo file usa \`muffin adopt ${d.path}\`.`
  );
}

/**
 * The `ok('sandbox', …)` line, honest about which mechanism actually held.
 *
 * It used to append a Linux caveat — "weaker than macOS: Unix-socket hardening
 * is off" — because `networkOff()` set `allowAllUnixSockets: true` there
 * (upstream #428/#429). Since the filter is requested and behaviorally verified
 * before `verify()` reports `available` (core/sandbox/executor.ts; an
 * unfiltered or unprovable host reads as unavailable), that caveat would now
 * be the false half: both mechanisms deny `socket(AF_UNIX, …)` by default.
 * One line, not the essay this comment is: doctor.ts owns being read at a
 * glance.
 */
export function sandboxOkDetail(sandbox: Extract<SandboxProbe, { available: true }>): string {
  return `${sandbox.mechanism}: a real containment ran and held`;
}

/**
 * `audit()` sopra un handle di sola lettura.
 *
 * `new MemoryStore(db)` esegue DDL nel costruttore, quindi non si può
 * costruire su questo handle — e una diagnosi non deve poter scrivere
 * comunque. L'adattatore risponde alle due letture che `audit()` fa
 * (`episodesForVaultPath`, `vaultPaths`, più `maxTierForContent` che il tipo
 * chiede) con le stesse SELECT di `core/memory/store.ts`: se quelle cambiano,
 * queste le devono seguire. Le scritture lanciano: `audit()` non le chiama
 * mai, e se un giorno lo facesse, `doctor` deve cadere in modo visibile, non
 * scrivere in silenzio.
 */
function readOnlyVaultStore(db: DatabaseCtor.Database): VaultStore {
  const solaLettura = (cosa: string): never => {
    throw new Error(`doctor legge il vault, non lo scrive (${cosa})`);
  };
  return {
    episodesForVaultPath: (tenantId, vaultPath) =>
      db
        .prepare(
          `SELECT id, media_meta AS mediaMeta FROM episodes
           WHERE tenant_id = ? AND vault_path = ? AND superseded_at IS NULL ORDER BY id`,
        )
        .all(tenantId, vaultPath) as { id: number; mediaMeta: string | null }[],
    vaultPaths: (tenantId) =>
      db
        .prepare(
          `SELECT vault_path AS vaultPath, count(*) AS chunks, max(trust_tier) AS trustTier
           FROM episodes
           WHERE tenant_id = ? AND vault_path IS NOT NULL AND superseded_at IS NULL
           GROUP BY vault_path ORDER BY vault_path`,
        )
        .all(tenantId) as { vaultPath: string; chunks: number; trustTier: TrustTier }[],
    maxTierForContent: (tenantId, hash) =>
      (
        db
          .prepare(
            `SELECT max(trust_tier) AS tier FROM episodes
             WHERE tenant_id = ? AND json_extract(media_meta, '$.hash') = ?`,
          )
          .get(tenantId, hash) as { tier: TrustTier | null }
      ).tier,
    tenantsForVaultPath: (vaultPath) =>
      (
        db
          .prepare(
            `SELECT DISTINCT tenant_id AS tenantId FROM episodes
             WHERE vault_path = ? AND superseded_at IS NULL ORDER BY tenant_id`,
          )
          .all(vaultPath) as { tenantId: string }[]
      ).map((r) => r.tenantId),
    addEpisode: () => solaLettura('addEpisode'),
    supersedeEpisodes: () => solaLettura('supersedeEpisodes'),
  };
}

/**
 * Il drift del vault, in una riga: file cambiati a mano e non reindicizzati.
 *
 * `warn` e mai `fail` di proposito: finché il watcher non è cablato nel
 * gateway, *ogni* modifica a mano fa drift fino al prossimo reindex esplicito
 * — un `fail` sarebbe rosso di default, e un rosso di default insegna a
 * scorrere oltre `doctor`. Il rimedio nomina il verbo, non la spiegazione:
 * `muffin vault check` elenca, `muffin vault reindex` riallinea.
 */
async function vaultDriftCheck(
  ok: (name: string, detail: string) => void,
  warn: (name: string, detail: string, remedy: string) => void,
  db: DatabaseCtor.Database,
  root: string,
): Promise<void> {
  if (!existsSync(root)) {
    ok('vault', 'nessuna cartella vault — niente da indicizzare');
    return;
  }
  const vault = new Vault(readOnlyVaultStore(db), root);
  // Senza la tabella `episodes` nessun runtime ha mai costruito un indice qui:
  // `audit()` lancerebbe sulla tabella che manca, e "mai indicizzato" non è
  // drift — è uno stato che ha il suo rimedio.
  if (countOrNull(db, 'episodes') === null) {
    const files = vault.list().files.length;
    if (files === 0) {
      ok('vault', 'vuoto — niente da indicizzare');
    } else {
      warn(
        'vault',
        `${files} file sul disco, mai indicizzati (tenant host) — il recall non li vede`,
        'run `muffin vault reindex`',
      );
    }
    return;
  }
  let audit: VaultAudit;
  try {
    audit = await vault.audit('host');
  } catch (error) {
    warn(
      'vault',
      `non verificabile: ${error instanceof Error ? error.message : String(error)}`,
      'run `muffin vault check` per il dettaglio',
    );
    return;
  }
  const drift =
    audit.missing.length + audit.stale.length + audit.orphaned.length + audit.unreadable.length;
  if (drift === 0) {
    ok('vault', `${audit.files} file · indice allineato (tenant host)`);
    return;
  }
  const parts: string[] = [];
  if (audit.missing.length > 0) parts.push(`${audit.missing.length} sul disco, non indicizzati`);
  if (audit.stale.length > 0) parts.push(`${audit.stale.length} cambiati dopo l'indice`);
  if (audit.orphaned.length > 0) parts.push(`${audit.orphaned.length} indicizzati, file spariti`);
  if (audit.unreadable.length > 0) parts.push(`${audit.unreadable.length} illeggibili ora`);
  warn(
    'vault',
    `${drift} disallineamenti (tenant host): ${parts.join(' · ')} — il recall risponde da un indice vecchio`,
    '`muffin vault reindex` li risolve (`muffin vault check` li elenca)',
  );
}

/** `null` means the table is not there, which is a different fact from "zero rows". */
function countOrNull(db: DatabaseCtor.Database, table: string): number | null {
  try {
    return (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  } catch {
    return null;
  }
}

/**
 * Turns whose job fire settled with the S4 silent receipt (#844, #598 S4).
 *
 * A `silent`-policy routine success settles the fire with `silent = 1` and no
 * conversational message, while the turn row keeps `delivery = pending` by
 * design (`core/turns/*` untouched in S4). Without this read the `consegne`
 * check warns about an intentional silence as if it were an unconfirmed
 * delivery. Read-only and fail-open: a missing `job_fires` table or a pre-S4
 * database without the `silent` column reads as "no silent turn" — today's
 * behavior — never a crash inside `doctor`.
 */
function silentSettledTurnIds(db: DatabaseCtor.Database): Set<string> {
  try {
    const rows = db
      .prepare(
        `SELECT turn_id AS turnId FROM job_fires
         WHERE silent = 1 AND settled_at IS NOT NULL AND turn_id IS NOT NULL`,
      )
      .all() as { turnId: string }[];
    return new Set(rows.map((r) => r.turnId));
  } catch {
    return new Set();
  }
}

/**
 * Il rimedio giusto per l'embedder che questa installazione ha scelto.
 *
 * «avvia ollama … oppure `OLLAMA_URL`» a chi ha configurato `openai-compat`
 * manda a riparare la cosa sbagliata, e la seconda metà è pure inerte:
 * `makeEmbedder` lascia vincere `config.embedder.baseUrl` su `OLLAMA_URL`.
 */
function rimedioEmbedder(config: { embedder?: { kind?: string } | undefined } | null): string {
  return config?.embedder?.kind === 'openai-compat'
    ? "controlla l'endpoint e la chiave in config.embedder (baseUrl, apiKeyRef)"
    : 'avvia ollama (`ollama serve`) oppure indica un embedder raggiungibile con OLLAMA_URL';
}

/**
 * Il backlog, senza mai costruire un `VectorIndex`.
 *
 * Costruirne uno esegue il costruttore, e il costruttore può fare DROP+DELETE
 * quando la dimensione o l'id sono cambiati: un check di salute non deve poter
 * cancellare l'indice che sta misurando. Da qui la funzione libera in
 * `core/memory/vectors.ts` invece del metodo.
 *
 * Un DB senza le tabelle della memoria non è un guasto da riportare qui — lo
 * dicono già i rami sopra — quindi vale zero invece di far cadere `doctor`.
 */
function quantiNonIndicizzatiSafe(
  db: DatabaseCtor.Database,
  embedder: Embedder | undefined,
): number {
  try {
    return quantiNonIndicizzati(db, (embedder ?? new OllamaEmbedder()).id);
  } catch {
    return 0;
  }
}

/** Probe deadline includes cold loading of local embedding models. */
const EMBEDDER_PROBE_MS = 5_000;

/**
 * `null` quando l'embedder ha risposto; il motivo, in parole, quando no.
 *
 * Una sola stringa da mettere in una riga, non un booleano: «connessione
 * rifiutata» e «non ha risposto entro cinque secondi» mandano l'owner in
 * due posti diversi, e la riga che li appiattisce in "non disponibile" è la
 * stessa che ha tenuto ferma la corsia della memoria per due giorni.
 */
/** Time limit for the voice capability check, including injected probes. */
export const AUDIO_PROBE_MS = 5_000;

async function probeAudio(
  override: (() => Promise<boolean | undefined>) | undefined,
  target: ReturnType<typeof voiceTarget>,
  home?: string,
): Promise<boolean | undefined> {
  const run = override ?? (async () => (await configuredAudio(target, home)).accepted);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), AUDIO_PROBE_MS);
        timer.unref();
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Il modello vede le immagini? Tri-stato come `immagineAccettata`.
 */
async function probeVista(
  override: ((modello: string) => Promise<boolean | undefined>) | undefined,
  baseUrl: string | undefined,
  model: string,
): Promise<boolean | undefined> {
  const run = override ?? ((m: string) => immagineAccettata(baseUrl, m));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(model),
      new Promise<boolean | undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), AUDIO_PROBE_MS);
        timer.unref();
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function probeEmbedder(
  override?: () => Promise<void>,
  embedder?: Embedder,
): Promise<string | null> {
  // L'embedder **configurato**, non Ollama per definizione: se `doctor`
  // interroga un embedder diverso da quello che il runtime usa, misura una cosa
  // e ne riporta un'altra — ed è così che un `doctor` verde convive con una
  // memoria che non si indicizza.
  const run =
    override ??
    (async (): Promise<void> => void (await (embedder ?? new OllamaEmbedder()).embed(['probe'])));
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`nessuna risposta entro ${EMBEDDER_PROBE_MS}ms`)),
          EMBEDDER_PROBE_MS,
        );
        // Il tetto non deve tenere in vita il processo quando la sonda ha già
        // risposto: senza questo, ogni `muffin doctor` riuscito resterebbe
        // appeso al proprio timer.
        timer.unref();
      }),
    ]);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Chi è l'owner, e **da dove viene quel legame** — DAY-1 B15, la metà
 * «protetto».
 *
 * Stessa classe di fatto invisibile del tetto di spesa qui sopra: per mesi
 * `rot/budgets.json` e `config.json` hanno portato gli stessi numeri, e niente
 * distingueva «il sigillo tiene il tetto» da «il sigillo tiene una copia del
 * tetto». Qui la posta è più alta di un numero: `surfaces.telegram.ownerUserId`
 * decide chi ha autorità di owner, e in un `config.json` ordinario lo riscrive
 * qualunque processo che gira come l'owner — senza che niente, da nessuna
 * parte, lo dica.
 *
 * Quattro esiti, uno per stato reale, perché confonderli è il difetto:
 * sigillato; sigillato ma diverso da `config.json` (chi vince, e perché);
 * solo in `config.json` (legacy: il rimedio, non un allarme); sigillato e non
 * verificabile (nessuno è owner — questo è un `fail`).
 */
function ownerBindingCheck(
  ok: (name: string, detail: string) => void,
  warn: (name: string, detail: string, remedy: string) => void,
  fail: (name: string, detail: string, remedy: string) => void,
  home: string,
  config: Config,
  hardenedOverride?: boolean,
): void {
  const sealed = loadSealedOwner(home);
  const tgConfig = config.surfaces.telegram?.ownerUserId;
  const dcConfig = config.surfaces.discord?.ownerUserId;

  if (sealed.source === 'refused') {
    fail(
      'owner binding',
      `${sealed.note ?? 'rot/owner.json non è leggibile'} — nessuna superficie riconosce più un owner`,
      'guarda cosa è cambiato in rot/owner.json; se la modifica è tua, un riavvio basta, altrimenti rifai `muffin surface enable telegram --owner <id>`',
    );
    return;
  }

  const tgSealed = sealed.binding?.telegram?.userId;
  const dcSealed = sealed.binding?.discord?.userId;
  const sigillati: string[] = [];
  if (tgSealed !== undefined) sigillati.push(`telegram ${tgSealed}`);
  if (dcSealed !== undefined) sigillati.push(`discord ${dcSealed}`);

  // Divergenza: il file sigillato e `config.json` nominano owner diversi per
  // la stessa superficie. Non è un dettaglio di pulizia — è la domanda «quale
  // dei due mi riconosce», e la risposta va detta, non dedotta.
  const diverse: string[] = [];
  if (tgSealed !== undefined && tgConfig !== undefined && tgSealed !== tgConfig) {
    diverse.push(`telegram: rot/owner.json ${tgSealed}, config.json ${tgConfig}`);
  }
  if (dcSealed !== undefined && dcConfig !== undefined && dcSealed !== dcConfig) {
    diverse.push(`discord: rot/owner.json ${dcSealed}, config.json ${dcConfig}`);
  }

  if (sigillati.length > 0 && diverse.length > 0) {
    warn(
      'owner binding',
      `${diverse.join(' · ')} — vince rot/owner.json, e il campo in config.json non viene nemmeno letto`,
      "se l'owner giusto è quello in rot/owner.json non devi fare niente; se non lo è, `muffin surface enable telegram --owner <id>` lo riscrive (backup automatico, nessun sigillo)",
    );
    return;
  }

  if (sigillati.length > 0) {
    ok('owner binding', `rot/owner.json — ${sigillati.join(', ')}`);
    // Una superficie legata solo in config.json accanto a una già sigillata
    // resta legacy: va detta lo stesso, o la riga verde qui sopra coprirebbe
    // metà della verità.
  }

  const legacy: string[] = [];
  if (tgSealed === undefined && tgConfig !== undefined) legacy.push(`telegram ${tgConfig}`);
  if (dcSealed === undefined && dcConfig !== undefined) legacy.push(`discord ${dcConfig}`);
  if (legacy.length === 0) return;

  // Su hardened questo processo non può scrivere rot/: promettere che `enable`
  // "scrive e risigilla nello stesso giro" è la bugia misurata in #569 —
  // l'enable gira, non scrive niente, e al doctor dopo il check è ancora
  // giallo. Il rimedio nomina il privilegio che possiede rot/ invece di
  // promettere il giro automatico (la stessa diramazione che
  // `sealOwnerBinding` già stampa quando rifiuta).
  const hardened = hardenedOverride ?? hardeningHolds(home).holds;
  warn(
    'owner binding legacy',
    `${legacy.join(', ')} — il legame vive solo in config.json, non in rot/owner.json: qualunque processo che gira come te ` +
      'può riscriverlo e diventare owner' +
      (sealed.note === undefined ? '' : ` (${sealed.note})`),
    hardened
      ? 'rot/ non è scrivibile da questo processo (hardened): `muffin surface enable telegram` (o `discord`) da solo non può scrivere rot/owner.json — rieseguilo con il privilegio che possiede rot/, e sarà quel giro a scrivere (backup automatico, nessun sigillo)'
      : 'rifai `muffin surface enable telegram` (o `discord`): scrive rot/owner.json nello stesso giro (backup automatico, nessun sigillo)',
  );
}
