import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { Project, ProjectRegistry } from '../../core/projects/registry.js';
import { isSensitiveName } from '../../core/projects/sensitive.js';
import type { RegisteredTool } from '../loop.js';
import type { ToolSpec } from '../providers/types.js';

/**
 * `git_publish` — push di un branch e PR, con l'account GitHub **dell'owner**
 * (ADR-0117, F10, D-5, #665).
 *
 * È l'unico punto di Muffin che fa uscire lavoro verso un terzo con una
 * identità dell'owner, quindi è stretto su ogni lato, e **ogni chiamata chiede**:
 *
 *  - **Card sempre** (`outward.publish`, riga `outward`: `ask` all'owner, mai a un
 *    principal `system`). La card mostra l'oggetto esatto — repo, branch, HEAD,
 *    commit, diffstat, titolo e testo della PR — e l'approvazione è legata a
 *    quella stessa stringa: se il repo cambia fra la domanda e il sì, il sì non
 *    vale più.
 *  - **Rifiutato a codice, non a prompt**: nessun `--force` né `+refspec`, nessuna
 *    cancellazione di branch, nessun tag, nessun push su un branch protetto o sul
 *    base della PR, nessun remote che non sia `origin` su github.com.
 *  - **Le credenziali non si vedono mai.** Gira sull'host con quelle che l'owner ha
 *    già (`git` + credential helper, `gh auth`): non le legge, non le passa al
 *    modello, non entrano nella sandbox. Se `gh` non è loggato dice di fare `gh auth
 *    login` — non lo fa lui.
 *  - **La config locale del repo è codice che girerebbe sull'host con le
 *    credenziali** (`core.hooksPath`, `credential.helper`, `url.*.insteadOf`,
 *    `core.sshCommand`…): un comando in sandbox ha scritto nel progetto, quindi si
 *    ammette solo un elenco chiuso di chiavi innocue, e ogni altra si rifiuta
 *    nominandola. Hook disattivati, `--no-verify`.
 *  - **Si rilegge, non si crede**: dopo `gh pr create` si rilegge la PR da GitHub e
 *    si riporta ciò che GitHub dice, non ciò che l'output sembrava dire.
 */
export const publishCapability: CapabilityDecl = {
  id: 'outward.publish',
  effect: 'outward',
  risk: 'high',
  // Un branch pubblicato e una PR aperta si possono chiudere e cancellare, ma non
  // si ritirano: sono già stati visti, notificati, indicizzati.
  reversible: 'no',
  rerunnable: false,
  resourceKind: 'none',
  policyArgs: ['title'],
  hostOnly: true,
  timeoutMs: 180_000,
};

export const publishSpec: ToolSpec = {
  name: 'git_publish',
  description:
    "Push the current branch of a project and open a GitHub pull request, as the owner's own GitHub account. " +
    'Use it when the work in a granted project is committed on a feature branch and ready for review. ' +
    'Not for committing (commit first, with project_run), not for force-pushing, deleting branches or tags, ' +
    'nor for pushing the default or a protected branch: those are refused. The owner is ALWAYS asked and sees the ' +
    'repo, branch, commits, diff summary, title and body, so write a clear title and a body that says what ' +
    'changed and why. `cwd` must be an absolute path inside a project granted with git publishing. ' +
    'Returns the PR URL read back from GitHub.',
  inputSchema: {
    type: 'object',
    properties: {
      cwd: { type: 'string', description: 'Absolute path inside the project (its repo is used).' },
      title: { type: 'string', description: 'PR title, one line.' },
      body: { type: 'string', description: 'PR description (what changed and why).' },
      base: {
        type: 'string',
        description: "Branch the PR targets. Default: the repository's default branch.",
      },
      draft: { type: 'boolean', description: 'Open as a draft. Default true.' },
    },
    required: ['cwd', 'title'],
  },
};

const argsSchema = z.object({
  cwd: z.string().min(1),
  title: z
    .string()
    .min(1)
    .max(200)
    .refine((t) => !/[\r\n]/.test(t), 'title must be one line'),
  body: z.string().max(10_000).optional(),
  base: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/)
    .optional(),
  draft: z.boolean().optional(),
});

