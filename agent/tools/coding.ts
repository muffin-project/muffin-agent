import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { RepoError, type RepoRegistry } from '../../core/coding/repos.js';
import { rootIdentity, type SessionExecGrants } from '../../core/coding/session-grants.js';
import { relativePathEscapes } from '../../core/config/workspace.js';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { ProjectRegistry } from '../../core/projects/registry.js';
import {
  EXEC_DEFAULT_TIMEOUT_MS,
  EXEC_MAX_TIMEOUT_MS,
  type SandboxExecutor,
} from '../../core/sandbox/executor.js';
import type { PreparedApprovalScope, RegisteredTool, ToolContext } from '../loop.js';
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
 *  - `repo_worktree`: one worktree per task from the repo's detected
 *    default branch (or the owner-configured project base, or a per-task
 *    override); the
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
    'Use it when a coding task needs its own checkout: one worktree per task for a registered repo (repo_list shows them) or an absolute local checkout the owner already granted write, on branch muffin/<task>, based on the repo default branch detected from origin/HEAD (or the base the owner configured for the project). Not for working directly in the main checkout. ' +
    'The exact worktree root receives the write+commands grant, so fs_read/fs_search/fs_edit/apply_patch/coding_run work there. Asks the owner first. ' +
    'If the base branch does not exist it fails and says so instead of silently using another base.',
  inputSchema: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Registered repo id from repo_list' },
      task: { type: 'string', description: 'Short task slug, e.g. fix-login' },
      base: {
        type: 'string',
        description:
          'Base branch override for this task; default is the configured project base or the detected origin/HEAD branch',
      },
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
  /** The user's home: a workspace that IS it refuses the coding lane. */
  userHome?: string;
  /** The Muffin home: a workspace at/inside/above it refuses the lane. */
  muffinHome?: string;
};

type ResolvedRoot = {
  root: string;
  cwdReal: string;
  kind: 'workspace' | 'project';
  /** Grant version captured now; revalidated at spawn. */
  version: string;
  /** Directory identity of the exact root, bound into the approval. */
  rootVersion: string;
  projectId?: string;
};

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!relativePathEscapes(rel) && !isAbsolute(rel));
}

