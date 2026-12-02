import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runInit } from '../cli/init.js';
import { cmdProgetto } from '../cli/progetto.js';
import type { Principal } from '../core/policy/types.js';
import { ProjectRegistry } from '../core/projects/registry.js';
import { type LoopDeps, runTurn } from './loop.js';
import type { ChatCall, ChatResult, Provider } from './providers/types.js';
import { buildRuntime } from './runtime.js';
import { makeGitPublishTool, type PublishRunner } from './tools/git-publish.js';

/**
 * F10 (ADR-0117, D-5) attraversa il loop vero: `git_publish` **chiede sempre**, la
 * card porta l'oggetto esatto (repo, branch, diff, titolo, testo), un no non
 * esegue niente, un sì esegue push e PR, e una routine non può pubblicare.
 * `git` e `gh` di rete sono finti; il repo, il registro, il kernel, il loop e
 * la preparazione della card e dello scope sono veri.
 */
class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  readonly calls: ChatCall[] = [];
  private i = 0;
  constructor(private readonly script: ChatResult[]) {}
  async chat(call: ChatCall): Promise<ChatResult> {
    this.calls.push(call);
    return (
      this.script[this.i++] ?? {
        text: 'fine',
        toolCalls: [],
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        model: 't',
      }
    );
  }
}

const owner: Principal = { kind: 'owner', connector: 'cli', externalId: 'local' };
const system: Principal = { kind: 'system', source: 'scheduler' };
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const call = (args: Record<string, unknown>): ChatResult => ({
  text: null,
  toolCalls: [{ id: 'p1', name: 'git_publish', args }],
  stopReason: 'tool_use',
  usage,
  model: 't',
});

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();

