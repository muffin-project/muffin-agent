import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { STERILE_GIT_CONFIG_ENV } from '../../../core/sandbox/executor.js';
import { install } from '../harness.js';

it('keeps Work tied to its selected checkout and exact grant across a gateway restart', async ({
  onTestFinished,
}) => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-f7-checkout-')));
  onTestFinished(() => rmSync(fixture, { recursive: true, force: true }));
  const source = join(fixture, 'project');
  const sibling = join(fixture, 'sibling');
  const scratch = join(fixture, 'scratch');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: fixture,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...STERILE_GIT_CONFIG_ENV },
    }).trimEnd();
  git('init', '--quiet', '--template=', '--initial-branch=main', source);
  writeFileSync(join(source, 'note.txt'), 'committed fixture\n');
  git('-C', source, 'add', 'note.txt');
  git(
    '-C',
    source,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--quiet',
    '-m',
    'Fixture',
  );
  const base = git('-C', source, 'rev-parse', 'HEAD');
  git('-C', source, 'worktree', 'add', '--quiet', '-b', 'sibling', sibling, base);
  writeFileSync(join(source, 'note.txt'), 'primary uncommitted change\n');
  writeFileSync(join(sibling, 'note.txt'), 'sibling uncommitted change\n');

  const refs = () => git('-C', source, 'for-each-ref', '--format=%(refname) %(objectname)');
  const worktrees = () => git('-C', source, 'worktree', 'list', '--porcelain');
  const configPath = join(source, '.git', 'config');
  const contents = (path: string) => readFileSync(join(path, 'note.txt'), 'utf8');
  const beforeScratch = worktrees();
  const originalRefs = refs();
  const originalConfig = readFileSync(configPath);
  git('-C', source, 'worktree', 'add', '--quiet', '--detach', '--no-checkout', scratch, base);
  expect(git('-C', scratch, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(
    join(source, '.git'),
  );
  expect(existsSync(join(scratch, 'note.txt'))).toBe(false);
  const registered = worktrees();
  expect(registered).toContain(`worktree ${scratch}\nHEAD ${base}\ndetached`);
  expect(registered).not.toBe(beforeScratch);
  expect(refs()).toBe(originalRefs);
  git('-C', scratch, 'restore', `--source=${base}`, '--staged', '--worktree', '--', '.');
  expect(contents(scratch)).toBe('committed fixture\n');

  const inst = await install({
    compiled: true,
    env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_WORKSPACE: '' },
    main: () => ({ text: 'Fixture partial result.', finishReason: 'length' }),
  });
  onTestFinished(() => inst.cleanup());
  const grantScratch = [
    'progetto',
    'aggiungi',
    scratch,
    '--nome',
    'scratch',
    '--scrittura',
    '--git',
    'local',
  ];
  const cli = async (args: string[], code = 0) => {
    const result = await inst.muffin(args);
    expect(result.code, result.err).toBe(code);
    return result;
  };
  await cli(grantScratch);
  await cli(['progetto', 'aggiungi', sibling, '--nome', 'sibling']);
  const grantPath = join(inst.home, 'projects.json');
  const originalGrants = readFileSync(grantPath);
  const rows = () =>
    inst.db(
      (db) =>
        db
          .prepare(
            'SELECT id, input_text, lease_index, project_selection FROM turns ORDER BY rowid',
          )
          .all() as {
          id: string;
          input_text: string;
          lease_index: number;
          project_selection: string;
        }[],
    );
  const open = async (id: string, path: string, goal: string) => {
    const result = await cli(['run', '--session', 'f7-fixture', '--project', id, goal], 7);
    expect(result.err).toContain(`progetto selezionato: ${id} (${JSON.stringify(path)})`);
    const row = rows().find(({ input_text }) => input_text === goal);
    if (row === undefined) throw new Error(`Missing Work for ${id}`);
    expect(JSON.parse(row.project_selection)).toMatchObject({
      id,
      path,
      version: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    return row;
  };
  let gateway = await inst.gateway();
  await gateway.waitFor(/muffin gateway/, 20_000);
  const first = await open('scratch', scratch, 'Describe the scratch fixture.');
  const second = await open('sibling', sibling, 'Describe the sibling fixture.');
  expect(second.id).not.toBe(first.id);
  expect(rows()).toEqual([first, second]);
  expect(readFileSync(grantPath)).toEqual(originalGrants);

  await gateway.stop();
  gateway = await inst.gateway();
  await gateway.waitFor(/muffin gateway/, 20_000);
  expect(rows()).toEqual([first, second]);
  await cli(['resume', first.id], 7);
  expect(rows()).toEqual([{ ...first, lease_index: first.lease_index + 1 }, second]);

  // Replacing a grant at the same path must not retarget an older Work.
  await cli(grantScratch);
  const calls = inst.provider.main().length;
  const refused = await cli(['resume', first.id], 1);
  expect(refused.err).toContain('progetto scelto non è più disponibile');
  expect(inst.provider.main()).toHaveLength(calls);
  await cli(['resume', second.id], 7);
  expect(rows()).toEqual([
    { ...first, lease_index: first.lease_index + 1 },
    { ...second, lease_index: second.lease_index + 1 },
  ]);
  const replacement = await open('scratch', scratch, 'Describe the newly granted scratch fixture.');
  expect(replacement.id).not.toBe(first.id);
  expect(JSON.parse(replacement.project_selection).version).not.toBe(
    JSON.parse(first.project_selection).version,
  );
  expect(inst.provider.main().every((request) => request.tools.length === 0)).toBe(true);
  expect(inst.db((db) => db.prepare('SELECT capability FROM turn_tool_calls').all())).toEqual([]);
  expect(inst.db((db) => db.prepare('SELECT capability FROM approvals').all())).toEqual([]);
  await gateway.stop();

  expect(worktrees()).toBe(registered);
  expect(contents(scratch)).toBe('committed fixture\n');
  git('-C', source, 'worktree', 'remove', scratch);
  expect(worktrees()).toBe(beforeScratch);
  expect(contents(source)).toBe('primary uncommitted change\n');
  expect(contents(sibling)).toBe('sibling uncommitted change\n');
  expect(refs()).toBe(originalRefs);
  expect(readFileSync(configPath)).toEqual(originalConfig);
}, 90_000);
