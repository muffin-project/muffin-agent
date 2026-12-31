import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { relativePathEscapes } from '../config/workspace.js';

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
 * on branch `muffin/<task>`. The base branch is never hardcoded: it is the
 * repo's real default (`refs/remotes/origin/HEAD`, detected and saved per
 * repo), unless the owner configured a base for that project
 * (`muffin progetto base <dir> <branch>` — e.g. muffin-agent works from
 * `dev` while its origin/HEAD is `main`), and a per-task `base` override
 * wins over both. If none of those determines a base, the worktree is
 * refused rather than based on a guess. The worktree root — exactly that root —
 * is what gets the write+exec project grant. The common gitdir is never
 * granted writable as a whole, so git metadata writes (commit, push) stay
 * out of this slice and fail honestly inside the sandbox.
 *
 * Every component of `repos/` and `worktrees/<repo>/` is realpath-checked
 * against the workspace before git runs, and the destination itself is
 * previewed (real path) for the approval card: a symlink planted in the
 * workspace cannot redirect a clone or a worktree outside it. The coding
 * lane also refuses a workspace that is the user's whole home or the
 * Muffin home — a session grant there would be a grant on everything.
 */

export const REPOS_FILE = 'repos.json';

/** Where a repo's stored base came from: the real default, or the owner. */
export type BaseSource = 'detected' | 'configured';
/** How a worktree's base was chosen; a per-task override wins over both. */
export type ResolvedBase = { base: string; source: BaseSource | 'task' };

const BASE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
export function isValidBaseName(base: string): boolean {
  return BASE_NAME.test(base) && !base.includes('..') && !base.endsWith('/');
}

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
    /**
     * The base saved for this repo and where it came from. Absent when no
     * default could be detected and the owner configured none — never a
     * hardcoded guess. A legacy entry carrying a base with no source was
     * the old hardcoded default; `all()` drops it so detection re-runs.
     */
    defaultBase: z.string().min(1).optional(),
    defaultBaseSource: z.enum(['detected', 'configured']).optional(),
    createdAt: z.string(),
    revokedAt: z.string().optional(),
    worktrees: z.array(WorktreeSchema).default([]),
  })
  .strict();

const FileSchema = z.object({ schemaVersion: z.literal(1), repos: z.array(RepoSchema) }).strict();

export type Repo = z.infer<typeof RepoSchema>;
export type RepoWorktree = z.infer<typeof WorktreeSchema>;

