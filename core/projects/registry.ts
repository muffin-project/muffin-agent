import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { isSameOrNestedPath, realishPath } from '../config/workspace.js';

/**
 * Il registro dei progetti concessi (ADR-0117, D-2/D-3/D-4/D-5).
 *
 * Un progetto è una cartella che l'owner ha detto a Muffin di poter leggere o
 * modificare. **Lo scrive solo l'owner** — `muffin progetto aggiungi` dalla CLI
 * (ADR-0070: le impostazioni si cambiano da un comando, non dal modello) — e lo
 * legge a ogni chiamata il confine dei tool file (`FsScope.roots`), così una
 * revoca vale **dal comando successivo**, senza riavviare il gateway.
 *
 * Il file sta nella casa di Muffin (`~/.muffin/projects.json`), che nessun turno
 * può scrivere (ADR-0059): né il modello né una pagina web possono concedersi un
 * progetto. `exec`, `net` e `git` sono nello schema già da F1 — la loro
 * applicazione arriva con F3 (esecuzione), F4 (rete), F7/F10 (git) — così un
 * grant scritto oggi non cambia forma domani; finché non c'è l'applicazione, **non
 * concedono niente** e il comando lo dice.
 */

export const PROJECTS_FILE = 'projects.json';
const PROJECT_ID_MAX_LENGTH = 41;
export const ProjectIdSchema = z
  .string()
  .max(PROJECT_ID_MAX_LENGTH)
  .regex(/^[a-z0-9][a-z0-9-]*$/);

const ProjectSchema = z
  .object({
    id: ProjectIdSchema,
    /** Cartella reale (symlink risolti) al momento della concessione. */
    path: z.string().min(1),
    access: z.enum(['read', 'write']),
    exec: z.enum(['none', 'sandboxed']).default('none'),
    net: z.array(z.string().min(1)).default([]),
    git: z.enum(['none', 'local', 'publish']).default('none'),
    origin: z.enum(['owner_cli', 'owner_telegram', 'approved_request']),
    grantedAt: z.string(),
    revokedAt: z.string().optional(),
  })
  .strict();

const FileSchema = z
  .object({ schemaVersion: z.literal(1), projects: z.array(ProjectSchema) })
  .strict();

export const ProjectSelectionSchema = z
  .object({
    id: ProjectIdSchema,
    path: z.string(),
    version: z.string(),
  })
  .strict();
export type ProjectSelection = z.infer<typeof ProjectSelectionSchema>;

export const PROJECT_UNAVAILABLE =
  'Il progetto scelto non è più disponibile. Apri un nuovo lavoro con un grant attivo.';

export class ProjectUnavailableError extends Error {
  constructor() {
    super(PROJECT_UNAVAILABLE);
  }
}

export function projectSelectionNotice(selection: ProjectSelection): string {
  return `Progetto associato: ${selection.id} (${JSON.stringify(selection.path)}) — turno senza strumenti.`;
}

export type Project = z.infer<typeof ProjectSchema>;
export type ProjectInput = {
  path: string;
  access: 'read' | 'write';
  name?: string;
  exec?: Project['exec'];
  net?: readonly string[];
  git?: Project['git'];
  origin?: Project['origin'];
};

/** Una radice che `FsScope` può usare oltre al workspace. */
export type ScopeRoot = { path: string; access: 'read' | 'write'; id: string };

export class ProjectError extends Error {
  constructor(
    message: string,
    readonly remedy?: string,
  ) {
    super(message);
    this.name = 'ProjectError';
  }
}

/** Cartelle di sistema: mai concedibili in scrittura, e mai come radice. */
const SYSTEM_DIRS = [
  '/',
  '/bin',
  '/sbin',
  '/usr',
  '/etc',
  '/var',
  '/opt',
  '/lib',
  '/lib64',
  '/boot',
  '/dev',
  '/proc',
  '/sys',
  '/System',
  '/Library',
  '/Applications',
  '/private',
];

function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s === '' ? 'progetto' : s;
}

const GIT_HEAD = /^(?:ref: refs\/[^\0\r\n]+|[a-fA-F0-9]{40}|[a-fA-F0-9]{64})\r?\n?$/;
const GIT_FILE = /^gitdir: [^\0\r\n]+\r?\n?$/;
const GIT_METADATA_ENTRIES = ['objects', 'refs', 'reftable', 'packed-refs', 'commondir'];

function workDirectoryEntry(directory: string, name: string): Stats | undefined {
  return lstatSync(join(directory, name), { throwIfNoEntry: false });
}