function realish(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Resolve the exact root for a cwd, or throw with what is missing.
 *
 * The narrowest covering project grant binds first: a worktree inside the
 * workspace binds to its own exact root, and if that grant was revoked,
 * downgraded to read-only, or stripped of exec, the workspace session
 * grant does NOT take over the same tree — the fallback exists only when
 * no narrower grant covers the cwd. A workspace that is the user's whole
 * home (or touches the Muffin home) refuses the lane outright.
 */
export function resolveCodingRoot(
  deps: Pick<CodingDeps, 'workspace' | 'projects' | 'sessionGrants' | 'userHome' | 'muffinHome'>,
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
  let workspaceReal: string;
  try {
    workspaceReal = realpathSync(deps.workspace);
  } catch {
    throw new Error('the Muffin workspace is unavailable');
  }
  const inWorkspace = inside(workspaceReal, cwdReal);
  const covering = deps.projects.coveringGrantFor(cwdReal, { includeRevoked: true });
  // Both roots contain the cwd, so they are nested: the longer is deeper.
  // A covering grant at least as deep as the workspace binds; a broader
  // one does not override the workspace root inside it.
  if (covering !== undefined && (!inWorkspace || covering.root.length >= workspaceReal.length)) {
    const { project } = covering;
    if (project.revokedAt !== undefined) {
      throw new Error(
        `${cwdReal} è sotto il grant più stretto ${project.id} (${covering.root}), revocato dall'owner. ` +
          'Il grant di sessione del workspace non lo aggira: ' +
          `l'owner può riconcederlo con \`muffin progetto aggiungi ${covering.root} --scrittura --comandi\`.`,
      );
    }
    if (project.access !== 'write' || project.exec !== 'sandboxed') {
      throw new Error(
        `${cwdReal} è sotto il grant più stretto ${project.id} (${covering.root}: ` +
          `${project.access === 'write' ? 'scrittura' : 'sola lettura'}, comandi ${project.exec === 'sandboxed' ? 'concessi' : 'non concessi'}), ` +
          'che non concede scrittura+comandi. Il grant di sessione del workspace non lo aggira: ' +
          `l'owner può concedere comandi con \`muffin progetto aggiungi ${covering.root} --scrittura --comandi\`.`,
      );
    }
    if (covering.version === undefined) {
      throw new Error(`la concessione ${project.id} non si rivalida più. Non ho eseguito.`);
    }
    return {
      root: covering.root,
      cwdReal,
      kind: 'project',
      version: covering.version,
      rootVersion: covering.version,
      projectId: project.id,
    };
  }
  if (inWorkspace) {
    if (workspaceReal === realish(deps.userHome ?? homedir()) || workspaceReal === sep) {
      throw new Error(
        `il workspace è la home intera (${workspaceReal}): la corsia coding rifiuta di lavorare lì.`,
      );
    }
    if (deps.muffinHome !== undefined) {
      const muffinHome = realish(deps.muffinHome);
      if (inside(muffinHome, workspaceReal) || inside(workspaceReal, muffinHome)) {
        throw new Error(
          `il workspace ${workspaceReal} tocca la casa di Muffin (${muffinHome}): la corsia coding rifiuta di lavorare lì.`,
        );
      }
    }
    const rootVersion = rootIdentity(workspaceReal);
    if (rootVersion === undefined) throw new Error('the Muffin workspace is unavailable');
    const session = deps.sessionGrants.lookup(sessionId, workspaceReal);
    return {
      root: workspaceReal,
      cwdReal,
      kind: 'workspace',
      version: session?.version ?? 'no-session-grant',
      rootVersion,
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
  if (
    now.root !== captured.root ||
    now.cwdReal !== captured.cwdReal ||
    now.kind !== captured.kind ||
    now.projectId !== captured.projectId ||
    now.rootVersion !== captured.rootVersion ||
    now.version !== captured.version
  ) {
    throw new Error('La concessione o la radice approvata è cambiata. Non ho eseguito il comando.');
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

  /**
   * The consent binding for one coding_run: exact root + directory
   * identity, the grant that covers it (project version, or the session
   * grant this yes would create / the live one it rides on, named with
   * its session), cwd identity, command and timeout. The handler
   * recomputes it and refuses on any drift from the approved bytes.
   */
  const codingRunScope = (args: unknown, ctx?: ToolContext): PreparedApprovalScope => {
    const parsed = runArgs.parse(args);
    const resolved = resolveCodingRoot(deps, ctx?.sessionId ?? '', args);
    const invocation = shellInvocation(resolved.root, {
      command: parsed.command,
      cwd: resolved.cwdReal,
    });
    const timeoutMs = parsed.timeout_ms ?? EXEC_DEFAULT_TIMEOUT_MS;
    const createsSessionGrant =
      resolved.kind === 'workspace' && resolved.version === 'no-session-grant';
    const grantBinding =
      resolved.kind === 'project'
        ? ['project-grant', resolved.projectId, resolved.version]
        : [
            createsSessionGrant ? 'creates-session-grant' : 'session-grant',
            ctx?.sessionId ?? '',
            resolved.version,
          ];
    const context = [
      `Radice concessa: ${JSON.stringify(resolved.root)}`,
      `Comando eseguito da: ${JSON.stringify(resolved.cwdReal)}`,
      `Tempo massimo: ${timeoutMs / 1_000} s`,
      'Sandbox: scrittura solo nella radice, .git mai scrivibile, rete spenta, checkpoint shadow-git prima.',
    ];
    if (createsSessionGrant) {
      context.push(
        `Il tuo sì concede anche il grant di sessione: shell sandboxed in ${resolved.root} ` +
          'per questa sessione (revocabile con /coding revoca, mai la home intera).',
      );
    } else if (resolved.kind === 'workspace') {
      context.push(`Grant di sessione già attivo per ${resolved.root} in questa sessione.`);
    } else {
      context.push(
        `Grant progetto ${resolved.projectId}: scrittura+comandi in ${resolved.root} ` +
          `(revoca: muffin progetto revoca ${resolved.projectId}).`,
      );
    }
    return {
      binding: JSON.stringify([
        'coding_run',
        resolved.kind,
        resolved.root,
        resolved.rootVersion,
        grantBinding,
        invocation.scope,
        parsed.command,
        timeoutMs,
      ]),
      context: context.join('\n'),
      command: parsed.command,
    };
  };

  /** Refuse when the approved bytes no longer match the live scope. */
  const scopeDrift = (
    scope: (args: unknown, ctx?: ToolContext) => PreparedApprovalScope,
    args: unknown,
    ctx: ToolContext,
  ): string | undefined => {
    if (ctx.approvedScope === undefined) return undefined;
    try {
      if (scope(args, ctx).binding === ctx.approvedScope) return undefined;
    } catch {
      // A vanished root or a revoked grant is also drift.
    }
    return 'Lo scope approvato è cambiato (radice, grant, destinazione o timeout). Non ho eseguito.';
  };

  const codingRun: RegisteredTool = {
    capability: codingExecCapability.id,
    spec: codingRunSpec,
    throwTier: 0,
    checkpointRoot: (args, ctx) => resolveCodingRoot(deps, ctx.sessionId, args).root,
    autoAllowBlocker: (args, ctx, taint) => {
      const resolved = resolveCodingRoot(deps, ctx.sessionId, args);
      // Every reason, composed: consent for one must not grant another.
      const reasons: string[] = [];
      if (taint >= 3) reasons.push('il turno contiene contenuto non fidato di livello 3');
      const afUnix = afUnixBlockMissing(platform);
      if (afUnix !== undefined) reasons.push(afUnix);
      if (resolved.kind === 'workspace' && resolved.version === 'no-session-grant') {
        reasons.push(
          `primo comando della sessione nel workspace ${resolved.root}: ` +
            'il tuo sì concede il grant di sessione (shell sandboxed in questa radice per questa sessione, ' +
            'revocabile con /coding revoca, mai la home intera)',
        );
      }
      return reasons.length === 0 ? undefined : reasons.join('; ');
    },
    approvalScope: codingRunScope,
    handler: async (args, ctx) => {
      const drift = scopeDrift(codingRunScope, args, ctx);
      if (drift !== undefined) return { content: drift, isError: true, tier: 0 };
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
      // workspace root — and the card named it (binding + context). It is
      // recorded only here, after approval, and the receipt below names
      // it. A project grant needs no session record.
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

  const cloneScope = (args: unknown): PreparedApprovalScope => {
    const url = String((args as { url?: unknown }).url ?? '');
    // Preview validates the URL (no credentials/query/fragment, no
    // localhost.) and resolves the real destination through every
    // component: the card shows where the clone will actually land, and
    // a symlink escaping the workspace refuses before any card.
    const preview = deps.repos.previewClone(url);
    return {
      binding: JSON.stringify(['clone', preview.url.toString(), preview.id, preview.destination]),
      context:
        `Clone remoto di ${preview.url.toString()} in ${JSON.stringify(preview.destination)}: ` +
        'solo https pubblico, niente credenziali, niente percorsi locali. ' +
        'Il nome host viene risolto e rifiutato se punta a un indirizzo non pubblico; ' +
        'git lo risolve di nuovo alla connessione (DNS non pinnato).',
      command: `git clone ${preview.url.toString()} ${preview.destination}`,
    };
  };

  const repoClone: RegisteredTool = {
    capability: repoCloneCapability.id,
    spec: repoCloneSpec,
    throwTier: 0,
    approvalScope: cloneScope,
    handler: async (args, ctx) => {
      const drift = scopeDrift(cloneScope, args, ctx);
      if (drift !== undefined) return { content: drift, isError: true, tier: 0 };
      const parsed = z.object({ url: z.string().min(1) }).safeParse(args);
      if (!parsed.success) return { content: 'url mancante', isError: true, tier: 0 };
      try {
        const repo = await deps.repos.clone(parsed.data.url);
        return {
          content:
            `Clonato e registrato: ${repo.id} in ${repo.checkoutPath} (remoto ${repo.remoteUrl}). ` +
            (repo.defaultBase === undefined
              ? 'Nessun branch di default rilevato da origin/HEAD: repo_worktree vuole una base esplicita o configurata (`muffin progetto base <dir> <branch>`). '
              : `Ora repo_worktree con repo="${repo.id}" crea il worktree del task da ${repo.defaultBase} (default rilevato da origin/HEAD). `) +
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

  /**
   * The live write grant on a local checkout, re-verified every time —
   * by absolute path and by registered id alike. Registering a repo
   * remembers it; it never keeps the authority alive after a revocation
   * or a downgrade of the checkout grant.
   */
  const liveLocalWriteGrant = (checkoutReal: string) => {
    const covering = deps.projects.coveringGrantFor(checkoutReal);
    return covering !== undefined &&
      covering.root === checkoutReal &&
      covering.project.access === 'write'
      ? covering
      : undefined;
  };

  const worktreeScope = (args: unknown): PreparedApprovalScope => {
    const a = args as { repo?: unknown; task?: unknown; base?: unknown };
    const repoRef = String(a.repo ?? '');
    const task = String(a.task ?? '');
    const base = typeof a.base === 'string' && a.base !== '' ? a.base : undefined;
    const preview = deps.repos.previewWorktree(repoRef, task);
    const registered = deps.repos.get(preview.repoId);
    // The live write grant on a local checkout is verified BEFORE the
    // base is resolved: resolving reads `.git` pointer files inside the
    // checkout, and ungranted checkout content is never read at all.
    let grantBinding: unknown = ['clone-origin'];
    let grantLine = 'Repo clonato nel workspace: nessuna concessione locale in gioco.';
    if (preview.origin === 'local') {
      const grant = liveLocalWriteGrant(preview.source);
      if (grant === undefined) {
        throw new Error(
          `${preview.source} non è concesso in scrittura (grant revocato, declassato o mai dato): ` +
            "l'owner deve prima `muffin progetto aggiungi <dir> --scrittura` " +
            '(lettura, scrittura e comandi sono separati).',
        );
      }
      grantBinding = ['local-write-grant', grant.project.id, grant.version];
      grantLine = `Checkout locale concesso in scrittura dal grant ${grant.project.id} (${preview.source}).`;
    }
    // Task override > owner-configured project base > detected
    // origin/HEAD default; indeterminable throws before any card, so
    // the owner never approves a guessed base.
    const resolved = deps.repos.resolveBase(registered, preview.source, base);
    const effectiveBase = resolved.base;
    const baseSource =
      resolved.source === 'task'
        ? 'override del task'
        : resolved.source === 'configured'
          ? 'base configurata per il progetto'
          : 'default rilevato da origin/HEAD';
    return {
      binding: JSON.stringify([
        'worktree',
        preview.repoId,
        preview.task,
        effectiveBase,
        resolved.source,
        preview.source,
        preview.destination,
        grantBinding,
      ]),
      context:
        `Worktree per task da ${JSON.stringify(preview.source)} in ${JSON.stringify(preview.destination)} ` +
        `(branch muffin/${preview.task}, base ${effectiveBase}, ${baseSource}). ${grantLine} ` +
        'La radice esatta del worktree riceve scrittura+comandi; il gitdir comune non diventa scrivibile in blocco.',
      command: `git worktree add ${preview.destination} muffin/${preview.task} da ${effectiveBase}`,
    };
  };

  const repoWorktree: RegisteredTool = {
    capability: repoWorktreeCapability.id,
    spec: repoWorktreeSpec,
    throwTier: 0,
    approvalScope: worktreeScope,
    handler: async (args, ctx) => {
      const drift = scopeDrift(worktreeScope, args, ctx);
      if (drift !== undefined) return { content: drift, isError: true, tier: 0 };
      const parsed = z
        .object({
          repo: z.string().min(1),
          task: z.string().min(1),
          base: z.string().min(1).optional(),
        })
        .safeParse(args);
      if (!parsed.success) return { content: 'repo/task mancanti', isError: true, tier: 0 };
      try {
        // A local folder enters only if the owner still grants it write
        // right now (read/write/exec are separate); registering it grants
        // nothing new, and a registered id re-verifies the same live
        // grant — revoking the checkout grant stops new worktrees.
        let repoId = parsed.data.repo;
        if (isAbsolute(repoId)) {
          const real = realpathSync(repoId);
          const registeredClone = deps.repos
            .active()
            .find((r) => r.checkoutPath === real && r.origin === 'clone');
          if (registeredClone !== undefined) {
            repoId = registeredClone.id;
          } else if (liveLocalWriteGrant(real) === undefined) {
            return {
              content:
                `${real} non è concesso in scrittura: l'owner deve prima ` +
                '`muffin progetto aggiungi <dir> --scrittura` (lettura, scrittura e comandi sono separati).',
              isError: true,
              tier: 0,
            };
          } else {
            repoId = deps.repos.registerLocal(real).id;
          }
        } else {
          const registered = deps.repos.get(repoId);
          if (registered !== undefined && registered.origin === 'local') {
            const source = deps.repos.verifiedCheckout(registered);
            if (liveLocalWriteGrant(source) === undefined) {
              return {
                content:
                  `${source} non è più concesso in scrittura (grant revocato o declassato): ` +
                  'niente nuovo worktree da un repo locale senza grant vivo. ' +
                  "L'owner può riconcederlo con `muffin progetto aggiungi <dir> --scrittura`.",
                isError: true,
                tier: 0,
              };
            }
          }
        }
        // The base the card bound, not a fresh resolution: if
        // origin/HEAD or the configured base moved after approval, the
        // approved base is still the one used (drift already refused a
        // changed scope above).
        const bound = JSON.parse(worktreeScope(args).binding) as unknown[];
        const { repo, worktree } = await deps.repos.createWorktree(repoId, parsed.data.task, {
          base: bound[3] as string,
          source: bound[4] as 'task' | 'configured' | 'detected',
        });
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
          `- ${repo.id} (${repo.origin}${repo.remoteUrl === undefined ? '' : ` ${repo.remoteUrl}`}) checkout ${repo.checkoutPath} base ${
            repo.defaultBase === undefined
              ? 'non rilevata (indica base=… o `muffin progetto base <dir> <branch>`)'
              : `${repo.defaultBase} (${repo.defaultBaseSource === 'configured' ? 'configurata' : 'rilevata da origin/HEAD'})`
          }`,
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

export function codingToolNames(): string[] {
  return ['coding_run', 'repo_clone', 'repo_worktree', 'repo_list'];
}