function world(grant = ['--scrittura', '--git', 'publish']) {
  const home = mkdtempSync(join(tmpdir(), 'muffin-pub-'));
  runInit({ home, apiKey: 'sk-never-called' });
  const workspace = mkdtempSync(join(tmpdir(), 'muffin-pub-ws-'));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-pub-proj-')));
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(repo, 'checkout', '-q', '-b', 'feat/x');
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'nuovo.ts'), 'export {};\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'nuovo');
  const out: string[] = [];
  expect(
    cmdProgetto(home, ['aggiungi', repo, ...grant], {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    }),
    out.join('\n'),
  ).toBe(0);
  const runtime = buildRuntime(home, workspace);
  const ran: string[] = [];
  const runner: PublishRunner = async (file, a) => {
    ran.push(`${file} ${a.join(' ')}`);
    if (a[0] === 'api' && a[1] === 'graphql') {
      return {
        code: 0,
        stdout: JSON.stringify({
          data: {
            repository: {
              nameWithOwner: 'owner/repo',
              defaultBranchRef: { name: 'main' },
              ref: null,
            },
          },
        }),
        stderr: '',
      };
    }
    if (a[0] === 'api') return { code: 0, stdout: '[]', stderr: '' };
    if (file === 'git' && a[0] === 'ls-remote') {
      return {
        code: 0,
        stdout: `${git(repo, 'rev-parse', 'refs/remotes/origin/main')}\trefs/heads/main\n`,
        stderr: '',
      };
    }
    if (a[0] === 'pr' && a[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
    if (a[0] === 'pr' && a[1] === 'create') {
      return { code: 0, stdout: 'https://github.com/owner/repo/pull/9\n', stderr: '' };
    }
    if (a[0] === 'pr' && a[1] === 'view') {
      return {
        code: 0,
        stdout: JSON.stringify({
          url: 'https://github.com/owner/repo/pull/9',
          headRefName: 'feat/x',
          headRefOid: git(repo, 'rev-parse', 'HEAD'),
          headRepository: { name: 'repo' },
          headRepositoryOwner: { login: 'owner' },
          isCrossRepository: false,
          baseRefName: 'main',
          title: 'Aggiunge nuovo.ts',
          body: 'Serve a X.',
          state: 'OPEN',
          isDraft: true,
        }),
        stderr: '',
      };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const registry = ProjectRegistry.forHome(home);
  const tools = runtime.deps.tools.map((t) =>
    t.spec.name === 'git_publish' ? makeGitPublishTool(registry, runner) : t,
  );
  return { home, repo, runtime, tools, ran };
}

async function turn(
  deps: LoopDeps,
  name: string,
  script: ChatResult[],
  answer: 'allow' | 'deny',
  principal: Principal = owner,
  beforeAnswer?: () => void,
) {
  const requests: { capability: string; resource?: string | undefined; prompt: string }[] = [];
  const provider = new Scripted(script);
  const d: LoopDeps = {
    ...deps,
    provider,
    approve: async (req) => {
      requests.push({ capability: req.capability, resource: req.resource, prompt: req.prompt });
      beforeAnswer?.();
      return answer;
    },
  };
  const result = await runTurn(d, {
    principal,
    tenant: 'host',
    surface: 'cli',
    session: d.sessions.open(name),
    text: 'pubblica',
  });
  return { result, requests, text: JSON.stringify(provider.calls.map((c) => c.messages)) };
}

const args = (repo: string) => ({ cwd: repo, title: 'Aggiunge nuovo.ts', body: 'Serve a X.' });

describe('F10: git_publish attraversa il loop', () => {
  it("chiede sempre, con l'oggetto esatto nella card; sì → push e PR verificata", async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { requests, text } = await turn(deps, 'pub-1', [call(args(w.repo))], 'allow');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.capability).toBe('outward.publish');
    const card = requests[0]?.resource ?? '';
    for (const frase of [
      'owner/repo',
      'feat/x → origin/feat/x',
      'main',
      'Aggiunge nuovo.ts',
      'Serve a X.',
      'src/nuovo.ts',
    ]) {
      expect(card).toContain(frase);
    }
    expect(w.ran.some((l) => l.startsWith('git') && l.includes('push --no-verify'))).toBe(true);
    expect(text).toContain('https://github.com/owner/repo/pull/9');
    expect(text).toContain('verificata su GitHub');
  });

  it("no dell'owner: né push né PR", async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { requests } = await turn(deps, 'pub-2', [call(args(w.repo))], 'deny');
    expect(requests).toHaveLength(1);
    expect(w.ran).toEqual([]);
  });

  it('refuses to publish if HEAD changes while the approval card is open', async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { requests, text } = await turn(
      deps,
      'pub-changed',
      [call(args(w.repo))],
      'allow',
      owner,
      () => {
        writeFileSync(join(w.repo, 'later.txt'), 'ordinary fixture\n');
        git(w.repo, 'add', 'later.txt');
        git(w.repo, 'commit', '-q', '-m', 'later fixture');
      },
    );
    expect(requests).toHaveLength(1);
    expect(w.ran).toEqual([]);
    expect(text).toContain('cambiato dopo');
  });

  it('shows a card even when the owner enabled delegation', async () => {
    const w = world();
    const delega = w.runtime.deps.delega;
    if (delega === undefined) throw new Error('test runtime has no delegation store');
    vi.spyOn(delega, 'modo').mockReturnValue('yolo');
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { requests } = await turn(deps, 'pub-yolo', [call(args(w.repo))], 'deny');
    expect(requests).toHaveLength(1);
    expect(w.ran).toEqual([]);
  });

  it('un branch protetto non arriva nemmeno alla card: il modello legge perché', async () => {
    const w = world();
    git(w.repo, 'checkout', '-q', 'main');
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { requests, text } = await turn(deps, 'pub-3', [call(args(w.repo))], 'allow');
    expect(requests).toEqual([]);
    expect(text).toContain('protected');
    expect(w.ran).toEqual([]);
  });

  it('senza un progetto concesso con --git publish non si pubblica', async () => {
    const w = world(['--scrittura']);
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    const { requests, text } = await turn(deps, 'pub-4', [call(args(w.repo))], 'allow');
    expect(requests).toEqual([]);
    expect(text).toContain('no project is granted for publishing');
    expect(w.ran).toEqual([]);
  });

  it('una routine (system) non può pubblicare, nemmeno con un sì', async () => {
    const w = world();
    const deps: LoopDeps = { ...w.runtime.deps, tools: w.tools };
    await turn(deps, 'pub-5', [call(args(w.repo))], 'allow', system);
    expect(w.ran).toEqual([]);
  });
});
