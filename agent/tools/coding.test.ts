import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runInit } from '../../cli/init.js';
import { RepoRegistry, validateRemoteUrl } from '../../core/coding/repos.js';
import { SessionExecGrants } from '../../core/coding/session-grants.js';
import type { Principal } from '../../core/policy/types.js';
import { ProjectRegistry } from '../../core/projects/registry.js';
import type { ExecRequest, ExecResult } from '../../core/sandbox/executor.js';
import { type LoopDeps, runTurn } from '../loop.js';
import type { ChatCall, ChatResult, Provider } from '../providers/types.js';
import { buildRuntime } from '../runtime.js';
import { makeCodingTools, resolveCodingRoot } from './coding.js';

vi.mock('../../core/sandbox/probe.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../core/sandbox/probe.js')>();
  return { ...mod, probeSandbox: () => ({ available: true, mechanism: 'seatbelt' }) };
});

const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-coding-')));
  const home = join(base, '.muffin');
  const workspace = join(base, 'muffin-workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'a.txt'), 'a\n');
  const projects = ProjectRegistry.forHome(home, base);
  const repos = RepoRegistry.forHome(home, workspace);
  const sessionGrants = new SessionExecGrants();
  const runs: ExecRequest[] = [];
  const executor = {
    run: async (req: ExecRequest): Promise<ExecResult> => {
      req.validateScope?.();
      runs.push(req);
      return {
        code: 0,
        stdout: 'ok\n',
        stderr: '',
        truncated: false,
        durationMs: 1,
        timedOut: false,
      };
    },
  };
  const deps = { executor, workspace, projects, repos, sessionGrants, platform: 'linux' as const };
  return { base, home, workspace, projects, repos, sessionGrants, runs, deps };
}

const ctx = (sessionId: string, approvedScope?: string) =>
  ({
    tenant: 'host',
    principal: owner,
    turnId: 't1',
    sessionId,
    taint: () => 0 as const,
    intrinsicTaint: () => 0 as const,
    suspend: () => undefined,
    ...(approvedScope === undefined ? {} : { approvedScope }),
  }) as never;

describe('coding harness: grant e radici', () => {
  it('workspace senza grant di sessione blocca auto-allow; il sì lo concede e la revoca lo toglie', async () => {
    const f = fixture();
    const [run] = makeCodingTools(f.deps);
    const args = { command: 'ls', cwd: f.workspace, description: 'elenca' };
    expect(run?.autoAllowBlocker?.(args, ctx('s1'), 0)).toContain('primo comando della sessione');
    // Senza approvazione l'handler non esegue e non si concede da solo.
    const refused = await run?.handler(args, ctx('s1'));
    expect(refused?.isError).toBe(true);
    expect(f.runs).toHaveLength(0);
    const ok = await run?.handler(args, ctx('s1', 'approved'));
    expect(ok?.content).toContain('grant sessione concesso');
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0]?.writeScope).toEqual([f.workspace]);
    expect(f.runs[0]?.denyWrite).toEqual([join(f.workspace, '.git')]);
    expect(run?.autoAllowBlocker?.(args, ctx('s1'), 0)).toBeUndefined();
    // Altra sessione: nessun grant ereditato.
    expect(run?.autoAllowBlocker?.(args, ctx('s2'), 0)).toContain('primo comando');
    expect(f.sessionGrants.revoke('s1')).toBe(1);
    expect(run?.autoAllowBlocker?.(args, ctx('s1'), 0)).toContain('primo comando');
    rmSync(f.base, { recursive: true, force: true });
  });

  it('macOS senza blocco AF_UNIX e turno taintato bloccano auto-allow', () => {
    const f = fixture();
    f.sessionGrants.grant('s1', f.workspace);
    const [mac] = makeCodingTools({ ...f.deps, platform: 'darwin' });
    const args = { command: 'ls', cwd: f.workspace, description: 'x' };
    expect(mac?.autoAllowBlocker?.(args, ctx('s1'), 0)).toContain('AF_UNIX');
    const [linux] = makeCodingTools(f.deps);
    expect(linux?.autoAllowBlocker?.(args, ctx('s1'), 3)).toContain('livello 3');
    rmSync(f.base, { recursive: true, force: true });
  });

  it('progetto: lettura/scrittura/comandi separati, radice esatta, revoca vale subito', async () => {
    const f = fixture();
    const proj = join(f.base, 'proj');
    mkdirSync(proj);
    const args = { command: 'ls', cwd: proj, description: 'x' };
    expect(() => resolveCodingRoot(f.deps, 's1', args)).toThrow(/fuori|outside/);
    f.projects.add({ path: proj, access: 'read' });
    expect(() => resolveCodingRoot(f.deps, 's1', args)).toThrow();
    expect(() => f.projects.add({ path: proj, access: 'read', exec: 'sandboxed' })).toThrow(
      /separate/,
    );
    const grant = f.projects.add({ path: proj, access: 'write', exec: 'sandboxed' });
    const resolved = resolveCodingRoot(f.deps, 's1', args);
    expect(resolved).toMatchObject({ root: proj, kind: 'project', projectId: grant.id });
    const [run] = makeCodingTools(f.deps);
    const ok = await run?.handler(args, ctx('s1'));
    expect(ok?.content).toContain('grant progetto');
    f.projects.revoke(grant.id);
    expect(() => resolveCodingRoot(f.deps, 's1', args)).toThrow();
    rmSync(f.base, { recursive: true, force: true });
  });

  it('TOCTOU: revoca fra cattura e spawn ferma il comando', async () => {
    const f = fixture();
    const proj = join(f.base, 'proj');
    mkdirSync(proj);
    const grant = f.projects.add({ path: proj, access: 'write', exec: 'sandboxed' });
    const deps = {
      ...f.deps,
      executor: {
        run: async (req: ExecRequest): Promise<ExecResult> => {
          f.projects.revoke(grant.id);
          req.validateScope?.();
          throw new Error('must not reach spawn');
        },
      },
    };
    const [run] = makeCodingTools(deps);
    const out = await run?.handler({ command: 'ls', cwd: proj, description: 'x' }, ctx('s1'));
    expect(out?.isError).toBe(true);
    expect(out?.content).toContain('sandbox');
    rmSync(f.base, { recursive: true, force: true });
  });
});

