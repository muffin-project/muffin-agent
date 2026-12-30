import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { RepoError, type RepoRegistry } from '../../core/coding/repos.js';
import type { SessionExecGrants } from '../../core/coding/session-grants.js';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { ProjectRegistry } from '../../core/projects/registry.js';
import { EXEC_MAX_TIMEOUT_MS, type SandboxExecutor } from '../../core/sandbox/executor.js';
import type { RegisteredTool } from '../loop.js';
import type { ToolSpec } from '../providers/types.js';
import { DISK_TIER } from './fs.js';
import { formatExecOutcome, sandboxAssente, shellInvocation } from './shell.js';

/**
 * The minimal coding harness (#1339, superseding F3 #1068).
 *
 * Read/search/edit stay the existing fs tools — mapped, not duplicated.
 * This file adds only the exec lane and the repo doors:
 *
 *  - `coding_run` (`sys.project.exec`): a sandboxed command inside exactly
 *    one granted root — the Muffin workspace (session grant: the owner
 *    approves the first command of the session, then it runs alone) or a
 *    project/worktree the owner granted write+exec. The kernel verdict is
 *    `draft`; the loop escalates to `ask` when the shadow-git checkpoint
 *    is incomplete, the platform cannot block AF_UNIX (macOS), the turn is
 *    tainted at tier 3, or no grant
 *    covers the root yet. Grant + directory identity are revalidated at
 *    spawn (`validateScope`), also on the auto-allow path.
 *  - `repo_clone`: remote https only, into the workspace. Asks.
 *  - `repo_worktree`: one worktree per task from `dev` by default; the
 *    exact worktree root gets the write+exec grant. Asks. The common
 *    gitdir is never granted writable as a whole.
 *  - `repo_list`: registered repos, grants and worktrees. Read-only.
 *
 * Delegate/subagents are deliberately out of this slice.
 */

export const codingExecCapability: CapabilityDecl = {
  id: 'sys.project.exec',
  effect: 'host',
  risk: 'high',
  // `undoable` is a promise the loop keeps: complete checkpoint or ask.
  reversible: 'undoable',
  rerunnable: false,
  resourceKind: 'none',
  policyArgs: ['command'],
  hostOnly: true,
  // No maxTaint pin: ADR-0075 forbids one on a reversible declaration.
  // Tier 3 (web/search/mcp bytes in the turn) escalates to ask through
  // autoAllowBlocker instead; tier 2 (the owner's own disk via fs_read) is
  // the normal coding flow, bounded by grant + sandbox + checkpoint.
  timeoutMs: EXEC_MAX_TIMEOUT_MS,
};

export const repoCloneCapability: CapabilityDecl = {
  id: 'sys.project.clone',
  effect: 'host',
  risk: 'high',
  reversible: 'no',
  rerunnable: false,
  resourceKind: 'none',
  policyArgs: ['url'],
  hostOnly: true,
  maxTaint: 1,
  timeoutMs: 300_000,
};

export const repoWorktreeCapability: CapabilityDecl = {
  id: 'sys.project.worktree',
  effect: 'host',
  risk: 'high',
  reversible: 'no',
  rerunnable: false,
  resourceKind: 'none',
  policyArgs: ['repo', 'task'],
  hostOnly: true,
  maxTaint: 2,
  timeoutMs: 120_000,
};

export const repoListCapability: CapabilityDecl = {
  id: 'sys.project.read',
  effect: 'context',
  risk: 'low',
  reversible: 'yes',
  rerunnable: true,
  resourceKind: 'none',
  policyArgs: [],
  hostOnly: true,
};

export const codingCapabilities: CapabilityDecl[] = [
  codingExecCapability,
  repoCloneCapability,
  repoWorktreeCapability,
  repoListCapability,
];

