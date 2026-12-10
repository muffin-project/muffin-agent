import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import DatabaseCtor from 'better-sqlite3';
import { reconcileDefaults, rigaRiconciliazione } from './adopt.js';
import { backupNow } from './backup.js';
import { findCheckoutRoot } from './git-root.js';
import { realishPath } from './init.js';
import { resolveShippedDefaultSources } from './shipped-defaults-root.js';
import { makeStatusLine } from './status-line.js';
import { styleFor } from './ui.js';

export { findCheckoutRoot };

import { inferenceProvider, loadConfig, paths, saveConfig } from '../core/config/config.js';
import { buildEndpointsUrl, parseEndpointTags } from '../core/config/endpoints.js';
import { repairStaleRouting, tagsToEvidence } from '../core/config/model-resolve.js';
import { providerFor } from '../core/config/providers.js';
import { schemaVersionOf } from '../core/db/migrate.js';
import {
  askRaw,
  type GatewayBootReadback,
  readGatewayBoot,
  resolveSocketPath,
} from '../core/gateway/control-socket.js';
import {
  isFullBuildSha,
  readInstalledBuildSha,
  writeInstalledBuildSha,
} from '../core/gateway/installed-build.js';
import { readGateway } from '../core/gateway/lock.js';
import {
  type ActivatedSoftwareUpdate,
  prepareSoftwareUpdate,
  readSoftwareUpdateIntent,
} from '../core/gateway/software-update.js';
import {
  checkSupervisor,
  realSupervisorProbes,
  type SupervisorProbes,
} from '../core/gateway/supervisor.js';
import { LAUNCHD_LABEL, SERVICE_NAME, STOP_TIMEOUT_SEC } from '../core/gateway/unit.js';
import { readGatewayClaim } from '../core/gateway/unlock.js';
import { acquireSqliteMutex } from '../core/lock/sqlite-mutex.js';
import {
  isUpdateRequestId,
  type ReleaseObservation,
  type ReleasePublication,
} from '../core/maintenance/update-requests.js';
import { keyForEndpoints } from './model.js';
import { promptLine } from './prompt.js';

/**
 * `muffin update` — releases built alongside, never in place.
 *
 * The install this repo ships (`install.sh`) is a symlink in `~/.local/bin`
 * pointing at `dist/cli/main.js` inside a git checkout, and the supervisor unit
 * points at that same symlink (`core/gateway/unit.ts`'s `resolveLauncher`
 * docstring: re-pointing the symlink is *already* the sanctioned way to move
 * what a running unit executes without touching the unit itself). This slice
 * is that fact, used on purpose: an update never edits the tree a live
 * gateway is running from. It fetches the channel's branch, checks out that
 * commit into its own `git worktree` under `.releases/<sha>` (sharing the object
 * store, not a second clone), builds and smoke-tests *that* directory, takes a
 * backup, and only then swings the launcher symlink(s) over — one `rename(2)`
 * per link, so a reader never sees a half-written target. A `npm ci` that
 * deletes `node_modules` and fails leaves the release directory broken; it
 * never leaves the running tree broken, because the running tree was never
 * touched. That is the property the old "pull in place, then repair on
 * failure" design could not get by trying harder — this one gets it by
 * construction (owner directive, 2026-08-26, after exploring the space).
 *
 * ## Il canale, e perché il comando non può più tacerlo
 *
 * `main` resta il canale **predefinito**, e per la ragione di sempre: è la
 * linea promossa, e la PR di promozione `dev → main` fa girare l'intera CI
 * esattamente sull'albero che sta per diventare `main`. È la verifica più
 * forte che questo repository produca.
 *
 * Ma `main` avanza **solo** quando un umano apre e mergia quella PR, e fino al
 * 03/09/2026 questo comando non sapeva distinguere due situazioni opposte che
 * stampava identiche: «non c'è niente di nuovo» e «c'è parecchio, nessuno
 * l'ha promosso». Misurato quel giorno sulla macchina dell'owner: il launcher
 * puntava a `5c49f1e`, che *era* la testa di `origin/main`, quindi `muffin
 * update` diceva «già aggiornato» ed era vero — mentre `origin/dev` era
 * avanti di sette commit non-merge, compresa la correzione che aspettava.
 *
 * Da ADR-0057 (`docs/decisions/0057-il-canale-si-dichiara.md`) il canale è
 * **una scelta dichiarata, non un default silenzioso**:
 *
 *  - `--channel <main|dev>` sceglie da dove leggere, per invocazione. Non è
 *    persistibile di proposito: un canale salvato in configurazione tornerebbe
 *    a essere un default invisibile, che è esattamente il difetto di partenza.
 *  - qualunque canale si legga, il comando **nomina sempre la distanza
 *    dell'altro** (`channelLagNote`): quanti commit ci sono su `origin/dev`
 *    che non sono su `origin/main`, e come installarli sapendo che non sono
 *    promossi. È la riga che mancava il 03/09.
 *  - dopo un aggiornamento riuscito dice **cosa è arrivato**
 *    (`arrivalsSummary`): i soggetti dei commit fra il marker vecchio e quello
 *    nuovo, non solo che è andato bene.
 *
 * La promozione automatica è stata valutata e **rifiutata** in quell'ADR, su
 * due fatti misurati e non su gusto: nessun workflow parte sul push a `dev`
 * (`.github/workflows/` — i trigger sono `pull_request` e il push a `main`),
 * quindi la testa di `dev` non ha **nessuna** check run da cui un cancello
 * possa leggere una conclusion; e la protezione di ramo su questo piano
 * risponde 403, quindi l'auto-merge di GitHub — l'unico cancello a conclusion
 * che non costerebbe CI in più — non è disponibile.
 *
 * ## The one update this command cannot perform
 *
 * Its own arrival. An installation older than this file answers `comando
 * sconosciuto: update`, because the command ships *in the version being
 * updated to* — measured on the owner's own machine, 26/08/2026, which was
 * installed the day before. That first hop is manual and looks exactly like
 * what this command automates, minus the release directory: stop the
 * supervised gateway (`launchctl bootout` / `systemctl --user stop`, because
 * `npm ci` deletes `node_modules` under a live process), fast-forward the
 * checkout to `origin/main`, `npm ci && npm run compile`, bring the gateway
 * back. From then on the launcher points at a checkout this command
 * recognises (`currentOrBootstrap` below reads exactly that state as the
 * bootstrap marker), and every later update is one command.
 */

/**
 * I canali che questo comando sa leggere, e chi sta davanti a chi.
 *
 * Non è un elenco di rami: è la scala di promozione. `dev` è dove il lavoro
 * atterra, `main` è dove viene promosso, quindi `main` può essere indietro
 * rispetto a `dev` e mai il contrario. `UPSTREAM_OF` è esattamente quella
 * asimmetria, ed è ciò che rende la riga di ritardo una domanda con una
 * risposta sola invece di un confronto fra pari.
 */
const CHANNELS = ['main', 'dev'] as const;
export type Channel = (typeof CHANNELS)[number];
const DEFAULT_CHANNEL: Channel = 'main';
const UPSTREAM_OF: Readonly<Record<Channel, Channel | null>> = { main: 'dev', dev: null };

function isChannel(x: string): x is Channel {
  return (CHANNELS as readonly string[]).includes(x);
}

/**
 * La riga che mancava il 03/09/2026.
 *
 * «già aggiornato» era vero e inutile: diceva che il canale letto non ha
 * commit nuovi, non che il lavoro esiste altrove e nessuno l'ha promosso. Le
 * due situazioni stampavano gli stessi byte, e l'owner ne ha concluso quella
 * sbagliata.
 *
 * Tre esiti, tre frasi diverse, e nessuna delle tre è il silenzio:
 *
 *  - il canale non ha niente sopra di sé (`dev`) → si dice, così chi legge sa
 *    che l'assenza di una distanza è una proprietà del canale e non un dato
 *    mancante;
 *  - la distanza non si è potuta misurare (`origin/<upstream>` non risponde) →
 *    si dichiara di non saperlo. Un numero non misurato non si inventa, e
 *    tacere qui sarebbe tornare al difetto;
 *  - la distanza c'è → **il numero e il ramo**, più il comando che li installa
 *    adesso sapendo che non sono promossi.
 *
 * Funzione pura: decide la riga, non la stampa.
 */
export function channelLagNote(args: {
  channel: Channel;
  upstream: Channel | null;
  /** `null` quando `origin/<upstream>` non si è potuto leggere: non si sa, e si dice. */
  ahead: number | null;
}): string {
  if (args.upstream === null) {
    return `stai leggendo ${args.channel}: è il ramo dove il lavoro atterra per primo, non c'è nessun canale più avanti.`;
  }
  const ref = `origin/${args.upstream}`;
  const qui = `origin/${args.channel}`;
  if (args.ahead === null) {
    return `non riesco a leggere ${ref}: non posso dire se ci sia lavoro non ancora arrivato su ${args.channel}.`;
  }
  if (args.ahead === 0) return `niente in attesa: ${ref} non ha commit oltre ${qui}.`;
  return (
    `su ${ref} ci sono ${args.ahead} commit che NON sono su ${qui}: questo aggiornamento non li contiene. ` +
    `Arrivano quando ${args.upstream} viene promosso su ${args.channel}; per installarli adesso, sapendo che non sono promossi:\n` +
    `  → muffin update --channel ${args.upstream}`
  );
}

/**
 * Cosa è arrivato, non solo che è andato bene.
 *
 * Prima l'aggiornamento riusciva e l'owner non imparava niente su ciò che
 * aveva appena installato: un `✓ flip` e un percorso. I soggetti dei commit
 * fra il marker vecchio e quello nuovo sono l'unica risposta che il comando
 * ha già in mano e non dava.
 *
 * `subjects === null` è il caso che conta per la robustezza: `git log` può non
 * rispondere (marker che punta a un commit potato, `.releases/current`
 * scritto da una release più vecchia, oggetto assente dopo un `gc`). Un
 * elenco mancante **non** è un aggiornamento fallito — la release è già viva
 * sul disco — quindi si degrada al conteggio, che si conosce comunque, invece
 * di far saltare il passo.
 */
