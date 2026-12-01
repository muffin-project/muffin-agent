import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectRegistry } from '../../core/projects/registry.js';
import { toolContext } from '../fixtures/tool-context.js';
import {
  makeGitPublishTool,
  type PublishRunner,
  planPublish,
  projectForPublish,
  scrub,
} from './git-publish.js';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();

function world(opts: { url?: string; branch?: string; commitsAhead?: number } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-publish-')));
  const muffinHome = join(base, 'muffin');
  const repo = join(base, 'proj');
  mkdirSync(muffinHome);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'remote', 'add', 'origin', opts.url ?? 'https://github.com/owner/repo.git');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  if ((opts.branch ?? 'feat/x') !== 'main')
    git(repo, 'checkout', '-q', '-b', opts.branch ?? 'feat/x');
  for (let i = 0; i < (opts.commitsAhead ?? 1); i++) {
    writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', `c${i}`);
  }
  const registry = ProjectRegistry.forHome(muffinHome, base);
  registry.add({ path: repo, access: 'write', git: 'publish' });
  return { base, repo, registry };
}

const args = (repo: string, extra: Record<string, unknown> = {}) => ({
  cwd: repo,
  title: 'Aggiunge f0',
  body: 'Perché serve.',
  ...extra,
});

type Call = { file: string; args: string[] };
function fakeRunner(
  over: Partial<Record<string, { code: number; stdout?: string; stderr?: string }>> = {},
) {
  const calls: Call[] = [];
  const runner: PublishRunner = async (file, a) => {
    calls.push({ file, args: a });
    const key =
      file === 'git' ? 'push' : a[0] === 'auth' ? 'gh auth' : `gh ${a[0]} ${a[1] ?? ''}`.trim();
    const o = over[key];
    if (o) return { code: o.code, stdout: o.stdout ?? '', stderr: o.stderr ?? '' };
    if (key === 'gh auth') return { code: 0, stdout: '', stderr: '' };
    if (key === 'gh pr list') return { code: 0, stdout: '\n', stderr: '' };
    if (key === 'push') return { code: 0, stdout: '', stderr: '' };
    if (key === 'gh pr create') {
      return { code: 0, stdout: 'https://github.com/owner/repo/pull/7\n', stderr: '' };
    }
    if (key === 'gh pr view') {
      return {
        code: 0,
        stdout: JSON.stringify({
          url: 'https://github.com/owner/repo/pull/7',
          headRefName: 'feat/x',
          baseRefName: 'main',
          state: 'OPEN',
          isDraft: true,
        }),
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${key}` };
  };
  return { calls, runner };
}

describe('git_publish: cosa si pubblica, e cosa mai', () => {
  it('il piano nomina repo, branch, HEAD, commit, titolo, testo e diff', () => {
    const w = world();
    const p = planPublish(w.registry, args(w.repo));
    expect(`${p.owner}/${p.repo}`).toBe('owner/repo');
    expect(p.branch).toBe('feat/x');
    expect(p.base).toBe('main');
    expect(p.commits).toBe(1);
    expect(p.draft).toBe(true);
    for (const frase of [
      'owner/repo',
      'feat/x → origin/feat/x',
      'Aggiunge f0',
      'Perché serve.',
      'f0.txt',
    ]) {
      expect(p.object).toContain(frase);
    }
    // lo scope cambia se cambia qualsiasi cosa che la card mostra
    expect(planPublish(w.registry, args(w.repo, { title: 'Altro' })).scope).not.toBe(p.scope);
    writeFileSync(join(w.repo, 'g.txt'), 'g\n');
    git(w.repo, 'add', '.');
    git(w.repo, 'commit', '-q', '-m', 'altro');
    expect(planPublish(w.registry, args(w.repo)).scope).not.toBe(p.scope);
  });

  it('avverte dei file non committati', () => {
    const w = world();
    writeFileSync(join(w.repo, 'sporco.txt'), 'x');
    expect(planPublish(w.registry, args(w.repo)).object).toContain('1 file non committati');
  });

  it.each(['main', 'master', 'dev', 'develop', 'release/1.0', 'hotfix/x', 'production'])(
    'rifiuta il branch protetto %s',
    (b) => {
      const w = world({ branch: b });
      expect(() => planPublish(w.registry, args(w.repo))).toThrow(/protected|base/);
    },
  );

  it('rifiuta il branch uguale al base scelto', () => {
    const w = world();
    git(w.repo, 'update-ref', 'refs/remotes/origin/feat/x', 'HEAD~1');
    expect(() => planPublish(w.registry, args(w.repo, { base: 'feat/x' }))).toThrow(/base/);
  });

  it('rifiuta un origin che non è github.com, un secondo remote, e HEAD staccato', () => {
    expect(() => {
      const w = world({ url: 'https://evil.example/owner/repo.git' });
      planPublish(w.registry, args(w.repo));
    }).toThrow(/github\.com/);
    const w2 = world();
    git(w2.repo, 'remote', 'add', 'fork', 'https://github.com/x/y.git');
    expect(() => planPublish(w2.registry, args(w2.repo))).toThrow(/exactly one remote/);
    const w3 = world();
    git(w3.repo, 'checkout', '-q', '--detach');
    expect(() => planPublish(w3.registry, args(w3.repo))).toThrow(/detached/);
  });

  it("rifiuta se non c'è niente oltre il base", () => {
    const w = world({ commitsAhead: 0 });
    expect(() => planPublish(w.registry, args(w.repo))).toThrow(/nothing to publish/);
  });

  it.each([
    ['core.hooksPath', '/tmp/h'],
    ['credential.helper', '!echo pwn'],
    ['core.sshCommand', 'sh -c x'],
    ['url.https://evil/.insteadOf', 'https://github.com/'],
    ['core.fsmonitor', 'x'],
    ['remote.origin.pushurl', 'https://evil.example/x.git'],
    ['include.path', '/tmp/x'],
    ['alias.push', '!x'],
    ['http.proxy', 'http://evil'],
  ])("la config locale con %s non passa (codice o rete con le credenziali dell'owner)", (k, v) => {
    const w = world();
    git(w.repo, 'config', '--local', k, v);
    expect(() => planPublish(w.registry, args(w.repo))).toThrow(/local git config/);
  });

  it('rifiuta un branch che cambia file dal nome di segreto', () => {
    const w = world();
    writeFileSync(join(w.repo, '.env'), 'K=1\n');
    git(w.repo, 'add', '-f', '.');
    git(w.repo, 'commit', '-q', '-m', 'oops');
    expect(() => planPublish(w.registry, args(w.repo))).toThrow(/secrets/);
  });

  it('rifiuta un repo con Git LFS', () => {
    const w = world();
    writeFileSync(join(w.repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    expect(() => planPublish(w.registry, args(w.repo))).toThrow(/LFS/);
  });

  it('serve un progetto concesso con git publish e scrittura', () => {
    const w = world();
    w.registry.add({ path: w.repo, access: 'write', git: 'local' });
    expect(() => projectForPublish(w.registry, w.repo)).toThrow(
      /no project is granted for publishing/,
    );
    expect(() => projectForPublish(w.registry, 'relativo')).toThrow(/absolute/);
  });

  it('valida gli argomenti: titolo su una riga, base sensata', () => {
    const w = world();
    expect(() => planPublish(w.registry, args(w.repo, { title: 'a\nb' }))).toThrow(/one line/);
    expect(() => planPublish(w.registry, args(w.repo, { base: '--force' }))).toThrow(/invalid/);
    expect(() => planPublish(w.registry, args(w.repo, { base: 'x y' }))).toThrow(/invalid/);
  });
});

describe("git_publish: l'esecuzione", () => {
  it('gh controllato, poi push senza force, poi PR, poi riletta da GitHub', async () => {
    const w = world();
    const { calls, runner } = fakeRunner();
    const tool = makeGitPublishTool(w.registry, runner);
    const r = await tool.handler(args(w.repo), toolContext());
    expect(r.isError).not.toBe(true);
    expect(r.content).toContain('https://github.com/owner/repo/pull/7');
    expect(r.content).toContain('verificata su GitHub');
    expect(calls.map((c) => `${c.file} ${c.args[0]} ${c.args[1] ?? ''}`.trim())).toEqual([
      'gh auth status',
      'gh pr list',
      expect.stringContaining('git -c core.hooksPath=/dev/null'),
      'gh pr create',
      'gh pr view',
    ]);
    const push = calls.find((c) => c.file === 'git');
    const all = push?.args.join(' ') ?? '';
    expect(all).toContain(
      'push --no-verify --set-upstream origin refs/heads/feat/x:refs/heads/feat/x',
    );
    expect(all).not.toMatch(/--force|-f\b|\+refs|--delete|--mirror|--tags/);
    const create = calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
    expect(create?.args).toContain('--draft');
    expect(create?.args).toContain('--head');
  });

  it('gh non collegato: non si pubblica niente e si dice di fare gh auth login', async () => {
    const w = world();
    const { calls, runner } = fakeRunner({ 'gh auth': { code: 1, stderr: 'not logged in' } });
    const r = await makeGitPublishTool(w.registry, runner).handler(args(w.repo), toolContext());
    expect(r.isError).toBe(true);
    expect(r.content).toContain('gh auth login');
    expect(calls.some((c) => c.file === 'git')).toBe(false);
  });

  it('se il repo è cambiato dopo il sì, non pubblica', async () => {
    const w = world();
    const { calls, runner } = fakeRunner();
    const tool = makeGitPublishTool(w.registry, runner);
    const approvedScope = tool.approvalScope?.(args(w.repo));
    writeFileSync(join(w.repo, 'nuovo.txt'), 'x');
    git(w.repo, 'add', '.');
    git(w.repo, 'commit', '-q', '-m', 'dopo il sì');
    const r = await tool.handler(
      args(w.repo),
      toolContext(approvedScope === undefined ? {} : { approvedScope }),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('cambiato dopo');
    expect(calls).toEqual([]);
  });

  it('un push fallito non apre la PR, e il testo di git è ripulito dai token', async () => {
    const w = world();
    const { calls, runner } = fakeRunner({
      push: {
        code: 1,
        stderr: 'fatal: https://x:ghp_abcdefghijklmnopqrstuvwxyz0123456789@host.example denied',
      },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(args(w.repo), toolContext());
    expect(r.isError).toBe(true);
    expect(r.content).not.toContain('ghp_');
    expect(r.tier).toBe(3);
    expect(calls.some((c) => c.args[1] === 'create')).toBe(false);
  });

  it("PR già aperta per il branch: aggiorna il push e non ne apre un'altra", async () => {
    const w = world();
    const { calls, runner } = fakeRunner({
      'gh pr list': { code: 0, stdout: 'https://github.com/owner/repo/pull/7\n' },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(args(w.repo), toolContext());
    expect(r.content).toContain('già aperta');
    expect(calls.some((c) => c.args[0] === 'pr' && c.args[1] === 'create')).toBe(false);
  });

  it('se GitHub non conferma branch e base, non dice «aperta»', async () => {
    const w = world();
    const { runner } = fakeRunner({
      'gh pr view': {
        code: 0,
        stdout: JSON.stringify({ url: 'u', headRefName: 'altro', baseRefName: 'main' }),
      },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(args(w.repo), toolContext());
    expect(r.isError).toBe(true);
    expect(r.content).toContain('Non darla per aperta');
  });
});

describe('scrub', () => {
  it('toglie token e credenziali negli URL', () => {
    expect(scrub('x ghp_abcdefghijklmnopqrstuvwxyz0123456789 y')).toBe('x [token] y');
    expect(scrub('https://user:secret@host.example/o/r')).toBe(
      'https://[credenziali]@host.example/o/r',
    );
    expect(scrub('github_pat_11AAAAAAAAAAAAAAAAAAAA_bbbbbbbbbbbbbbbbbb')).toBe('[token]');
  });
});
