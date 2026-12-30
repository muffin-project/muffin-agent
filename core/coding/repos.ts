import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';

/**
 * Registered repositories for the minimal coding harness (#1339).
 *
 * Two ways in, kept separate on purpose:
 *  - **clone**: remote only. An https URL with no credentials, no localhost,
 *    no private-IP literal, no `file:`/local path/ssh. The checkout lands in
 *    `<workspace>/repos/<slug>` — Muffin's workspace, never the owner's home.
 *  - **local**: a folder the owner already granted through
 *    `muffin progetto aggiungi` (read / write / exec are separate grants).
 *    This registry only remembers it as a repo; it grants nothing by itself.
 *
 * A task gets its own worktree under `<workspace>/worktrees/<repo>/<task>`
 * on branch `muffin/<task>`, based on `dev` by default (the base actually
 * used is reported, never assumed). The worktree root — exactly that root —
 * is what gets the write+exec project grant. The common gitdir is never
 * granted writable as a whole, so git metadata writes (commit, push) stay
 * out of this slice and fail honestly inside the sandbox.
 */

export const REPOS_FILE = 'repos.json';
export const DEFAULT_BASE = 'dev';

const WorktreeSchema = z
  .object({
    task: z.string().min(1),
    path: z.string().min(1),
    branch: z.string().min(1),
    base: z.string().min(1),
    projectId: z.string().min(1),
    createdAt: z.string(),
  })
  .strict();

const RepoSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    /** Present only for clones; a local repo has no remote recorded here. */
    remoteUrl: z.string().optional(),
    checkoutPath: z.string().min(1),
    origin: z.enum(['clone', 'local']),
    defaultBase: z.string().min(1).default(DEFAULT_BASE),
    createdAt: z.string(),
    revokedAt: z.string().optional(),
    worktrees: z.array(WorktreeSchema).default([]),
  })
  .strict();

const FileSchema = z.object({ schemaVersion: z.literal(1), repos: z.array(RepoSchema) }).strict();

export type Repo = z.infer<typeof RepoSchema>;
export type RepoWorktree = z.infer<typeof WorktreeSchema>;

export class RepoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepoError';
  }
}

export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/\.git$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s === '' ? 'repo' : s;
}

const PRIVATE_IPV4 = /^(?:10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

/**
 * Validate a clone source: remote https only. Anything local — a path,
 * `file:`, ssh, localhost, a private address, embedded credentials — is
 * refused before git ever sees it. Local folders enter through the owner's
 * project grant, never through clone.
 */
export function validateRemoteUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RepoError(
      `non è un URL remoto valido: ${raw}. Il clone accetta solo https://host/owner/repo; una cartella locale si concede con \`muffin progetto aggiungi\`.`,
    );
  }
  if (url.protocol !== 'https:') {
    throw new RepoError(
      `clone rifiutato: protocollo ${url.protocol} non ammesso, solo https remoto (niente file:, ssh o percorsi locali).`,
    );
  }
  if (url.username !== '' || url.password !== '') {
    throw new RepoError('clone rifiutato: credenziali nell’URL. Nessun segreto passa da qui.');
  }
  const host = url.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host === '::1' ||
    PRIVATE_IPV4.test(host) ||
    !host.includes('.')
  ) {
    throw new RepoError(`clone rifiutato: ${host} non è un host remoto pubblico.`);
  }
  if (url.pathname.split('/').filter(Boolean).length < 1) {
    throw new RepoError(`clone rifiutato: ${raw} non nomina un repository.`);
  }
  return url;
}