export function arrivalsSummary(args: {
  /** I soggetti, dal più recente. `null` quando `git log` non ha risposto. */
  subjects: string[] | null;
  /** La distanza già misurata: nota anche quando i soggetti non lo sono. */
  fallbackCount: number;
  max?: number;
}): string {
  const max = args.max ?? 10;
  if (args.subjects === null) {
    return `${args.fallbackCount} commit installati — non riesco a elencarli (\`git log\` non ha risposto): \`git log\` nel checkout, quando vuoi vederli.`;
  }
  if (args.subjects.length === 0) {
    return `${args.fallbackCount} commit installati — nessuno di lavoro: solo merge.`;
  }
  const mostrati = args.subjects.slice(0, max);
  const resto = args.subjects.length - mostrati.length;
  return (
    `${args.subjects.length} commit installati:\n` +
    mostrati.map((s) => `  · ${s}`).join('\n') +
    (resto > 0 ? `\n  … e altri ${resto}` : '')
  );
}

type UpdateStep = { name: string; done: boolean; detail: string };
export type UpdateResult = {
  steps: UpdateStep[];
  code: number;
  installedSha?: string;
  activated?: boolean;
};

type SpawnResult = { status: number; stdout: string; stderr: string };
type GitRunner = (args: string[], cwd: string) => SpawnResult;

export type UpdateDeps = {
  /** Where the running module lives. Tests point this at a fake checkout. */
  moduleDir?: string;
  home?: string;
  dryRun?: boolean;
  rollback?: boolean;
  /** Da quale ramo leggere. `main` (promosso) di default; `dev` è una scelta esplicita, mai un default salvato — vedi la testa di questo file. */
  channel?: Channel;
  /** Managed workers bind the exact launcher and journal the candidate before applying. */
  managed?: {
    requestId: string;
    launcher: string;
    beforeApply: (candidate: { previousSha: string; targetSha: string }) => void;
    beforeFlip: (publication: ReleasePublication) => void;
  };
  /** Real `spawnSync('git', …)` by default; overridden only for the pure unit tests below. */
  git?: GitRunner;
  /** Real `npm ci` inside the release by default — the one step tests fake, per the injection pattern already used for `npmCi`/probes elsewhere in this CLI. */
  npmCi?: (releaseDir: string) => SpawnResult;
  /** `node <release>/dist/cli/main.js --help`, side-effect-free, by default. */
  smokeTest?: (releaseDir: string) => SpawnResult;
  /** `currentSchemaVersion()` read out of the *release's own* freshly compiled `dist` — never the version this already-running process loaded at start. */
  readNewSchemaVersion?: (releaseDir: string) => number | null;
  backup?: typeof backupNow;
  /** Where launcher symlinks are looked for. Real bindirs by default; tests point this at a throwaway directory. */
  bindirs?: string[];
  /**
   * Cosa sta per succedere, prima che succeda.
   *
   * `runUpdate` accumulava i passi in un array e non stampava **niente** fino
   * alla fine: `npm ci` dentro la release nuova prende decine di secondi, e per
   * tutto quel tempo il terminale era vuoto. Un aggiornamento che sembra
   * bloccato e' un aggiornamento che qualcuno interrompe a meta' — e questo
   * comando scambia un symlink.
   *
   * Due callback e non una perche' sono due momenti diversi: `onBegin` apre
   * un'attesa (la riga di stato viva), `onStep` la chiude con un esito che
   * resta nello scrollback. E' la stessa coppia `statusFor`/`formatProgressLine`
   * del REPL, sulla stessa `StatusLine`.
   */
  onBegin?: (name: string) => void;
  /** Un passo finito — con il suo esito. Fired man mano, non alla fine. */
  onStep?: (step: UpdateStep) => void;
  /**
   * Il JSON degli endpoint vivi, per la riparazione del routing (issue #501).
   * Default sincrono su un figlio `node` — tutto questo file è spawnSync, e il
   * runtime che esegue questo comando è sempre presente. I test iniettano il
   * fixture; senza rete o senza chiave torna `null` e non si tocca niente.
   */
  fetchJson?: ((url: string, key: string | undefined) => unknown | null) | undefined;
};

/**
 * Exported for one reason: a `spawnSync` **timeout** is a case its own test
 * has to reach directly, because nothing about it is visible through
 * `offerGatewayRestart`'s injected `restart` — that seam replaces this whole
 * function, so a bug inside it can only be seen by calling it.
 *
 * The bug, measured on the owner's machine 03/09/2026: `launchctl kickstart -k`
 * printed «il riavvio non è uscito 0:» followed by nothing. `spawnSync` on a
 * timeout kills the child and sets `r.error` to the one clue that survives
 * (`spawnSync <cmd> ETIMEDOUT`) — but it leaves `r.stdout`/`r.stderr` as empty
 * **strings**, not `undefined` (verified: `spawnSync('sleep', ['2'], {timeout:
 * 200})` → `{status:null, stdout:'', stderr:'', error: Error(...ETIMEDOUT)}`).
 * The old `r.stderr ?? (r.error ? r.error.message : '')` only falls back on
 * `null`/`undefined`, so on a timeout it never fires and `r.error.message`
 * — the only sentence that says why — is built and then thrown away.
 */
export function run(cmd: string, args: string[], cwd: string, timeoutMs = 120_000): SpawnResult {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: timeoutMs });
  const stderr =
    r.stderr && r.stderr.trim() !== '' ? r.stderr : r.error ? r.error.message : (r.stderr ?? '');
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr };
}

function git(args: string[], cwd: string): SpawnResult {
  return run('git', args, cwd);
}

function tail(text: string, maxLines = 25): string {
  const lines = text.trim().split('\n');
  return lines.length <= maxLines ? lines.join('\n') : `…\n${lines.slice(-maxLines).join('\n')}`;
}

/**
 * The one direction of the running-process/new-code split that has no test:
 * a git auth failure on the owner's VPS (the remote there is private) must
 * name the fix, not print git's own paragraph. Matched on git's own wording,
 * which is stable across the HTTPS and SSH transports.
 */
export function fetchFailureRemedy(stderr: string): string {
  if (
    /authentication failed|permission denied|could not read from remote|invalid username or password|repository .* not found|could not resolve host/i.test(
      stderr,
    )
  ) {
    return (
      'sembra un problema di accesso al remote: verifica la deploy key o il token ' +
      "(`git remote -v` per vedere l'URL, poi controlla che la chiave/il token configurati abbiano accesso al repository)."
    );
  }
  return 'controlla la connessione e la configurazione del remote (`git remote -v`), poi riprova.';
}

/**
 * The git root of whatever checkout is running THIS code — never a path
 * assumed from `install.sh` or from `MUFFIN_HOME`, which is the data home and
 * a different directory on purpose. `null` means "not a git checkout at all",
 * which is an honest stop, not a guess at one.
 */
/** Quale commit è questa build, e se qualcuno l'ha toccata dopo. */
export type BuildStamp = { sha: string; date: string; dirty: boolean };

/**
 * L'identità di una build, che qui è un commit e non un numero di versione.
 *
 * `package.json` dice `0.0.0` e non è sbagliato: è vuoto. Questo progetto non
 * si distribuisce per release numerate — `muffin update` costruisce
 * `.releases/<sha>` e scambia il launcher, quindi **la cosa che identifica una
 * build è il suo commit**, ed è già quello che l'aggiornamento maneggia.
 *
 * Misurato il 27/08: per capire quale build fosse installata sulla macchina
 * dell'owner ho dovuto interrogare i sottocomandi — `muffin trace --help` non
 * aveva `turn`, `doctor` non aveva la riga `defaults` — e dedurre da lì che
 * fosse anteriore a #133 e #142. Una domanda a cui il binario dovrebbe
 * rispondere da solo.
 *
 * `dirty` non è un dettaglio: un checkout modificato **non è** quel commit, e
 * dire il suo SHA senza dirlo è la stessa classe di bugia di tutto il resto di
 * questa settimana — precisa, verificabile e falsa.
 *
 * `null` quando non c'è un checkout Git (un'installazione da tarball): non
 * sappiamo, e si dice.
 */
export function describeBuild(moduleDir: string, gitRunner: GitRunner = git): BuildStamp | null {
  const head = gitRunner(['log', '-1', '--format=%H %cs'], moduleDir);
  if (head.status !== 0) return null;
  const [sha, date] = head.stdout.trim().split(' ');
  if (sha === undefined || date === undefined || sha.length < 7) return null;
  const status = gitRunner(['status', '--porcelain'], moduleDir);
  // Uno `status` che fallisce non rende la build pulita: nel dubbio si dichiara
  // toccata, perché l'errore che costa è il contrario.
  return { sha, date, dirty: status.status !== 0 || status.stdout.trim() !== '' };
}

/**
 * Il checkout che possiede `.releases/` — che è il **worktree principale**, non
 * quello da cui questo processo sta girando.
 *
 * `rev-parse --show-toplevel` risponde con il worktree *corrente*, e una release
 * È un worktree collegato (`git worktree add`). Quindi dopo il primo update il
 * processo in esecuzione vive dentro `.releases/<sha>`, `--show-toplevel` da lì
 * risponde con quella directory, e la release successiva viene creata **dentro**
 * la precedente. Misurato sulla macchina dell'owner il 27/08 dopo tre update:
 *
 *     .releases/9a98bbe/.releases/2c35425/.releases/9e1b5af/dist/cli/main.js
 *
 * cioè il percorso a cui puntava davvero il launcher. Non è cosmetico e non si
 * ferma da solo:
 *
 *  - il percorso cresce di un livello a ogni aggiornamento, per sempre;
 *  - `pruneOldReleases` guarda nel `.releases` della radice che ha trovato,
 *    quindi pota i fratelli dentro l'ultimo nido e **non** i gusci esterni: il
 *    disco cresce e nessuno lo rivendica;
 *  - `--rollback` legge il `current` del nido corrente, quindi si può tornare
 *    indietro di un passo solo, e i passi precedenti diventano irraggiungibili;
 *  - `doctor` costruisce i suoi rimedi da questa radice, ed è così che è uscito
 *    un `cp .releases/…/.releases/…/.releases/…/defaults/voice.md` — la riga che
 *    ha reso il difetto visibile.
 *
 * `git worktree list --porcelain` mette il worktree principale **per primo**, ed
 * è documentato che lo faccia: è la domanda giusta da fare, invece di dedurre da
 * dove si sta girando. Il fallback su `--show-toplevel` resta per il caso in cui
 * `worktree list` non risponda — su un checkout normale le due risposte
 * coincidono, quindi il fallback non cambia niente per chi non ha mai aggiornato.
 *
 * Vive in `./git-root.js` con la sua docstring: `adopt.ts` la usa senza
 * importare questo modulo, e l'import inverso era il ciclo update↔adopt
 * (issue #558). Riesportata qui sopra perché i test la chiedono a questo
 * modulo — il verso resta `update` → `git-root`, mai il contrario.
 */