describe('coding harness: repo', () => {
  it('clone solo remoto https: locale, file, ssh, localhost e credenziali rifiutati', () => {
    for (const bad of [
      '/Users/x/repo',
      'file:///tmp/repo',
      'git@example.com:owner/repo.git',
      'https://localhost/owner/repo',
      'https://127.0.0.1/owner/repo',
      'https://user:pass@example.com/owner/repo',
      'http://example.com/owner/repo',
    ]) {
      expect(() => validateRemoteUrl(bad), bad).toThrow();
    }
    expect(validateRemoteUrl('https://example.com/owner/repo.git').hostname).toBe('example.com');
  });

  it('worktree per task da dev, grant sulla radice esatta, base assente dichiarata', async () => {
    const f = fixture();
    const src = join(f.base, 'src');
    mkdirSync(src);
    const git = (args: string[]) =>
      execFileSync('git', args, {
        cwd: src,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      });
    git(['init', '-b', 'dev']);
    git(['config', 'user.email', 't@t.invalid']);
    git(['config', 'user.name', 't']);
    writeFileSync(join(src, 'a.txt'), 'a\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    f.projects.add({ path: src, access: 'write' });
    const tools = makeCodingTools(f.deps);
    const worktree = tools.find((t) => t.spec.name === 'repo_worktree');
    const out = await worktree?.handler(
      { repo: src, task: 'fix-x', description: 'worktree' },
      ctx('s1', 'approved'),
    );
    expect(out?.isError).not.toBe(true);
    const wt = join(f.workspace, 'worktrees', 'src', 'fix-x');
    expect(existsSync(join(wt, 'a.txt'))).toBe(true);
    expect(out?.content).toContain('base dev');
    // Grant esatto sul worktree, non sul checkout padre né sul gitdir comune.
    const resolved = resolveCodingRoot(f.deps, 's1', {
      command: 'ls',
      cwd: wt,
      description: 'x',
    });
    expect(resolved.root).toBe(realpathSync(wt));
    const missing = await worktree?.handler(
      { repo: 'src', task: 'altro', base: 'nonexistent', description: 'x' },
      ctx('s1', 'approved'),
    );
    expect(missing?.isError).toBe(true);
    expect(missing?.content).toContain('non esiste');
    rmSync(f.base, { recursive: true, force: true });
  });
});

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  private i = 0;
  constructor(private readonly script: ChatResult[]) {}
  async chat(_call: ChatCall): Promise<ChatResult> {
    return (
      this.script[this.i++] ?? {
        text: 'fine',
        toolCalls: [],
        stopReason: 'end',
        usage,
        model: 't',
      }
    );
  }
}

describe('coding harness: loop ask/auto-allow', () => {
  it('primo comando chiede, poi grant sessione; copertura incompleta richiede di nuovo', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-coding-loop-')));
    const home = join(base, '.muffin');
    runInit({ home, apiKey: 'sk-never-called' });
    const workspace = join(base, 'ws');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'a\n');
    const runtime = buildRuntime(home, workspace);
    const f = {
      workspace,
      projects: ProjectRegistry.forHome(home, base),
      repos: RepoRegistry.forHome(home, workspace),
      sessionGrants: runtime.codingSessionGrants,
      runs: [] as ExecRequest[],
    };
    const coding = makeCodingTools({
      executor: {
        run: async (req: ExecRequest): Promise<ExecResult> => {
          req.validateScope?.();
          f.runs.push(req);
          return {
            code: 0,
            stdout: 'ok\n',
            stderr: '',
            truncated: false,
            durationMs: 1,
            timedOut: false,
          };
        },
      },
      workspace,
      projects: f.projects,
      repos: f.repos,
      sessionGrants: f.sessionGrants,
      platform: 'linux',
    });
    const tools = runtime.deps.tools.map(
      (t) => coding.find((c) => c.spec.name === t.spec.name) ?? t,
    );
    let asks = 0;
    const deps: LoopDeps = {
      ...runtime.deps,
      tools,
      approve: async () => {
        asks += 1;
        return 'allow';
      },
    };
    const session = deps.sessions.open('coding-loop');
    const call = (id: string): ChatResult => ({
      text: null,
      toolCalls: [
        {
          id,
          name: 'coding_run',
          args: { command: 'ls', cwd: workspace, description: 'elenca il workspace' },
        },
      ],
      stopReason: 'tool_use',
      usage,
      model: 't',
    });
    const turn = async (id: string) =>
      runTurn(
        { ...deps, provider: new Scripted([call(id)]) },
        { principal: owner, tenant: 'host', surface: 'cli', session, text: 'ls' },
      );
    await turn('c1');
    expect(asks).toBe(1);
    expect(f.runs).toHaveLength(1);
    await turn('c2');
    expect(asks).toBe(1); // grant sessione: auto-allow con checkpoint completo
    expect(f.runs).toHaveLength(2);
    // node_modules non coperto dal checkpoint: mai auto-allow con nota.
    mkdirSync(join(workspace, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(workspace, 'node_modules', 'x', 'i.js'), 'x\n');
    await turn('c3');
    expect(asks).toBe(2);
    expect(f.runs).toHaveLength(3);
    rmSync(base, { recursive: true, force: true });
  });
});