const codingRunSpec: ToolSpec = {
  name: 'coding_run',
  description:
    'Use it when you run a non-interactive command for coding work (tests, build, lint, git read-only) inside exactly one granted root: ' +
    'the Muffin workspace, or a project/worktree granted write+commands. `cwd` is required and absolute, inside that root. ' +
    'Sandboxed: writes only inside the root (its .git is never writable), no network, a shadow-git checkpoint is taken first so /annulla can undo it. ' +
    'Not for reading/editing files (fs_read/fs_edit), the network (off), or anything outside a granted root (shell_run asks there). It runs without asking when a grant covers the root (workspace: after the owner approves the first command of the session; project: the owner grant) ' +
    'and the checkpoint is complete; otherwise the owner is asked and the card says why. Prefer fs_read/fs_search/fs_edit/apply_patch for files. ' +
    'A pipeline fails if any stage fails; the working directory does not persist between calls. Returns exit code, stdout, stderr and a grant/checkpoint receipt.',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command line to execute' },
      cwd: {
        type: 'string',
        description:
          'Absolute working directory inside the workspace or a granted project/worktree',
      },
      description: {
        type: 'string',
        description: 'One plain sentence for the owner: what this command does and why',
      },
      timeout_ms: { type: 'number', description: `Kill timeout in ms, max ${EXEC_MAX_TIMEOUT_MS}` },
    },
    required: ['command', 'cwd', 'description'],
  },
};

const repoCloneSpec: ToolSpec = {
  name: 'repo_clone',
  description:
    'Use it when the owner asks to clone a REMOTE https repository into the Muffin workspace (repos/<name>) and register it. Not for local paths, file:, ssh, localhost or URLs with credentials, which are refused: ' +
    'a local folder is granted by the owner with `muffin progetto aggiungi`, never cloned. Asks the owner first. After cloning, use repo_worktree for the task checkout.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'https://host/owner/repo remote URL' },
      description: { type: 'string', description: 'One plain sentence for the owner' },
    },
    required: ['url', 'description'],
  },
};

const repoWorktreeSpec: ToolSpec = {
  name: 'repo_worktree',
  description:
    'Use it when a coding task needs its own checkout: one worktree per task for a registered repo (repo_list shows them) or an absolute local checkout the owner already granted write, on branch muffin/<task>, based on dev by default. Not for working directly in the main checkout. ' +
    'The exact worktree root receives the write+commands grant, so fs_read/fs_search/fs_edit/apply_patch/coding_run work there. Asks the owner first. ' +
    'If the base branch does not exist it fails and says so instead of silently using another base.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Registered repo id from repo_list' },
      task: { type: 'string', description: 'Short task slug, e.g. fix-login' },
      base: { type: 'string', description: 'Base branch, default dev' },
      description: { type: 'string', description: 'One plain sentence for the owner' },
    },
    required: ['repo', 'task', 'description'],
  },
};

const repoListSpec: ToolSpec = {
  name: 'repo_list',
  description:
    'Use it when you need to know which repositories, checkouts, task worktrees and project grants exist (read/write/commands are separate). Not for file contents (fs_read). Read-only.',
  inputSchema: { type: 'object', properties: {} },
};

const runArgs = z.object({
  command: z.string().min(1),
  cwd: z.string().min(1),
  description: z.string().optional(),
  timeout_ms: z.number().int().min(1_000).max(EXEC_MAX_TIMEOUT_MS).optional(),
});

export type CodingDeps = {
  executor: Pick<SandboxExecutor, 'run'>;
  workspace: string;
  projects: ProjectRegistry;
  repos: RepoRegistry;
  sessionGrants: SessionExecGrants;
  platform?: NodeJS.Platform;
};

type ResolvedRoot = {
  root: string;
  cwdReal: string;
  kind: 'workspace' | 'project';
  /** Grant version captured now; revalidated at spawn. */
  version: string;
  projectId?: string;
};

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/**
 * Resolve the exact root for a cwd, or throw with what is missing.
 * Workspace first only when cwd is inside it and no narrower project grant
 * covers it (a worktree lives inside the workspace and must bind to its
 * own exact root, not the workspace grant).
 */