const LAUNCHER_NAMES = ['muffin', 'muffin-agent'] as const;

/** Same bindirs `install.sh` and `cli/gateway.ts`'s `currentLauncher()` check, in the same order. */
function defaultBindirs(): string[] {
  return [
    process.env['MUFFIN_BINDIR'],
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].filter((d): d is string => typeof d === 'string' && d.length > 0);
}

/**
 * Where a launcher symlink points, resolved as far as the filesystem actually
 * lets it — never `ENOENT` on a target that is not fully there. `realpathSync`
 * alone requires the WHOLE chain to exist, which fails exactly the case that
 * matters here: right after the flip to a release whose `dist/` a real build
 * is still writing, or in this file's own tests, where `npm ci`/the smoke
 * test are faked and never write one at all. `readlinkSync` never resolves
 * anything (`ENOENT`/`EINVAL` only if `link` itself is absent or not a
 * symlink — a foreign binary, correctly treated as "not ours"); `realishPath`
 * (`cli/init.ts`, built for `--local`'s not-yet-created directory) then
 * resolves whatever prefix of that target does exist and re-attaches the
 * rest untouched.
 */
function resolvedLauncherTarget(link: string): string | null {
  let raw: string;
  try {
    raw = readlinkSync(link);
  } catch {
    return null; // absent, or not a symlink at all (a foreign real binary).
  }
  return realishPath(isAbsolute(raw) ? raw : join(dirname(link), raw));
}

/**
 * Every launcher symlink under the known bindirs that resolves INTO this
 * checkout — the main worktree or any `.releases/<sha>` beneath it — never a
 * foreign `muffin` (ADR-0012: Linux Mint's Cinnamon window manager owns that
 * name too). Identity by realpath prefix, the same test `resolveLauncher`
 * uses for the same reason.
 */
export function findOwnedLaunchers(
  checkoutRoot: string,
  bindirs: string[] = defaultBindirs(),
): string[] {
  const found: string[] = [];
  for (const dir of bindirs) {
    for (const name of LAUNCHER_NAMES) {
      const link = join(dir, name);
      const real = resolvedLauncherTarget(link);
      if (real !== null && (real === checkoutRoot || real.startsWith(`${checkoutRoot}/`)))
        found.push(link);
    }
  }
  return found;
}

/**
 * tmp-symlink then `rename(2)`: the destination is always either the old
 * target or the new one, in full, for every reader — never a link caught
 * half-written. `renameSync` replaces unconditionally, so this works whether
 * or not `linkPath` already exists.
 */
export function atomicSymlink(target: string, linkPath: string): void {
  const tmp = `${linkPath}.tmp-${process.pid}-${Date.now()}`;
  symlinkSync(target, tmp);
  renameSync(tmp, linkPath);
}

type ReleaseMarker = ReleasePublication['current'];

function releasesDir(checkoutRoot: string): string {
  return join(checkoutRoot, '.releases');
}

function updateCheckout(moduleDir: string, runner: GitRunner): string | null {
  const servingCheckout = resolveShippedDefaultSources(moduleDir).checkoutRoot;
  return servingCheckout === null ? null : findCheckoutRoot(servingCheckout, runner);
}

/** Serialize update, rollback, and verified activation over checkout-wide release state. */
export async function acquireUpdateLifecycle(
  moduleDir = dirname(fileURLToPath(import.meta.url)),
): Promise<() => void> {
  const checkout = updateCheckout(moduleDir, git);
  if (checkout === null) return () => {};
  return acquireSqliteMutex(
    join(releasesDir(checkout), 'update-lock.sqlite'),
    'C’è già un aggiornamento o un ripristino in corso per questa installazione.',
  );
}

function markerPath(checkoutRoot: string, name: 'current' | 'previous'): string {
  return join(releasesDir(checkoutRoot), name);
}

function readMarker(checkoutRoot: string, name: 'current' | 'previous'): ReleaseMarker | null {
  try {
    const raw = JSON.parse(
      readFileSync(markerPath(checkoutRoot, name), 'utf8'),
    ) as Partial<ReleaseMarker>;
    return typeof raw.sha === 'string' && typeof raw.entry === 'string'
      ? (raw as ReleaseMarker)
      : null;
  } catch {
    return null;
  }
}

function sameMarker(first: ReleaseMarker | null, second: ReleaseMarker | null): boolean {
  if (first === null || second === null) return first === second;
  return (
    first.sha === second.sha &&
    first.entry === second.entry &&
    first.forwardFrom === second.forwardFrom
  );
}

/** Read the exact release metadata independently of process and launcher health. */
export function managedReleaseMetadata(
  moduleDir: string,
  launcher: string,
  publication: ReleasePublication | null,
): ReleaseObservation['metadata'] {
  const checkout = updateCheckout(moduleDir, git);
  if (checkout === null) return 'unknown';
  return releaseMetadata(checkout, launcher, publication);
}

function releaseMetadata(
  checkout: string,
  launcher: string,
  publication: ReleasePublication | null,
): ReleaseObservation['metadata'] {
  const current = readMarker(checkout, 'current');
  const previous = readMarker(checkout, 'previous');
  if (
    (current === null && existsSync(markerPath(checkout, 'current'))) ||
    (previous === null && existsSync(markerPath(checkout, 'previous')))
  )
    return 'unknown';
  const entry = resolvedLauncherTarget(launcher);
  if (publication === null) {
    const installed = current ?? currentOrBootstrap(checkout, git).marker;
    return entry === realishPath(installed.entry) ? 'previous' : 'unknown';
  }
  if (publication.launcher !== launcher) return 'unknown';
  if (
    entry === publication.current.entry &&
    sameMarker(current, publication.current) &&
    sameMarker(previous, publication.previous)
  ) {
    return 'target';
  }
  if (
    entry === publication.previous.entry &&
    sameMarker(current, publication.currentBefore) &&
    sameMarker(previous, publication.previousBefore)
  ) {
    return 'previous';
  }
  return 'unknown';
}

/**
 * Complete only a proven partial marker publication, without rebuilding or flipping.
 * The supervised recovery worker holds the same checkout lifecycle mutex as the updater.
 */
export function reconcileManagedPublication(
  moduleDir: string,
  requestId: string,
  publication: ReleasePublication,
): ReleaseObservation['metadata'] {
  const checkout = updateCheckout(moduleDir, git);
  if (checkout === null || !isUpdateRequestId(requestId)) return 'unknown';
  const target = releaseRootOf(publication.current.entry);
  const from = releaseRootOf(publication.previous.entry);
  if (
    dirname(target) !== releasesDir(checkout) ||
    !basename(target).endsWith(`-${requestId}`) ||
    (from !== checkout && dirname(from) !== releasesDir(checkout)) ||
    publication.current.entry !== join(target, 'dist', 'cli', 'main.js') ||
    publication.previous.entry !== join(from, 'dist', 'cli', 'main.js') ||
    (publication.current.forwardFrom !== undefined &&
      publication.current.forwardFrom !== publication.previous.sha)
  )
    return 'unknown';
  if (
    readInstalledBuildSha(dirname(publication.current.entry)) !== publication.current.sha ||
    readInstalledBuildSha(dirname(publication.previous.entry)) !== publication.previous.sha
  )
    return 'unknown';
  const state = releaseMetadata(checkout, publication.launcher, publication);
  if (state !== 'unknown') return state;
  if (resolvedLauncherTarget(publication.launcher) !== publication.current.entry) return 'unknown';
  const current = readMarker(checkout, 'current');
  const previous = readMarker(checkout, 'previous');
  if (
    (current === null && existsSync(markerPath(checkout, 'current'))) ||
    (previous === null && existsSync(markerPath(checkout, 'previous'))) ||
    (!sameMarker(current, publication.currentBefore) &&
      !sameMarker(current, publication.current)) ||
    (!sameMarker(previous, publication.previousBefore) &&
      !sameMarker(previous, publication.previous))
  )
    return 'unknown';
  if (!sameMarker(previous, publication.previous))
    writeMarker(checkout, 'previous', publication.previous);
  if (!sameMarker(current, publication.current))
    writeMarker(checkout, 'current', publication.current);
  return releaseMetadata(checkout, publication.launcher, publication);
}

function currentForwardUpdate(moduleDir: string): { previous: string; current: string } | null {
  const cliDir = realpathSync(moduleDir);
  const releases = dirname(dirname(dirname(cliDir)));
  if (basename(releases) !== '.releases') return null;
  const checkout = dirname(releases);
  const current = readMarker(checkout, 'current');
  const previous = readMarker(checkout, 'previous');
  if (
    previous === null ||
    current?.forwardFrom !== previous.sha ||
    current.entry !== join(cliDir, 'main.js')
  ) {
    return null;
  }
  return { previous: previous.sha, current: current.sha };
}

/** A flipped launcher alone is not activation: match the native release actually executing. */
export function softwareUpdateAtBoot(
  home: string,
  moduleDir: string,
  installedSha: () => string | null,
) {
  const pair = currentForwardUpdate(moduleDir);
  if (pair === null || pair.current !== installedSha()) return null;
  return readSoftwareUpdateIntent(home, pair.previous, pair.current);
}

/** Status reads a historical activation from the receipt, never attests one. */
export function currentActivatedUpdate(
  home: string,
  moduleDir: string,
): ActivatedSoftwareUpdate | null {
  try {
    const pair = currentForwardUpdate(moduleDir);
    if (pair === null) return null;
    const receipt = readSoftwareUpdateIntent(home, pair.previous, pair.current);
    return receipt?.activatedAt === undefined
      ? null
      : { ...receipt, activatedAt: receipt.activatedAt };
  } catch {
    return null;
  }
}

