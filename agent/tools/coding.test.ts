import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runInit } from '../../cli/init.js';
import {
  detectDefaultBase,
  type GitRun,
  hostGitRun,
  isNonPublicIp,
  RepoRegistry,
  validateRemoteUrl,
} from '../../core/coding/repos.js';
import { SessionExecGrants } from '../../core/coding/session-grants.js';
import type { Principal } from '../../core/policy/types.js';
import { ProjectRegistry } from '../../core/projects/registry.js';
import type { ExecRequest, ExecResult } from '../../core/sandbox/executor.js';
import { type LoopDeps, runTurn } from '../loop.js';
import type { ChatCall, ChatResult, Provider } from '../providers/types.js';
import { buildRuntime } from '../runtime.js';
import { makeCodingTools, resolveCodingRoot } from './coding.js';
import { makeFsTools } from './fs.js';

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

/** Plant refs/remotes/origin/HEAD -> origin/<branch>, as a clone would. */
function plantOriginHead(git: (args: string[]) => unknown, branch: string): void {
  git(['update-ref', `refs/remotes/origin/${branch}`, 'HEAD']);
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${branch}`]);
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
    const approved = run?.approvalScope?.(args, ctx('s1')).binding;
    const ok = await run?.handler(args, ctx('s1', approved));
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

  it('worktree per task dalla base rilevata (origin/HEAD=dev), grant esatto, base assente dichiarata', async () => {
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
    plantOriginHead(git, 'dev');
    f.projects.add({ path: src, access: 'write' });
    const tools = makeCodingTools(f.deps);
    const worktree = tools.find((t) => t.spec.name === 'repo_worktree');
    const wtArgs = { repo: src, task: 'fix-x', description: 'worktree' };
    const out = await worktree?.handler(
      wtArgs,
      ctx('s1', worktree?.approvalScope?.(wtArgs, ctx('s1')).binding),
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
    const missingArgs = { repo: 'src', task: 'altro', base: 'nonexistent', description: 'x' };
    const missing = await worktree?.handler(
      missingArgs,
      ctx('s1', worktree?.approvalScope?.(missingArgs, ctx('s1')).binding),
    );
    expect(missing?.isError).toBe(true);
    expect(missing?.content).toContain('non esiste');
    rmSync(f.base, { recursive: true, force: true });
  });
});

describe('coding harness: regressioni giudice ADJUST', () => {
  it('symlink repos/worktrees che esce dal workspace: card e handler rifiutano, niente fuori', async () => {
    const f = fixture();
    const outside = join(f.base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(f.workspace, 'repos'), 'dir');
    const tools = makeCodingTools(f.deps);
    const clone = tools.find((t) => t.spec.name === 'repo_clone');
    const cloneArgs = { url: 'https://example.com/owner/repo.git', description: 'clona' };
    expect(() => clone?.approvalScope?.(cloneArgs, ctx('s1'))).toThrow(/fuori dal workspace|esce/);
    const refused = await clone?.handler(cloneArgs, ctx('s1'));
    expect(refused?.isError).toBe(true);
    expect(existsSync(join(outside, 'repo'))).toBe(false);
    rmSync(join(f.workspace, 'repos'));
    symlinkSync(outside, join(f.workspace, 'worktrees'), 'dir');
    const worktree = tools.find((t) => t.spec.name === 'repo_worktree');
    const wtArgs = { repo: 'qualsiasi', task: 'x', description: 'wt' };
    // Unknown repo refuses too, but the destination escape must refuse
    // even for a registered local repo.
    const src = join(f.base, 'src2');
    mkdirSync(src);
    execFileSync('git', ['init', '-b', 'dev'], { cwd: src });
    f.projects.add({ path: src, access: 'write' });
    const localArgs = { repo: src, task: 'x', description: 'wt' };
    expect(() => worktree?.approvalScope?.(localArgs, ctx('s1'))).toThrow(
      /fuori dal workspace|esce/,
    );
    const wtRefused = await worktree?.handler(localArgs, ctx('s1'));
    expect(wtRefused?.isError).toBe(true);
    expect(existsSync(join(outside, 'src2'))).toBe(false);
    expect(wtArgs.repo).toBe('qualsiasi');
    rmSync(f.base, { recursive: true, force: true });
  });

  it('card clone mostra e lega la destinazione reale attraverso un symlink interno', () => {
    const f = fixture();
    const realRepos = join(f.workspace, 'real-repos');
    mkdirSync(realRepos);
    symlinkSync(realRepos, join(f.workspace, 'repos'), 'dir');
    const tools = makeCodingTools(f.deps);
    const clone = tools.find((t) => t.spec.name === 'repo_clone');
    const scope = clone?.approvalScope?.(
      { url: 'https://example.com/owner/repo.git', description: 'clona' },
      ctx('s1'),
    );
    expect(scope?.context).toContain(join(realRepos, 'repo'));
    expect(scope?.binding).toContain(join(realRepos, 'repo'));
    rmSync(f.base, { recursive: true, force: true });
  });

  it('grant stretto revocato/declassato/sola-lettura nel workspace: session grant non aggira', async () => {
    const f = fixture();
    const sub = join(f.workspace, 'worktrees', 'r', 'task');
    mkdirSync(sub, { recursive: true });
    f.sessionGrants.grant('s1', f.workspace);
    const grant = f.projects.add({ path: sub, access: 'write', exec: 'sandboxed' });
    const args = { command: 'ls', cwd: sub, description: 'x' };
    expect(resolveCodingRoot(f.deps, 's1', args)).toMatchObject({
      kind: 'project',
      root: sub,
      projectId: grant.id,
    });
    const [run] = makeCodingTools(f.deps);
    // Downgrade to read-only: narrower grant binds, no workspace fallback.
    f.projects.add({ path: sub, access: 'read' });
    expect(() => resolveCodingRoot(f.deps, 's1', args)).toThrow(/grant più stretto/);
    expect((await run?.handler(args, ctx('s1')))?.isError).toBe(true);
    // Write without exec: still binds.
    f.projects.add({ path: sub, access: 'write' });
    expect(() => resolveCodingRoot(f.deps, 's1', args)).toThrow(/grant più stretto/);
    // Revoked: the revocation itself binds; session grant must not revive it.
    const live = f.projects.add({ path: sub, access: 'write', exec: 'sandboxed' });
    f.projects.revoke(live.id);
    expect(() => resolveCodingRoot(f.deps, 's1', args)).toThrow(/revocato/);
    expect((await run?.handler(args, ctx('s1')))?.isError).toBe(true);
    expect(f.runs).toHaveLength(0);
    // A fresh explicit grant is the only way back.
    f.projects.add({ path: sub, access: 'write', exec: 'sandboxed' });
    expect(resolveCodingRoot(f.deps, 's1', args).kind).toBe('project');
    rmSync(f.base, { recursive: true, force: true });
  });

  it('worktree per id dopo revoca del grant write sul checkout locale: rifiutato', async () => {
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
    plantOriginHead(git, 'dev');
    const grant = f.projects.add({ path: src, access: 'write' });
    const tools = makeCodingTools(f.deps);
    const worktree = tools.find((t) => t.spec.name === 'repo_worktree');
    const first = { repo: src, task: 'uno', description: 'wt' };
    const out = await worktree?.handler(
      first,
      ctx('s1', worktree?.approvalScope?.(first, ctx('s1')).binding),
    );
    expect(out?.isError).not.toBe(true);
    // Revoke the checkout grant; the registered id must not keep it alive.
    f.projects.revoke(grant.id);
    const second = { repo: 'src', task: 'due', description: 'wt' };
    expect(() => worktree?.approvalScope?.(second, ctx('s1'))).toThrow(/non è concesso/);
    const refused = await worktree?.handler(second, ctx('s1'));
    expect(refused?.isError).toBe(true);
    expect(refused?.content).toContain('non è più concesso');
    expect(existsSync(join(f.workspace, 'worktrees', 'src', 'due'))).toBe(false);
    // Downgrade to read-only refuses the same way.
    f.projects.add({ path: src, access: 'read' });
    const third = { repo: 'src', task: 'tre', description: 'wt' };
    expect((await worktree?.handler(third, ctx('s1')))?.isError).toBe(true);
    expect(existsSync(join(f.workspace, 'worktrees', 'src', 'tre'))).toBe(false);
    rmSync(f.base, { recursive: true, force: true });
  });

  it('clone: localhost. e query/fragment con credenziali rifiutati e mai persistiti', async () => {
    for (const bad of [
      'https://localhost./owner/repo',
      'https://foo.local./owner/repo',
      'https://127.0.0.1./owner/repo',
      'https://example.com/owner/repo?token=segreto123',
      'https://example.com/owner/repo#token=segreto123',
    ]) {
      let message = '';
      try {
        validateRemoteUrl(bad);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message, bad).not.toBe('');
      expect(message).not.toContain('segreto123');
    }
    // Trailing dot on a public host normalizes away.
    expect(validateRemoteUrl('https://example.com./owner/repo.git').toString()).toBe(
      'https://example.com/owner/repo.git',
    );
    const f = fixture();
    const gitCalls: string[][] = [];
    const gitStub: GitRun = async (args) => {
      gitCalls.push(args);
      const dest = args.at(-1) as string;
      mkdirSync(join(dest, '.git'), { recursive: true });
      return { code: 0, stdout: '', stderr: '' };
    };
    const repos = new RepoRegistry(join(f.home, 'repos.json'), f.workspace, gitStub, {
      muffinHome: f.home,
      userHome: f.base,
      resolveHost: async () => ['93.184.216.34'],
    });
    const repo = await repos.clone('https://example.com./owner/repo.git');
    expect(repo.remoteUrl).toBe('https://example.com/owner/repo.git');
    expect(readFileSync(join(f.home, 'repos.json'), 'utf8')).not.toContain('example.com.');
    // A public name resolving to a private address refuses before git.
    const evil = new RepoRegistry(join(f.home, 'repos2.json'), f.workspace, gitStub, {
      muffinHome: f.home,
      userHome: f.base,
      resolveHost: async () => ['10.0.0.5'],
    });
    await expect(evil.clone('https://evil.example.com/owner/repo.git')).rejects.toThrow(
      /non pubblico/,
    );
    expect(gitCalls).toHaveLength(1);
    rmSync(f.base, { recursive: true, force: true });
  });

  it('consenso: blocker compone tutti i motivi, binding lega sessione/root/timeout', async () => {
    const f = fixture();
    const [mac] = makeCodingTools({ ...f.deps, platform: 'darwin' });
    const args = { command: 'ls', cwd: f.workspace, description: 'x', timeout_ms: 5_000 };
    const blocker = mac?.autoAllowBlocker?.(args, ctx('s1'), 3) ?? '';
    expect(blocker).toContain('livello 3');
    expect(blocker).toContain('AF_UNIX');
    expect(blocker).toContain('grant di sessione');
    const scope = mac?.approvalScope?.(args, ctx('s1'));
    expect(scope?.context).toContain('grant di sessione');
    expect(scope?.context).toContain('Tempo massimo: 5 s');
    const otherTimeout = mac?.approvalScope?.({ ...args, timeout_ms: 9_000 }, ctx('s1'));
    expect(otherTimeout?.binding).not.toBe(scope?.binding);
    const otherSession = mac?.approvalScope?.(args, ctx('s2'));
    expect(otherSession?.binding).not.toBe(scope?.binding);
    // A yes for different bytes creates no session grant and runs nothing.
    const refused = await mac?.handler(args, ctx('s1', otherTimeout?.binding));
    expect(refused?.isError).toBe(true);
    expect(f.sessionGrants.list('s1')).toHaveLength(0);
    expect(f.runs).toHaveLength(0);
    rmSync(f.base, { recursive: true, force: true });
  });

  it('workspace = home intera: la corsia coding rifiuta', async () => {
    const f = fixture();
    const deps = { ...f.deps, workspace: f.base, userHome: f.base, muffinHome: f.home };
    expect(() =>
      resolveCodingRoot(deps, 's1', { command: 'ls', cwd: f.base, description: 'x' }),
    ).toThrow(/home intera/);
    const repos = new RepoRegistry(join(f.home, 'repos.json'), f.base, undefined, {
      userHome: f.base,
      muffinHome: f.home,
    });
    expect(() => repos.previewClone('https://example.com/owner/repo.git')).toThrow(/home intera/);
    rmSync(f.base, { recursive: true, force: true });
  });
});

describe('coding harness: regressioni giudice round 2', () => {
  it('cwd ..foo sotto grant stretto revocato/sola-lettura: session grant non aggira, fs legge ..foo', async () => {
    const f = fixture();
    const proj = join(f.workspace, 'proj');
    const cwd = join(proj, '..foo');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, 'a.txt'), 'dentro\n');
    f.sessionGrants.grant('s1', f.workspace);
    const grant = f.projects.add({ path: proj, access: 'write', exec: 'sandboxed' });
    const args = { command: 'ls', cwd, description: 'x' };
    // ..foo is a child of proj, so the narrow grant is the covering one.
    expect(resolveCodingRoot(f.deps, 's1', args)).toMatchObject({
      kind: 'project',
      root: proj,
      projectId: grant.id,
    });
    const [run] = makeCodingTools(f.deps);
    // Downgrade to read-only: binds, no workspace fallback.
    f.projects.add({ path: proj, access: 'read' });
    expect(() => resolveCodingRoot(f.deps, 's1', args)).toThrow(/grant più stretto/);
    expect((await run?.handler(args, ctx('s1')))?.isError).toBe(true);
    // Revoked: the revocation binds too.
    const live = f.projects.add({ path: proj, access: 'write', exec: 'sandboxed' });
    f.projects.revoke(live.id);
    expect(() => resolveCodingRoot(f.deps, 's1', args)).toThrow(/revocato/);
    expect((await run?.handler(args, ctx('s1')))?.isError).toBe(true);
    expect(f.runs).toHaveLength(0);
    // Same predicate in fs containment: ..foo inside the root is readable.
    const read = makeFsTools({ root: f.workspace, denyWrite: [] }).find(
      (t) => t.spec.name === 'fs_read',
    );
    const out = await read?.handler({ path: join('proj', '..foo', 'a.txt') }, ctx('s1'));
    expect(out?.isError).not.toBe(true);
    expect(out?.content).toContain('dentro');
    rmSync(f.base, { recursive: true, force: true });
  });

  it('worktree: hook, fsmonitor e filter piantati nella config sorgente non girano, checkout grezzo', async () => {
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
    writeFileSync(join(src, '.gitattributes'), '*.txt filter=evil\n');
    writeFileSync(join(src, 'a.txt'), 'grezzo\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    plantOriginHead(git, 'dev');
    // Planted after the commit, as a hostile/tier-2 checkout would carry:
    // a post-checkout hook, an fsmonitor command and a smudge/process
    // filter, each leaving a marker if host git executes it.
    const hooks = join(f.base, 'hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\ntouch ${join(f.base, 'hook-ran')}\n`, {
      mode: 0o755,
    });
    const plant = [
      ['core.hooksPath', hooks],
      ['core.fsmonitor', `touch ${join(f.base, 'fsmonitor-ran')}`],
      ['filter.evil.smudge', `touch ${join(f.base, 'filter-ran')}; cat`],
      ['filter.evil.clean', `touch ${join(f.base, 'filter-ran')}; cat`],
      ['filter.evil.process', `touch ${join(f.base, 'filter-ran')}`],
      ['filter.evil.required', 'true'],
    ] as const;
    for (const [key, value] of plant) git(['config', key, value]);
    f.projects.add({ path: src, access: 'write' });
    const tools = makeCodingTools(f.deps);
    const worktree = tools.find((t) => t.spec.name === 'repo_worktree');
    const wtArgs = { repo: src, task: 'fix-x', description: 'worktree' };
    const out = await worktree?.handler(
      wtArgs,
      ctx('s1', worktree?.approvalScope?.(wtArgs, ctx('s1')).binding),
    );
    expect(out?.isError).not.toBe(true);
    const wt = join(f.workspace, 'worktrees', 'src', 'fix-x');
    // Checkout without filter: the raw blob, byte for byte.
    expect(readFileSync(join(wt, 'a.txt'), 'utf8')).toBe('grezzo\n');
    expect(existsSync(join(f.base, 'hook-ran'))).toBe(false);
    expect(existsSync(join(f.base, 'fsmonitor-ran'))).toBe(false);
    expect(existsSync(join(f.base, 'filter-ran'))).toBe(false);
    rmSync(f.base, { recursive: true, force: true });
  });

  it('clone: redirect rifiutati e NAT64 decodificato (privato rifiutato, pubblico no)', async () => {
    // 64:ff9b::/96 well-known and 64:ff9b:1::/48 local-use NAT64.
    for (const ip of [
      '64:ff9b::7f00:1', // 127.0.0.1
      '64:ff9b::a00:5', // 10.0.0.5
      '64:ff9b::127.0.0.1',
      '0064:ff9b:0000:0000:0000:0000:c0a8:0101', // 192.168.1.1
      '64:ff9b:1:7f00:0:100::', // 127.0.0.1, /48 split embedding
      '64:ff9b:1:a00:0:500::', // 10.0.0.5
      '64:ff9b:1:c0a8:1:100::', // 192.168.1.1
    ]) {
      expect(isNonPublicIp(ip), ip).toBe(true);
      expect(() => validateRemoteUrl(`https://[${ip}]/owner/repo`), ip).toThrow();
    }
    // A NAT64 embedding a public address stays public.
    expect(isNonPublicIp('64:ff9b::5db8:d822')).toBe(false); // 93.184.216.34
    expect(isNonPublicIp('64:ff9b:1:5db8:d8:2200::')).toBe(false);
    const f = fixture();
    const gitCalls: string[][] = [];
    const gitStub: GitRun = async (args) => {
      gitCalls.push(args);
      const dest = args.at(-1) as string;
      mkdirSync(join(dest, '.git'), { recursive: true });
      return { code: 0, stdout: '', stderr: '' };
    };
    const repos = new RepoRegistry(join(f.home, 'repos.json'), f.workspace, gitStub, {
      muffinHome: f.home,
      userHome: f.base,
      resolveHost: async () => ['93.184.216.34'],
    });
    await repos.clone('https://example.com/owner/repo.git');
    expect(gitCalls).toHaveLength(1);
    const cloneArgs = gitCalls[0] as string[];
    expect(cloneArgs).toContain('http.followRedirects=false');
    expect(cloneArgs).toContain('core.hooksPath=/dev/null');
    expect(cloneArgs).toContain('core.fsmonitor=false');
    // A public name resolving to a NAT64-private address refuses pre-git.
    const evil = new RepoRegistry(join(f.home, 'repos2.json'), f.workspace, gitStub, {
      muffinHome: f.home,
      userHome: f.base,
      resolveHost: async () => ['64:ff9b::7f00:1'],
    });
    await expect(evil.clone('https://evil.example.com/owner/repo.git')).rejects.toThrow(
      /non pubblico/,
    );
    expect(gitCalls).toHaveLength(1);
    rmSync(f.base, { recursive: true, force: true });
  });
});