/** Branch che non si pubblicano mai da qui: li tocca solo chi rivede una PR. */
const PROTECTED = [
  /^(main|master|dev|develop|development|trunk|production|prod|stable)$/,
  /^release\/.+/,
  /^hotfix\/.+/,
];

/**
 * Le sole chiavi della config **locale** del repo ammesse. Tutto il resto è codice
 * o rete che girerebbe sull'host con le credenziali dell'owner.
 */
const ALLOWED_LOCAL_KEYS: RegExp[] = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf)$/,
  /^remote\.origin\.(url|fetch)$/,
  /^branch\..+\.(remote|merge|rebase|description|vscode-merge-base|github-pr-owner-number)$/,
  /^user\.(name|email)$/,
  /^(push\.(default|autosetupremote)|pull\.rebase|init\.defaultbranch|fetch\.prune|commit\.gpgsign|merge\.ff)$/,
  /^submodule\.[^.]+\.(url|active|branch)$/,
  /^submodule\.active$/,
];

const GITHUB_URL = [
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/,
  /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/,
  /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/,
];

const execFileP = promisify(execFile);

export type PublishRunner = (
  file: 'git' | 'gh',
  args: string[],
  opts: { cwd: string; timeoutMs: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Secrets the host tools might echo: never into the model's context. */
export function scrub(text: string): string {
  return text
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[token]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[token]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[credenziali]@')
    .replace(/(Authorization:\s*)\S+(\s+\S+)?/gi, '$1[credenziali]');
}

/** Env for the owner's git/gh: theirs, minus anything that redirects git itself. */
function hostEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG(_.*)?|EXEC_PATH|NAMESPACE|COMMON_DIR|PAGER|EXTERNAL_DIFF|SSH_COMMAND|PROXY_COMMAND)$/.test(
        k,
      )
    )
      continue;
    out[k] = v;
  }
  out.GIT_TERMINAL_PROMPT = '0';
  out.GH_PROMPT_DISABLED = '1';
  out.GH_NO_UPDATE_NOTIFIER = '1';
  return out;
}

const realRunner: PublishRunner = async (file, args, opts) => {
  try {
    const r = await execFileP(file, args, {
      cwd: opts.cwd,
      env: hostEnv(),
      timeout: opts.timeoutMs,
      maxBuffer: 2_000_000,
      killSignal: 'SIGKILL',
    });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (error) {
    const e = error as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message: string;
    };
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message,
    };
  }
};