/** Same tmp-then-rename idiom as `atomicSymlink`, for the plain bookkeeping file. */
function writeMarker(
  checkoutRoot: string,
  name: 'current' | 'previous',
  marker: ReleaseMarker,
): void {
  const dir = releasesDir(checkoutRoot);
  mkdirSync(dir, { recursive: true });
  const link = markerPath(checkoutRoot, name);
  const tmp = `${link}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(marker));
  renameSync(tmp, link);
}

/** `<release>/dist/cli/main.js` → the release directory, however deep the entry lives. */
function releaseRootOf(entry: string): string {
  return dirname(dirname(dirname(entry)));
}

/**
 * What "current" means, including on a checkout that has never run `muffin
 * update` before: no marker yet is not a broken state, it is the bootstrap
 * one — the release IS the main worktree, exactly as `install.sh` left it.
 */
function currentOrBootstrap(
  checkoutRoot: string,
  gitRunner: GitRunner,
): { marker: ReleaseMarker; bootstrap: boolean } {
  const existing = readMarker(checkoutRoot, 'current');
  if (existing) return { marker: existing, bootstrap: false };
  const sha = gitRunner(['rev-parse', 'HEAD'], checkoutRoot).stdout.trim();
  return { marker: { sha, entry: join(checkoutRoot, 'dist', 'cli', 'main.js') }, bootstrap: true };
}

function releaseDirNameOf(checkoutRoot: string, marker: ReleaseMarker): string | null {
  const dir = releasesDir(checkoutRoot);
  if (!marker.entry.startsWith(`${dir}/`)) return null; // the bootstrap/main-worktree marker
  return marker.entry.slice(dir.length + 1).split('/')[0] ?? null;
}

/** Without a positive absence check, a process may still load from an old release. */
function gatewayMayUseRelease(home: string): boolean {
  try {
    if (existsSync(resolveSocketPath(home))) return true;
    const file = paths(home).db;
    if (!existsSync(file)) return false;
    const db = new DatabaseCtor(file, { readonly: true });
    try {
      // Even a stale or legacy claim is a reason to defer deleting artifacts.
      return readGatewayClaim(db) !== null;
    } finally {
      db.close();
    }
  } catch {
    return true;
  }
}

/** Every `.releases/<name>` directory not in `keep` — a straight `git worktree remove`, belt-and-suspenders `rm -rf` after. */
function pruneOldReleases(
  checkoutRoot: string,
  keep: ReadonlySet<string>,
  gitRunner: GitRunner,
): string[] {
  const dir = releasesDir(checkoutRoot);
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || keep.has(entry.name)) continue;
    const full = join(dir, entry.name);
    gitRunner(['worktree', 'remove', '--force', full], checkoutRoot);
    rmSync(full, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

function defaultNpmCi(releaseDir: string): SpawnResult {
  return run('npm', ['ci'], releaseDir, 600_000);
}

function defaultSmokeTest(releaseDir: string): SpawnResult {
  return run(
    process.execPath,
    [join(releaseDir, 'dist', 'cli', 'main.js'), '--help'],
    releaseDir,
    15_000,
  );
}

/**
 * `currentSchemaVersion()` out of the release's OWN compiled `dist` —
 * spawned, never imported in-process. This process already loaded
 * `core/db/migrate.js` at start, and Node's ESM cache keys by resolved URL: a
 * second `import()` of the same path returns the SAME module, not whatever
 * the release just compiled. A child process is the only way to read what
 * the new code actually says.
 */
function defaultReadNewSchemaVersion(releaseDir: string): number | null {
  const migrateJs = join(releaseDir, 'dist', 'core', 'db', 'migrate.js');
  if (!existsSync(migrateJs)) return null;
  const url = pathToFileURL(migrateJs).href;
  const r = run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import(${JSON.stringify(url)}).then(m=>process.stdout.write(String(m.currentSchemaVersion())))`,
    ],
    releaseDir,
    15_000,
  );
  if (r.status !== 0) return null;
  const n = Number(r.stdout.trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * The launcher that started update is still the previous release. Read the
 * freshly installed code's decision, which is also what its private prompt uses.
 */
function installedIdentityLine(releaseDir: string, home: string): string | null {
  const identityModule = join(releaseDir, 'dist', 'agent', 'context', 'identity.js');
  const statusModule = join(releaseDir, 'dist', 'core', 'config', 'status.js');
  if (!existsSync(identityModule) || !existsSync(statusModule)) return null;
  const probe = [
    'const [identityUrl, statusUrl, home] = process.argv.slice(1);',
    'const { resolveIdentityLayers } = await import(identityUrl);',
    'const { formatIdentityLine } = await import(statusUrl);',
    'process.stdout.write(formatIdentityLine(resolveIdentityLayers(home)));',
  ].join('\n');
  const result = run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      probe,
      pathToFileURL(identityModule).href,
      pathToFileURL(statusModule).href,
      home,
    ],
    releaseDir,
    15_000,
  );
  return result.status === 0 && result.stdout.trim() !== '' ? result.stdout.trim() : null;
}

function migrationsDetail(dbPath: string, newVersion: number | null): string {
  if (!existsSync(dbPath))
    return 'nessun database ancora — la prima `muffin init` lo crea già alla forma corrente';
  if (newVersion === null)
    return 'non riesco a leggere lo schema del codice nuovo (dist/core/db/migrate.js mancante, o il subprocess è fallito)';
  const db = new DatabaseCtor(dbPath, { readonly: true });
  let have: number | null;
  try {
    have = schemaVersionOf(db);
  } finally {
    db.close();
  }
  if (have === null) return 'database senza schema_version — verrà stampata al primo avvio';
  if (have === newVersion)
    return `schema già alla versione corrente (v${have}) — nessuna migrazione in sospeso`;
  if (have < newVersion) {
    return `database a v${have}, il codice nuovo arriva a v${newVersion} — ${newVersion - have} migrazione/i in sospeso: partirà al prossimo avvio (repl o gateway)`;
  }
  return `database a v${have}, il codice nuovo arriva solo a v${newVersion} — non dovrebbe succedere dopo un aggiornamento: non avviarlo finché non controlli`;
}

/**
 * Il JSON di un URL, in sincrono, per un file che è tutto spawnSync.
 *
 * Un figlio `node -e`: lo stesso runtime che esegue questo comando, nessuna
 * dipendenza nuova (niente curl da pretendere), timeout dentro e fuori. Tutto
 * ciò che può andare storto torna `null`, e `null` per il chiamante vuol dire
 * «non lo so» — mai «non esiste».
 */
function fetchJsonSync(url: string, key: string | undefined): unknown | null {
  const script = [
    'const[u,k]=process.argv.slice(1);',
    'const c=new AbortController();',
    'const t=setTimeout(()=>c.abort(),10000);',
    "fetch(u,{headers:{accept:'application/json',...(k?{Authorization:'Bearer '+k}:{})},signal:c.signal})",
    ".then(r=>{if(!r.ok)throw new Error('HTTP '+r.status);return r.text()})",
    '.then(t=>{clearTimeout(t);process.stdout.write(t)})',
    '.catch(e=>{clearTimeout(t);process.stderr.write(String((e&&e.message)||e));process.exit(1)})',
  ].join('');
  const r = run('node', ['-e', script, url, key ?? ''], process.cwd(), 15000);
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.stdout) as unknown;
  } catch {
    return null;
  }
}

/**
 * Il routing che una release vecchia ha lasciato alla casa (issue #501).
 *
 * Stessa funzione pura di `muffin model`, applicata ai modelli già
 * configurati contro gli endpoint vivi di oggi. Senza rete, senza chiave o
 * senza config non si tocca niente — un aggiornamento offline deve riuscire —
 * e lo si dice in una riga. Il file si riscrive solo quando qualcosa è
 * davvero cambiato.
 */
export function repairRoutingStep(
  home: string,
  fetchJson: (url: string, key: string | undefined) => unknown | null = fetchJsonSync,
): { text: string; ok: boolean } {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(home);
  } catch {
    return { text: 'niente da riparare (nessuna config leggibile)', ok: true };
  }
  let out = config;
  const notes: string[] = [];
  for (const lane of ['main', 'light'] as const) {
    const connection = inferenceProvider(out, lane);
    const entry = providerFor(connection);
    if (entry === null || entry.id !== 'openrouter' || connection.routing === undefined) continue;
    const key = keyForEndpoints(connection, home);
    const slug = out.models[lane];
    const url = buildEndpointsUrl(entry.baseUrl, slug);
    let live: ReturnType<typeof tagsToEvidence> = null;
    if (url !== null) {
      try {
        live = tagsToEvidence(parseEndpointTags(fetchJson(url, key)));
      } catch {
        live = null;
      }
    }
    const repaired = repairStaleRouting(out, lane, live);
    out = repaired.config;
    notes.push(...repaired.notes);
  }
  if (
    JSON.stringify([out.provider, out.lightProvider]) !==
    JSON.stringify([config.provider, config.lightProvider])
  )
    saveConfig(out, home);
  return {
    text: notes.length > 0 ? notes.join(' ') : 'routing coerente coi modelli, niente da riparare',
    ok: true,
  };
}

/**
 * Le due conseguenze di un aggiornamento riuscito che il comando non diceva.
 *
 * Misurato sulla macchina dell'owner il 03/09/2026: `muffin update` è uscito 0,
 * il launcher puntava alla release nuova, e l'owner ha concluso che non avesse
 * funzionato. Aveva ragione a metà, per due fatti che il comando taceva:
 *
 *  1. **il checkout resta dov'era.** È la proprietà per cui questo comando
 *     esiste (`origin/main` finisce in `refs/remotes/origin/main`, la release
 *     si costruisce da lì, l'albero vivo non si tocca) e non deve cambiare —
 *     ma la conseguenza è che tutto ciò che si lancia *dal repository* è
 *     ancora il commit del checkout. Concretamente: `npm run e2e:telegram`
 *     falliva perché a quel commit lo script non esisteva ancora.
 *  2. **un processo già avviato continua col vecchio.** Node risolve il
 *     symlink all'avvio del processo, quindi una REPL lasciata aperta in tmux
 *     da giorni esegue ancora la release precedente. È la cosa che *sembrava*
 *     «non aggiornato».
 *
 * Il gateway supervisionato non entra in questa nota: `offerGatewayRestart`,
 * subito dopo, propone (o esegue, con `--yes`) il suo riavvio. Dirlo qui
 * sarebbe falso.
 *
 * Funzione pura — decide le righe, non le stampa: l'unità che il test legge
 * senza dover arrivare in fondo a un aggiornamento vero.
 */
