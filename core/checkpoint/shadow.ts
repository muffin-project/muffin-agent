import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { tightenPrivateFile } from '../config/private-fs.js';
import { realishPath, relativePathEscapes } from '../config/workspace.js';
import { acquireSqliteMutex } from '../lock/sqlite-mutex.js';

/**
 * Git ombra: un checkpoint del workspace prima che qualcosa lo cambi
 * (agentic-foundations §3.9, ADR-0067).
 *
 * **Perché esiste accanto al journal per-file.** `UndoJournal` fotografa il file
 * che `fs_write` sta per toccare, perché il tool sa quale è. Un comando di shell
 * no: `rm -rf build && ./gen.sh` può toccare qualunque cosa nel workspace, e il
 * journal non ha niente da dire. Un git ombra — `GIT_DIR` nostro, `GIT_WORK_TREE`
 * il workspace — fotografa **l'albero**, quindi copre anche ciò che fanno i
 * comandi, che è il punto debole dichiarato di Claude Code.
 *
 * **Non è il repo dell'owner.** Il `GIT_DIR` sta sotto `~/.muffin/checkpoints/`,
 * fuori dal workspace e fuori da ogni scrittura del sandbox. Niente di ciò che
 * sta nel workspace può dire a questo git cosa fare: ogni invocazione azzera
 * config di sistema e globale, hook (`core.hooksPath=/dev/null`), fsmonitor,
 * e `info/attributes` spegne filtri, conversioni di a-capo e `ident` che un
 * `.gitattributes` del workspace volesse imporre. Gli hook del repo dell'owner
 * non girano mai da qui, e il `.git` dell'owner non viene letto né scritto.
 *
 * **Limiti dichiarati, mai silenziosi.** Un file oltre `maxFileBytes` non entra
 * nel checkpoint (e il risultato lo dice); il `.gitignore` del workspace **non**
 * conta (un comando che cancella `.env` si disfa come uno che cancella `src/`); un workspace oltre `maxTotalBytes` o
 * `maxFiles` non si fotografa affatto (`ok: false`, `too_large`) invece di
 * riempire il disco. Fuori restano `.git`, `node_modules`, e i repo annidati
 * sono un gitlink (il loro contenuto non è coperto: è il lavoro di S7).
 *
 * **Un checkpoint che non si può prendere si dice.** Il chiamante riceve
 * `{ ok: false, reason }` e decide (oggi: avvisa il modello; con l'auto-allow di
 * S3, il comando torna a chiedere).
 */

export type CheckpointLimits = {
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
  /** Quanti giorni si tiene un turno prima di essere dimenticato. */
  retentionDays: number;
  /** Tetto ai turni tenuti: i più vecchi saltano per primi. */
  maxTurns: number;
};

export const DEFAULT_LIMITS: CheckpointLimits = {
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxFiles: 100_000,
  retentionDays: 30,
  maxTurns: 300,
};

export type CheckpointCause = 'pre-turn' | 'pre-exec';

export type CheckpointOutcome =
  | {
      ok: true;
      sha: string;
      /** Falso quando il turno aveva già un checkpoint (o l'albero era identico). */
      created: boolean;
      /** File lasciati fuori per il tetto di dimensione, per nome. */
      skipped: string[];
      /**
       * Paths the checkpoint does not cover (nested repos, node_modules,
       * unreadable or non-file entries, oversized files). Non-empty means
       * coverage is incomplete: an auto-allow must not ride on this
       * checkpoint (#1339) — the caller asks instead.
       */
      omitted: string[];
    }
  | { ok: false; reason: 'git_unavailable' | 'too_large' | 'git_failed'; detail: string };

/**
 * Directory metadata git cannot record: empty directories and directory
 * modes (#1339 judge fix). `path` is relative to the root, '' is the root
 * itself. Recorded in the manifest beside the tree and restored after
 * `read-tree`; a record without it is incomplete coverage, never a
 * silent complete checkpoint.
 */
export type DirectoryMeta = { path: string; mode: number };

type TurnRecord = {
  at: string;
  /** Lo stato **prima del primo effetto** del turno: è dove porta l'undo. */
  first: string;
  /** Paths in the workspace omitted from the first tree, besides fixed exclusions. */
  omitted?: string[];
  /** Every covered directory (empty ones included) with its mode. */
  directories?: DirectoryMeta[];
  /** Covered files whose mode git cannot represent (not 0644/0755). */
  fileModes?: DirectoryMeta[];
  calls: { callId: string; cause: CheckpointCause; sha: string; at: string }[];
};

type Manifest = { root: string; turns: Record<string, TurnRecord>; lastGcAt?: string };

const ALWAYS_EXCLUDED = ['.git', 'node_modules'] as const;