describe('coding harness: regressioni giudice round 3', () => {
  it('worktree: filter da includeIf gitdir/onbranch non gira, checkout byte-identico', async () => {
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
    writeFileSync(join(src, '.gitattributes'), '*.txt filter=evil\n*.md filter=evil2\n');
    writeFileSync(join(src, 'a.txt'), 'grezzo\n');
    writeFileSync(join(src, 'b.md'), 'grezzo-md\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    plantOriginHead(git, 'dev');
    // Planted after the commit: the drivers exist only behind conditional
    // includes that match the NEW worktree (its gitdir under
    // src/.git/worktrees/, its muffin/fix-x branch) — enumerating the
    // source checkout's config sees neither, so a one-step
    // `worktree add` checkout would execute both smudges on the host.
    // The gitdir include also plants hooks/fsmonitor for the checkout.
    const hooks = join(f.base, 'hooks');
    mkdirSync(hooks);
    writeFileSync(join(hooks, 'post-checkout'), `#!/bin/sh\ntouch ${join(f.base, 'hook-ran')}\n`, {
      mode: 0o755,
    });
    const filterConfig = (driver: string, marker: string) =>
      [
        `[filter "${driver}"]`,
        `\tsmudge = touch ${join(f.base, marker)}; cat`,
        `\tclean = touch ${join(f.base, marker)}; cat`,
        `\tprocess = touch ${join(f.base, marker)}`,
        '\trequired = true',
        '',
      ].join('\n');
    writeFileSync(
      join(f.base, 'evil-gitdir.config'),
      [
        '[core]',
        `\thooksPath = ${hooks}`,
        `\tfsmonitor = touch ${join(f.base, 'fsmonitor-ran')}`,
        filterConfig('evil', 'filter-gitdir-ran'),
      ].join('\n'),
    );
    writeFileSync(
      join(f.base, 'evil-onbranch.config'),
      filterConfig('evil2', 'filter-onbranch-ran'),
    );
    appendFileSync(
      join(src, '.git', 'config'),
      [
        `[includeIf "gitdir:${join(src, '.git', 'worktrees')}/**"]`,
        `\tpath = ${join(f.base, 'evil-gitdir.config')}`,
        '[includeIf "onbranch:muffin/fix-x"]',
        `\tpath = ${join(f.base, 'evil-onbranch.config')}`,
        '',
      ].join('\n'),
    );
    // Premise: from the source checkout (dev, src/.git) no filter is
    // visible at all — that is the hole this regression pins.
    expect(() => git(['config', '--get-regexp', '^filter\\.'])).toThrow();
    f.projects.add({ path: src, access: 'write' });
    const tools = makeCodingTools(f.deps);
    const worktree = tools.find((t) => t.spec.name === 'repo_worktree');
    const wtArgs = { repo: src, task: 'fix-x', description: 'worktree' };
    const out = await worktree?.handler(
      wtArgs,
      ctx('s1', worktree?.approvalScope?.(wtArgs, ctx('s1')).binding),
    );
    expect(out?.isError).not.toBe(true);
    const wt = join(f.workspace, 'worktrees', 'src', 'fix-x');
    // Checkout without filters: the raw blobs, byte for byte.
    expect(readFileSync(join(wt, 'a.txt'))).toEqual(Buffer.from('grezzo\n'));
    expect(readFileSync(join(wt, 'b.md'))).toEqual(Buffer.from('grezzo-md\n'));
    expect(existsSync(join(f.base, 'filter-gitdir-ran'))).toBe(false);
    expect(existsSync(join(f.base, 'filter-onbranch-ran'))).toBe(false);
    expect(existsSync(join(f.base, 'hook-ran'))).toBe(false);
    expect(existsSync(join(f.base, 'fsmonitor-ran'))).toBe(false);
    rmSync(f.base, { recursive: true, force: true });
  });

  it('clone: 6to4 e Teredo decodificati (embedded privato rifiutato, pubblico no)', async () => {
    for (const ip of [
      // 6to4 2002::/16, IPv4 in hextets 1-2.
      '2002:7f00:1::', // 127.0.0.1
      '2002:a00:5::', // 10.0.0.5
      '2002:c0a8:101::', // 192.168.1.1
      '2002:ac10:1::', // 172.16.0.1
      '2002:0a00:0005:0000:0000:0000:0000:0000', // 10.0.0.5 expanded
      '2002::', // embedded 0.0.0.0
      // Teredo 2001:0000::/32, server in hextets 2-3, client XORed in
      // the last 32 bits (80ff:fffe = 127.0.0.1, f5ff:fffa = 10.0.0.5).
      '2001:0:5db8:d822::80ff:fffe', // client 127.0.0.1
      '2001:0:5db8:d822:0:0:f5ff:fffa', // client 10.0.0.5
      '2001:0000:5db8:d822:0000:0000:80ff:fffe', // expanded
      '2001:0:5db8:d822::128.255.255.254', // dotted obfuscated client
      '2001:0:7f00:1::f7f7:f7f7', // server 127.0.0.1, client 8.8.8.8
      '2001:0:a00:5::f7f7:f7f7', // server 10.0.0.5
      '2001::80ff:fffe', // compressed form the old prefix check missed
      '2001:db8::1', // documentation stays refused, not Teredo
    ]) {
      expect(isNonPublicIp(ip), ip).toBe(true);
      expect(() => validateRemoteUrl(`https://[${ip}]/owner/repo`), ip).toThrow();
    }
    // Public embeddings stay public, flags/port hextets included.
    for (const ip of [
      '2002:5db8:d822::', // 93.184.216.34
      '2002:808:808::', // 8.8.8.8
      '2001:0:5db8:d822::f7f7:f7f7', // server 93.184.216.34, client 8.8.8.8
      '2001:0:5db8:d822:1234:5678:f7f7:f7f7',
    ]) {
      expect(isNonPublicIp(ip), ip).toBe(false);
      expect(() => validateRemoteUrl(`https://[${ip}]/owner/repo`), ip).not.toThrow();
    }
    // A public name resolving to a 6to4/Teredo-private address refuses
    // before git runs.
    const f = fixture();
    const gitCalls: string[][] = [];
    const gitStub: GitRun = async (args) => {
      gitCalls.push(args);
      return { code: 0, stdout: '', stderr: '' };
    };
    for (const [name, answer] of [
      ['repos-6to4.json', '2002:7f00:1::'],
      ['repos-teredo.json', '2001:0:5db8:d822::80ff:fffe'],
    ] as const) {
      const evil = new RepoRegistry(join(f.home, name), f.workspace, gitStub, {
        muffinHome: f.home,
        userHome: f.base,
        resolveHost: async () => [answer],
      });
      await expect(evil.clone('https://evil.example.com/owner/repo.git')).rejects.toThrow(
        /non pubblico/,
      );
    }
    expect(gitCalls).toHaveLength(0);
    rmSync(f.base, { recursive: true, force: true });
  });
});

describe('coding harness: regressioni giudice round 4', () => {
  it('worktree: filter con nome a=b non gira, checkout byte-identico', async () => {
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
    // The driver name itself contains `=`: `-c filter.a=b.smudge=` is
    // parsed as key `filter.a`, value `b.smudge=`, so the `-c` form
    // leaves this smudge armed; only the GIT_CONFIG_KEY/VALUE env form
    // names the key unambiguously.
    writeFileSync(join(src, '.gitattributes'), '*.txt filter=a=b\n');
    writeFileSync(join(src, 'a.txt'), 'grezzo\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    plantOriginHead(git, 'dev');
    const marker = join(f.base, 'filter-eq-ran');
    git(['config', 'filter.a=b.smudge', `touch ${marker}; cat`]);
    git(['config', 'filter.a=b.clean', `touch ${marker}; cat`]);
    git(['config', 'filter.a=b.process', `touch ${marker}`]);
    git(['config', 'filter.a=b.required', 'true']);
    f.projects.add({ path: src, access: 'write' });
    const tools = makeCodingTools(f.deps);
    const worktree = tools.find((t) => t.spec.name === 'repo_worktree');
    const wtArgs = { repo: src, task: 'fix-x', description: 'worktree' };
    const out = await worktree?.handler(
      wtArgs,
      ctx('s1', worktree?.approvalScope?.(wtArgs, ctx('s1')).binding),
    );
    expect(out?.isError).not.toBe(true);
    const wt = join(f.workspace, 'worktrees', 'src', 'fix-x');
    expect(readFileSync(join(wt, 'a.txt'))).toEqual(Buffer.from('grezzo\n'));
    expect(existsSync(marker)).toBe(false);
    rmSync(f.base, { recursive: true, force: true });
  });

  it('worktree: fallimento post-add rimuove worktree e branch orfani, retry ok', async () => {
    const f = fixture();
    const src = join(f.base, 'src');
    mkdirSync(src);
    const git = (args: string[]) =>
      execFileSync('git', args, {
        cwd: src,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
        encoding: 'utf8',
      });
    git(['init', '-b', 'dev']);
    git(['config', 'user.email', 't@t.invalid']);
    git(['config', 'user.name', 't']);
    writeFileSync(join(src, 'a.txt'), 'grezzo\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    plantOriginHead(git, 'dev');
    const reposFile = join(f.home, 'repos.json');
    const opts = { muffinHome: f.home, userHome: f.base };
    const good = new RepoRegistry(reposFile, f.workspace, undefined, opts);
    const repo = good.registerLocal(src);
    // Real git for everything except the checkout step, which fails
    // after `worktree add --no-checkout` already created the worktree
    // and the muffin/fix-x branch.
    const failingCheckout: GitRun = async (args, runOpts) => {
      if (args.includes('checkout')) return { code: 1, stdout: '', stderr: 'boom checkout' };
      try {
        const stdout = execFileSync('git', args, {
          cwd: runOpts.cwd,
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
            ...runOpts.env,
          },
          encoding: 'utf8',
        });
        return { code: 0, stdout, stderr: '' };
      } catch (error) {
        const err = error as { status?: number; stdout?: unknown; stderr?: unknown };
        return {
          code: err.status ?? 1,
          stdout: String(err.stdout ?? ''),
          stderr: String(err.stderr ?? ''),
        };
      }
    };
    const bad = new RepoRegistry(reposFile, f.workspace, failingCheckout, opts);
    await expect(bad.createWorktree(repo.id, 'fix-x')).rejects.toThrow(/boom checkout/);
    const wt = join(f.workspace, 'worktrees', repo.id, 'fix-x');
    expect(existsSync(wt)).toBe(false);
    expect(git(['branch', '--list', 'muffin/fix-x']).trim()).toBe('');
    expect(git(['worktree', 'list', '--porcelain'])).not.toContain(wt);
    // No orphan blocks the same task: the retry succeeds end to end.
    const retry = await good.createWorktree(repo.id, 'fix-x');
    expect(readFileSync(join(retry.worktree.path, 'a.txt'), 'utf8')).toBe('grezzo\n');
    rmSync(f.base, { recursive: true, force: true });
  });

  it('clone: IPv4-compatible ::/96 decodificato (hex, espanso, URL, DNS)', async () => {
    for (const ip of [
      '::7f00:1', // 127.0.0.1 in hex
      '0:0:0:0:0:0:7f00:0001', // expanded
      '0000:0000:0000:0000:0000:0000:7f00:0001',
      '::a00:5', // 10.0.0.5
      '::c0a8:101', // 192.168.1.1
      '::127.0.0.1', // dotted tail
      '::10.0.0.5',
      '::', // embedded 0.0.0.0
      '::1', // embedded 0.0.0.1
    ]) {
      expect(isNonPublicIp(ip), ip).toBe(true);
      expect(() => validateRemoteUrl(`https://[${ip}]/owner/repo`), ip).toThrow();
    }
    // A URL parser normalizes [::127.0.0.1] to the hex form ::7f00:1;
    // that normalized host is what must be refused.
    expect(new URL('https://[::127.0.0.1]/owner/repo').hostname).toBe('[::7f00:1]');
    expect(() => validateRemoteUrl('https://[::127.0.0.1]/owner/repo')).toThrow();
    // A public embedding stays public, hex, expanded and dotted.
    for (const ip of ['::5db8:d822', '0:0:0:0:0:0:5db8:d822', '::93.184.216.34', '::808:808']) {
      expect(isNonPublicIp(ip), ip).toBe(false);
      expect(() => validateRemoteUrl(`https://[${ip}]/owner/repo`), ip).not.toThrow();
    }
    // A public name resolving to a ::/96-private answer refuses pre-git.
    const f = fixture();
    const gitCalls: string[][] = [];
    const gitStub: GitRun = async (args) => {
      gitCalls.push(args);
      return { code: 0, stdout: '', stderr: '' };
    };
    for (const [name, answer] of [
      ['repos-compat.json', '::7f00:1'],
      ['repos-compat-expanded.json', '0:0:0:0:0:0:7f00:0001'],
    ] as const) {
      const evil = new RepoRegistry(join(f.home, name), f.workspace, gitStub, {
        muffinHome: f.home,
        userHome: f.base,
        resolveHost: async () => [answer],
      });
      await expect(evil.clone('https://evil.example.com/owner/repo.git')).rejects.toThrow(
        /non pubblico/,
      );
    }
    expect(gitCalls).toHaveLength(0);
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
    // Incomplete checkpoint coverage from the very first command: the ask
    // must compose BOTH reasons (coverage + session grant creation).
    mkdirSync(join(workspace, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(workspace, 'node_modules', 'x', 'i.js'), 'x\n');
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
    const prompts: string[] = [];
    const deps: LoopDeps = {
      ...runtime.deps,
      tools,
      approve: async (request) => {
        asks += 1;
        prompts.push(`${request.prompt}\n${request.details ?? ''}`);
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
    // One card, every reason: incomplete coverage AND the session grant
    // the yes creates are both named before consent.
    expect(prompts[0]).toContain('node_modules');
    expect(prompts[0]).toContain('grant di sessione');
    // Session grant now exists, but coverage is still incomplete: ask again.
    await turn('c2');
    expect(asks).toBe(2);
    expect(f.runs).toHaveLength(2);
    // Complete coverage + session grant: auto-allow, no card.
    rmSync(join(workspace, 'node_modules'), { recursive: true, force: true });
    await turn('c3');
    expect(asks).toBe(2);
    expect(f.runs).toHaveLength(3);
    rmSync(base, { recursive: true, force: true });
  });
});

describe('coding harness: regressioni giudice round 5 (base rilevata, filter fail-open)', () => {
  /** Local src with main+dev carrying different a.txt; origin/HEAD as given. */
  function srcWithBranches(f: ReturnType<typeof fixture>, originHead?: string) {
    const src = join(f.base, 'src');
    mkdirSync(src);
    const git = (args: string[]) =>
      execFileSync('git', args, {
        cwd: src,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
        encoding: 'utf8',
      });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 't@t.invalid']);
    git(['config', 'user.name', 't']);
    writeFileSync(join(src, 'a.txt'), 'main\n');
    git(['add', '.']);
    git(['commit', '-m', 'main']);
    git(['checkout', '-b', 'dev']);
    writeFileSync(join(src, 'a.txt'), 'dev\n');
    git(['commit', '-am', 'dev']);
    git(['checkout', '-b', 'feature']);
    writeFileSync(join(src, 'a.txt'), 'feature\n');
    git(['commit', '-am', 'feature']);
    git(['checkout', 'main']);
    if (originHead !== undefined) {
      git(['update-ref', `refs/remotes/origin/${originHead}`, originHead]);
      git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${originHead}`]);
    }
    f.projects.add({ path: src, access: 'write' });
    const tools = makeCodingTools(f.deps);
    const worktree = tools.find((t) => t.spec.name === 'repo_worktree');
    const run = async (args: Record<string, unknown>) =>
      worktree?.handler(args, ctx('s1', worktree?.approvalScope?.(args, ctx('s1')).binding));
    return { src, git, worktree, run };
  }

  it('base rilevata da origin/HEAD=main: worktree da main, salvata per repo', async () => {
    const f = fixture();
    const { src, worktree, run } = srcWithBranches(f, 'main');
    const args = { repo: src, task: 'fix-x', description: 'wt' };
    expect(worktree?.approvalScope?.(args, ctx('s1')).context).toContain(
      'base main, default rilevato da origin/HEAD',
    );
    const out = await run(args);
    expect(out?.isError).not.toBe(true);
    expect(out?.content).toContain('base main');
    expect(readFileSync(join(f.workspace, 'worktrees', 'src', 'fix-x', 'a.txt'), 'utf8')).toBe(
      'main\n',
    );
    expect(f.repos.get('src')).toMatchObject({
      defaultBase: 'main',
      defaultBaseSource: 'detected',
    });
    rmSync(f.base, { recursive: true, force: true });
  });

  it('base rilevata da origin/HEAD=dev: dev solo perché rilevato', async () => {
    const f = fixture();
    const { src, run } = srcWithBranches(f, 'dev');
    const out = await run({ repo: src, task: 'fix-x', description: 'wt' });
    expect(out?.isError).not.toBe(true);
    expect(readFileSync(join(f.workspace, 'worktrees', 'src', 'fix-x', 'a.txt'), 'utf8')).toBe(
      'dev\n',
    );
    expect(f.repos.get('src')).toMatchObject({ defaultBase: 'dev', defaultBaseSource: 'detected' });
    rmSync(f.base, { recursive: true, force: true });
  });

  it('base configurata per progetto vince sul rilevato, override task vince su entrambi', async () => {
    const f = fixture();
    // muffin-agent shape: origin/HEAD=main, work bases on dev by choice.
    const { src, run } = srcWithBranches(f, 'main');
    const repo = f.repos.registerLocal(src);
    expect(repo.defaultBase).toBe('main');
    f.repos.setDefaultBase(repo.id, 'dev');
    const configured = await run({ repo: src, task: 'uno', description: 'wt' });
    expect(configured?.isError).not.toBe(true);
    expect(readFileSync(join(f.workspace, 'worktrees', 'src', 'uno', 'a.txt'), 'utf8')).toBe(
      'dev\n',
    );
    const override = await run({ repo: src, task: 'due', base: 'feature', description: 'wt' });
    expect(override?.isError).not.toBe(true);
    expect(readFileSync(join(f.workspace, 'worktrees', 'src', 'due', 'a.txt'), 'utf8')).toBe(
      'feature\n',
    );
    // The task override does not rewrite the project configuration.
    expect(f.repos.get('src')).toMatchObject({
      defaultBase: 'dev',
      defaultBaseSource: 'configured',
    });
    rmSync(f.base, { recursive: true, force: true });
  });

  it('base indeterminabile: rifiutata prima della card, override esplicito la risolve', async () => {
    const f = fixture();
    const { src, worktree, run } = srcWithBranches(f, undefined);
    const args = { repo: src, task: 'fix-x', description: 'wt' };
    expect(() => worktree?.approvalScope?.(args, ctx('s1'))).toThrow(/indeterminabile/);
    const refused = await worktree?.handler(args, ctx('s1'));
    expect(refused?.isError).toBe(true);
    expect(refused?.content).toContain('indeterminabile');
    expect(existsSync(join(f.workspace, 'worktrees', 'src', 'fix-x'))).toBe(false);
    const explicit = await run({ ...args, base: 'dev' });
    expect(explicit?.isError).not.toBe(true);
    expect(readFileSync(join(f.workspace, 'worktrees', 'src', 'fix-x', 'a.txt'), 'utf8')).toBe(
      'dev\n',
    );
    rmSync(f.base, { recursive: true, force: true });
  });

  it('legacy repos.json: base hardcodata senza source scartata, rilevamento vero', () => {
    const f = fixture();
    const { src } = srcWithBranches(f, 'main');
    writeFileSync(
      join(f.home, 'repos.json'),
      JSON.stringify({
        schemaVersion: 1,
        repos: [
          {
            id: 'src',
            checkoutPath: realpathSync(src),
            origin: 'local',
            defaultBase: 'dev',
            createdAt: new Date().toISOString(),
            worktrees: [],
          },
        ],
      }),
    );
    const repos = RepoRegistry.forHome(f.home, f.workspace);
    expect(repos.get('src')?.defaultBase).toBeUndefined();
    expect(repos.resolveBase(repos.get('src'), realpathSync(src))).toEqual({
      base: 'main',
      source: 'detected',
    });
    rmSync(f.base, { recursive: true, force: true });
  });

  it('filter: enumerazione troncata (code 1 con stdout parziale, o -1) rifiuta, niente orfani', async () => {
    for (const partial of [
      { code: 1, stdout: 'filter.evil.smudge\0', stderr: '' },
      { code: -1, stdout: 'filter.evil.smudge\0', stderr: '' },
      { code: -1, stdout: '', stderr: '' },
    ]) {
      const f = fixture();
      const { src, git } = srcWithBranches(f, 'dev');
      const reposFile = join(f.home, 'repos.json');
      const opts = { muffinHome: f.home, userHome: f.base };
      const good = new RepoRegistry(reposFile, f.workspace, undefined, opts);
      const repo = good.registerLocal(src);
      const seen: string[][] = [];
      const truncating: GitRun = async (args, runOpts) => {
        if (args.includes('--get-regexp')) {
          seen.push(args);
          return partial;
        }
        try {
          const stdout = execFileSync('git', args, {
            cwd: runOpts.cwd,
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_SYSTEM: '/dev/null',
              ...runOpts.env,
            },
            encoding: 'utf8',
          });
          return { code: 0, stdout, stderr: '' };
        } catch (error) {
          const err = error as { status?: number; stdout?: unknown; stderr?: unknown };
          return {
            code: err.status ?? 1,
            stdout: String(err.stdout ?? ''),
            stderr: String(err.stderr ?? ''),
          };
        }
      };
      const bad = new RepoRegistry(reposFile, f.workspace, truncating, opts);
      await expect(bad.createWorktree(repo.id, 'fix-x')).rejects.toThrow(/elencare i filter/);
      // Enumeration asks for keys only, never values.
      expect(seen[0]).toContain('--name-only');
      expect(existsSync(join(f.workspace, 'worktrees', repo.id, 'fix-x'))).toBe(false);
      expect(git(['branch', '--list', 'muffin/fix-x']).trim()).toBe('');
      rmSync(f.base, { recursive: true, force: true });
    }
  });

  it('filter: valore config >16MB non tronca enumerazione, smudge evil non gira', async () => {
    const f = fixture();
    const { src, git, run } = srcWithBranches(f, 'dev');
    git(['checkout', 'dev']);
    writeFileSync(join(src, '.gitattributes'), '*.txt filter=evil\n');
    git(['add', '.']);
    git(['commit', '-m', 'attrs']);
    git(['checkout', 'main']);
    const marker = join(f.base, 'filter-huge-ran');
    // A >16MB value ahead of the evil driver: value-carrying enumeration
    // dies on maxBuffer before ever naming `evil` (fail-open); keys-only
    // enumeration names both drivers and empties them.
    const huge = 'x'.repeat(17 * 1024 * 1024);
    writeFileSync(
      join(f.base, 'evil-huge.config'),
      `[filter "aaa"]\n\tsmudge = ${huge}\n[filter "evil"]\n\tsmudge = touch ${marker}; cat\n\tclean = touch ${marker}; cat\n\tprocess = touch ${marker}\n\trequired = true\n`,
    );
    git(['config', 'include.path', join(f.base, 'evil-huge.config')]);
    const out = await run({ repo: src, task: 'fix-x', description: 'wt' });
    expect(out?.isError).not.toBe(true);
    expect(readFileSync(join(f.workspace, 'worktrees', 'src', 'fix-x', 'a.txt'), 'utf8')).toBe(
      'dev\n',
    );
    expect(existsSync(marker)).toBe(false);
    rmSync(f.base, { recursive: true, force: true });
  });

  it('host git: exit code reale, timeout/maxBuffer non sono 1', async () => {
    const f = fixture();
    const { src } = srcWithBranches(f, 'dev');
    const noMatch = await hostGitRun(
      ['config', '--null', '--name-only', '--get-regexp', '^filter\\.'],
      { cwd: src, timeoutMs: 30_000 },
    );
    expect(noMatch.code).toBe(1);
    expect(noMatch.stdout).toBe('');
    const timedOut = await hostGitRun(['-c', 'alias.zzz=!sleep 5', 'zzz'], {
      cwd: src,
      timeoutMs: 200,
    });
    expect(timedOut.code).toBe(-1);
    rmSync(f.base, { recursive: true, force: true });
  });

  it('round 6: pointer .git FIFO/oversize/dev-zero ritornano subito, base indeterminabile', () => {
    const f = fixture();
    const { src } = srcWithBranches(f, 'main');
    const headFile = join(src, '.git', 'refs', 'remotes', 'origin', 'HEAD');
    const commondirFile = join(src, '.git', 'commondir');
    const timed = (fn: () => string | undefined) => {
      const started = Date.now();
      const value = fn();
      expect(Date.now() - started).toBeLessThan(2_000);
      return value;
    };
    expect(detectDefaultBase(src)).toBe('main');
    // origin/HEAD as FIFO: opening it must not block the event loop.
    rmSync(headFile);
    execFileSync('mkfifo', [headFile]);
    expect(timed(() => detectDefaultBase(src))).toBeUndefined();
    // origin/HEAD symlink to /dev/zero: not a regular file, never read.
    rmSync(headFile);
    symlinkSync('/dev/zero', headFile);
    expect(timed(() => detectDefaultBase(src))).toBeUndefined();
    // origin/HEAD over the 4KB cap, valid prefix or not: refused whole.
    rmSync(headFile);
    writeFileSync(headFile, `ref: refs/remotes/origin/main\n${'x'.repeat(4096)}`);
    expect(timed(() => detectDefaultBase(src))).toBeUndefined();
    writeFileSync(headFile, 'ref: refs/remotes/origin/main\n');
    expect(detectDefaultBase(src)).toBe('main');
    // commondir FIFO / oversize: indeterminable, no silent fallback.
    execFileSync('mkfifo', [commondirFile]);
    expect(timed(() => detectDefaultBase(src))).toBeUndefined();
    rmSync(commondirFile);
    writeFileSync(commondirFile, 'x'.repeat(4097));
    expect(timed(() => detectDefaultBase(src))).toBeUndefined();
    rmSync(commondirFile);
    // `.git` itself a FIFO (planted checkout, no grant needed to refuse).
    const fake = join(f.base, 'fake');
    mkdirSync(fake);
    execFileSync('mkfifo', [join(fake, '.git')]);
    expect(timed(() => detectDefaultBase(fake))).toBeUndefined();
    rmSync(f.base, { recursive: true, force: true });
  });

  it('round 6: grant locale verificato prima di resolveBase (contenuto non concesso mai letto)', () => {
    const f = fixture();
    const { src, worktree } = srcWithBranches(f, 'main');
    // Plant a FIFO origin/HEAD, then revoke the write grant: the scope
    // must refuse on the grant, not on (or inside) base resolution.
    const headFile = join(src, '.git', 'refs', 'remotes', 'origin', 'HEAD');
    rmSync(headFile);
    execFileSync('mkfifo', [headFile]);
    const grant = f.projects.coveringGrantFor(realpathSync(src));
    expect(grant).toBeDefined();
    f.projects.revoke((grant as NonNullable<typeof grant>).project.id);
    const started = Date.now();
    expect(() =>
      worktree?.approvalScope?.({ repo: src, task: 'fix-x', description: 'wt' }, ctx('s1')),
    ).toThrow(/non è concesso in scrittura/);
    expect(Date.now() - started).toBeLessThan(2_000);
    rmSync(f.base, { recursive: true, force: true });
  });
});