export function noteDopoLoSwing(args: {
  releaseSha: string;
  /** `null` quando `rev-parse HEAD` nel checkout non risponde: non si sa, e non si inventa. */
  checkoutSha: string | null;
  /** Quanti commit separano l'HEAD del checkout dalla release. */
  behind: number;
  checkoutRoot: string;
}): string[] {
  const righe: string[] = [];
  if (args.checkoutSha !== null && args.checkoutSha !== args.releaseSha) {
    const quanto = args.behind > 0 ? `indietro di ${args.behind} commit` : 'su un commit diverso';
    righe.push(
      `il checkout resta a ${args.checkoutSha.slice(0, 7)}, ${quanto} dalla release ${args.releaseSha.slice(0, 7)}: ` +
        `quello che lanci dal repository (npm run …, i test) è ancora il codice vecchio.\n` +
        `  → git -C ${args.checkoutRoot} pull`,
    );
  }
  righe.push(
    "quello che era già in esecuzione continua sul codice vecchio: il symlink si risolve all'avvio del processo. " +
      'Una REPL aperta (anche in un tmux di giorni fa) va chiusa e rilanciata.',
  );
  return righe;
}

/**
 * Exported so `cli/gateway.ts`'s `muffin gateway restart` can build the exact
 * same `launchctl kickstart -k`/`systemctl --user restart` this file's own
 * `offerGatewayRestart` runs after `muffin update` — one mechanism, not a
 * second `launchctl` string that could drift from this one on the next macOS
 * quirk.
 */
export function restartCommand(platform: NodeJS.Platform): {
  printable: string;
  argv: string[];
  timeoutMs: number;
} {
  // The supervisor can wait for the running gateway to drain before it starts
  // the replacement. The CLI must give it the same window as the service.
  const timeoutMs = STOP_TIMEOUT_SEC * 1000;
  if (platform === 'darwin') {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const target = `gui/${uid}/${LAUNCHD_LABEL}`;
    return {
      argv: ['launchctl', 'kickstart', '-k', target],
      printable: `launchctl kickstart -k ${target}`,
      timeoutMs,
    };
  }
  const unit = `${SERVICE_NAME}.service`;
  return {
    argv: ['systemctl', '--user', 'restart', unit],
    printable: `systemctl --user restart ${unit}`,
    timeoutMs,
  };
}

/**
 * Il pid che sta servendo adesso, o `null` — mai un booleano. `offerGatewayRestart`
 * deve confrontare un pid PRIMA con un pid DOPO per sapere se un riavvio è
 * davvero successo; «gira qualcosa» non basta a rispondere. La stessa
 * domanda serve anche a `cli/gateway.ts` — un meccanismo solo, non due che
 * possono divergere.
 */
export function currentGatewayPid(home: string): number | null {
  const file = paths(home).db;
  if (!existsSync(file)) return null;
  const db = new DatabaseCtor(file, { readonly: true });
  try {
    return readGateway(db)?.pid ?? null;
  } finally {
    db.close();
  }
}

const DEFAULT_GATEWAY_VERIFY_ATTEMPTS = 8;

/** Stop polling when the observation deadline or the attempt limit is reached. */
export async function waitForGatewayPid(
  readPid: () => number | null | Promise<number | null>,
  before: number | null,
  opts: {
    attempts?: number | undefined;
    intervalMs?: number | undefined;
    deadline?: number | undefined;
    sleep?: ((ms: number) => Promise<void>) | undefined;
  } = {},
): Promise<number | null> {
  const attempts = opts.attempts ?? DEFAULT_GATEWAY_VERIFY_ATTEMPTS;
  const intervalMs = opts.intervalMs ?? 750;
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let pid = await readPid();
  for (let i = 0; i < attempts && (pid === null || pid === before); i++) {
    const waitMs =
      opts.deadline === undefined
        ? intervalMs
        : Math.min(intervalMs, opts.deadline - performance.now());
    if (waitMs <= 0) break;
    await sleep(waitMs);
    pid = await readPid();
  }
  return pid;
}

export type RestartVerdict = {
  restarted: boolean;
  line: string;
  observedBoot?: GatewayBootReadback | null;
};

export type GatewayRestartOptions = {
  restart?: (argv: string[], timeoutMs: number) => SpawnResult;
  readGatewayPid?: () => number | null;
  readGatewaySocketPid?: (timeoutMs: number) => Promise<number | null>;
  expectedSha?: string;
  readGatewayBoot?: (timeoutMs: number) => Promise<GatewayBootReadback | null>;
  sleep?: (ms: number) => Promise<void>;
  verifyAttempts?: number;
  verifyIntervalMs?: number;
};

/** One supervisor request and one observed replacement, shared by restart and update. */
export async function restartSupervisedGateway(
  home: string,
  request: ReturnType<typeof restartCommand>,
  opts: GatewayRestartOptions,
): Promise<RestartVerdict> {
  const { printable, argv, timeoutMs } = request;
  const readPid = opts.readGatewayPid ?? (() => currentGatewayPid(home));
  const readSocketPid =
    opts.readGatewaySocketPid ??
    (async (limit: number) => {
      const status = (await askRaw(home, { verb: 'status' }, limit)) as { pid?: number } | null;
      return status?.pid ?? null;
    });
  const readBoot = opts.readGatewayBoot ?? ((limit: number) => readGatewayBoot(home, limit));
  const expectedSha = opts.expectedSha;
  const expectedHome = expectedSha === undefined ? undefined : realishPath(home);
  let observedBoot: GatewayBootReadback | null = null;
  const restart = opts.restart ?? ((args, limit) => run(args[0]!, args.slice(1), home, limit));
  process.stderr.write(`${printable}\n`);
  const pidBefore = readPid();
  const deadline = performance.now() + timeoutMs;
  const command = restart(argv, timeoutMs);
  const intervalMs = Math.max(1, opts.verifyIntervalMs ?? 750);
  // The claim appears before the gateway can accept commands. Confirm the
  // same process on the control socket within the remaining service window.
  const now = performance.now();
  const attempts =
    opts.verifyAttempts ??
    (command.status === 0
      ? Math.ceil(Math.max(0, deadline - now) / intervalMs)
      : DEFAULT_GATEWAY_VERIFY_ATTEMPTS);
  const pollDeadline = command.status === 0 ? deadline : now + attempts * intervalMs;
  const pidAfter = await waitForGatewayPid(
    async () => {
      const claimed = readPid();
      if (claimed === null || claimed === pidBefore) return claimed;
      const limit = Math.min(intervalMs, pollDeadline - performance.now());
      if (limit <= 0) return null;
      if (expectedSha === undefined) {
        return (await readSocketPid(limit)) === claimed ? claimed : null;
      }
      const boot = await readBoot(limit);
      if (boot === null || boot.pid !== claimed || realishPath(boot.home) !== expectedHome) {
        return null;
      }
      if (readPid() !== claimed) return null;
      observedBoot = boot;
      return boot.ready && boot.verifiedBuild && boot.codeSha === expectedSha ? claimed : null;
    },
    pidBefore,
    { attempts, intervalMs, deadline: pollDeadline, sleep: opts.sleep },
  );
  const commandDetail = (command.stderr || command.stdout).trim();
  const verdict = restartVerdict({
    pidBefore,
    pidAfter,
    commandOk: command.status === 0,
    commandDetail,
  });
  if (expectedSha === undefined) return verdict;
  return {
    ...verdict,
    observedBoot,
    line: verdict.restarted
      ? `${verdict.line}\nGateway pronto sulla build ${expectedSha}.`
      : `Riavvio non confermato entro il tempo di attesa. ${unconfirmedBoot(expectedSha, observedBoot)}` +
        ' Controlla con `muffin gateway status`.' +
        (command.status === 0
          ? ''
          : `\n${commandDetail || 'Il supervisore ha segnalato un errore.'}`),
  };
}

function unconfirmedBoot(expectedSha: string, boot: GatewayBootReadback | null): string {
  const expected = `Build attesa ${expectedSha}.`;
  if (boot === null)
    return `${expected} Nessuna risposta dal nuovo gateway di questa installazione.`;
  if (!boot.verifiedBuild || boot.codeSha === null) {
    return `${expected} Il nuovo gateway non ha fornito una prova della propria build.`;
  }
  if (boot.codeSha !== expectedSha)
    return `${expected} L’ultima risposta indicava la build ${boot.codeSha}.`;
  return `${expected} Il gateway non ha ancora completato l’avvio.`;
}

/**
 * Le tre frasi diverse per tre esiti diversi — mai la stessa consolazione per
 * casi opposti. Misurato il 03/09/2026: tutte e tre le strade stampavano
 * «entra comunque al prossimo riavvio», compreso il caso in cui il gateway
 * era appena ripartito. La regola è quella della casa: il successo lo decide
 * lo STATO (un pid diverso da prima), mai l'exit status del comando che ha
 * appena mutato il supervisore.
 *
 * Funzione pura — decide il testo, non lo stampa — cosicché ogni esito abbia
 * un test che legge esattamente la frase e non un frammento di comportamento.
 */