export function resolveCodingRoot(
  deps: Pick<CodingDeps, 'workspace' | 'projects' | 'sessionGrants'>,
  sessionId: string,
  args: unknown,
): ResolvedRoot {
  const parsed = runArgs.safeParse(args);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`invalid arguments: ${issue?.path.join('.') ?? '?'} — ${issue?.message ?? ''}`);
  }
  if (!isAbsolute(parsed.data.cwd)) {
    throw new Error('cwd must be an absolute path inside the workspace or a granted project');
  }
  let cwdReal: string;
  try {
    cwdReal = realpathSync(parsed.data.cwd);
  } catch {
    throw new Error(`cwd does not exist: ${parsed.data.cwd}`);
  }
  const grant = deps.projects.execGrantFor(cwdReal);
  if (grant !== undefined) {
    return {
      root: grant.root,
      cwdReal,
      kind: 'project',
      version: grant.version,
      projectId: grant.project.id,
    };
  }
  let workspaceReal: string;
  try {
    workspaceReal = realpathSync(deps.workspace);
  } catch {
    throw new Error('the Muffin workspace is unavailable');
  }
  if (inside(workspaceReal, cwdReal)) {
    const session = deps.sessionGrants.lookup(sessionId, workspaceReal);
    return {
      root: workspaceReal,
      cwdReal,
      kind: 'workspace',
      version: session?.version ?? 'no-session-grant',
    };
  }
  throw new Error(
    `${parsed.data.cwd} is outside the workspace and every project granted write+commands. ` +
      'The owner can grant a local folder with `muffin progetto aggiungi <dir> --scrittura --comandi` ' +
      '(read, write and commands are separate grants), or clone a remote repo with repo_clone.',
  );
}

/** Revalidate grant + directory identity; throws when either moved. */
function revalidate(
  deps: CodingDeps,
  sessionId: string,
  captured: ResolvedRoot,
  args: unknown,
): void {
  const now = resolveCodingRoot(deps, sessionId, args);
  if (now.root !== captured.root || now.cwdReal !== captured.cwdReal) {
    throw new Error('La radice concessa è cambiata. Non ho eseguito il comando.');
  }
  if (captured.kind === 'project' && now.version !== captured.version) {
    throw new Error('La concessione è cambiata o revocata. Non ho eseguito il comando.');
  }
  if (captured.kind === 'workspace' && captured.version !== 'no-session-grant') {
    if (now.version !== captured.version) {
      throw new Error('Il grant di sessione è stato revocato. Non ho eseguito il comando.');
    }
  }
}

export function afUnixBlockMissing(
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return platform === 'linux'
    ? undefined
    : `su ${platform === 'darwin' ? 'macOS' : platform} il sandbox non blocca ancora i socket locali (AF_UNIX): un comando potrebbe uscire dal recinto`;
}