/** Read-only git for the card: no config but the repo's vetted one, no hooks, no ext. */
function gitRead(repo: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '--no-pager',
      '--no-replace-objects',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      ...args,
    ],
    {
      cwd: repo,
      encoding: 'utf8',
      timeout: 15_000,
      killSignal: 'SIGKILL',
      maxBuffer: 2_000_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...hostEnv(),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** The project this `cwd` belongs to, granted for writing with git publishing. */
export function projectForPublish(registry: ProjectRegistry, cwd: string): Project {
  if (!isAbsolute(cwd)) throw new Error('cwd must be an absolute path inside a granted project');
  let real: string;
  try {
    real = realpathSync(cwd);
  } catch {
    throw new Error(`cwd does not exist: ${cwd}`);
  }
  const live = new Set(registry.scopeRoots().map((r) => r.id));
  const eligible = registry
    .active()
    .filter((p) => live.has(p.id) && p.access === 'write' && p.git === 'publish');
  const hit = eligible.find((p) => inside(p.path, real));
  if (hit === undefined) {
    throw new Error(
      eligible.length === 0
        ? 'no project is granted for publishing. The owner can grant one with `muffin progetto aggiungi <dir> --scrittura --git publish`.'
        : `${cwd} is not inside a project granted for publishing (${eligible.map((p) => p.path).join(', ')}).`,
    );
  }
  return hit;
}

export type PublishPlan = {
  repoRoot: string;
  owner: string;
  repo: string;
  branch: string;
  base: string;
  defaultBase: boolean;
  baseHead: string;
  head: string;
  remoteUrl: string;
  commits: number;
  fileCount: number;
  stat: string;
  dirty: number;
  draft: boolean;
  title: string;
  body: string;
  /** What the owner sees, and what their yes is bound to. */
  object: string;
  /** Stable identity of that object. */
  scope: string;
};

/**
 * Reads the repo (read-only, bounded) and returns what would be published, or
 * throws a sentence that says what to fix. Synchronous on purpose: the card and
 * the approval scope are built from it, and both must be the same bytes the
 * handler will check again.
 */
export function planPublish(registry: ProjectRegistry, rawArgs: unknown): PublishPlan {
  const parsed = argsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`invalid arguments: ${issue?.path.join('.') ?? '?'} — ${issue?.message ?? ''}`);
  }
  const a = parsed.data;
  const project = projectForPublish(registry, a.cwd);
  const git = (args: string[], exact = false) => {
    try {
      const output = gitRead(realpathSync(a.cwd), args);
      return exact ? output : output.trim();
    } catch (error) {
      const e = error as { stderr?: Buffer | string; message: string };
      throw new Error(
        `git ${args[0]} failed: ${scrub(String(e.stderr ?? e.message)).slice(0, 300)}`,
      );
    }
  };

  const repoRoot = realpathSync(git(['rev-parse', '--show-toplevel']));
  if (!inside(project.path, repoRoot)) {
    throw new Error('the repository of this cwd is not inside the granted project');
  }
  const localAttributes = git([
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'info/attributes',
  ]);
  if (
    [join(repoRoot, '.gitattributes'), localAttributes].some((path) =>
      /filter=lfs/.test(safeRead(path)),
    )
  ) {
    throw new Error(
      'this repository uses Git LFS: pushing without its hooks would publish pointers without objects. Publish it by hand.',
    );
  }

  // 1. exactly one remote, origin; then the repo's local config: a closed list of harmless keys.
  const remotes = git(['remote'])
    .split('\n')
    .filter((r) => r !== '');
  if (remotes.length !== 1 || remotes[0] !== 'origin') {
    throw new Error(
      `the repository must have exactly one remote, "origin" (found: ${remotes.join(', ') || 'none'})`,
    );
  }

  const localConfig = git(['config', '--local', '--list', '--null']);
  for (const entry of localConfig.split('\0').filter((e) => e !== '')) {
    const key = entry.split('\n')[0]?.toLowerCase() ?? '';
    if (!ALLOWED_LOCAL_KEYS.some((re) => re.test(key))) {
      throw new Error(
        `the repository's local git config sets \`${key}\`, which could run code or redirect the push with the owner's credentials. Not publishing; the owner can remove it from .git/config.`,
      );
    }
  }
  // 2. origin must be GitHub.
  const url = git(['config', '--local', '--get', 'remote.origin.url']);
  let owner = '';
  let repo = '';
  for (const re of GITHUB_URL) {
    const m = re.exec(url);
    if (m !== null) {
      owner = m[1] ?? '';
      repo = m[2] ?? '';
      break;
    }
  }
  if (owner === '' || repo === '') {
    throw new Error('"origin" is not a github.com repository; publishing only targets GitHub.');
  }

  // 3. the branch: a feature branch, never the base or a protected one.
  let branch: string;
  try {
    branch = git(['symbolic-ref', '--short', 'HEAD']);
  } catch {
    throw new Error('HEAD is detached: check out a feature branch first');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,150}$/.test(branch) || branch.includes('..')) {
    throw new Error(`branch name not publishable: ${branch}`);
  }
  let base = a.base;
  if (base === undefined) {
    try {
      base = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, '');
    } catch {
      throw new Error("cannot tell the repository's default branch: pass `base`");
    }
  }
  if (PROTECTED.some((re) => re.test(branch)) || branch === base) {
    throw new Error(
      `refusing to publish "${branch}": it is the base or a protected branch. Work on a feature branch and publish that.`,
    );
  }
  let baseHead: string;
  try {
    baseHead = git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`]);
  } catch {
    throw new Error(
      `origin/${base} is not known to this clone: fetch it, or pass a \`base\` the clone has`,
    );
  }

  // 4. what would go out.
  const head = git(['rev-parse', '--verify', 'HEAD^{commit}']);
  const outgoing = `${baseHead}..${head}`;
  const range = `${baseHead}...${head}`;
  const commits = Number(git(['rev-list', '--count', outgoing]));
  if (!Number.isFinite(commits) || commits < 1) {
    throw new Error(`nothing to publish: "${branch}" has no commit beyond origin/${base}`);
  }
  const stat = git(['diff', '--no-ext-diff', '--no-textconv', '--stat=100', range]);
  const names = git(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', range], true)
    .split('\0')
    .filter(Boolean);
  // A file can be absent from the net diff and still be in the uploaded history.
  const historyNames = new Set(
    git(
      [
        'log',
        '--format=',
        '--name-only',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--diff-merges=separate',
        outgoing,
      ],
      true,
    )
      .split('\0')
      .filter(Boolean),
  );
  const segreti = [...historyNames].filter((n) => isSensitiveName(n.split('/').pop() ?? n));
  if (segreti.length > 0) {
    throw new Error(
      `the branch changes files that look like secrets (${segreti.slice(0, 5).join(', ')}): not publishing. Remove them from the commits first.`,
    );
  }
  const dirty = git(['status', '--porcelain'])
    .split('\n')
    .filter((l) => l !== '').length;
  const draft = a.draft ?? true;
  const body = a.body ?? '';
  const statLines = stat.split('\n');
  const shown = statLines.slice(0, 11).join('\n');
  const more = statLines.length > 12 ? `\n… e altri ${statLines.length - 12} file` : '';
  const last = statLines.length > 11 ? `\n${statLines[statLines.length - 1]}` : '';

  const object = [
    `Pubblica su GitHub con il TUO account: ${owner}/${repo}`,
    `push:   ${branch} → origin/${branch}   (HEAD ${head}, ${commits} commit)`,
    `PR:     ${branch} → ${base}   (base ${baseHead})${draft ? ' (bozza)' : ''}`,
    `titolo: ${a.title}`,
    body === '' ? 'testo:  (vuoto)' : `testo:\n${body}`,
    `diff:\n${shown}${more}${last}`,
    dirty > 0 ? `attenzione: ${dirty} file non committati NON sono inclusi` : '',
  ]
    .filter((l) => l !== '')
    .join('\n');
  const scope = createHash('sha256')
    .update(JSON.stringify([repoRoot, url, object]))
    .digest('hex');

  return {
    repoRoot,
    owner,
    repo,
    branch,
    base,
    defaultBase: a.base === undefined,
    baseHead,
    head,
    remoteUrl: url,
    commits,
    fileCount: names.length,
    stat,
    dirty,
    draft,
    title: a.title,
    body,
    object,
    scope,
  };
}