export function restartVerdict(args: {
  pidBefore: number | null;
  pidAfter: number | null;
  commandOk: boolean;
  /** stderr/stdout del comando di riavvio, già scelto e già tagliato — mai vuoto quando il comando aveva qualcosa da dire (vedi `run`). */
  commandDetail: string;
}): RestartVerdict {
  const restarted = args.pidAfter !== null && args.pidAfter !== args.pidBefore;
  const chi = args.pidBefore === null ? 'nessun processo rilevato prima' : `pid ${args.pidBefore}`;
  if (restarted) {
    const base = `gateway riavviato — verificato: ${chi} → adesso serve pid ${args.pidAfter}.`;
    return {
      restarted: true,
      line: args.commandOk
        ? base
        : `${base}\nIl supervisore ha segnalato un errore. ${args.commandDetail || 'Nessun dettaglio disponibile.'}`,
    };
  }
  const lastSeen =
    args.pidAfter === null
      ? 'nessun nuovo gateway ha risposto sul socket'
      : `il registro riporta ancora il pid ${args.pidAfter}`;
  return {
    restarted: false,
    line:
      `Riavvio non confermato entro il tempo di attesa (${lastSeen}). Controlla con \`muffin gateway status\`.` +
      (args.commandOk ? '' : `\n${args.commandDetail || 'Il supervisore ha segnalato un errore.'}`),
  };
}

/**
 * Step 7 of the mandate, and the honesty the coordinator asked for on top of
 * it: declining the restart (or having nothing to restart) does not mean the
 * new code sits idle. It is already live on disk after the flip — the next
 * process start picks it up regardless, including one nobody asked for (a
 * crash under a supervisor that restarts on its own), and that is also when a
 * pending migration runs. Said once, every time an immediate restart did not
 * happen.
 */
export type GatewayRestartOffer =
  | { outcome: 'deferred' }
  | { outcome: 'verified' | 'unconfirmed'; verdict: RestartVerdict };

export async function offerGatewayRestart(
  home: string,
  opts: {
    yes: boolean;
    platform: NodeJS.Platform;
    promptFn?: typeof promptLine;
    /** Same injection seam `cli/doctor.ts` uses for `checkSupervisor` — real OS probes by default, overridden so a test never shells out to a real systemctl/launchctl. */
    supervisorProbes?: Partial<SupervisorProbes>;
    gatewayRunning?: boolean;
  } & GatewayRestartOptions,
): Promise<GatewayRestartOffer> {
  const promptFn = opts.promptFn ?? promptLine;
  const readGatewayPid = opts.readGatewayPid ?? (() => currentGatewayPid(home));
  const status = checkSupervisor(
    opts.platform,
    home,
    opts.gatewayRunning ?? readGatewayPid() !== null,
    {
      ...realSupervisorProbes(),
      ...opts.supervisorProbes,
    },
  );

  const carryOn = (): void => {
    process.stderr.write(
      `Il codice nuovo entra comunque al prossimo riavvio del processo` +
        (status.engaged
          ? ' — anche un crash: il supervisore lo fa ripartire da solo'
          : ' (repl o gateway, quando lo rilanci tu)') +
        ` — le migrazioni pendenti, se ce ne sono, girano a quel riavvio.\n`,
    );
  };

  if (!status.engaged) {
    process.stderr.write(`nessun gateway supervisionato: ${status.detail}\n  → ${status.remedy}\n`);
    carryOn();
    return { outcome: 'deferred' };
  }

  const command = restartCommand(opts.platform);
  const { printable } = command;
  const doRestart = async (): Promise<GatewayRestartOffer> => {
    const verdict = await restartSupervisedGateway(home, command, {
      ...opts,
      readGatewayPid,
    });
    process.stderr.write(`${verdict.line}\n`);
    if (!verdict.restarted && opts.expectedSha === undefined) carryOn();
    return { outcome: verdict.restarted ? 'verified' : 'unconfirmed', verdict };
  };

  if (opts.yes) {
    return doRestart();
  }

  const answer = await promptFn(
    '\nGateway supervisionato trovato. Riavvio ora così gira il codice nuovo? [Y/n] ',
  );
  if (answer === undefined) {
    process.stderr.write(`\nPer far girare il codice nuovo ora:\n  ${printable}\n`);
    carryOn();
    return { outcome: 'deferred' };
  }
  if (answer !== '' && !/^(y(es)?|s(i|ì)?)$/i.test(answer)) {
    process.stderr.write(`Va bene. Quando vuoi:\n  ${printable}\n`);
    carryOn();
    return { outcome: 'deferred' };
  }
  return doRestart();
}

function rollback(
  checkoutRoot: string,
  home: string,
  deps: UpdateDeps,
  steps: UpdateStep[],
): UpdateResult {
  /**
   * Accumulato **e** emesso, come `step` in `runUpdate` — e per una ragione
   * misurata il 06/09/2026 da `evals/install/ubuntu.sh`: questa funzione
   * accumulava soltanto, quindi `muffin update --rollback` stampava `✓
   * checkout`, poi la nota sul supervisore, e nel mezzo **niente**. Il flip
   * avveniva davvero — il launcher tornava indietro — ma l'unico passo che
   * quel comando esegue era l'unico che non si vedeva: chi lo lanciava non
   * poteva sapere a quale release fosse tornato, né distinguere «fatto» da
   * «non c'era nessuna release precedente». Due consumatori dello stesso
   * evento, non due elenchi che possono divergere.
   */
  const push = (name: string, detail: string, done = true): void => {
    const s = { name, done, detail };
    steps.push(s);
    deps.onStep?.(s);
  };
  const previous = readMarker(checkoutRoot, 'previous');
  if (!previous) {
    push(
      'rollback',
      'nessuna release precedente registrata — niente da cui tornare indietro',
      false,
    );
    return { steps, code: 1 };
  }
  const current = readMarker(checkoutRoot, 'current');

  const dbPath = paths(home).db;
  if (existsSync(dbPath)) {
    const readNewSchemaVersion = deps.readNewSchemaVersion ?? defaultReadNewSchemaVersion;
    const targetVersion = readNewSchemaVersion(releaseRootOf(previous.entry));
    if (targetVersion !== null) {
      const db = new DatabaseCtor(dbPath, { readonly: true });
      let have: number | null;
      try {
        have = schemaVersionOf(db);
      } finally {
        db.close();
      }
      if (have !== null && have > targetVersion) {
        push(
          'rollback',
          `il database è già a schema v${have}; il codice a cui torneresti (release ${previous.sha.slice(0, 7)}) arriva solo a v${targetVersion} ` +
            `e si rifiuterà di avviarsi (SchemaAheadError, guardia esistente in core/db/migrate.ts). ` +
            `Ripristina un backup preso PRIMA di quella migrazione (\`muffin restore <file> --yes\`), poi riprova il rollback.`,
          false,
        );
        return { steps, code: 1 };
      }
    }
  }

  const bindirs = deps.bindirs ?? defaultBindirs();
  const owned = findOwnedLaunchers(checkoutRoot, bindirs);
  for (const link of owned) atomicSymlink(previous.entry, link);
  // A rollback or its inverse cannot activate an earlier forward update notice.
  if (current) writeMarker(checkoutRoot, 'previous', { sha: current.sha, entry: current.entry });
  writeMarker(checkoutRoot, 'current', { sha: previous.sha, entry: previous.entry });
  push(
    'rollback',
    `tornato a ${previous.sha.slice(0, 7)} (${previous.entry})` +
      (owned.length > 0
        ? ` — launcher: ${owned.join(', ')}`
        : ' — nessun launcher trovato da flippare'),
  );
  return { steps, code: 0, installedSha: previous.sha, activated: true };
}

/**
 * The whole command, minus the interactive restart offer (kept separate in
 * `offerGatewayRestart` because it is the one genuinely async, human-facing
 * part — everything here is synchronous `spawnSync`/sqlite calls, which is
 * what makes it straightforward to test step by step).
 */