function hasGitMetadata(directory: string): boolean {
  return GIT_METADATA_ENTRIES.some((name) => workDirectoryEntry(directory, name) !== undefined);
}

function readWorkDirectoryMarker(
  directory: string,
  name: string,
  entry: Stats,
  parent: Stats,
): string | undefined {
  if (!entry.isFile() || entry.size > 1024) return undefined;
  const fd = openSync(
    join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.dev !== entry.dev || file.ino !== entry.ino || file.size > 1024)
      return undefined;
    const current = lstatSync(directory, { throwIfNoEntry: false });
    if (!current?.isDirectory() || current.dev !== parent.dev || current.ino !== parent.ino)
      return undefined;
    const bytes = Buffer.alloc(1025);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    return count === file.size ? bytes.toString('utf8', 0, count) : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Classify local checkout markers. This does not resolve a gitfile or read repository config. */
export function classifyProjectWorkDirectory(path: string): 'directory' | 'checkout' | 'blocked' {
  try {
    const directory = lstatSync(path, { throwIfNoEntry: false });
    if (!directory?.isDirectory()) return 'blocked';
    const head = workDirectoryEntry(path, 'HEAD');
    if (head !== undefined && hasGitMetadata(path)) {
      const text = readWorkDirectoryMarker(path, 'HEAD', head, directory);
      // An unreadable marker with Git metadata is ambiguous, even if a .git
      // entry also exists. Ordinary catalog files can have the same names.
      if (text === undefined || GIT_HEAD.test(text)) return 'blocked';
    }

    const dotGit = workDirectoryEntry(path, '.git');
    if (dotGit === undefined) return 'directory';
    if (dotGit.isDirectory()) {
      const gitPath = join(path, '.git');
      const checkoutHead = workDirectoryEntry(gitPath, 'HEAD');
      if (checkoutHead === undefined || !hasGitMetadata(gitPath)) return 'blocked';
      const text = readWorkDirectoryMarker(gitPath, 'HEAD', checkoutHead, dotGit);
      return text !== undefined && GIT_HEAD.test(text) ? 'checkout' : 'blocked';
    }

    const gitfile = readWorkDirectoryMarker(path, '.git', dotGit, directory);
    return gitfile !== undefined && GIT_FILE.test(gitfile) ? 'checkout' : 'blocked';
  } catch {
    return 'blocked';
  }
}

export class ProjectRegistry {
  private cache: { key: string; projects: Project[] } | undefined;

  constructor(
    /** `<home>/projects.json`. */
    private readonly file: string,
    /** La casa di Muffin: mai concedibile, mai leggibile da un grant. */
    private readonly muffinHome: string,
    /** La home dell'utente (iniettabile per i test). */
    private readonly userHome: string = homedir(),
  ) {}

  static forHome(muffinHome: string, userHome?: string): ProjectRegistry {
    return new ProjectRegistry(join(muffinHome, PROJECTS_FILE), muffinHome, userHome);
  }

  /** Tutti i grant, anche revocati (storico). Un file illeggibile = nessun grant. */
  all(): Project[] {
    let key: string;
    try {
      const st = statSync(this.file);
      key = `${st.dev}:${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
    } catch {
      return [];
    }
    if (this.cache?.key === key) return this.cache.projects;
    let projects: Project[] = [];
    try {
      const parsed = FileSchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8')));
      // Fail-closed: un file corrotto o scritto da altri non concede niente.
      if (parsed.success) projects = parsed.data.projects;
    } catch {
      projects = [];
    }
    this.cache = { key, projects };
    return projects;
  }

  /** I grant vivi: non revocati e con la cartella ancora lì. */
  active(): Project[] {
    return this.all().filter((p) => p.revokedAt === undefined && existsSync(p.path));
  }

  /**
   * Le radici per `FsScope`, **riconvalidate a ogni chiamata**: il path concesso
   * deve ancora risolvere dentro se stesso (un symlink sostituito alla cartella
   * dopo la concessione non allarga il grant) e non toccare la casa di Muffin per
   * un grant di scrittura.
   */
  scopeRoots(): ScopeRoot[] {
    const out: ScopeRoot[] = [];
    for (const p of this.active()) {
      if (realishPath(p.path) !== p.path) continue;
      if (p.access === 'write' && isSameOrNestedPath(this.muffinHome, p.path)) continue;
      out.push({ path: p.path, access: p.access, id: p.id });
    }
    return out;
  }

  /** An explicit selector is a grant ID. The caller supplies no path or permissions. */
  select(id: string): ProjectSelection | undefined {
    const grant = this.active().find((project) => project.id === id);
    if (
      grant === undefined ||
      !this.scopeRoots().some((root) => root.id === id && root.path === grant.path)
    )
      return undefined;
    try {
      const stat = statSync(grant.path, { bigint: true });
      if (
        !stat.isDirectory() ||
        realishPath(grant.path) !== grant.path ||
        classifyProjectWorkDirectory(grant.path) === 'blocked'
      )
        return undefined;
      const version = createHash('sha256')
        .update(JSON.stringify([grant, stat.dev.toString(), stat.ino.toString()]))
        .digest('hex');
      return { id, path: grant.path, version };
    } catch {
      return undefined;
    }
  }

  /** Cartelle da non leggere mai attraverso un grant: la casa di Muffin. */
  hardDeny(): string[] {
    return [this.muffinHome];
  }

  add(input: ProjectInput): Project {
    const raw = input.path.startsWith('~') ? join(this.userHome, input.path.slice(1)) : input.path;
    if (!isAbsolute(raw) && !raw.startsWith('.')) {
      throw new ProjectError(`percorso non valido: ${input.path}`);
    }
    const requested = resolve(raw);
    if (!existsSync(requested) || !statSync(requested).isDirectory()) {
      throw new ProjectError(
        `${requested} non esiste, o non è una cartella.`,
        'indica una cartella che c’è già',
      );
    }
    const path = realishPath(requested);
    const isHome = path === realishPath(this.userHome);

    if (SYSTEM_DIRS.includes(path)) {
      throw new ProjectError(`${path} è una cartella di sistema: non si concede.`);
    }
    if (isSameOrNestedPath(path, this.muffinHome)) {
      throw new ProjectError(
        `${path} è dentro l’installazione di Muffin (${this.muffinHome}): non è un progetto.`,
        'dentro ~/.muffin ci sono memoria, sessioni e il sigillo',
      );
    }
    if (input.access === 'write') {
      if (isHome) {
        throw new ProjectError(
          'la home intera non si concede in scrittura: Muffin scrive solo nei progetti.',
          'concedi la cartella del progetto, oppure la home in sola lettura (--lettura)',
        );
      }
      if (isSameOrNestedPath(this.muffinHome, path)) {
        throw new ProjectError(
          `${path} contiene l’installazione di Muffin: non si concede in scrittura.`,
        );
      }
    }
    const domini = (input.net ?? []).map((d) => d.trim().toLowerCase()).filter((d) => d !== '');
    for (const d of domini) {
      if (!/^(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(d) || d === '*') {
        throw new ProjectError(
          `dominio non valido: ${d}`,
          'un nome di host, per esempio registry.npmjs.org',
        );
      }
    }

    const existing = this.all();
    const vivo = existing.find((p) => p.revokedAt === undefined && p.path === path);
    const previous = vivo === undefined ? Number.NaN : Date.parse(vivo.grantedAt);
    // An explicit replacement gets a new revision even in the same millisecond.
    const now = new Date(
      Number.isFinite(previous) ? Math.max(Date.now(), previous + 1) : Date.now(),
    ).toISOString();
    const base = slug(input.name ?? (isHome ? 'home' : basename(path)));
    let id = base;
    for (let n = 2; existing.some((p) => p.id === id); n++) {
      const suffix = `-${n}`;
      id = `${base.slice(0, PROJECT_ID_MAX_LENGTH - suffix.length)}${suffix}`;
    }
    const project: Project = {
      id: vivo?.id ?? id,
      path,
      access: input.access,
      exec: input.exec ?? 'none',
      net: domini,
      git: input.git ?? 'none',
      origin: input.origin ?? 'owner_cli',
      grantedAt: now,
    };
    // Una nuova concessione sulla stessa cartella sostituisce quella viva.
    this.write([...existing.filter((p) => p !== vivo), project]);
    return project;
  }

  /** Revoca per id o per nome cartella. Torna il grant revocato. */
  revoke(idOrName: string): Project {
    const existing = this.all();
    const target = existing.find(
      (p) => p.revokedAt === undefined && (p.id === idOrName || p.id === slug(idOrName)),
    );
    if (target === undefined) {
      throw new ProjectError(
        `nessun progetto concesso chiamato «${idOrName}».`,
        '`muffin progetto` mostra la lista',
      );
    }
    const revoked = { ...target, revokedAt: new Date().toISOString() };
    this.write(existing.map((p) => (p === target ? revoked : p)));
    return revoked;
  }

  private write(projects: Project[]): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ schemaVersion: 1, projects }, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // best effort
    }
    this.cache = undefined;
  }
}