function safeRead(path: string): string {
  const limit = 1_000_000;
  let fd: number | undefined;
  try {
    if (!lstatSync(path).isFile()) throw new Error('not a regular file');
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > limit) throw new Error('not a bounded regular file');
    const buffer = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (count === 0) return buffer.toString('utf8', 0, offset);
      offset += count;
    }
    throw new Error('file exceeded the size limit');
  } catch (error) {
    if (fd === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new Error('cannot inspect Git attributes safely; publish this repository by hand.');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const ghFailure = (r: { stderr: string; stdout: string }) =>
  scrub(`${r.stderr}\n${r.stdout}`).trim().slice(0, 400);

const pullFields =
  'url,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,baseRefName,title,body,state,isDraft';
const pullFactsSchema = z.object({
  url: z.string(),
  headRefName: z.string(),
  headRefOid: z.string(),
  headRepository: z.object({ name: z.string() }),
  headRepositoryOwner: z.object({ login: z.string() }),
  isCrossRepository: z.boolean(),
  baseRefName: z.string(),
  title: z.string(),
  body: z.string(),
  state: z.string(),
  isDraft: z.boolean(),
});
const repositoryFactsSchema = z.object({
  data: z.object({
    repository: z.object({
      nameWithOwner: z.string(),
      defaultBranchRef: z.object({ name: z.string() }),
      ref: z.object({ branchProtectionRule: z.object({ id: z.string() }).nullable() }).nullable(),
    }),
  }),
});
const branchRulesSchema = z.array(z.object({ type: z.string() }));
const branchProtectionQuery = `query($owner: String!, $repo: String!, $branch: String!) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    defaultBranchRef { name }
    ref(qualifiedName: $branch) { branchProtectionRule { id } }
  }
}`;

function remoteJson(result: { code: number; stdout: string }): unknown {
  if (result.code !== 0) return undefined;
  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

function pullNumber(url: string, plan: PublishPlan): string | undefined {
  const parts = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/i.exec(url);
  return parts?.[1]?.toLowerCase() === plan.owner.toLowerCase() &&
    parts?.[2]?.toLowerCase() === plan.repo.toLowerCase()
    ? parts[3]
    : undefined;
}

function matchesPull(facts: z.infer<typeof pullFactsSchema>, plan: PublishPlan): boolean {
  return (
    facts.headRefName === plan.branch &&
    facts.headRepository.name.toLowerCase() === plan.repo.toLowerCase() &&
    facts.headRepositoryOwner.login.toLowerCase() === plan.owner.toLowerCase() &&
    !facts.isCrossRepository &&
    facts.baseRefName === plan.base &&
    facts.title === plan.title &&
    facts.body === plan.body &&
    facts.state === 'OPEN' &&
    facts.isDraft === plan.draft
  );
}

export function makeGitPublishTool(
  registry: ProjectRegistry,
  runner: PublishRunner = realRunner,
): RegisteredTool {
  return {
    capability: publishCapability.id,
    spec: publishSpec,
    // The only text a throw can carry is ours (the plan's sentences, scrubbed git stderr).
    throwTier: 0,
    exactApproval: (args) => planPublish(registry, args),
    handler: async (args, ctx) => {
      let plan: PublishPlan;
      try {
        plan = planPublish(registry, args);
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          tier: 0,
        };
      }
      if (ctx.approvedScope === undefined) {
        return {
          content: 'Per pubblicare serve una card approvata per questo repository.',
          isError: true,
          tier: 0,
        };
      }
      if (ctx.approvedScope !== plan.scope) {
        return {
          content:
            "Il repository è cambiato dopo che l'owner ha approvato. Non ho pubblicato niente: riprova e la card mostrerà lo stato nuovo.",
          isError: true,
          tier: 0,
        };
      }
      const cwd = plan.repoRoot;
      const repoArg = `github.com/${plan.owner}/${plan.repo}`;
      const repoPath = `repos/${plan.owner}/${plan.repo}`;
      const t = 60_000;

      // gh first: don't push a branch we then cannot open a PR for.
      const auth = await runner('gh', ['auth', 'status', '--hostname', 'github.com'], {
        cwd,
        timeoutMs: 20_000,
      });
      if (auth.code !== 0) {
        return {
          content:
            "`gh` non è installato o non è collegato a GitHub su questo computer. L'owner deve eseguire `gh auth login`: io non lo faccio e non vedo le sue credenziali. Non ho pubblicato niente.",
          isError: true,
          tier: 0,
        };
      }

      const repositoryResult = await runner(
        'gh',
        [
          'api',
          'graphql',
          '--hostname',
          'github.com',
          '-f',
          `query=${branchProtectionQuery}`,
          '-f',
          `owner=${plan.owner}`,
          '-f',
          `repo=${plan.repo}`,
          '-f',
          `branch=refs/heads/${plan.branch}`,
        ],
        { cwd, timeoutMs: t },
      );
      const repository = repositoryFactsSchema.safeParse(remoteJson(repositoryResult));
      if (
        !repository.success ||
        repository.data.data.repository.nameWithOwner.toLowerCase() !==
          `${plan.owner}/${plan.repo}`.toLowerCase()
      ) {
        return {
          content:
            'Impossibile verificare il repository e il branch di destinazione su GitHub. Nessun push eseguito.',
          isError: true,
          tier: 0,
        };
      }
      const target = repository.data.data.repository;
      if (plan.branch === target.defaultBranchRef.name || target.ref?.branchProtectionRule) {
        return {
          content: `GitHub indica ${plan.branch} come branch predefinito o protetto. Nessun push eseguito.`,
          isError: true,
          tier: 0,
        };
      }
      if (plan.defaultBase && plan.base !== target.defaultBranchRef.name) {
        return {
          content:
            'Il branch predefinito su GitHub è diverso da quello nella card. Aggiorna il riferimento locale e chiedi una nuova approvazione.',
          isError: true,
          tier: 0,
        };
      }
      // This endpoint includes rules for branch names that do not yet exist.
      const rulesResult = await runner(
        'gh',
        [
          'api',
          '--hostname',
          'github.com',
          `${repoPath}/rules/branches/${encodeURIComponent(plan.branch)}`,
        ],
        { cwd, timeoutMs: t },
      );
      const rules = branchRulesSchema.safeParse(remoteJson(rulesResult));
      if (!rules.success || rules.data.length > 0) {
        return {
          content:
            'Il branch di destinazione ha regole attive oppure GitHub non permette di verificarle. Nessun push eseguito.',
          isError: true,
          tier: 0,
        };
      }

      const exists = await runner(
        'gh',
        [
          'pr',
          'list',
          '--repo',
          repoArg,
          '--head',
          plan.branch,
          '--state',
          'open',
          '--limit',
          '2',
          '--json',
          pullFields,
        ],
        { cwd, timeoutMs: t },
      );
      const openPulls = z.array(pullFactsSchema).safeParse(remoteJson(exists));
      if (!openPulls.success || openPulls.data.length > 1) {
        return {
          content:
            'Impossibile determinare una sola PR aperta per questo branch. Nessun push eseguito.',
          isError: true,
          tier: 0,
        };
      }
      const already = openPulls.data[0];
      let number = already === undefined ? undefined : pullNumber(already.url, plan);
      if (already !== undefined && (number === undefined || !matchesPull(already, plan))) {
        return {
          content:
            'La PR esistente per il branch ha origine, base o metadati diversi dalla card. Nessun push eseguito.',
          isError: true,
          tier: 0,
        };
      }

      const baseRef = `refs/heads/${plan.base}`;
      const remote = await runner(
        'git',
        ['ls-remote', '--exit-code', '--refs', plan.remoteUrl, baseRef],
        { cwd, timeoutMs: t },
      );
      if (remote.code !== 0 || remote.stdout.trim() !== `${plan.baseHead}\t${baseRef}`) {
        return {
          content: `GitHub non conferma il commit base di origin/${plan.base} mostrato nella card. Aggiorna il riferimento locale e chiedi una nuova approvazione.`,
          isError: true,
          tier: 0,
        };
      }

      const push = await runner(
        'git',
        [
          '--no-replace-objects',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.fsmonitor=false',
          'push',
          '--no-verify',
          '--no-follow-tags',
          '--recurse-submodules=no',
          plan.remoteUrl,
          `${plan.head}:refs/heads/${plan.branch}`,
        ],
        { cwd, timeoutMs: 120_000 },
      );
      if (push.code !== 0) {
        return {
          content: `Il push è fallito (non è stato aperta nessuna PR): ${ghFailure(push)}`,
          isError: true,
          tier: 3,
        };
      }

      if (already === undefined) {
        const create = await runner(
          'gh',
          [
            'pr',
            'create',
            '--repo',
            repoArg,
            '--head',
            plan.branch,
            '--base',
            plan.base,
            '--title',
            plan.title,
            '--body',
            plan.body,
            ...(plan.draft ? ['--draft'] : []),
          ],
          { cwd, timeoutMs: t },
        );
        if (create.code !== 0) {
          return {
            content: `Il branch ${plan.branch} è stato pubblicato ma la PR non si è aperta: ${ghFailure(create)}`,
            isError: true,
            tier: 3,
          };
        }
        number = pullNumber(create.stdout.trim(), plan);
      }

      // Read it back: report what GitHub says, not what the output seemed to say.
      if (number === undefined) {
        return {
          content: 'Push fatto, ma GitHub non ha restituito un riferimento verificabile alla PR.',
          isError: true,
          tier: 3,
        };
      }
      const view = await runner(
        'gh',
        ['pr', 'view', number, '--repo', repoArg, '--json', pullFields],
        { cwd, timeoutMs: t },
      );
      const verification = pullFactsSchema.safeParse(remoteJson(view));
      if (
        !verification.success ||
        pullNumber(verification.data.url, plan) !== number ||
        !matchesPull(verification.data, plan) ||
        verification.data.headRefOid !== plan.head
      ) {
        return {
          content: `Push fatto, ma non sono riuscito a verificare la PR #${number} su GitHub. Non darla per aperta: controlla il repository.`,
          isError: true,
          tier: 3,
        };
      }
      const facts = verification.data;
      return {
        content:
          `${already === undefined ? 'PR aperta' : 'Branch aggiornato, PR già aperta'} (verificata su GitHub): ${facts.url}\n` +
          `${plan.branch} → ${plan.base}, stato ${facts.state}${facts.isDraft ? ', bozza' : ''}.`,
        tier: 3,
      };
    },
  };
}