export function runUpdate(deps: UpdateDeps = {}): UpdateResult {
  const gitRunner = deps.git ?? git;
  const home = deps.home ?? paths().home;
  const moduleDir = deps.moduleDir ?? dirname(fileURLToPath(import.meta.url));
  const steps: UpdateStep[] = [];
  const step = (name: string, detail: string, done = true): void => {
    const s = { name, done, detail };
    steps.push(s);
    // Emesso **e** accumulato: `cmdUpdate` lo mostra mentre succede, e
    // `UpdateResult.steps` resta il riepilogo che i test leggono. Due consumatori
    // dello stesso evento, non due elenchi che possono divergere.
    deps.onStep?.(s);
  };
  const begin = (name: string): void => deps.onBegin?.(name);

  // A package can sit under a consumer's Git tree. Establish the running
  // module's repository before asking Git for its primary worktree.
  const checkoutRoot = updateCheckout(moduleDir, gitRunner);
  if (checkoutRoot === null) {
    step(
      'checkout',
      `Questa installazione non appartiene a un checkout Git di Muffin (${moduleDir}). ` +
        `Aggiorna a mano, o reinstalla da un checkout git.`,
      false,
    );
    return { steps, code: 1 };
  }
  step('checkout', checkoutRoot);

  if (deps.rollback) return rollback(checkoutRoot, home, deps, steps);

  const channel = deps.channel ?? DEFAULT_CHANNEL;
  const channelRef = `refs/remotes/origin/${channel}`;

  begin('fetch');
  const fetchRes = gitRunner(
    ['fetch', 'origin', `+refs/heads/${channel}:${channelRef}`],
    checkoutRoot,
  );
  if (fetchRes.status !== 0) {
    step(
      'fetch',
      `${fetchRes.stderr.trim() || 'git fetch fallito'}\n  → ${fetchFailureRemedy(fetchRes.stderr)}`,
      false,
    );
    return { steps, code: 1 };
  }
  const resolved = gitRunner(['rev-parse', channelRef], checkoutRoot);
  const abbreviated = gitRunner(['rev-parse', '--short', channelRef], checkoutRoot);
  const newSha = resolved.stdout.trim();
  const newShort = abbreviated.stdout.trim();
  const baseline = currentOrBootstrap(checkoutRoot, gitRunner);
  if (
    resolved.status !== 0 ||
    !isFullBuildSha(newSha) ||
    abbreviated.status !== 0 ||
    !/^[a-f0-9]{4,64}$/.test(newShort) ||
    !newSha.startsWith(newShort) ||
    !isFullBuildSha(baseline.marker.sha)
  ) {
    step('fetch', 'Non riesco a identificare con certezza le build da confrontare.', false);
    return { steps, code: 1 };
  }
  const behindRes = gitRunner(
    ['rev-list', '--count', `${baseline.marker.sha}..${newSha}`],
    checkoutRoot,
  );
  const behindText = behindRes.stdout.trim();
  const behind = Number(behindText);
  if (behindRes.status !== 0 || !/^\d+$/.test(behindText) || !Number.isSafeInteger(behind)) {
    step('fetch', 'Non riesco a confrontare la build installata con il canale.', false);
    return { steps, code: 1 };
  }

  /**
   * Il ramo davanti a questo canale, misurato — mai dedotto dal fatto che il
   * canale sia aggiornato. Un fetch del ramo a monte che fallisce non ferma
   * l'aggiornamento (non è il canale che si sta installando): rende la
   * distanza *ignota*, e `channelLagNote` lo dichiara invece di stampare zero.
   */
  const upstream = UPSTREAM_OF[channel];
  let ahead: number | null = null;
  if (upstream !== null) {
    const upstreamRef = `refs/remotes/origin/${upstream}`;
    if (
      gitRunner(['fetch', 'origin', `+refs/heads/${upstream}:${upstreamRef}`], checkoutRoot)
        .status === 0
    ) {
      const r = gitRunner(['rev-list', '--count', `${channelRef}..${upstreamRef}`], checkoutRoot);
      const n = Number(r.stdout.trim());
      if (r.status === 0 && Number.isFinite(n)) ahead = n;
    }
  }
  const lag = (): void => step('canale', channelLagNote({ channel, upstream, ahead }));

  const bootstrapNote = baseline.bootstrap
    ? " (nessuna release registrata ancora — confronto con l'HEAD di questo checkout)"
    : '';
  const unchanged =
    newSha === baseline.marker.sha
      ? `già aggiornato: origin/${channel} è alla stessa build ${newShort}`
      : `origin/${channel} è alla build precedente ${newShort}. Resta installata ${baseline.marker.sha.slice(0, 7)}.`;

  if (deps.dryRun) {
    step(
      'dry-run',
      behind === 0
        ? `${unchanged}${bootstrapNote}`
        : `dietro di ${behind} commit rispetto a origin/${channel} (${baseline.marker.sha.slice(0, 7)} → ${newShort})${bootstrapNote}`,
    );
    lag();
    return { steps, code: 0 };
  }

  step('fetch', `origin/${channel} a ${newShort}${bootstrapNote}`);

  if (deps.managed !== undefined) {
    if (!isUpdateRequestId(deps.managed.requestId)) return { steps, code: 1 };
    const managedLauncher = resolvedLauncherTarget(deps.managed.launcher);
    if (managedLauncher !== realishPath(baseline.marker.entry)) {
      step(
        'launcher',
        'Il servizio non punta più alla release verificata di questa installazione.',
        false,
      );
      return { steps, code: 1 };
    }
    deps.managed.beforeApply({
      previousSha: baseline.marker.sha,
      targetSha: behind === 0 ? baseline.marker.sha : newSha,
    });
  }

  if (behind === 0) {
    step('aggiornamento', unchanged);
    lag();
    return { steps, code: 0, installedSha: baseline.marker.sha, activated: false };
  }

  // An abandoned preparation cannot occupy a later explicit request's worktree.
  const releaseName =
    deps.managed === undefined ? newShort : `${newShort}-${deps.managed.requestId}`;
  const releaseDir = join(releasesDir(checkoutRoot), releaseName);
  if (existsSync(releaseDir)) {
    const previous = readMarker(checkoutRoot, 'previous');
    const target = realishPath(releaseDir);
    const retained = [baseline.marker, previous].some(
      (marker) => marker !== null && realishPath(releaseRootOf(marker.entry)) === target,
    );
    if (retained) {
      step(
        'release',
        'La release richiesta è già conservata per ripristino. Usa `muffin update --rollback` per tornare alla build precedente.',
        false,
      );
      return { steps, code: 1 };
    }
    if (gatewayMayUseRelease(home)) {
      step(
        'release',
        'La directory della release esiste e potrebbe essere ancora in uso. Ferma il gateway con `muffin gateway stop` prima di riprovare.',
        false,
      );
      return { steps, code: 1 };
    }
    // A stale attempt at the same sha (e.g. a prior run that died mid-build).
    gitRunner(['worktree', 'remove', '--force', releaseDir], checkoutRoot);
    rmSync(releaseDir, { recursive: true, force: true });
    gitRunner(['worktree', 'prune'], checkoutRoot);
  }
  mkdirSync(releasesDir(checkoutRoot), { recursive: true });
  begin('release');
  const addRes = gitRunner(['worktree', 'add', releaseDir, newSha], checkoutRoot);
  if (addRes.status !== 0) {
    step('release', `\`git worktree add\` fallito: ${addRes.stderr.trim()}`, false);
    return { steps, code: 1 };
  }
  step('release', `worktree creato in ${releaseDir} — il codice in esecuzione non è toccato`);

  const npmCi = deps.npmCi ?? defaultNpmCi;
  begin('npm ci');
  const ciRes = npmCi(releaseDir);
  if (ciRes.status !== 0) {
    gitRunner(['worktree', 'remove', '--force', releaseDir], checkoutRoot);
    rmSync(releaseDir, { recursive: true, force: true });
    step(
      'npm ci',
      `fallito nella release nuova — release cancellata, il codice in esecuzione NON è stato toccato.\n${tail(ciRes.stderr || ciRes.stdout)}`,
      false,
    );
    return { steps, code: 1 };
  }
  step('npm ci', 'compilato nella release nuova');

  const entry = join(releaseDir, 'dist', 'cli', 'main.js');
  try {
    chmodSync(entry, 0o755);
  } catch {
    // Se manca del tutto lo scoprirà lo smoke test giusto sotto.
  }
  const smokeTest = deps.smokeTest ?? defaultSmokeTest;
  begin('smoke test');
  const smokeRes = smokeTest(releaseDir);
  if (smokeRes.status !== 0) {
    gitRunner(['worktree', 'remove', '--force', releaseDir], checkoutRoot);
    rmSync(releaseDir, { recursive: true, force: true });
    step(
      'smoke test',
      `\`node dist/cli/main.js --help\` non è uscito 0 nella release nuova — release cancellata, niente toccato.\n${tail(smokeRes.stderr || smokeRes.stdout)}`,
      false,
    );
    return { steps, code: 1 };
  }
  const builtHead = gitRunner(['rev-parse', 'HEAD'], releaseDir);
  const tracked = gitRunner(['status', '--porcelain', '--untracked-files=no'], releaseDir);
  try {
    if (
      builtHead.status !== 0 ||
      builtHead.stdout.trim() !== newSha ||
      tracked.status !== 0 ||
      tracked.stdout.trim() !== ''
    ) {
      throw new Error('il sorgente compilato non corrisponde al commit richiesto');
    }
    writeInstalledBuildSha(dirname(dirname(entry)), newSha);
  } catch (error) {
    gitRunner(['worktree', 'remove', '--force', releaseDir], checkoutRoot);
    rmSync(releaseDir, { recursive: true, force: true });
    step(
      'smoke test',
      `Non riesco a verificare la build candidata. ${(error as Error).message}`,
      false,
    );
    return { steps, code: 1 };
  }
  step('smoke test', '`--help` risponde nella release nuova, prima di toccare qualunque cosa viva');

  const p = paths(home);
  const backup = deps.backup ?? backupNow;
  if (!existsSync(p.db)) {
    step('backup', `nessun database in ${p.db} — niente da salvare, procedo`);
  } else {
    try {
      const { file, bytes } = backup(p.db, join(home, 'backups'));
      step(
        'backup',
        `${file} (${(bytes / 1e6).toFixed(1)} MB) — copre il database (memoria/episodi, job, budget, l'indice del vault): ` +
          `NON copre i file sorgente del vault (${p.vault}), config.json, i segreti (${p.secrets}), né il root of trust (${p.rot})`,
      );
    } catch (e) {
      step('backup', e instanceof Error ? e.message : String(e), false);
      return { steps, code: 1 }; // niente rete sotto, niente flip
    }
  }

  const previousForMarker = currentOrBootstrap(checkoutRoot, gitRunner).marker;

  /**
   * Cosa è appena entrato. `--no-merges` perché in questo repository i merge
   * si chiamano «Merge pull request #NNN from …»: il titolo della slice è già
   * nel commit che quel merge porta, e ripeterlo raddoppierebbe l'elenco
   * dicendo meno. Il conteggio di riserva è `behind`, che è misurato sopra e
   * resta noto anche se `git log` non risponde.
   */
  const logRes = gitRunner(
    ['log', '--no-merges', '--format=%s', `${previousForMarker.sha}..${newSha}`],
    checkoutRoot,
  );
  const subjects =
    logRes.status === 0
      ? logRes.stdout
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l !== '')
      : null;
  // The new process consumes this only if both installed markers and its own
  // build agree. Persist first so an interruption after the flip can be recovered.
  let forwardFrom: string | undefined;
  try {
    prepareSoftwareUpdate(home, {
      previous: previousForMarker.sha,
      current: newSha,
      channel,
      count: behindRes.status === 0 && Number.isSafeInteger(behind) && behind >= 0 ? behind : null,
      subjects,
    });
    forwardFrom = previousForMarker.sha;
  } catch {
    step('avviso', 'non ho potuto preparare il riepilogo per il prossimo avvio', false);
  }

  const bindirs = deps.bindirs ?? defaultBindirs();
  const owned =
    deps.managed === undefined
      ? findOwnedLaunchers(checkoutRoot, bindirs)
      : [deps.managed.launcher];
  if (
    deps.managed !== undefined &&
    (resolvedLauncherTarget(deps.managed.launcher) !== realishPath(baseline.marker.entry) ||
      !sameMarker(previousForMarker, baseline.marker))
  ) {
    step('launcher', 'Il launcher del servizio è cambiato mentre preparavo la release.', false);
    return { steps, code: 1 };
  }
  const currentForMarker: ReleaseMarker = {
    sha: newSha,
    entry,
    ...(forwardFrom === undefined ? {} : { forwardFrom }),
  };
  deps.managed?.beforeFlip({
    launcher: deps.managed.launcher,
    previous: previousForMarker,
    previousBefore: readMarker(checkoutRoot, 'previous'),
    currentBefore: readMarker(checkoutRoot, 'current'),
    current: currentForMarker,
  });
  for (const link of owned) atomicSymlink(entry, link);
  writeMarker(checkoutRoot, 'previous', previousForMarker);
  writeMarker(checkoutRoot, 'current', currentForMarker);
  step(
    'flip',
    owned.length > 0
      ? `launcher aggiornati verso ${entry}: ${owned.join(', ')}`
      : `nessun launcher in PATH punta a questo checkout — .releases/current aggiornato comunque (${entry}); se lanci muffin da un altro punto, ripunta il link a mano`,
  );
  step('novità', arrivalsSummary({ subjects, fallbackCount: behind }));
  lag();

  const keepNames = new Set(
    [releaseName, releaseDirNameOf(checkoutRoot, previousForMarker)].filter(
      (x): x is string => x !== null,
    ),
  );
  if (gatewayMayUseRelease(home)) {
    step('pulizia', 'release precedenti conservate perché il gateway potrebbe ancora usarle');
  } else {
    const pruned = pruneOldReleases(checkoutRoot, keepNames, gitRunner);
    step(
      'pulizia',
      pruned.length > 0
        ? `release precedenti rimosse: ${pruned.join(', ')}`
        : 'niente da rimuovere',
    );
  }

  const readNewSchemaVersion = deps.readNewSchemaVersion ?? defaultReadNewSchemaVersion;
  step('schema', migrationsDetail(p.db, readNewSchemaVersion(releaseDir)));

  // Il routing che una release vecchia ha lasciato alla casa: stessa
  // riparazione di `muffin model`, sui modelli già configurati. Dopo lo step
  // `schema` e prima dei default: la config che riparte deve già essere sana.
  const rigaRouting = repairRoutingStep(home, deps.fetchJson);
  step('config routing', rigaRouting.text, rigaRouting.ok);

  // **I default della release nuova, portati in una casa vecchia.**
  //
  // Perche' qui e non altrove. `muffin update` e' l'unico momento in cui
  // esistono contemporaneamente le due cose che servono: una casa gia' viva, e
  // l'albero `defaults/` del codice **nuovo** — che sta in `releaseDir`, non
  // nel checkout, il quale dopo lo swing e' ancora indietro (vedi
  // `noteDopoLoSwing` due righe piu' sotto). Al boot sarebbe una scrittura in
  // un percorso che deve solo leggere, e su un verbo esplicito soltanto
  // dipenderebbe da qualcuno che si ricorda di digitarlo: e' esattamente cosi'
  // che le skill spedite non sono mai arrivate a casa dell'owner (03/09/2026,
  // il suo `defaults-manifest.json` elencava un file solo).
  //
  // Dopo lo swing e prima del riavvio, perche' il processo che riparte deve
  // gia' trovarsele: la sezione skill del prompt si assembla all'avvio.
  //
  // Sicuro per costruzione, non per attenzione: `reconcileDefaults` installa
  // **solo cio' che manca**, non scrive mai dentro `rot/` e non sostituisce
  // mai un file esistente — nemmeno uno adottabile, che resta un verbo
  // dell'owner. Un aggiornamento non deve poter riscrivere niente di suo.
  const riconciliato = reconcileDefaults(home, releaseDir);
  const rigaDefault = rigaRiconciliazione(riconciliato);
  step(
    'default',
    rigaDefault ?? "la casa ha gia' tutti i default che questa release spedisce",
    riconciliato.falliti.length === 0,
  );
  const identityLine = installedIdentityLine(releaseDir, home);
  if (identityLine !== null) step('identità', identityLine);

  // Le due conseguenze che il comando taceva — vedi `noteDopoLoSwing`. Lo stato
  // si legge qui, dallo stesso `gitRunner` di tutto il resto; la decisione sta
  // nella funzione pura.
  const headRes = gitRunner(['rev-parse', 'HEAD'], checkoutRoot);
  const checkoutSha =
    headRes.status === 0 && headRes.stdout.trim() !== '' ? headRes.stdout.trim() : null;
  const dietroRes =
    checkoutSha === null
      ? null
      : gitRunner(['rev-list', '--count', `${checkoutSha}..${newSha}`], checkoutRoot);
  for (const riga of noteDopoLoSwing({
    releaseSha: newSha,
    checkoutSha,
    behind: Number(dietroRes?.stdout.trim() || '0'),
    checkoutRoot,
  })) {
    step('dopo', riga);
  }

  return { steps, code: 0, installedSha: newSha, activated: true };
}

