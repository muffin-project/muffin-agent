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
function pullFacts(repo: string, extra: Record<string, unknown> = {}) {
  return {
    url: 'https://github.com/owner/repo/pull/7',
    headRefName: 'feat/x',
    headRefOid: git(repo, 'rev-parse', 'HEAD'),
    headRepository: { name: 'repo' },
    headRepositoryOwner: { login: 'owner' },
    isCrossRepository: false,
    baseRefName: 'main',
    title: 'Aggiunge f0',
    body: 'Perché serve.',
    state: 'OPEN',
    isDraft: true,
    ...extra,
  };
}

function repositoryFacts(
  defaultBranch = 'main',
  branchProtectionRule: { id: string } | null = null,
) {
  return {
    data: {
      repository: {
        nameWithOwner: 'owner/repo',
        defaultBranchRef: { name: defaultBranch },
        ref: { branchProtectionRule },
      },
    },
  };
}

function fakeRunner(
  repo: string,
  over: Partial<Record<string, { code: number; stdout?: string; stderr?: string }>> = {},
) {
  const calls: Call[] = [];
  const runner: PublishRunner = async (file, a) => {
    calls.push({ file, args: a });
    const key =
      file === 'git'
        ? a[0] === 'ls-remote'
          ? 'ls-remote'
          : 'push'
        : a[0] === 'auth'
          ? 'gh auth'
          : `gh ${a[0]} ${a[1] ?? ''}`.trim();
    const o = over[key];
    if (o) return { code: o.code, stdout: o.stdout ?? '', stderr: o.stderr ?? '' };
    if (key === 'gh auth') return { code: 0, stdout: '', stderr: '' };
    if (key === 'gh api graphql')
      return { code: 0, stdout: JSON.stringify(repositoryFacts()), stderr: '' };
    if (key === 'gh api --hostname') return { code: 0, stdout: '[]', stderr: '' };
    if (key === 'ls-remote') {
      const base = git(repo, 'rev-parse', 'refs/remotes/origin/main');
      return { code: 0, stdout: `${base}\trefs/heads/main\n`, stderr: '' };
    }
    if (key === 'gh pr list') return { code: 0, stdout: '[]', stderr: '' };
    if (key === 'push') return { code: 0, stdout: '', stderr: '' };
    if (key === 'gh pr create') {
      return { code: 0, stdout: 'https://github.com/owner/repo/pull/7\n', stderr: '' };
    }
    if (key === 'gh pr view') {
      return {
        code: 0,
        stdout: JSON.stringify(pullFacts(repo)),
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${key}` };
  };
  return { calls, runner };
}

function approvedContext(
  repo: string,
  registry: ProjectRegistry,
  extra: Record<string, unknown> = {},
) {
  return toolContext({ approvedScope: planPublish(registry, args(repo, extra)).scope });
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

  it('refuses synthetic sensitive filenames anywhere in the outgoing history', () => {
    const w = world();
    const filename = 'unicode-é/.env';
    mkdirSync(join(w.repo, 'unicode-é'));
    writeFileSync(join(w.repo, filename), 'synthetic fixture only\n');
    git(w.repo, 'add', '-f', filename);
    git(w.repo, 'commit', '-q', '-m', 'add fixture');
    git(w.repo, 'rm', filename);
    git(w.repo, 'commit', '-q', '-m', 'remove fixture');
    expect(() => planPublish(w.registry, args(w.repo))).toThrow(/secrets/);
  });

  it('refuses attribute metadata that is not a regular file', () => {
    const w = world();
    mkdirSync(join(w.repo, '.gitattributes'));
    expect(() => planPublish(w.registry, args(w.repo))).toThrow(/attributes safely/);
  });

  it('refuses oversized attribute metadata', () => {
    const w = world();
    writeFileSync(join(w.repo, '.gitattributes'), ' '.repeat(1_000_001));
    expect(() => planPublish(w.registry, args(w.repo))).toThrow(/attributes safely/);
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
    const { calls, runner } = fakeRunner(w.repo);
    const tool = makeGitPublishTool(w.registry, runner);
    const r = await tool.handler(args(w.repo), approvedContext(w.repo, w.registry));
    expect(r.isError).not.toBe(true);
    expect(r.content).toContain('https://github.com/owner/repo/pull/7');
    expect(r.content).toContain('verificata su GitHub');
    expect(calls.map((c) => `${c.file} ${c.args[0]} ${c.args[1] ?? ''}`.trim())).toEqual([
      'gh auth status',
      'gh api graphql',
      'gh api --hostname',
      'gh pr list',
      'git ls-remote --exit-code',
      'git --no-replace-objects -c',
      'gh pr create',
      'gh pr view',
    ]);
    const push = calls.find((c) => c.file === 'git' && c.args.includes('push'));
    const all = push?.args.join(' ') ?? '';
    expect(all).toContain(
      `push --no-verify --no-follow-tags --recurse-submodules=no https://github.com/owner/repo.git ${git(w.repo, 'rev-parse', 'HEAD')}:refs/heads/feat/x`,
    );
    expect(all).not.toMatch(/--force|-f\b|\+refs|--delete|--mirror|--tags/);
    const create = calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
    expect(create?.args).toContain('--draft');
    expect(create?.args).toContain('--head');
    expect(create?.args).toContain('github.com/owner/repo');
    const rulesRead = calls.find((c) => c.file === 'gh' && c.args[1] === '--hostname');
    expect(rulesRead?.args).toContain('repos/owner/repo/rules/branches/feat%2Fx');
  });

  it('refuses if the remote no longer confirms the approved base', async () => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo, {
      'ls-remote': { code: 0, stdout: `${'a'.repeat(40)}\trefs/heads/main\n` },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('non conferma il commit base');
    expect(calls.some((call) => call.args.includes('ls-remote'))).toBe(true);
    expect(calls.some((call) => call.args.includes('push') || call.args.includes('create'))).toBe(
      false,
    );
  });

  it('requires a card-bound scope before any remote call', async () => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo);
    const r = await makeGitPublishTool(w.registry, runner).handler(args(w.repo), toolContext());
    expect(r.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('gh non collegato: non si pubblica niente e si dice di fare gh auth login', async () => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo, {
      'gh auth': { code: 1, stderr: 'not logged in' },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('gh auth login');
    expect(calls.some((c) => c.file === 'git')).toBe(false);
  });

  it('se il repo è cambiato dopo il sì, non pubblica', async () => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo);
    const tool = makeGitPublishTool(w.registry, runner);
    const approved = approvedContext(w.repo, w.registry);
    writeFileSync(join(w.repo, 'nuovo.txt'), 'x');
    git(w.repo, 'add', '.');
    git(w.repo, 'commit', '-q', '-m', 'dopo il sì');
    const r = await tool.handler(args(w.repo), approved);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('cambiato dopo');
    expect(calls).toEqual([]);
  });

  it('un push fallito non apre la PR, e il testo di git è ripulito dai token', async () => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo, {
      push: {
        code: 1,
        stderr: 'fatal: https://x:ghp_abcdefghijklmnopqrstuvwxyz0123456789@host.example denied',
      },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.isError).toBe(true);
    expect(r.content).not.toContain('ghp_');
    expect(r.tier).toBe(3);
    expect(calls.some((c) => c.args[1] === 'create')).toBe(false);
  });

  it("PR già aperta per il branch: aggiorna il push e non ne apre un'altra", async () => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo, {
      'gh pr list': {
        code: 0,
        stdout: JSON.stringify([
          pullFacts(w.repo, { headRefOid: git(w.repo, 'rev-parse', 'HEAD~1') }),
        ]),
      },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.content).toContain('già aperta');
    expect(calls.some((c) => c.args[0] === 'pr' && c.args[1] === 'create')).toBe(false);
  });

  it.each([
    { baseRefName: 'other-base' },
    { title: 'another title' },
    { body: 'another body' },
    { isDraft: false },
    { state: 'CLOSED' },
    { headRepository: { name: 'fork' } },
    { headRepositoryOwner: { login: 'other-owner' } },
    { isCrossRepository: true },
    { url: 'https://github.com/other-owner/repo/pull/7' },
  ])('refuses mismatched open PR metadata before writing: %j', async (extra) => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo, {
      'gh pr list': { code: 0, stdout: JSON.stringify([pullFacts(w.repo, extra)]) },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('diversi dalla card');
    expect(calls.some((call) => call.args.includes('push') || call.args.includes('create'))).toBe(
      false,
    );
  });

  it.each([
    { code: 1, stdout: '[]' },
    { code: 0, stdout: '' },
    { code: 0, stdout: '[{},{}]' },
  ])('refuses an unverifiable open PR lookup before writing: %j', async (lookup) => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo, { 'gh pr list': lookup });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('determinare una sola PR aperta');
    expect(calls.some((call) => call.args.includes('push') || call.args.includes('create'))).toBe(
      false,
    );
  });

  it('refuses a nonstandard remote default branch as the push destination', async () => {
    const w = world({ branch: 'integration' });
    const { calls, runner } = fakeRunner(w.repo, {
      'gh api graphql': { code: 0, stdout: JSON.stringify(repositoryFacts('integration')) },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo, { base: 'main' }),
      approvedContext(w.repo, w.registry, { base: 'main' }),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('predefinito o protetto');
    expect(calls.some((call) => call.file === 'git')).toBe(false);
  });

  it.each([
    {
      'gh api graphql': { code: 0, stdout: JSON.stringify(repositoryFacts('main', { id: 'BPR' })) },
    },
    { 'gh api --hostname': { code: 0, stdout: JSON.stringify([{ type: 'creation' }]) } },
    { 'gh api --hostname': { code: 1, stdout: '' } },
    { 'gh api graphql': { code: 1, stdout: '' } },
  ])('refuses protected targets and unavailable protection evidence: %j', async (over) => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo, over);
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.isError).toBe(true);
    expect(calls.some((call) => call.file === 'git')).toBe(false);
  });

  it('se GitHub non conferma branch e base, non dice «aperta»', async () => {
    const w = world();
    const { runner } = fakeRunner(w.repo, {
      'gh pr view': {
        code: 0,
        stdout: JSON.stringify({ url: 'u', headRefName: 'altro', baseRefName: 'main' }),
      },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('Non darla per aperta');
  });

  it('does not confirm a pull request with a different head revision', async () => {
    const w = world();
    const { runner } = fakeRunner(w.repo, {
      'gh pr view': {
        code: 0,
        stdout: JSON.stringify(pullFacts(w.repo, { headRefOid: 'a'.repeat(40) })),
      },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain('Non darla per aperta');
  });

  it('requires exact PR metadata at readback even after a successful creation', async () => {
    const w = world();
    const { calls, runner } = fakeRunner(w.repo, {
      'gh pr view': {
        code: 0,
        stdout: JSON.stringify(pullFacts(w.repo, { title: 'changed on GitHub' })),
      },
    });
    const r = await makeGitPublishTool(w.registry, runner).handler(
      args(w.repo),
      approvedContext(w.repo, w.registry),
    );
    expect(calls.some((call) => call.args.includes('create'))).toBe(true);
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