type RestoreCompanion = {
  paths: readonly string[];
  saveSafety: (paths: ReadonlySet<string>) => string | null;
};

function projectId(realRoot: string): string {
  return createHash('sha256').update(realRoot).digest('hex').slice(0, 16);
}

function snapshotRef(turnId: string, sha: string): string {
  const turn = createHash('sha256').update(turnId).digest('hex');
  return `refs/muffin-checkpoints/${turn}/${sha}`;
}

export type GitRunner = (
  args: string[],
  opts: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const realGit: GitRunner = (args, opts) =>
  new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        shell: false,
      },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof (error as NodeJS.ErrnoException).code === 'number'
              ? ((error as NodeJS.ErrnoException).code as unknown as number)
              : (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? 127
                : 1;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

export class CheckpointStore {
  readonly dir: string;
  private readonly gitDir: string;
  private readonly realRoot: string;

  constructor(
    baseDir: string,
    workRoot: string,
    private readonly opts: {
      limits?: Partial<CheckpointLimits>;
      now?: () => Date;
      git?: GitRunner;
      lockWaitMs?: number;
    } = {},
  ) {
    this.realRoot = realpathSync(workRoot);
    this.dir = join(baseDir, projectId(this.realRoot));
    this.gitDir = join(this.dir, 'git');
  }

  /** The exact root this store checkpoints (realpath). */
  get root(): string {
    return this.realRoot;
  }

  private get limits(): CheckpointLimits {
    return { ...DEFAULT_LIMITS, ...this.opts.limits };
  }

  private now(): Date {
    return (this.opts.now ?? (() => new Date()))();
  }

  /** Serialize the shadow manifest, index and refs across processes. */
  private async withLock<T>(fn: () => Promise<T>, unavailable?: (detail: string) => T): Promise<T> {
    let release: () => void;
    try {
      release = await acquireSqliteMutex(
        join(this.dir, 'operation-lock.sqlite'),
        'il git ombra è ancora occupato',
        this.opts.lockWaitMs,
      );
    } catch (error) {
      if (unavailable === undefined) throw error;
      return unavailable(error instanceof Error ? error.message : String(error));
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private tryLock<T>(fn: () => Promise<T>): Promise<T | Extract<CheckpointOutcome, { ok: false }>> {
    return this.withLock<T | Extract<CheckpointOutcome, { ok: false }>>(fn, (detail) =>
      failed(detail, 1),
    );
  }

  private env(): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? '',
      LANG: 'C',
      LC_ALL: 'C',
      HOME: this.dir,
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.realRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 'muffin',
      GIT_AUTHOR_EMAIL: 'muffin@checkpoint.invalid',
      GIT_COMMITTER_NAME: 'muffin',
      GIT_COMMITTER_EMAIL: 'muffin@checkpoint.invalid',
    };
  }

  private async git(args: string[], timeoutMs = 120_000) {
    const run = this.opts.git ?? realGit;
    return run(
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.safecrlf=false',
        '-c',
        'core.quotepath=off',
        '-c',
        'core.symlinks=true',
        '-c',
        'gc.auto=0',
        '-c',
        'advice.addEmbeddedRepo=false',
        '-c',
        'protocol.allow=never',
        ...args,
      ],
      { env: this.env(), cwd: this.realRoot, timeoutMs },
    );
  }

  private manifestPath(): string {
    return join(this.dir, 'manifest.json');
  }

  private readManifest(): Manifest {
    try {
      const m = JSON.parse(readFileSync(this.manifestPath(), 'utf8')) as Manifest;
      if (typeof m.turns === 'object' && m.turns !== null) return m;
    } catch {
      // Assente o illeggibile: si riparte da vuoto, e i ref restano la verità.
    }
    return { root: this.realRoot, turns: {} };
  }

  private writeManifest(m: Manifest): void {
    const tmp = `${this.manifestPath()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(m, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    tightenPrivateFile(tmp);
    renameSync(tmp, this.manifestPath());
    tightenPrivateFile(this.manifestPath());
  }

  private async ensureInit(): Promise<{ ok: true } | Extract<CheckpointOutcome, { ok: false }>> {
    if (!existsSync(join(this.gitDir, 'HEAD'))) {
      const r = await this.git(['init', '-q'], 30_000);
      if (r.code !== 0) return failed(r.stderr, r.code);
    }
    const info = join(this.gitDir, 'info');
    mkdirSync(info, { recursive: true });
    // Spegne ciò che un `.gitattributes` del workspace potrebbe imporre: la
    // precedenza di `info/attributes` è la più alta.
    writeFileSync(
      join(info, 'attributes'),
      '* -text -filter -ident -diff -merge -working-tree-encoding\n',
    );
    return { ok: true };
  }

  /**
   * Cammina il workspace per contare e per nominare i file troppo grossi.
   * Non segue symlink e non entra in `ALWAYS_EXCLUDED`.
   */
  private scan():
    | {
        files: number;
        bytes: number;
        big: string[];
        omitted: string[];
        directories: DirectoryMeta[];
        fileModes: DirectoryMeta[];
      }
    | { tooMany: true } {
    const { maxFiles, maxFileBytes } = this.limits;
    let files = 0;
    let bytes = 0;
    const big: string[] = [];
    const omitted: string[] = [];
    const directories: DirectoryMeta[] = [
      { path: '', mode: statSync(this.realRoot).mode & 0o7777 },
    ];
    const fileModes: DirectoryMeta[] = [];
    const walk = (dir: string): boolean => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        omitted.push(relative(this.realRoot, dir));
        return true;
      }
      for (const name of names) {
        const full = join(dir, name);
        if ((ALWAYS_EXCLUDED as readonly string[]).includes(name)) {
          // The root `.git` is excluded by design and deny-written by the
          // coding lane, so it is not incomplete coverage. Everything else
          // excluded — node_modules at any depth, a nested `.git` — is
          // writable tree the checkpoint cannot undo: name it as omitted.
          if (!(name === '.git' && dir === this.realRoot)) {
            omitted.push(relative(this.realRoot, full));
          }
          continue;
        }
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(full);
        } catch {
          omitted.push(relative(this.realRoot, full));
          continue;
        }
        if (st.isDirectory()) {
          if (existsSync(join(full, '.git'))) {
            omitted.push(relative(this.realRoot, full)); // gitlink, non contenuto
            continue;
          }
          // Git records neither empty directories nor directory modes:
          // the manifest does, or /annulla could not undo their loss.
          directories.push({ path: relative(this.realRoot, full), mode: st.mode & 0o7777 });
          if (!walk(full)) return false;
        } else if (st.isFile()) {
          files += 1;
          if (files > maxFiles) return false;
          // Git stores only the exec bit: a mode it cannot represent
          // (0600, 0664, setuid…) is recorded for restore, by name.
          const mode = st.mode & 0o7777;
          if (mode !== 0o644 && mode !== 0o755) {
            fileModes.push({ path: relative(this.realRoot, full), mode });
          }
          // Un file oltre il tetto non entra nel checkpoint, quindi non pesa nel totale.
          if (st.size > maxFileBytes) big.push(relative(this.realRoot, full));
          else bytes += st.size;
        } else if (!st.isSymbolicLink()) {
          omitted.push(relative(this.realRoot, full));
        }
      }
      return true;
    };
    return walk(this.realRoot)
      ? { files, bytes, big, omitted, directories, fileModes }
      : { tooMany: true };
  }

  /** `git add -A` con i tetti applicati: l'albero risultante, o il motivo per cui non si può. */
  private async stage(): Promise<
    | {
        ok: true;
        tree: string;
        skipped: string[];
        omitted: string[];
        directories: DirectoryMeta[];
        fileModes: DirectoryMeta[];
      }
    | Extract<CheckpointOutcome, { ok: false }>
  > {
    const init = await this.ensureInit();
    if (!init.ok) return init;
    const scan = this.scan();
    if ('tooMany' in scan)
      return {
        ok: false,
        reason: 'too_large',
        detail: `oltre ${this.limits.maxFiles} file nel workspace`,
      };
    if (scan.bytes > this.limits.maxTotalBytes)
      return {
        ok: false,
        reason: 'too_large',
        detail: `workspace oltre ${Math.round(this.limits.maxTotalBytes / 1024 / 1024)} MB`,
      };
    // Né il `.gitignore` del workspace né altro decide cosa entra: un comando
    // che cancella `.env` o `dist/` (ignorati) deve poter essere disfatto come
    // uno che cancella `src/`. Quindi `add -f`, e i soli esclusi sono quelli
    // nominati qui — per pathspec, che `-f` non scavalca, e non per
    // `info/exclude`, che `-f` scavalcherebbe.
    const bigSpecs = scan.big.map((f) => `:(exclude,literal)${f}`);
    const pathspecs = [
      '.',
      ...ALWAYS_EXCLUDED.flatMap((n) => [`:(exclude,glob)**/${n}`, `:(exclude,glob)**/${n}/**`]),
      ...bigSpecs,
    ];
    const specFile = join(this.dir, 'pathspec');
    writeFileSync(specFile, `${pathspecs.join('\0')}\0`);
    // Un file già tracciato che ha superato il tetto esce dall'indice.
    if (scan.big.length > 0) {
      const bigFile = join(this.dir, 'pathspec-big');
      writeFileSync(bigFile, `${scan.big.map((f) => `:(literal)${f}`).join('\0')}\0`);
      const rm = await this.git([
        'rm',
        '--cached',
        '-f',
        '-q',
        '--ignore-unmatch',
        `--pathspec-from-file=${bigFile}`,
        '--pathspec-file-nul',
      ]);
      if (rm.code !== 0) return failed(rm.stderr, rm.code);
    }
    const add = await this.git([
      'add',
      '-A',
      '-f',
      `--pathspec-from-file=${specFile}`,
      '--pathspec-file-nul',
    ]);
    if (add.code !== 0) return failed(add.stderr, add.code);
    const tree = await this.git(['write-tree']);
    if (tree.code !== 0) return failed(tree.stderr, tree.code);
    return {
      ok: true,
      tree: tree.stdout.trim(),
      skipped: scan.big,
      omitted: [...scan.omitted, ...scan.big],
      directories: scan.directories,
      fileModes: scan.fileModes,
    };
  }

  /**
   * Prima di un effetto. Il primo del turno prende il checkpoint «pre-turno»;
   * un `pre-exec` ne prende uno anche dopo (l'albero identico non crea un
   * commit nuovo). Gli altri effetti dello stesso turno riusano il primo.
   */
  before(info: {
    turnId: string;
    callId: string;
    cause: CheckpointCause;
    mayStartTurn: boolean;
  }): Promise<CheckpointOutcome> {
    return this.tryLock<CheckpointOutcome>(async () => {
      const manifest = this.readManifest();
      const existing = manifest.turns[info.turnId];
      if (existing === undefined && info.mayStartTurn !== true)
        return failed('manca il checkpoint prima del primo effetto del turno', 1);
      if (existing !== undefined && info.cause === 'pre-turn')
        return {
          ok: true,
          sha: existing.first,
          created: false,
          skipped: [],
          omitted: [
            ...(existing.omitted ?? ['(copertura non registrata)']),
            ...(existing.directories === undefined ? ['(directory e mode non registrati)'] : []),
          ],
        };
      const staged = await this.stage();
      if (!staged.ok) return staged;
      const sha = await this.commitTree(staged.tree, info.turnId, info.cause);
      if (!sha.ok) return sha;
      const at = this.now().toISOString();
      const record: TurnRecord = existing ?? {
        at,
        first: sha.sha,
        omitted: staged.omitted,
        directories: staged.directories,
        fileModes: staged.fileModes,
        calls: [],
      };
      record.calls.push({ callId: info.callId, cause: info.cause, sha: sha.sha, at });
      manifest.turns[info.turnId] = record;
      this.writeManifest(manifest);
      return {
        ok: true,
        sha: sha.sha,
        created: sha.created,
        skipped: staged.skipped,
        omitted: [
          ...staged.omitted,
          ...(record.directories === undefined ? ['(directory e mode non registrati)'] : []),
        ],
      };
    });
  }

  private async commitTree(
    tree: string,
    turnId: string,
    cause: string,
  ): Promise<
    { ok: true; sha: string; created: boolean } | Extract<CheckpointOutcome, { ok: false }>
  > {
    // Albero identico a un checkpoint già preso: nessun commit nuovo.
    const manifest = this.readManifest();
    const last = Object.values(manifest.turns)
      .flatMap((t) => t.calls)
      .sort((a, b) => (a.at < b.at ? 1 : -1))[0];
    if (last !== undefined) {
      const lastTree = await this.git(['rev-parse', `${last.sha}^{tree}`]);
      if (lastTree.code === 0 && lastTree.stdout.trim() === tree) {
        return this.pinSnapshot(turnId, last.sha, false);
      }
    }
    const commit = await this.git([
      'commit-tree',
      tree,
      '-m',
      `muffin checkpoint ${cause} ${turnId}`,
    ]);
    if (commit.code !== 0) return failed(commit.stderr, commit.code);
    return this.pinSnapshot(turnId, commit.stdout.trim(), true);
  }

  // Each manifest snapshot is a separate commit. Pin each one so Git's
  // garbage collector can still reach the first snapshot of a retained turn.
  private async pinSnapshot(turnId: string, sha: string, created: boolean) {
    const ref = await this.git(['update-ref', snapshotRef(turnId, sha), sha]);
    return ref.code === 0 ? ({ ok: true, sha, created } as const) : failed(ref.stderr, ref.code);
  }

  private async dropSnapshotRefs(turnId: string, record: TurnRecord): Promise<void> {
    const snapshots = new Set([record.first, ...record.calls.map((call) => call.sha)]);
    for (const sha of snapshots) {
      await this.git(['update-ref', '-d', snapshotRef(turnId, sha)]);
    }
  }

  /** I turni che hanno un checkpoint, dal più recente. */
  turns(): { turnId: string; at: string; calls: number }[] {
    return Object.entries(this.readManifest().turns)
      .map(([turnId, t]) => ({ turnId, at: t.at, calls: t.calls.length }))
      .sort((a, b) => (a.at === b.at ? (a.turnId < b.turnId ? 1 : -1) : a.at < b.at ? 1 : -1));
  }

  has(turnId: string): boolean {
    return this.readManifest().turns[turnId] !== undefined;
  }

  callIds(turnId: string): string[] {
    return (this.readManifest().turns[turnId]?.calls ?? []).map((c) => c.callId);
  }

  /**
   * Paths absent from a covered tree may have been absent before the turn.
   * They must still use that tree, rather than a mid-turn per-file copy.
   */
  private journalPathsFor(
    paths: readonly string[],
    baseline: TurnRecord,
    currentOmissions: readonly string[],
  ): { ok: true; paths: Set<string> } | { ok: false; detail: string } {
    const journalOnly = new Set<string>();
    const outside = (rel: string) => isAbsolute(rel) || relativePathEscapes(rel);
    for (const path of paths) {
      let rel: string;
      try {
        // The journal can carry an absolute alias such as macOS /var. Resolve
        // its parents, but keep the final entry: Git records a symlink itself.
        rel = relative(this.realRoot, join(realishPath(dirname(path)), basename(path)));
        if (outside(rel)) {
          // A legacy alias may enter the root before a replaced child directory
          // points back outside. Such a path must not use the external journal.
          for (let parent = dirname(path); ; parent = dirname(parent)) {
            if (
              !outside(relative(this.realRoot, parent)) ||
              !outside(relative(this.realRoot, realishPath(parent)))
            ) {
              return { ok: false, detail: `il percorso ${path} ora esce dal workspace` };
            }
            if (dirname(parent) === parent) break;
          }
        }
      } catch {
        return { ok: false, detail: `non posso risolvere la copertura di ${path}` };
      }
      if (outside(rel)) {
        journalOnly.add(path);
        continue;
      }
      const fixed = rel
        .split(sep)
        .some((part) => (ALWAYS_EXCLUDED as readonly string[]).includes(part));
      if (fixed) {
        journalOnly.add(path);
        continue;
      }
      if (baseline.omitted === undefined)
        return { ok: false, detail: `il checkpoint non documenta la copertura di ${rel}` };
      const omits = (entries: readonly string[]) =>
        entries.some((entry) => entry === '' || entry === rel || rel.startsWith(`${entry}${sep}`));
      const before = omits(baseline.omitted);
      const now = omits(currentOmissions);
      if (before !== now)
        return { ok: false, detail: `la copertura del checkpoint è cambiata per ${rel}` };
      if (before) journalOnly.add(path);
    }
    return { ok: true, paths: journalOnly };
  }

  private async changesForRestore(
    baseline: TurnRecord,
    current: {
      tree: string;
      omitted: string[];
      directories: DirectoryMeta[];
      fileModes: DirectoryMeta[];
    },
  ): Promise<{ ok: true; changes: string[]; partial: string[] } | { ok: false; detail: string }> {
    const omitted = new Set(
      [...(baseline.omitted ?? []), ...current.omitted].map((path) => path.split(sep).join('/')),
    );
    const diff = await this.git([
      'diff-tree',
      '-r',
      '--name-status',
      '-z',
      '--no-renames',
      current.tree,
      baseline.first,
    ]);
    if (diff.code !== 0) {
      return { ok: false, detail: diff.stderr.trim().slice(0, 300) || 'diff-tree' };
    }
    // A path absent from the baseline because of an omission is not evidence
    // that undo may delete it. Replacing a parent would also touch the omission.
    const omittedParents = new Set<string>();
    for (const path of omitted) {
      for (
        let parent = posix.dirname(path);
        parent !== '.' && parent !== '/';
        parent = posix.dirname(parent)
      ) {
        omittedParents.add(parent);
      }
    }
    const entries = diff.stdout.split('\0');
    const changes: string[] = [];
    for (let i = 0; i + 1 < entries.length; i += 2) {
      const status = entries[i];
      const path = entries[i + 1] as string;
      if (baseline.omitted === undefined && status === 'D') {
        return {
          ok: false,
          detail: 'il checkpoint non documenta la copertura di un percorso da rimuovere',
        };
      }
      const label = /\p{Cc}/u.test(path) ? JSON.stringify(path) : path;
      const conflict = {
        ok: false as const,
        detail: `il ripristino toccherebbe il percorso escluso ${label}`,
      };
      if (omitted.has('') || omittedParents.has(path)) return conflict;
      for (let entry = path; entry !== '.' && entry !== '/'; entry = posix.dirname(entry)) {
        if (omitted.has(entry)) return conflict;
      }
      changes.push(
        `${status === 'A' ? 'rimesso' : status === 'D' ? 'tolto' : 'ripristinato'}: ${label}`,
      );
    }
    const partial: string[] = [];
    if (baseline.directories === undefined) {
      // A legacy checkpoint: directory metadata was never recorded.
      // Declared in the changes the owner confirms, and `before()` marks
      // such a record incomplete so no new command auto-allows on it —
      // but undoing the files it does cover still completes, instead of
      // leaving copies that can never be dropped.
      changes.push(
        '! directory e mode non registrati in questo checkpoint: cartelle vuote e mode non sono ripristinabili',
      );
    } else {
      const beforeDirs = new Map(baseline.directories.map((d) => [d.path, d.mode]));
      const nowDirs = new Map(current.directories.map((d) => [d.path, d.mode]));
      for (const [path, mode] of beforeDirs) {
        if (path === '') {
          if (nowDirs.get('') !== mode) changes.push('mode cartella ripristinato: .');
          continue;
        }
        const label = /\p{Cc}/u.test(path) ? JSON.stringify(path) : path;
        if (!nowDirs.has(path)) changes.push(`rimessa cartella: ${label}`);
        else if (nowDirs.get(path) !== mode) changes.push(`mode cartella ripristinato: ${label}`);
      }
      for (const path of nowDirs.keys()) {
        if (path === '' || beforeDirs.has(path)) continue;
        const label = /\p{Cc}/u.test(path) ? JSON.stringify(path) : path;
        const holdsOmitted = [...omitted].some(
          (entry) => entry === path || entry.startsWith(`${path}/`),
        );
        if (holdsOmitted) {
          partial.push(`la cartella ${label} resta: contiene percorsi esclusi dal checkpoint`);
        } else {
          changes.push(`tolta cartella: ${label}`);
        }
      }
      const beforeModes = new Map((baseline.fileModes ?? []).map((d) => [d.path, d.mode]));
      const nowModes = new Map(current.fileModes.map((d) => [d.path, d.mode]));
      for (const path of new Set([...beforeModes.keys(), ...nowModes.keys()])) {
        if (beforeModes.get(path) !== nowModes.get(path)) {
          const label = /\p{Cc}/u.test(path) ? JSON.stringify(path) : path;
          changes.push(`mode file ripristinato: ${label}`);
        }
      }
    }
    return { ok: true, changes, partial };
  }

  /**
   * Recreate baseline directories (empty ones included), remove added
   * ones that end up empty, and put directory/file modes back. Anything
   * that cannot be done is named in `partial` — never silently dropped.
   * Paths come from our own manifest, but are still containment-checked:
   * a hand-edited manifest must not chmod outside the root.
   */
  private applyDirectoryMeta(
    baseline: TurnRecord,
    current: { directories: DirectoryMeta[] },
  ): string[] {
    const partial: string[] = [];
    if (baseline.directories === undefined) return []; // declared in changes
    const safe = (rel: string): string | undefined => {
      if (rel === '') return this.realRoot;
      if (isAbsolute(rel) || rel.split(sep).includes('..')) return undefined;
      const full = join(this.realRoot, rel);
      const back = relative(this.realRoot, full);
      return back === '' || !relativePathEscapes(back) ? full : undefined;
    };
    /**
     * Every ancestor of `rel` that exists must be a real directory whose
     * realpath stays inside the root. A parent replaced by a symlink —
     * `a -> /elsewhere`, restoring `a/b` — would otherwise carry
     * mkdir/chmod/rmdir/file-mode writes outside the root while the
     * lexical path still looks contained. A missing ancestor is fine:
     * mkdir recreates it under the checked prefix. Anything else is a
     * declared partial, never a followed link.
     */
    const ancestorsContained = (rel: string): boolean => {
      if (rel === '') return true;
      let current = this.realRoot;
      for (const part of rel.split(sep).slice(0, -1)) {
        current = join(current, part);
        const st = lstatSync(current, { throwIfNoEntry: false });
        if (st === undefined) return true;
        if (!st.isDirectory()) return false;
        let real: string;
        try {
          real = realpathSync(current);
        } catch {
          return false;
        }
        if (relativePathEscapes(relative(this.realRoot, real))) return false;
      }
      return true;
    };
    const depth = (path: string) => (path === '' ? 0 : path.split(sep).length);
    const baselineDirs = [...baseline.directories].sort((a, b) => depth(a.path) - depth(b.path));
    for (const dir of baselineDirs) {
      if (dir.path === '') continue;
      const full = safe(dir.path);
      if (full === undefined) {
        partial.push(`cartella non ripristinata (percorso fuori radice): ${dir.path}`);
        continue;
      }
      if (!ancestorsContained(dir.path)) {
        partial.push(
          `cartella non rimessa (un genitore è un collegamento fuori radice): ${dir.path}`,
        );
        continue;
      }
      try {
        const existing = lstatSync(full, { throwIfNoEntry: false });
        if (existing !== undefined && !existing.isDirectory()) {
          // A symlink/file where the directory was: never follow it out
          // of the root with mkdir/chmod.
          partial.push(`cartella non rimessa (ora è un collegamento o file): ${dir.path}`);
          continue;
        }
        mkdirSync(full, { recursive: true });
      } catch {
        partial.push(`cartella non rimessa: ${dir.path}`);
      }
    }
    const baselinePaths = new Set(baseline.directories.map((d) => d.path));
    const added = current.directories
      .filter((d) => d.path !== '' && !baselinePaths.has(d.path))
      .sort((a, b) => depth(b.path) - depth(a.path));
    for (const dir of added) {
      const full = safe(dir.path);
      if (full === undefined) continue;
      if (!ancestorsContained(dir.path)) {
        // `a` is a symlink again after read-tree: rmdir `a/b` would remove
        // the directory outside the root it points at.
        partial.push(`la cartella ${dir.path} resta: un genitore è un collegamento fuori radice`);
        continue;
      }
      try {
        rmdirSync(full);
      } catch {
        // Still holds something the checkpoint does not cover (or is
        // already gone): declared when it is still there.
        if (existsSync(full)) partial.push(`la cartella ${dir.path} resta: non è vuota`);
      }
    }
    for (const dir of [...baselineDirs].reverse()) {
      const full = safe(dir.path);
      if (full === undefined) continue;
      if (!ancestorsContained(dir.path)) {
        partial.push(
          `mode cartella non ripristinato (un genitore è un collegamento fuori radice): ${dir.path}`,
        );
        continue;
      }
      try {
        const st = lstatSync(full);
        if (!st.isDirectory()) throw new Error('not a directory');
        chmodSync(full, dir.mode);
      } catch {
        partial.push(`mode cartella non ripristinato: ${dir.path === '' ? '.' : dir.path}`);
      }
    }
    for (const file of baseline.fileModes ?? []) {
      const full = safe(file.path);
      if (full === undefined) continue;
      if (!ancestorsContained(file.path)) {
        partial.push(
          `mode file non ripristinato (un genitore è un collegamento fuori radice): ${file.path}`,
        );
        continue;
      }
      try {
        const st = lstatSync(full);
        if (!st.isFile()) throw new Error('not a file');
        chmodSync(full, file.mode);
      } catch {
        partial.push(`mode file non ripristinato: ${file.path}`);
      }
    }
    return partial;
  }

  /** Cosa cambierebbe un undo: stato attuale contro lo stato prima del turno. */
  preview(
    turnId: string,
    paths: readonly string[] = [],
  ): Promise<
    | { ok: true; changes: string[]; partial: string[]; journalPaths: Set<string> }
    | { ok: false; detail: string }
  > {
    return this.tryLock(async () => {
      const rec = this.readManifest().turns[turnId];
      if (rec === undefined)
        return { ok: false as const, detail: `nessun checkpoint per ${turnId}` };
      const staged = await this.stage();
      if (!staged.ok) return { ok: false as const, detail: staged.detail };
      const journal = this.journalPathsFor(paths, rec, staged.omitted);
      if (!journal.ok) return journal;
      const result = await this.changesForRestore(rec, staged);
      return result.ok ? { ...result, journalPaths: journal.paths } : result;
    });
  }

  /**
   * Ripristina i percorsi coperti dal checkpoint. **Prima** mette da parte lo
   * stato di adesso come turno `safetyTurnId`, così che l'undo si possa
   * disfare (stessa regola del `muffin undo` per-file: mai sovrascrivere ciò
   * che si può ancora salvare).
   */
  restore(
    turnId: string,
    safetyTurnId: string,
    companion?: RestoreCompanion,
  ): Promise<{ ok: true; changes: string[]; partial: string[] } | { ok: false; detail: string }> {
    return this.tryLock(async () => {
      const manifest = this.readManifest();
      const rec = manifest.turns[turnId];
      if (rec === undefined)
        return { ok: false as const, detail: `nessun checkpoint per ${turnId}` };
      const staged = await this.stage();
      if (!staged.ok)
        return {
          ok: false as const,
          detail: `non posso mettere da parte lo stato attuale (${staged.detail}): niente è stato toccato`,
        };
      const result = await this.changesForRestore(rec, staged);
      if (!result.ok) return result;
      // The index represents the safety tree. A two-tree update preserves
      // untracked files, including those omitted from staging by the size cap.
      const readTree = ['read-tree', '-u', '-m'];
      const trees = [staged.tree, rec.first];
      const dryRun = await this.git([...readTree, '-n', ...trees]);
      if (dryRun.code !== 0)
        return {
          ok: false as const,
          detail: dryRun.stderr.trim().slice(0, 300) || 'read-tree -n',
        };
      if (companion !== undefined) {
        const journal = this.journalPathsFor(companion.paths, rec, staged.omitted);
        if (!journal.ok) return journal;
        const failure = companion.saveSafety(journal.paths);
        if (failure !== null) return { ok: false as const, detail: failure };
      }
      // A retry after a partial restore must keep the original before-image.
      if (manifest.turns[safetyTurnId] === undefined) {
        const safety = await this.commitTree(staged.tree, safetyTurnId, 'pre-undo');
        if (!safety.ok)
          return {
            ok: false as const,
            detail: `non posso mettere da parte lo stato attuale (${safety.detail})`,
          };
        const at = this.now().toISOString();
        manifest.turns[safetyTurnId] = {
          at,
          first: safety.sha,
          omitted: staged.omitted,
          directories: staged.directories,
          fileModes: staged.fileModes,
          calls: [{ callId: 'undo', cause: 'pre-exec', sha: safety.sha, at }],
        };
        this.writeManifest(manifest);
      }
      const rt = await this.git([...readTree, ...trees]);
      if (rt.code !== 0)
        return { ok: false as const, detail: rt.stderr.trim().slice(0, 300) || 'read-tree' };
      const partial = [...result.partial, ...this.applyDirectoryMeta(rec, staged)];
      return { ok: true as const, changes: result.changes, partial: [...new Set(partial)] };
    });
  }

  /** Dimentica i turni oltre la retention o oltre il tetto, e libera gli oggetti. */
  prune(): Promise<{ removed: number }> {
    if (!existsSync(this.manifestPath())) return Promise.resolve({ removed: 0 });
    return this.withLock(async () => {
      const manifest = this.readManifest();
      const cutoff = this.now().getTime() - this.limits.retentionDays * 86_400_000;
      const entries = Object.entries(manifest.turns).sort(([, a], [, b]) => (a.at < b.at ? -1 : 1));
      const drop = new Set<string>();
      for (const [id, rec] of entries) if (new Date(rec.at).getTime() < cutoff) drop.add(id);
      const keep = entries.filter(([id]) => !drop.has(id));
      for (const [id] of keep.slice(0, Math.max(0, keep.length - this.limits.maxTurns)))
        drop.add(id);
      if (drop.size === 0) return { removed: 0 };
      for (const [id, record] of entries) {
        if (drop.has(id)) {
          await this.dropSnapshotRefs(id, record);
          delete manifest.turns[id];
        }
      }
      manifest.lastGcAt = this.now().toISOString();
      this.writeManifest(manifest);
      await this.git(['reflog', 'expire', '--expire=now', '--all']);
      await this.git(['gc', '--prune=now', '--quiet'], 300_000);
      return { removed: drop.size };
    });
  }

  /** Toglie un turno dal registro (dopo un undo riuscito); gli oggetti li libera `prune`. */
  drop(turnId: string): Promise<void> {
    return this.withLock(async () => {
      const manifest = this.readManifest();
      const record = manifest.turns[turnId];
      if (record === undefined) return;
      delete manifest.turns[turnId];
      this.writeManifest(manifest);
      await this.dropSnapshotRefs(turnId, record);
    });
  }
}

function failed(stderr: string, code: number): Extract<CheckpointOutcome, { ok: false }> {
  return code === 127
    ? { ok: false, reason: 'git_unavailable', detail: 'git non trovato nel PATH' }
    : {
        ok: false,
        reason: 'git_failed',
        detail: stderr.trim().slice(0, 200) || `git ha risposto ${code}`,
      };
}

/** Tutti i workspace che hanno un git ombra sotto `baseDir`, con il loro `root`. */
export function listCheckpointStores(
  baseDir: string,
  opts?: ConstructorParameters<typeof CheckpointStore>[2],
): CheckpointStore[] {
  if (!existsSync(baseDir)) return [];
  const out: CheckpointStore[] = [];
  for (const e of readdirSync(baseDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    try {
      const m = JSON.parse(
        readFileSync(join(baseDir, e.name, 'manifest.json'), 'utf8'),
      ) as Manifest;
      if (typeof m.root === 'string' && existsSync(m.root))
        out.push(new CheckpointStore(baseDir, m.root, opts));
    } catch {
      // Cartella non nostra o manifest rotto: non è un workspace da elencare.
    }
  }
  return out;
}