export function makeCodingTools(deps: CodingDeps): RegisteredTool[] {
  const platform = deps.platform ?? process.platform;
  const codingRun: RegisteredTool = {
    capability: codingExecCapability.id,
    spec: codingRunSpec,
    throwTier: 0,
    checkpointRoot: (args, ctx) => resolveCodingRoot(deps, ctx.sessionId, args).root,
    autoAllowBlocker: (args, ctx, taint) => {
      const resolved = resolveCodingRoot(deps, ctx.sessionId, args);
      if (taint >= 3) return 'il turno contiene contenuto non fidato di livello 3';
      const afUnix = afUnixBlockMissing(platform);
      if (afUnix !== undefined) return afUnix;
      if (resolved.kind === 'workspace' && resolved.version === 'no-session-grant') {
        return (
          `primo comando della sessione nel workspace ${resolved.root}: ` +
          'il tuo sì concede la shell sandboxed in questa radice per questa sessione ' +
          '(revocabile con /coding revoca, mai la home intera)'
        );
      }
      return undefined;
    },
    approvalScope: (args) => {
      // No session id here: bind root identity + grant version + cwd. The
      // handler re-resolves with the real session and revalidates.
      const parsed = runArgs.parse(args);
      const cwdReal = realpathSync(parsed.cwd);
      const grant = deps.projects.execGrantFor(cwdReal);
      const root = grant?.root ?? realpathSync(deps.workspace);
      const invocation = shellInvocation(root, { command: parsed.command, cwd: cwdReal });
      return {
        binding: JSON.stringify([
          invocation.scope,
          grant?.version ?? 'workspace-session',
          parsed.command,
        ]),
        context:
          `Radice concessa: ${JSON.stringify(root)}\n` +
          `Comando eseguito da: ${JSON.stringify(cwdReal)}\n` +
          'Sandbox: scrittura solo nella radice, .git mai scrivibile, rete spenta, checkpoint shadow-git prima.',
        command: parsed.command,
      };
    },
    handler: async (args, ctx) => {
      let captured: ResolvedRoot;
      try {
        captured = resolveCodingRoot(deps, ctx.sessionId, args);
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          tier: 0,
        };
      }
      // The owner's yes on the ask card is the session grant for the
      // workspace root. It is recorded only here, after approval, and the
      // receipt below names it. A project grant needs no session record.
      let receipt: string;
      if (captured.kind === 'workspace' && captured.version === 'no-session-grant') {
        if (ctx.approvedScope === undefined) {
          return {
            content:
              'Nessun grant di sessione per il workspace: il primo comando chiede all’owner. Non eseguito.',
            isError: true,
            tier: 0,
          };
        }
        const granted = deps.sessionGrants.grant(ctx.sessionId, captured.root);
        if (granted === undefined) {
          return { content: 'Workspace non disponibile. Non eseguito.', isError: true, tier: 0 };
        }
        captured = { ...captured, version: granted.version };
        receipt = `[grant sessione concesso: shell sandboxed in ${captured.root} per questa sessione; revoca con /coding revoca]`;
      } else if (captured.kind === 'workspace') {
        receipt = `[grant sessione attivo: ${captured.root}]`;
      } else {
        receipt = `[grant progetto ${captured.projectId}: scrittura+comandi in ${captured.root}; revoca con muffin progetto revoca ${captured.projectId}]`;
      }
      const parsed = runArgs.parse(args);
      const invocation = shellInvocation(captured.root, {
        command: parsed.command,
        cwd: captured.cwdReal,
      });
      try {
        const result = await deps.executor.run({
          command: parsed.command,
          cwd: invocation.cwdResolved,
          ...(parsed.timeout_ms === undefined ? {} : { timeoutMs: parsed.timeout_ms }),
          writeScope: [captured.root],
          denyWrite: [join(captured.root, '.git')],
          // TOCTOU: grant version + root/cwd identity rechecked inside the
          // executor right before spawn, on auto-allow and ask paths alike.
          validateScope: () => revalidate(deps, ctx.sessionId, captured, args),
          ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        });
        const outcome = formatExecOutcome(parsed.command, result);
        return { ...outcome, content: `${outcome.content}\n${receipt}` };
      } catch (error) {
        return {
          content: `${sandboxAssente(codingRunSpec.name, error)}\n${receipt}`,
          isError: true,
          tier: 0,
        };
      }
    },
  };

  const repoClone: RegisteredTool = {
    capability: repoCloneCapability.id,
    spec: repoCloneSpec,
    throwTier: 0,
    approvalScope: (args) => {
      const url = String((args as { url?: unknown }).url ?? '');
      return {
        binding: JSON.stringify(['clone', url]),
        context: `Clone remoto in ${join(deps.workspace, 'repos')}: solo https, niente credenziali, niente percorsi locali.`,
        command: `git clone ${url}`,
      };
    },
    handler: async (args) => {
      const parsed = z.object({ url: z.string().min(1) }).safeParse(args);
      if (!parsed.success) return { content: 'url mancante', isError: true, tier: 0 };
      try {
        const repo = await deps.repos.clone(parsed.data.url);
        return {
          content:
            `Clonato e registrato: ${repo.id} in ${repo.checkoutPath} (remoto ${repo.remoteUrl}). ` +
            `Ora repo_worktree con repo="${repo.id}" crea il worktree del task da ${repo.defaultBase}. ` +
            `[ricevuta clone: ${repo.id} ${repo.createdAt}]`,
          tier: DISK_TIER,
        };
      } catch (error) {
        return {
          content: error instanceof RepoError ? error.message : String(error),
          isError: true,
          tier: 0,
        };
      }
    },
  };

  const repoWorktree: RegisteredTool = {
    capability: repoWorktreeCapability.id,
    spec: repoWorktreeSpec,
    throwTier: 0,
    approvalScope: (args) => {
      const a = args as { repo?: unknown; task?: unknown; base?: unknown };
      return {
        binding: JSON.stringify(['worktree', a.repo, a.task, a.base ?? 'dev']),
        context:
          'Worktree per task nel workspace; la radice esatta del worktree riceve scrittura+comandi. ' +
          'Il gitdir comune non diventa scrivibile in blocco.',
        command: `git worktree add muffin/${String(a.task ?? '')} da ${String(a.base ?? 'dev')}`,
      };
    },
    handler: async (args) => {
      const parsed = z
        .object({
          repo: z.string().min(1),
          task: z.string().min(1),
          base: z.string().min(1).optional(),
        })
        .safeParse(args);
      if (!parsed.success) return { content: 'repo/task mancanti', isError: true, tier: 0 };
      try {
        // A local folder enters only if the owner already granted it write
        // (read/write/exec are separate); registering it grants nothing new.
        let repoId = parsed.data.repo;
        if (isAbsolute(repoId)) {
          const real = realpathSync(repoId);
          const granted = deps.projects
            .scopeRoots()
            .some((r) => r.path === real && r.access === 'write');
          if (!granted) {
            return {
              content:
                `${real} non è concesso in scrittura: l'owner deve prima ` +
                '`muffin progetto aggiungi <dir> --scrittura` (lettura, scrittura e comandi sono separati).',
              isError: true,
              tier: 0,
            };
          }
          repoId = deps.repos.registerLocal(real).id;
        }
        const { repo, worktree } = await deps.repos.createWorktree(
          repoId,
          parsed.data.task,
          parsed.data.base ?? repo0Base(deps, repoId),
        );
        // Grant exactly the worktree root: write + exec, revocable by id.
        const project = deps.projects.add({
          path: worktree.path,
          access: 'write',
          exec: 'sandboxed',
          name: `${repo.id}-${worktree.task}`,
          origin: 'approved_request',
        });
        deps.repos.recordWorktree(repo.id, { ...worktree, projectId: project.id });
        return {
          content:
            `Worktree pronto: ${worktree.path} (branch ${worktree.branch}, base ${worktree.base}). ` +
            `Grant scrittura+comandi sulla radice esatta, id ${project.id} (revoca: muffin progetto revoca ${project.id}). ` +
            `Lavora lì con fs_read/fs_search/fs_edit/apply_patch/coding_run, cwd=${worktree.path}. ` +
            `[ricevuta worktree: ${repo.id}/${worktree.task} ${worktree.createdAt}]`,
          tier: 0,
        };
      } catch (error) {
        return {
          content: error instanceof Error ? error.message : String(error),
          isError: true,
          tier: 0,
        };
      }
    },
  };

  const repoList: RegisteredTool = {
    capability: repoListCapability.id,
    spec: repoListSpec,
    throwTier: 0,
    handler: async () => {
      const repos = deps.repos.active();
      const grants = deps.projects.active();
      const lines: string[] = [`Workspace: ${deps.workspace}`];
      if (repos.length === 0) lines.push('Nessun repo registrato: repo_clone per un remoto https.');
      for (const repo of repos) {
        lines.push(
          `- ${repo.id} (${repo.origin}${repo.remoteUrl === undefined ? '' : ` ${repo.remoteUrl}`}) checkout ${repo.checkoutPath} base ${repo.defaultBase}`,
        );
        for (const w of repo.worktrees) {
          lines.push(
            `  · worktree ${w.task}: ${w.path} branch ${w.branch} base ${w.base} grant ${w.projectId}`,
          );
        }
      }
      lines.push('Grant progetti (lettura/scrittura/comandi separati):');
      if (grants.length === 0) lines.push('- nessuno');
      for (const g of grants) {
        lines.push(
          `- ${g.id}: ${g.access === 'write' ? 'lettura+scrittura' : 'sola lettura'}${g.exec === 'sandboxed' ? '+comandi' : ''} ${g.path}`,
        );
      }
      return { content: lines.join('\n'), tier: DISK_TIER };
    },
  };

  return [codingRun, repoClone, repoWorktree, repoList];
}

function repo0Base(deps: CodingDeps, repoId: string): string {
  return deps.repos.get(repoId)?.defaultBase ?? 'dev';
}

export function codingToolNames(): string[] {
  return ['coding_run', 'repo_clone', 'repo_worktree', 'repo_list'];
}