export type GitRun = (
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

const realGit: GitRun = (args, opts) =>
  new Promise((resolvePromise) => {
    execFile(
      'git',
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        shell: false,
        env: {
          PATH: process.env.PATH ?? '',
          LANG: 'C',
          LC_ALL: 'C',
          HOME: opts.cwd,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          // No credential helper, no askpass: a private repo fails honestly
          // instead of reaching for the owner's stored secrets.
          GIT_ASKPASS: '/bin/false',
          SSH_ASKPASS: '/bin/false',
        },
      },
      (error, stdout, stderr) => {
        resolvePromise({
          code: error === null ? 0 : 1,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });

export class RepoRegistry {
  constructor(
    private readonly file: string,
    private readonly workspace: string,
    private readonly git: GitRun = realGit,
  ) {}

  static forHome(home: string, workspace: string, git?: GitRun): RepoRegistry {
    return new RepoRegistry(join(home, REPOS_FILE), workspace, git);
  }

  all(): Repo[] {
    try {
      const parsed = FileSchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8')));
      return parsed.success ? parsed.data.repos : [];
    } catch {
      return [];
    }
  }

  active(): Repo[] {
    return this.all().filter((r) => r.revokedAt === undefined);
  }

  get(id: string): Repo | undefined {
    return this.active().find((r) => r.id === id);
  }

  private write(repos: Repo[]): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ schemaVersion: 1, repos }, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(tmp, this.file);
  }

  private freshId(base: string): string {
    const taken = new Set(this.all().map((r) => r.id));
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base.slice(0, 38)}-${n}`;
    return id;
  }

  /** Clone a remote repo into the workspace and register it. Never overwrites. */
  async clone(rawUrl: string): Promise<Repo> {
    const url = validateRemoteUrl(rawUrl);
    const name = basename(url.pathname.replace(/\/$/, ''));
    const id = this.freshId(slugify(name));
    const reposDir = join(this.workspace, 'repos');
    mkdirSync(reposDir, { recursive: true });
    const checkoutPath = join(reposDir, id);
    if (existsSync(checkoutPath)) {
      throw new RepoError(`${checkoutPath} esiste già: non sovrascrivo un checkout.`);
    }
    const result = await this.git(
      [
        '-c',
        'protocol.allow=https',
        '-c',
        'credential.helper=',
        'clone',
        '--no-tags',
        '--',
        url.toString(),
        checkoutPath,
      ],
      { cwd: reposDir, timeoutMs: 300_000 },
    );
    if (result.code !== 0 || !existsSync(join(checkoutPath, '.git'))) {
      throw new RepoError(
        `clone fallito per ${url.toString()}: ${result.stderr.trim().slice(0, 400) || 'git non ha detto perché'}`,
      );
    }
    const repo: Repo = {
      id,
      remoteUrl: url.toString(),
      checkoutPath: realpathSync(checkoutPath),
      origin: 'clone',
      defaultBase: DEFAULT_BASE,
      createdAt: new Date().toISOString(),
      worktrees: [],
    };
    this.write([...this.all(), repo]);
    return repo;
  }

  /**
   * Remember an already-granted local checkout as a repo. Grants nothing:
   * the caller must have verified the project grant first.
   */
  registerLocal(checkoutPath: string, name?: string): Repo {
    if (!isAbsolute(checkoutPath) || !existsSync(checkoutPath)) {
      throw new RepoError(`cartella locale non trovata: ${checkoutPath}`);
    }
    const real = realpathSync(checkoutPath);
    if (!statSync(real).isDirectory() || !existsSync(join(real, '.git'))) {
      throw new RepoError(`${real} non è un checkout git (manca .git).`);
    }
    const existing = this.active().find((r) => r.checkoutPath === real);
    if (existing !== undefined) return existing;
    const repo: Repo = {
      id: this.freshId(slugify(name ?? basename(real))),
      checkoutPath: real,
      origin: 'local',
      defaultBase: DEFAULT_BASE,
      createdAt: new Date().toISOString(),
      worktrees: [],
    };
    this.write([...this.all(), repo]);
    return repo;
  }

  /**
   * Create the task worktree from `base` (default `dev`). For a clone the
   * base resolves as `origin/<base>` when present; for a local repo as the
   * local branch. If the named base does not exist this fails and says so —
   * it never silently bases the task on something else.
   */
  async createWorktree(
    repoId: string,
    taskRaw: string,
    base: string = DEFAULT_BASE,
  ): Promise<{ repo: Repo; worktree: Omit<RepoWorktree, 'projectId'> }> {
    const repo = this.get(repoId);
    if (repo === undefined) throw new RepoError(`repo non registrato: ${repoId}`);
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(base) || base.includes('..')) {
      throw new RepoError(`base non valida: ${base}`);
    }
    const task = slugify(taskRaw);
    if (repo.worktrees.some((w) => w.task === task)) {
      throw new RepoError(`worktree «${task}» esiste già per ${repo.id}.`);
    }
    const candidates = repo.origin === 'clone' ? [`origin/${base}`, base] : [base];
    let resolved: string | undefined;
    for (const candidate of candidates) {
      const check = await this.git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], {
        cwd: repo.checkoutPath,
        timeoutMs: 30_000,
      });
      if (check.code === 0) {
        resolved = candidate;
        break;
      }
    }
    if (resolved === undefined) {
      throw new RepoError(
        `base «${base}» non esiste in ${repo.id} (provate: ${candidates.join(', ')}). Dimmi un’altra base.`,
      );
    }
    const branch = `muffin/${task}`;
    const dir = join(this.workspace, 'worktrees', repo.id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, task);
    if (existsSync(path)) throw new RepoError(`${path} esiste già: non lo riuso in silenzio.`);
    const result = await this.git(['worktree', 'add', '-b', branch, path, resolved], {
      cwd: repo.checkoutPath,
      timeoutMs: 120_000,
    });
    if (result.code !== 0) {
      throw new RepoError(
        `worktree fallito: ${result.stderr.trim().slice(0, 400) || 'git non ha detto perché'}`,
      );
    }
    return {
      repo,
      worktree: {
        task,
        path: realpathSync(path),
        branch,
        base: resolved,
        createdAt: new Date().toISOString(),
      },
    };
  }

  /** Attach the project grant id once the caller has granted the exact root. */
  recordWorktree(repoId: string, worktree: RepoWorktree): Repo {
    const repos = this.all().map((r) =>
      r.id === repoId ? { ...r, worktrees: [...r.worktrees, worktree] } : r,
    );
    this.write(repos);
    const updated = repos.find((r) => r.id === repoId);
    if (updated === undefined) throw new RepoError(`repo non registrato: ${repoId}`);
    return updated;
  }

  revoke(id: string): Repo {
    const target = this.active().find((r) => r.id === id);
    if (target === undefined) throw new RepoError(`repo non registrato: ${id}`);
    const revoked = { ...target, revokedAt: new Date().toISOString() };
    this.write(this.all().map((r) => (r.id === id ? revoked : r)));
    return revoked;
  }
}