export const UPDATE_USAGE = `uso:
  muffin update [--dry-run] [--yes]     fetch del canale, costruisce una release
      [--channel main|dev]               affiancata (git worktree + npm ci),
                                         backup, poi scambio atomico del/i
                                         launcher — il gateway vivo resta sul
                                         codice vecchio finché non riparte
                                         --dry-run  quanto sei indietro, non tocca niente
                                         --yes      salta la domanda «riavvio ora?»
                                         --channel  da quale ramo leggere (default: main,
                                                    la linea promossa). Qualunque canale
                                                    scegli, il comando dice sempre quanti
                                                    commit ci sono sull'altro.
  muffin update --rollback [--yes]      torna alla release precedente (flip inverso)
`;

/**
 * Il nome del passo → cosa sta facendo, in italiano.
 *
 * Stessa distinzione di `toolPhrase` nel REPL: `npm ci` e' il nome di un
 * comando, «installo e compilo la release nuova» e' quello che sta succedendo —
 * ed e' il passo che da solo vale questa slice, perche' e' quello lungo.
 * Il nome grezzo resta il fallback: un passo senza frase e' un passo che si
 * legge lo stesso, non un errore.
 */
const UPDATE_PHRASE: Readonly<Record<string, string>> = {
  fetch: "guardo se c'e' qualcosa di nuovo",
  release: 'preparo la release nuova, senza toccare quella in esecuzione',
  'npm ci': 'installo e compilo la release nuova',
  'smoke test': 'provo che la release nuova risponda, prima di toccare qualunque cosa viva',
};

/**
 * Whether this process runs inside the experimental Muffin gateway image.
 *
 * The marker is baked into the image (`ENV MUFFIN_CONTAINER=1` in
 * `contrib/docker/Dockerfile`), not detected heuristically: checkout shape,
 * uid and mount points all have native lookalikes, and a wrong guess here
 * either blocks a working native update or offers a container procedure on a
 * native box. It steers only a help message (which procedure to print), never
 * authority: exporting the variable on a native install merely misdirects to
 * the Docker procedure, visibly and reversibly.
 */
export function runningInContainerImage(): boolean {
  return process.env.MUFFIN_CONTAINER === '1';
}

export async function cmdUpdate(argv: string[]): Promise<number> {
  let values: { 'dry-run'?: boolean; yes?: boolean; rollback?: boolean; channel?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'dry-run': { type: 'boolean' },
        yes: { type: 'boolean' },
        rollback: { type: 'boolean' },
        channel: { type: 'string' },
      },
      allowPositionals: false,
    }));
  } catch {
    process.stderr.write(UPDATE_USAGE);
    return 78;
  }

  // Inside the experimental Docker image there is nothing to update in place:
  // the code tree is baked into the image and root-owned, and the gateway has
  // no Docker socket by design (#765). Say the host-side procedure instead of
  // failing further down on git (no remote in the image) with a remedy about
  // deploy keys that does not apply in a container. This deliberately covers
  // every flag, rollback included: image rollback is also a host-side act.
  if (runningInContainerImage()) {
    process.stderr.write(
      'Questo Muffin gira dentro l\u2019immagine Docker sperimentale: `muffin update` qui non si applica ' +
        '(il codice è dentro l\u2019immagine, di root, e non si aggiorna sul posto).\n' +
        'Per aggiornare, sull\u2019host che ha il checkout e i file compose (procedura in contrib/docker/README.md, "Update"):\n' +
        '  git pull nel checkout e poi, da contrib/docker/, ./build.sh && docker compose up -d\n',
    );
    return 78;
  }

  // Un canale sconosciuto si ferma qui, non a `git fetch`: `+refs/heads/<x>`
  // con una `<x>` arbitraria darebbe l'errore di git, che parla di refspec e
  // non della manopola che l'utente ha girato.
  const requested = values.channel ?? DEFAULT_CHANNEL;
  if (!isChannel(requested)) {
    process.stderr.write(
      `canale sconosciuto: ${requested} — i canali sono ${CHANNELS.join(', ')}\n${UPDATE_USAGE}`,
    );
    return 78;
  }

  const home = paths().home;
  /**
   * Lo stesso oggetto del REPL, e per la stessa ragione: `npm ci` dentro la
   * release nuova prende decine di secondi durante i quali questo comando non
   * diceva niente. Senza TTY torna a essere una riga per passo, che e' esatta-
   * mente il vecchio comportamento — quindi uno script che legge questo output
   * legge gli stessi byte di prima.
   */
  const style = styleFor(process.stderr);
  process.stderr.write(`${style.header('muffin update')}\n`);
  const status = makeStatusLine(
    (text) => process.stderr.write(text),
    process.stderr.isTTY === true,
  );
  const update = (): UpdateResult =>
    runUpdate({
      home,
      channel: requested,
      dryRun: values['dry-run'] ?? false,
      rollback: values.rollback ?? false,
      onBegin: (name) => status.show(`${UPDATE_PHRASE[name] ?? name}…`),
      onStep: (s) => status.line(`${s.done ? '✓' : '!'} ${s.name.padEnd(14)} ${s.detail}`),
    });
  let release: (() => void) | undefined;
  try {
    if (!values['dry-run']) release = await acquireUpdateLifecycle();
    const result = update();
    status.stop();
    if (result.code !== 0 || values['dry-run']) return result.code;

    if (!result.activated) {
      process.stderr.write(
        'Usa `muffin gateway status` per controllare il processo in esecuzione.\n',
      );
      return 0;
    }
    if (result.installedSha === undefined) return 1;
    const restart = await offerGatewayRestart(home, {
      yes: values.yes ?? false,
      platform: process.platform,
      expectedSha: result.installedSha,
    });
    return restart.outcome === 'unconfirmed' ? 1 : 0;
  } catch (error) {
    status.stop();
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  } finally {
    release?.();
  }
}