/** Strip query/fragment from any URL git echoes (redirects can carry tokens). */
function redactGitStderr(stderr: string): string {
  return stderr.replace(/https?:\/\/[^\s'"]+/g, (match) => match.split(/[?#]/)[0] as string);
}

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

/**
 * A git pointer file (`.git`, `commondir`, `origin/HEAD`) is one short
 * line. Read it bounded or not at all: a planted FIFO must not block the
 * event loop, a symlink to `/dev/zero` or a huge file must not OOM —
 * this runs on checkout content before any approval. `O_NONBLOCK` so
 * opening a FIFO returns at once; the opened fd is then required to be
 * a regular file within the cap (fstat on the fd, so a swap between a
 * path stat and the read cannot widen it), and the read itself stops
 * one byte past the cap. Anything else is indeterminable: undefined.
 */
const MAX_GIT_POINTER_BYTES = 4096;
function readBoundedGitFile(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_GIT_POINTER_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_GIT_POINTER_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total > MAX_GIT_POINTER_BYTES) return undefined;
    return buffer.subarray(0, total).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The repo's real default branch: the target of
 * `refs/remotes/origin/HEAD`, read as a file — never by running host git
 * in a planted checkout before approval, and never guessed from the
 * current branch (a checkout sitting on a feature branch is not a
 * default). Handles a `.git` file (linked worktree) and `commondir`.
 * Undefined when origin/HEAD is absent or malformed: indeterminable.
 */
export function detectDefaultBase(checkoutPath: string): string | undefined {
  try {
    let gitDir = join(checkoutPath, '.git');
    if (!statSync(gitDir).isDirectory()) {
      const pointer = readBoundedGitFile(gitDir)?.trim();
      if (pointer === undefined) return undefined;
      const match = pointer.match(/^gitdir:\s*(.+)$/);
      if (match === null) return undefined;
      const target = (match[1] as string).trim();
      gitDir = isAbsolute(target) ? target : resolve(checkoutPath, target);
    }
    let commonDir = gitDir;
    const commondirFile = join(gitDir, 'commondir');
    if (lstatSync(commondirFile, { throwIfNoEntry: false }) !== undefined) {
      // Present but unreadable/oversized/non-regular: indeterminable,
      // never silently fall back to the per-worktree gitdir.
      const target = readBoundedGitFile(commondirFile)?.trim();
      if (target === undefined || target === '') return undefined;
      commonDir = isAbsolute(target) ? target : resolve(gitDir, target);
    }
    const head = readBoundedGitFile(join(commonDir, 'refs', 'remotes', 'origin', 'HEAD'))?.trim();
    if (head === undefined) return undefined;
    const match = head.match(/^ref:\s*refs\/remotes\/origin\/(.+)$/);
    if (match === null) return undefined;
    const branch = (match[1] as string).trim();
    return branch !== 'HEAD' && isValidBaseName(branch) ? branch : undefined;
  } catch {
    return undefined;
  }
}

/** Eight hextets of an IPv6 literal (dotted tail included), or undefined. */
function parseIpv6(ip: string): number[] | undefined {
  let body = ip;
  const dotted = body.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted !== null) {
    const octets = [dotted[2], dotted[3], dotted[4], dotted[5]].map(Number);
    if (octets.some((o) => o > 255)) return undefined;
    const hi = ((octets[0] as number) << 8) | (octets[1] as number);
    const lo = ((octets[2] as number) << 8) | (octets[3] as number);
    body = `${dotted[1]}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = body.split('::');
  if (halves.length > 2) return undefined;
  const parseHalf = (half: string): number[] | undefined => {
    if (half === '') return [];
    const parts = half.split(':');
    if (parts.some((p) => !/^[0-9a-f]{1,4}$/.test(p))) return undefined;
    return parts.map((p) => parseInt(p, 16));
  };
  const head = parseHalf(halves[0] as string);
  const tail = halves.length === 2 ? parseHalf(halves[1] as string) : [];
  if (head === undefined || tail === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  if (head.length + tail.length > 7) return undefined;
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
}

/** True for loopback/private/reserved/link-local/multicast IP literals. */
export function isNonPublicIp(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4 !== null) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 88 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0) ||
      a >= 224
    );
  }
  if (ip.includes(':')) {
    if (ip === '::' || ip === '::1') return true;
    // IPv4-mapped/compatible forms, dotted or hex (::ffff:7f00:1).
    const mapped = ip.match(/^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (mapped !== null) return isNonPublicIp(mapped[1] as string);
    const hexMapped = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped !== null) {
      const hi = parseInt(hexMapped[1] as string, 16);
      const lo = parseInt(hexMapped[2] as string, 16);
      return isNonPublicIp(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    const hextets = parseIpv6(ip);
    if (hextets !== undefined) {
      const embedded = (hi: number, lo: number) =>
        isNonPublicIp(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
      // IPv4-compatible ::/96: the first six hextets are zero and the
      // last 32 bits ARE an IPv4 address — in hex (::7f00:1 is
      // 127.0.0.1, which is also how a URL parser normalizes
      // [::127.0.0.1]), expanded, or from a DNS answer. Judge the
      // embedded address; a public embedding stays public.
      if (hextets.slice(0, 6).every((h) => h === 0)) {
        return embedded(hextets[6] as number, hextets[7] as number);
      }
      // Transition forms embed an IPv4 a translator/tunnel will reach:
      // judge the embedded address, or the private target wears a
      // public-looking coat. A public embedding stays public.
      // NAT64 64:ff9b::/96 (well-known, RFC 6052) carries it in the last
      // 32 bits; 64:ff9b:1::/48 (local-use) splits it around the
      // reserved u octet: high 16 bits in hextet 3, third octet in
      // hextet 4's low byte, fourth octet in hextet 5's high byte.
      if (hextets[0] === 0x64 && hextets[1] === 0xff9b) {
        if (hextets.slice(2, 6).every((h) => h === 0)) {
          return embedded(hextets[6] as number, hextets[7] as number);
        }
        if (hextets[2] === 1) {
          return isNonPublicIp(
            `${(hextets[3] as number) >> 8}.${(hextets[3] as number) & 0xff}.${(hextets[4] as number) & 0xff}.${(hextets[5] as number) >> 8}`,
          );
        }
      }
      // 6to4 2002::/16 carries the IPv4 in hextets 1-2:
      // 2002:7f00:1:: is 127.0.0.1.
      if (hextets[0] === 0x2002) {
        return embedded(hextets[1] as number, hextets[2] as number);
      }
      // Teredo 2001:0000::/32 carries the server IPv4 in hextets 2-3
      // and the client's external IPv4 XORed with 0xffffffff in the
      // last 32 bits; either one private refuses the whole address.
      if (hextets[0] === 0x2001 && hextets[1] === 0) {
        return (
          embedded(hextets[2] as number, hextets[3] as number) ||
          embedded(~(hextets[6] as number) & 0xffff, ~(hextets[7] as number) & 0xffff)
        );
      }
      const first = hextets[0] as number;
      return (
        (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
        (first & 0xffc0) === 0xfe80 || // fe80::/10 link local
        (first & 0xff00) === 0xff00 || // ff00::/8 multicast
        (first === 0x2001 && hextets[1] === 0x0db8) // 2001:db8::/32 documentation
      );
    }
    const head = ip.split(':')[0] ?? '';
    const first = head === '' ? 0 : parseInt(head, 16);
    return (
      (first & 0xfe00) === 0xfc00 || // fc00::/7 unique local
      (first & 0xffc0) === 0xfe80 || // fe80::/10 link local
      (first & 0xff00) === 0xff00 || // ff00::/8 multicast
      ip.startsWith('2001:db8:') // documentation
    );
  }
  return false;
}

function isIpLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

/**
 * Validate a clone source: remote https only. Anything local — a path,
 * `file:`, ssh, localhost (trailing dot included: `localhost.` is the same
 * host), a private address, embedded credentials, a query string or a
 * fragment (where a token would ride) — is refused before git ever sees
 * it, and the raw input is never echoed back or persisted. Local folders
 * enter through the owner's project grant, never through clone. The
 * returned URL is normalized: lower-case host, no trailing dot, no
 * query/fragment/userinfo to store in `repos.json`.
 */
export function validateRemoteUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RepoError(
      'non è un URL remoto valido. Il clone accetta solo https://host/owner/repo; una cartella locale si concede con `muffin progetto aggiungi`.',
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
  if (raw.includes('?') || raw.includes('#') || url.search !== '' || url.hash !== '') {
    throw new RepoError(
      'clone rifiutato: query string o fragment nell’URL (è lì che viaggiano i token). Solo https://host/owner/repo.',
    );
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    host === '' ||
    host.split('.').some((label) => label === '') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isNonPublicIp(host) ||
    (!isIpLiteral(host) && !host.includes('.'))
  ) {
    throw new RepoError(`clone rifiutato: ${host} non è un host remoto pubblico.`);
  }
  if (url.pathname.split('/').filter(Boolean).length < 1) {
    throw new RepoError('clone rifiutato: l’URL non nomina un repository.');
  }
  url.hostname = host;
  url.search = '';
  url.hash = '';
  return url;
}

export type GitRun = (
  args: string[],
  opts: { cwd: string; timeoutMs: number; env?: Record<string, string> },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * Every host git invocation in this lane carries these: a local checkout's
 * planted config must not execute on the host while Muffin merely creates
 * a worktree from it. `core.hooksPath=/dev/null` keeps post-checkout (and
 * any other) hooks from running, `core.fsmonitor=false` keeps a planted
 * fsmonitor command from running. Checkout filters are neutralized per
 * driver in `createWorktree` (there is no wildcard override): the worktree
 * is created `--no-checkout`, the drivers the config *as seen inside the
 * new worktree* defines are enumerated there and each smudge/clean/process
 * is emptied for the checkout, so the checkout is the raw blob,
 * filter-free. Enumerating in the source checkout would miss conditional
 * includes (`includeIf gitdir:`/`onbranch:`) that only match the new
 * worktree's gitdir and branch. The per-driver overrides travel in the
 * environment (`GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n`), never as
 * `-c key=value`: a driver named `a=b` would split at its own `=` and
 * the override would land on `filter.a`, leaving the real smudge armed.
 */
const HOST_GIT_NEUTRAL = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;

/** Host git runner; exported so its exit-code mapping is testable. */
export const hostGitRun: GitRun = (args, opts) =>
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
          // Internal overrides only (filter neutralization): key and
          // value travel separately, so a driver name containing `=`
          // cannot be mis-split the way `-c key=value` would split it.
          ...opts.env,
        },
      },
      (error, stdout, stderr) => {
        // The real exit code, never a flattened 1: `git config` exits 1
        // for "no matches", and mapping a timeout/maxBuffer kill to 1
        // made a truncated filter enumeration look like "no filters"
        // (fail-open). A non-exit failure (timeout, maxBuffer, spawn,
        // signal) is -1, which no caller may read as a git verdict.
        const raw = (error as { code?: unknown } | null)?.code;
        resolvePromise({
          code: error === null ? 0 : typeof raw === 'number' ? raw : -1,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });

export type RepoRegistryOpts = {
  /** Resolve a clone host before git runs; injectable so tests never touch DNS. */
  resolveHost?: (host: string) => Promise<string[]>;
  /** The user's home: a workspace that IS it refuses the coding lane. */
  userHome?: string;
  /** The Muffin home: a workspace at/inside/above it refuses the coding lane. */
  muffinHome?: string;
};

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!relativePathEscapes(rel) && !isAbsolute(rel));
}

/** Realpath as far as the path exists, lexical tail re-attached. */
function realish(path: string): string {
  let current = resolve(path);
  const missing: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    missing.unshift(basename(current));
    current = parent;
  }
  const real = realpathSync(current);
  return missing.length === 0 ? real : join(real, ...missing);
}

export class RepoRegistry {
  constructor(
    private readonly file: string,
    private readonly workspace: string,
    private readonly git: GitRun = hostGitRun,
    private readonly opts: RepoRegistryOpts = {},
  ) {}

  static forHome(
    home: string,
    workspace: string,
    git?: GitRun,
    opts: RepoRegistryOpts = {},
  ): RepoRegistry {
    return new RepoRegistry(join(home, REPOS_FILE), workspace, git, {
      muffinHome: home,
      ...opts,
    });
  }

  /**
   * The workspace realpath, or a refusal: the coding lane never runs with
   * the user's whole home (or the Muffin home, inside it, or a parent of
   * it) as its root — that session grant would cover everything.
   */
  workspaceReal(): string {
    let real: string;
    try {
      real = realpathSync(this.workspace);
    } catch {
      throw new RepoError('il workspace di Muffin non è disponibile.');
    }
    const userHome = realish(this.opts.userHome ?? homedir());
    if (real === userHome || real === sep) {
      throw new RepoError(
        `workspace ${real} è la home intera: la corsia coding rifiuta di lavorare lì. Indica una cartella di lavoro vera.`,
      );
    }
    if (this.opts.muffinHome !== undefined) {
      const muffinHome = realish(this.opts.muffinHome);
      if (inside(muffinHome, real) || inside(real, muffinHome)) {
        throw new RepoError(
          `workspace ${real} tocca la casa di Muffin (${muffinHome}): la corsia coding rifiuta di lavorare lì.`,
        );
      }
    }
    return real;
  }

  /**
   * Resolve `segments` under the workspace component by component. Every
   * existing component must realpath inside the workspace — a symlink
   * `repos -> /etc` or `worktrees/<repo> -> ~/` refuses here, before git.
   * With `create`, missing components are created one at a time and
   * re-checked after creation. Returns the real destination path.
   */
  private containedPath(segments: readonly string[], create: boolean): string {
    const workspace = this.workspaceReal();
    let current = workspace;
    for (const segment of segments) {
      const candidate = join(current, segment);
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (st === undefined) {
        if (!create) {
          current = candidate;
          continue;
        }
        mkdirSync(candidate);
        const real = realpathSync(candidate);
        if (!inside(workspace, real)) {
          throw new RepoError(
            `${candidate} porta fuori dal workspace (${real}): clone/worktree rifiutato.`,
          );
        }
        current = real;
        continue;
      }
      const real = realpathSync(candidate);
      if (!inside(workspace, real)) {
        throw new RepoError(
          `${candidate} è un collegamento che esce dal workspace (${real}): clone/worktree rifiutato.`,
        );
      }
      current = real;
    }
    return current;
  }

  all(): Repo[] {
    try {
      const parsed = FileSchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8')));
      if (!parsed.success) return [];
      // Legacy migration: a stored base with no source is the old
      // hardcoded default, not a detection or an owner choice. Drop it
      // (persisted on the next write) so the real default is detected
      // instead of the guess living on in repos.json.
      return parsed.data.repos.map((repo) => {
        if (repo.defaultBase === undefined || repo.defaultBaseSource !== undefined) return repo;
        const { defaultBase: _legacy, ...rest } = repo;
        return rest;
      });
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

  /**
   * Where a clone of `rawUrl` would land, real path, without creating
   * anything: this is what the approval card shows and binds. Throws when
   * a component symlink escapes the workspace or the URL is not a public
   * remote https URL.
   */
  previewClone(rawUrl: string): { url: URL; id: string; destination: string } {
    const url = validateRemoteUrl(rawUrl);
    const name = basename(url.pathname.replace(/\/$/, ''));
    const id = this.freshId(slugify(name));
    const destination = this.containedPath(['repos', id], false);
    return { url, id, destination };
  }

  /**
   * Resolve the clone host once before git and refuse any non-public
   * answer (a public name pointing at 10.x is a local clone in disguise;
   * a mixed public+private answer is refused whole). Residual, declared:
   * git re-resolves when it connects, so a DNS answer that changes between
   * this check and the connection (rebinding) is not pinned — closing
   * that needs curl resolve-pinning, a follow-up. Redirects are refused
   * outright (`http.followRedirects=false`), so they cannot move the
   * clone to an unvetted host either.
   */
  private async vetCloneHost(host: string): Promise<void> {
    if (isIpLiteral(host)) return; // already vetted as a public literal
    const resolveHost =
      this.opts.resolveHost ??
      (async (h: string) => (await lookup(h, { all: true, verbatim: true })).map((a) => a.address));
    let addresses: string[];
    try {
      addresses = await resolveHost(host);
    } catch {
      throw new RepoError(`clone rifiutato: ${host} non si risolve.`);
    }
    if (addresses.length === 0 || addresses.some((a) => isNonPublicIp(a))) {
      throw new RepoError(
        `clone rifiutato: ${host} risolve a un indirizzo non pubblico (${addresses.join(', ') || 'nessuno'}).`,
      );
    }
  }

  /** Clone a remote repo into the workspace and register it. Never overwrites. */
  async clone(rawUrl: string): Promise<Repo> {
    const { url, id, destination } = this.previewClone(rawUrl);
    await this.vetCloneHost(url.hostname);
    const reposDir = this.containedPath(['repos'], true);
    const checkoutPath = join(reposDir, id);
    if (
      checkoutPath !== destination ||
      lstatSync(checkoutPath, { throwIfNoEntry: false }) !== undefined
    ) {
      throw new RepoError(`${destination} esiste già o è cambiato: non sovrascrivo un checkout.`);
    }
    const result = await this.git(
      [
        ...HOST_GIT_NEUTRAL,
        '-c',
        'protocol.allow=https',
        '-c',
        'credential.helper=',
        // The vetted host is the host git talks to: a redirect must not
        // carry the clone to an unvetted (possibly private) target.
        '-c',
        'http.followRedirects=false',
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
        `clone fallito per ${url.toString()}: ${redactGitStderr(result.stderr).trim().slice(0, 400) || 'git non ha detto perché'}`,
      );
    }
    const realCheckout = realpathSync(checkoutPath);
    if (!inside(this.workspaceReal(), realCheckout) || dirname(realCheckout) !== reposDir) {
      throw new RepoError(
        `clone rifiutato: il checkout è finito fuori dal workspace (${realCheckout}). Non lo registro.`,
      );
    }
    const detected = detectDefaultBase(realCheckout);
    const repo: Repo = {
      id,
      remoteUrl: url.toString(),
      checkoutPath: realCheckout,
      origin: 'clone',
      ...(detected === undefined
        ? {}
        : { defaultBase: detected, defaultBaseSource: 'detected' as const }),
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
    if (existing !== undefined) {
      // Fill a missing detected base (e.g. after the legacy migration);
      // an owner-configured base is never overwritten by detection.
      if (existing.defaultBaseSource === 'configured') return existing;
      const detected = detectDefaultBase(real);
      if (detected === undefined || detected === existing.defaultBase) return existing;
      const updated = {
        ...existing,
        defaultBase: detected,
        defaultBaseSource: 'detected' as const,
      };
      this.write(this.all().map((r) => (r.id === existing.id ? updated : r)));
      return updated;
    }
    const detected = detectDefaultBase(real);
    const repo: Repo = {
      id: this.freshId(slugify(name ?? basename(real))),
      checkoutPath: real,
      origin: 'local',
      ...(detected === undefined
        ? {}
        : { defaultBase: detected, defaultBaseSource: 'detected' as const }),
      createdAt: new Date().toISOString(),
      worktrees: [],
    };
    this.write([...this.all(), repo]);
    return repo;
  }

  /**
   * The owner-configured base for a project: wins over the detected
   * default (muffin-agent: origin/HEAD is `main`, work bases on `dev` by
   * explicit choice), loses to a per-task override. Branch existence is
   * verified at worktree creation, which fails loudly if it is gone.
   */
  setDefaultBase(repoId: string, base: string): Repo {
    if (!isValidBaseName(base)) throw new RepoError(`base non valida: ${base}`);
    const repo = this.get(repoId);
    if (repo === undefined) throw new RepoError(`repo non registrato: ${repoId}`);
    const updated = { ...repo, defaultBase: base, defaultBaseSource: 'configured' as const };
    this.write(this.all().map((r) => (r.id === repoId ? updated : r)));
    return updated;
  }

  /**
   * Resolve a worktree base without writing anything (the approval card
   * shows and binds exactly this): per-task override first, then the
   * owner-configured project base, then the repo's real default —
   * detected live from origin/HEAD, falling back to the detected base
   * saved for the repo. Indeterminable refuses: no hardcoded guess.
   */
  resolveBase(repo: Repo | undefined, checkoutPath: string, taskBase?: string): ResolvedBase {
    if (taskBase !== undefined) {
      if (!isValidBaseName(taskBase)) throw new RepoError(`base non valida: ${taskBase}`);
      return { base: taskBase, source: 'task' };
    }
    if (repo?.defaultBaseSource === 'configured' && repo.defaultBase !== undefined) {
      return { base: repo.defaultBase, source: 'configured' };
    }
    const detected = detectDefaultBase(checkoutPath) ?? repo?.defaultBase;
    if (detected !== undefined) return { base: detected, source: 'detected' };
    throw new RepoError(
      `base indeterminabile per ${repo?.id ?? checkoutPath}: nessun origin/HEAD da cui rilevare il branch di default e nessuna base configurata. ` +
        'Indica la base per questo task (base=…) o configurala per il progetto con `muffin progetto base <dir> <branch>`.',
    );
  }

  /**
   * Where a worktree for `repoRef` (registered id or absolute local
   * checkout) and `taskRaw` would land, real path, without creating
   * anything: what the approval card shows and binds. Also resolves the
   * source checkout's real path. Throws on a component symlink escaping
   * the workspace, an unknown id, or a source that moved since it was
   * registered.
   */
  previewWorktree(
    repoRef: string,
    taskRaw: string,
  ): { repoId: string; task: string; destination: string; source: string; origin: Repo['origin'] } {
    const task = slugify(taskRaw);
    let repoId: string;
    let source: string;
    let origin: Repo['origin'];
    if (isAbsolute(repoRef)) {
      source = realpathSync(repoRef);
      const existing = this.active().find((r) => r.checkoutPath === source);
      repoId = existing?.id ?? this.freshId(slugify(basename(source)));
      origin = existing?.origin ?? 'local';
    } else {
      const repo = this.get(repoRef);
      if (repo === undefined) throw new RepoError(`repo non registrato: ${repoRef}`);
      repoId = repo.id;
      origin = repo.origin;
      source = this.verifiedCheckout(repo);
    }
    const destination = this.containedPath(['worktrees', repoId, task], false);
    return { repoId, task, destination, source, origin };
  }

  /**
   * The registered checkout, revalidated now: it must still be the same
   * real directory that was registered (a swapped symlink refuses), and a
   * clone's checkout must still sit inside `<workspace>/repos`.
   */
  verifiedCheckout(repo: Repo): string {
    let real: string;
    try {
      real = realpathSync(repo.checkoutPath);
    } catch {
      throw new RepoError(`checkout di ${repo.id} non disponibile: ${repo.checkoutPath}`);
    }
    if (real !== repo.checkoutPath) {
      throw new RepoError(
        `checkout di ${repo.id} è cambiato (${repo.checkoutPath} ora porta a ${real}): rifiuto.`,
      );
    }
    if (repo.origin === 'clone') {
      const reposDir = this.containedPath(['repos'], false);
      if (dirname(real) !== reposDir) {
        throw new RepoError(
          `checkout clone di ${repo.id} fuori da ${reposDir} (${real}): rifiuto.`,
        );
      }
    }
    return real;
  }

  /**
   * Environment overrides emptying every filter driver the config
   * defines as seen from inside `worktree` (includes followed, as git
   * itself would). The view from inside is the one the checkout will
   * use: a conditional include (`includeIf "gitdir:…/.git/worktrees/**"`,
   * `onbranch:muffin/…`) can define a `filter.<name>.smudge/process`
   * that the source checkout never sees, and a `.gitattributes` naming
   * it would execute it on the host during checkout; emptied, the
   * checkout writes the raw blob — no filter runs. The overrides use
   * `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`, where
   * key and value are separate variables: `-c filter.a=b.smudge=` is
   * parsed as key `filter.a`, value `b.smudge=`, so a driver named
   * `a=b` would keep its smudge armed under the `-c` form. Fail closed:
   * if the drivers cannot be enumerated, the checkout does not happen.
   */
  private async filterNeutralEnv(worktree: string): Promise<Record<string, string>> {
    // --name-only: keys only, never values. A planted config value over
    // the 16MB maxBuffer (or a slow enumeration hitting the timeout)
    // used to truncate the listing and, with the exit code flattened to
    // 1, read as "no filters" — fail-open, the real smudge armed.
    const listed = await this.git(
      [...HOST_GIT_NEUTRAL, 'config', '--null', '--name-only', '--get-regexp', '^filter\\.'],
      { cwd: worktree, timeoutMs: 30_000 },
    );
    // Exit 1 means "no matches" only with empty stdout/stderr; code 1
    // carrying partial output is a truncated enumeration, not a verdict.
    if (
      (listed.code !== 0 && listed.code !== 1) ||
      (listed.code === 1 && (listed.stdout !== '' || listed.stderr !== ''))
    ) {
      throw new RepoError(
        'worktree rifiutato: non riesco a elencare i filter della config vista dal nuovo worktree per neutralizzarli.',
      );
    }
    const drivers = new Set<string>();
    for (const entry of listed.stdout.split('\0')) {
      const key = entry.trim();
      const match = key.match(/^filter\.(.+)\.(?:smudge|clean|process|required)$/i);
      if (match !== null) drivers.add(match[1] as string);
    }
    const entries = [...drivers].flatMap(
      (driver) =>
        [
          [`filter.${driver}.smudge`, ''],
          [`filter.${driver}.clean`, ''],
          [`filter.${driver}.process`, ''],
          [`filter.${driver}.required`, 'false'],
        ] as const,
    );
    const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
    entries.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    return env;
  }

  /**
   * Undo a `worktree add` that already succeeded when a later step
   * fails: remove the worktree (forced — a partial checkout is dirty by
   * construction) and delete its `muffin/<task>` branch, so no orphan
   * blocks the next attempt at the same task. Returns false when any
   * piece survives; the caller declares that instead of hiding it.
   * Removal runs under the same host-git neutralization, and a path
   * swapped for a symlink is unlinked as a link, never followed.
   */
  private async discardWorktree(checkout: string, path: string, branch: string): Promise<boolean> {
    const removed = await this.git([...HOST_GIT_NEUTRAL, 'worktree', 'remove', '--force', path], {
      cwd: checkout,
      timeoutMs: 120_000,
    });
    if (removed.code !== 0) {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (st !== undefined) {
        if (st.isSymbolicLink()) {
          rmSync(path, { force: true }); // the link itself, never its target
        } else if (realpathSync(path) === path) {
          rmSync(path, { recursive: true, force: true });
        }
      }
      await this.git([...HOST_GIT_NEUTRAL, 'worktree', 'prune'], {
        cwd: checkout,
        timeoutMs: 30_000,
      });
    }
    const branchDeleted = await this.git([...HOST_GIT_NEUTRAL, 'branch', '-D', branch], {
      cwd: checkout,
      timeoutMs: 30_000,
    });
    return lstatSync(path, { throwIfNoEntry: false }) === undefined && branchDeleted.code === 0;
  }

  /**
   * Create the task worktree. `resolved` is the base the approval card
   * bound (task override, configured project base, or detected default —
   * see `resolveBase`); omitted, it is resolved here the same way. For a
   * clone the base resolves as `origin/<base>` when present; for a local
   * repo as the local branch. If the named base does not exist this fails
   * and says so — it never silently bases the task on something else. A
   * detected base is saved per repo. The destination's every component
   * is realpath-contained in the workspace before git runs, and the
   * created worktree is re-checked after.
   */
  async createWorktree(
    repoId: string,
    taskRaw: string,
    resolved?: ResolvedBase,
  ): Promise<{ repo: Repo; worktree: Omit<RepoWorktree, 'projectId'> }> {
    const repo = this.get(repoId);
    if (repo === undefined) throw new RepoError(`repo non registrato: ${repoId}`);
    const { base, source } = resolved ?? this.resolveBase(repo, this.verifiedCheckout(repo));
    if (!isValidBaseName(base)) {
      throw new RepoError(`base non valida: ${base}`);
    }
    if (source === 'detected' && repo.defaultBase !== base) {
      const updated = { ...repo, defaultBase: base, defaultBaseSource: 'detected' as const };
      this.write(this.all().map((r) => (r.id === repoId ? updated : r)));
    }
    const task = slugify(taskRaw);
    if (repo.worktrees.some((w) => w.task === task)) {
      throw new RepoError(`worktree «${task}» esiste già per ${repo.id}.`);
    }
    const checkout = this.verifiedCheckout(repo);
    const preview = this.previewWorktree(repoId, taskRaw);
    const candidates = repo.origin === 'clone' ? [`origin/${base}`, base] : [base];
    let resolvedRef: string | undefined;
    for (const candidate of candidates) {
      const check = await this.git(
        [...HOST_GIT_NEUTRAL, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`],
        {
          cwd: checkout,
          timeoutMs: 30_000,
        },
      );
      if (check.code === 0) {
        resolvedRef = candidate;
        break;
      }
    }
    if (resolvedRef === undefined) {
      throw new RepoError(
        `base «${base}» non esiste in ${repo.id} (provate: ${candidates.join(', ')}). Dimmi un’altra base.`,
      );
    }
    const branch = `muffin/${task}`;
    const dir = this.containedPath(['worktrees', repo.id], true);
    const path = join(dir, task);
    if (path !== preview.destination || lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
      throw new RepoError(
        `${preview.destination} esiste già o è cambiato: non lo riuso in silenzio.`,
      );
    }
    // Host git, planted config: hooks/fsmonitor neutralized by the prefix
    // on every invocation. The worktree is created `--no-checkout` first,
    // because the filter drivers that matter are the ones the config
    // defines as seen *inside the new worktree* — a conditional include
    // (`includeIf gitdir:`/`onbranch:`) matching only the new gitdir or
    // the `muffin/<task>` branch is invisible from the source checkout,
    // and its smudge would execute during a one-step `worktree add`
    // checkout. Enumerate there, empty each driver, then checkout.
    const added = await this.git(
      [...HOST_GIT_NEUTRAL, 'worktree', 'add', '--no-checkout', '-b', branch, path, resolvedRef],
      {
        cwd: checkout,
        timeoutMs: 120_000,
      },
    );
    if (added.code !== 0) {
      throw new RepoError(
        `worktree fallito: ${redactGitStderr(added.stderr).trim().slice(0, 400) || 'git non ha detto perché'}`,
      );
    }
    // Past this point the worktree and its branch exist: any failure
    // removes both before refusing, so an orphan never blocks the next
    // attempt at this task (and a half-checked-out tree is never left
    // looking usable). A cleanup that itself fails is declared.
    try {
      const realPath = realpathSync(path);
      if (realPath !== path || !inside(this.workspaceReal(), realPath)) {
        throw new RepoError(
          `worktree rifiutato: è finito fuori dal workspace (${realPath}). Non lo registro né lo concedo.`,
        );
      }
      const filterEnv = await this.filterNeutralEnv(realPath);
      const checkedOut = await this.git([...HOST_GIT_NEUTRAL, 'checkout', '-f', branch], {
        cwd: realPath,
        timeoutMs: 120_000,
        env: filterEnv,
      });
      if (checkedOut.code !== 0) {
        throw new RepoError(
          `worktree fallito (checkout): ${redactGitStderr(checkedOut.stderr).trim().slice(0, 400) || 'git non ha detto perché'}`,
        );
      }
      return {
        repo,
        worktree: {
          task,
          path: realPath,
          branch,
          base: resolvedRef,
          createdAt: new Date().toISOString(),
        },
      };
    } catch (error) {
      const cleaned = await this.discardWorktree(checkout, path, branch).catch(() => false);
      const message = error instanceof Error ? error.message : String(error);
      throw new RepoError(
        cleaned
          ? message
          : `${message} Attenzione: non sono riuscito a rimuovere il worktree orfano ${path} e/o il branch ${branch}: vanno rimossi a mano.`,
      );
    }
  }

  /** Attach the project grant id once the caller has granted the exact root. */
  recordWorktree(repoId: string, worktree: RepoWorktree): Repo {
    const expected = this.containedPath(['worktrees', repoId, worktree.task], false);
    if (worktree.path !== expected || realpathSync(worktree.path) !== expected) {
      throw new RepoError(
        `worktree ${worktree.path} non è la destinazione contenuta ${expected}: non lo registro.`,
      );
    }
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
