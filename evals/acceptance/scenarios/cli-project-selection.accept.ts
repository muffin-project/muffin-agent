import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { expect, it } from 'vitest';
import { serveControlSocket } from '../../../core/gateway/control-socket.js';
import { STERILE_GIT_CONFIG_ENV } from '../../../core/sandbox/executor.js';
import { SessionStore } from '../../../core/session/store.js';
import { install } from '../harness.js';
import { linkedWorktrees } from '../linked-worktrees.js';
import type { ScriptedReply } from '../provider.js';

it('keeps an explicit linked-worktree Work conversational even with a write grant', async ({
  onTestFinished,
}) => {
  const {
    bare,
    checkout,
    worktree: project,
    other,
    alias,
    assertSharedUnchanged,
  } = linkedWorktrees(onTestFinished);
  const fixtureRoot = dirname(bare);
  const splitStore = join(fixtureRoot, 'split.git');
  const symbolicStore = join(fixtureRoot, 'symbolic.git');
  const fixtureGit = (args: string[], env: Record<string, string> = {}) =>
    execFileSync('git', args, {
      cwd: fixtureRoot,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...STERILE_GIT_CONFIG_ENV, ...env },
    }).trim();
  const splitEnv = { GIT_OBJECT_DIRECTORY: join(fixtureRoot, 'external-objects') };
  fixtureGit(['init', '--bare', '--quiet', '--template=', splitStore], splitEnv);
  expect(fixtureGit(['--git-dir', splitStore, 'rev-parse', '--is-bare-repository'], splitEnv)).toBe(
    'true',
  );
  expect(existsSync(join(splitStore, 'objects'))).toBe(false);
  const splitConfig = readFileSync(join(splitStore, 'config'));
  fixtureGit(['init', '--bare', '--quiet', '--template=', symbolicStore]);
  const symbolicConfig = join(fixtureRoot, 'fixture-gitconfig');
  renameSync(join(symbolicStore, 'config'), symbolicConfig);
  symlinkSync(symbolicConfig, join(symbolicStore, 'config'));
  expect(fixtureGit(['--git-dir', symbolicStore, 'rev-parse', '--is-bare-repository'])).toBe(
    'true',
  );
  const plain = join(fixtureRoot, 'plain');
  mkdirSync(plain);
  const omittedReference = 'This optional project reference contains a fixture marker';
  writeFileSync(join(plain, 'AGENTS.md'), `${omittedReference}\n`);
  const selectedFile = join(project, 'note.txt');
  const extraFile = join(project, 'created.txt');
  const dotGit = join(project, '.git');
  const originalGitPointer = readFileSync(dotGit);
  const reference = 'selected project fixture: use the blue label';
  const projectGuide = join(project, 'AGENTS.md');
  writeFileSync(projectGuide, `${reference}\n`);
  writeFileSync(join(other, 'AGENTS.md'), 'different project fixture marker');

  const replies: ScriptedReply[] = [];
  const inst = await install({
    compiled: true,
    env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_WORKSPACE: '' },
    main: () => replies.shift() ?? { text: 'fixture partial', finishReason: 'length' },
  });
  onTestFinished(() => inst.cleanup());
  const ownerOverlay = 'Private owner overlay fixture marker.';
  writeFileSync(join(inst.home, 'user.md'), `${ownerOverlay}\n`);
  const name = 'x'.repeat(40);
  const id = `${'x'.repeat(39)}-2`;
  const siblingGrant = await inst.muffin(['progetto', 'aggiungi', other, '--nome', name]);
  expect(siblingGrant.code, siblingGrant.err).toBe(0);
  const grant = await inst.muffin(['progetto', 'aggiungi', alias, '--scrittura', '--nome', name]);
  expect(grant.code, grant.err).toBe(0);
  for (const [name, path] of Object.entries({
    'git-store': bare,
    'split-store': splitStore,
    'symbolic-store': symbolicStore,
    'normal-checkout': checkout,
    'plain-folder': plain,
  })) {
    const result = await inst.muffin(['progetto', 'aggiungi', path, '--nome', name]);
    expect(result.code, result.err).toBe(0);
  }
  const grantsPath = join(inst.home, 'projects.json');
  const originalGrants = readFileSync(grantsPath);
  expect((await inst.muffin(['workspace', 'set', inst.workspace])).code).toBe(0);
  const outsideFile = join(inst.workspace, 'witness.txt');
  const gateway = await inst.gateway();
  await gateway.waitFor(/muffin gateway/, 20_000);

  const work = () =>
    inst.db(
      (db) =>
        db
          .prepare(
            'SELECT id, lease_index, project_selection, taint FROM turns WHERE project_selection IS NOT NULL',
          )
          .all() as { id: string; lease_index: number; project_selection: string; taint: number }[],
    );
  const rejected = await inst.muffin(['run', '--project', 'unknown', 'non avviare il turno']);
  expect(rejected.code).toBe(1);
  expect(rejected.err).toContain('progetto sconosciuto');
  expect(work()).toEqual([]);
  expect(inst.provider.main()).toHaveLength(0);

  for (const metadataId of ['git-store', 'split-store', 'symbolic-store']) {
    const metadata = await inst.muffin(['run', '--project', metadataId, 'Descrivi la fixture.']);
    expect(metadata.code, metadata.err).toBe(1);
    expect(metadata.err).toContain('muffin progetto lista');
    expect(inst.db((db) => db.prepare('SELECT count(*) AS count FROM turns').get())).toEqual({
      count: 0,
    });
    expect(inst.provider.requests).toEqual([]);
  }
  const listed = await inst.muffin(['progetto', 'lista']);
  expect(
    listed.out.match(/Indica la cartella di un checkout con `muffin progetto aggiungi`/g),
  ).toHaveLength(3);
  expect(readFileSync(join(splitStore, 'config'))).toEqual(splitConfig);
  expect(existsSync(join(splitStore, 'objects'))).toBe(false);

  replies.push(
    { tool: { name: 'fs_read', args: { path: selectedFile } } },
    {
      tool: {
        name: 'fs_edit',
        args: {
          path: selectedFile,
          oldText: 'fixture original',
          newText: 'fixture edited',
        },
      },
    },
    { tool: { name: 'fs_write', args: { path: extraFile, content: 'fixture addition' } } },
    { tool: { name: 'fs_write', args: { path: outsideFile, content: 'fixture' } } },
  );

  // The original alias may move. The selected ID still names the pinned canonical grant.
  rmSync(alias);
  symlinkSync(other, alias, 'dir');
  const opened = await inst.muffin([
    'run',
    '--project',
    id,
    'Leggi la nota, sostituisci la frase e aggiungi un file di prova.',
  ]);
  expect(opened.code, opened.err).toBe(7);
  const firstRequest = inst.provider.main()[0];
  expect(firstRequest?.transcript).toContain('AGENTS.md or CLAUDE.md');
  expect(firstRequest?.transcript).not.toContain(reference);
  expect(firstRequest?.transcript).not.toContain('different project fixture marker');
  expect(firstRequest?.transcript).not.toContain(ownerOverlay);
  expect(firstRequest?.transcript).not.toContain(inst.workspace);
  expect(firstRequest?.transcript).not.toContain('## Questo turno');
  rmSync(join(other, 'AGENTS.md'));
  expect(opened.err).toContain(`progetto selezionato: ${id} (${JSON.stringify(project)})`);
  const [first] = work();
  if (!first) throw new Error('project selection was not persisted');
  const stored = inst.db((db) =>
    db.prepare('SELECT messages FROM turns WHERE id = ?').get(first.id),
  );
  expect(stored).toEqual({ messages: expect.any(String) });
  expect(JSON.stringify(stored)).not.toContain(reference);
  expect(JSON.parse(first.project_selection)).toMatchObject({
    id,
    path: project,
    version: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  const resumed = await inst.muffin(['resume', first.id]);
  expect(resumed.code, resumed.err).toBe(7);
  expect(work()).toEqual([{ ...first, lease_index: expect.any(Number) }]);
  expect(work()[0]?.lease_index).toBeGreaterThan(first.lease_index);
  const calls = inst.provider.main().length;
  expect(calls).toBeGreaterThan(0);
  expect(replies).toEqual([]);
  expect(inst.provider.main().every((request) => request.tools.length === 0)).toBe(true);
  expect(inst.db((db) => db.prepare('SELECT capability FROM turn_tool_calls').all())).toEqual([]);
  const undo = await inst.muffin(['undo', first.id, '--yes']);
  expect(undo.code).toBe(1);
  expect(undo.err).toContain('nel registro di undo');
  assertSharedUnchanged();
  expect(inst.db((db) => db.prepare('SELECT capability FROM approvals').all())).toEqual([]);

  const parked = `${project}-parked`;
  renameSync(project, parked);
  symlinkSync(other, project, 'dir');
  const moved = await inst.muffin(['resume', first.id]);
  expect(moved.code).toBe(1);
  expect(moved.err).toContain('progetto scelto non è più disponibile');
  rmSync(project);
  renameSync(parked, project);

  expect(readFileSync(grantsPath)).toEqual(originalGrants);
  expect((await inst.muffin(['progetto', 'revoca', id])).code).toBe(0);
  const revoked = await inst.muffin(['resume', first.id]);
  expect(revoked.code).toBe(1);
  expect(revoked.err).toContain('progetto scelto non è più disponibile');
  expect((await inst.muffin(['run', '--project', id, 'progetto revocato'])).code).toBe(1);
  expect(inst.provider.main()).toHaveLength(calls);
  expect(work()).toHaveLength(1);
  expect(inst.db((db) => db.prepare('SELECT count(*) AS count FROM turns').get())).toEqual({
    count: 1,
  });
  expect(existsSync(outsideFile)).toBe(false);
  expect(existsSync(extraFile)).toBe(false);
  expect(readFileSync(selectedFile, 'utf8')).toBe('fixture original\n');
  expect(readFileSync(projectGuide, 'utf8')).toBe(`${reference}\n`);
  expect(readFileSync(dotGit)).toEqual(originalGitPointer);
  assertSharedUnchanged();
  for (const [name, path] of Object.entries({
    'normal-checkout': checkout,
    'plain-folder': plain,
  })) {
    const result = await inst.muffin(['run', '--project', name, 'Descrivi la fixture.']);
    expect(result.code, result.err).toBe(7);
    expect(work().map((entry) => JSON.parse(entry.project_selection))).toContainEqual(
      expect.objectContaining({ id: name, path }),
    );
  }
  expect(
    inst.provider.main().every((request) => !request.transcript.includes(omittedReference)),
  ).toBe(true);
}, 90_000);

it('keeps a terminal resume note on the selected Work and out of later requests', async ({
  onTestFinished,
}) => {
  const { worktree, other, assertSharedUnchanged } = linkedWorktrees(onTestFinished);
  const inst = await install({
    compiled: true,
    env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_WORKSPACE: '' },
    main: () => ({ text: 'fixture partial', finishReason: 'length' }),
  });
  onTestFinished(() => inst.cleanup());
  for (const [name, path] of Object.entries({
    'first-fixture': worktree,
    'second-fixture': other,
  })) {
    const grant = await inst.muffin(['progetto', 'aggiungi', path, '--nome', name]);
    expect(grant.code, grant.err).toBe(0);
  }
  const guide = join(worktree, 'AGENTS.md');
  const onDisk = 'reference that stays in the synthetic project';
  writeFileSync(guide, onDisk);
  const gateway = await inst.gateway();
  await gateway.waitFor(/muffin gateway/, 20_000);

  const rows = () =>
    inst.db(
      (db) =>
        db.prepare('SELECT id, input_text, lease_index, messages FROM turns').all() as {
          id: string;
          input_text: string;
          lease_index: number;
          messages: string;
        }[],
    );
  const run = async (goal: string, project?: string) => {
    const result = await inst.muffin([
      'run',
      '--session',
      'owner',
      ...(project === undefined ? [] : ['--project', project]),
      goal,
    ]);
    expect(result.code, result.err).toBe(7);
    const row = rows().find((row) => row.input_text === goal);
    if (row === undefined) throw new Error('Missing fixture Work');
    return row;
  };

  const target = await run('Describe the first fixture.', 'first-fixture');
  const note = 'The blue label describes the selected fixture.';
  const beforeNote = inst.provider.main().length;
  const resumed = await inst.muffin(['resume', target.id, '--note', note]);
  expect(resumed.code, resumed.err).toBe(7);
  expect(inst.provider.main()[beforeNote]?.transcript).toContain(note);
  expect(rows()).toEqual([
    { ...target, lease_index: target.lease_index + 1, messages: expect.stringContaining(note) },
  ]);

  const beforeResume = inst.provider.main().length;
  const again = await inst.muffin(['resume', target.id]);
  expect(again.code, again.err).toBe(7);
  expect(inst.provider.main()[beforeResume]?.transcript).toContain(note);
  const afterTarget = inst.provider.main().length;
  const ordinary = await run('Describe an ordinary fixture.');
  await run('Describe another Work for the first fixture.', 'first-fixture');
  await run('Describe a separate project.', 'second-fixture');

  const deniedNote = 'This is a separate synthetic note.';
  const beforeRefusals = rows();
  const calls = inst.provider.main();
  const wrongWork = await inst.muffin(['resume', ordinary.id, '--note', deniedNote]);
  expect(wrongWork.code, wrongWork.err).toBe(1);
  const revoked = await inst.muffin(['progetto', 'revoca', 'first-fixture']);
  expect(revoked.code, revoked.err).toBe(0);
  const unavailable = await inst.muffin(['resume', target.id, '--note', deniedNote]);
  expect(unavailable.code, unavailable.err).toBe(1);
  expect(rows()).toEqual(beforeRefusals);
  expect(inst.provider.main()).toEqual(calls);
  for (const row of rows().filter(({ id }) => id !== target.id))
    expect(row.messages).not.toContain(note);
  expect(calls.slice(afterTarget).every(({ transcript }) => !transcript.includes(note))).toBe(true);
  const sessions = new SessionStore(inst.home);
  const shared = JSON.stringify(sessions.read(sessions.open('owner')));
  expect(shared).toContain('Describe an ordinary fixture.');
  expect(shared).not.toContain(note);
  expect(shared).not.toContain(deniedNote);
  expect(calls.every(({ transcript }) => !transcript.includes(onDisk))).toBe(true);
  expect(calls.slice(0, afterTarget).every(({ tools }) => tools.length === 0)).toBe(true);
  expect(inst.db((db) => db.prepare('SELECT capability FROM turn_tool_calls').all())).toEqual([]);
  expect(inst.db((db) => db.prepare('SELECT capability FROM approvals').all())).toEqual([]);
  expect(readFileSync(guide, 'utf8')).toBe(onDisk);
  assertSharedUnchanged();
}, 90_000);

it('declines an older gateway from the compiled CLI without opening or migrating its schema', async ({
  onTestFinished,
}) => {
  const oldHome = mkdtempSync(join(tmpdir(), 'muffin-legacy-cli-'));
  onTestFinished(() => rmSync(oldHome, { recursive: true, force: true }));
  const dbPath = join(oldHome, 'muffin.db');
  const db = new DatabaseCtor(dbPath);
  db.exec('CREATE TABLE schema_version (version INTEGER); INSERT INTO schema_version VALUES (12)');
  db.close();
  const original = readFileSync(dbPath);
  const verbs: string[] = [];
  const gateway = await serveControlSocket(oldHome, (verb) => {
    verbs.push(verb);
    return verb === 'identify' ? { pid: process.pid, protocol: 2, home: oldHome } : null;
  });
  onTestFinished(() => gateway.close());
  const inst = await install({ compiled: true, main: [] });
  onTestFinished(() => inst.cleanup());
  const run = await inst.muffinAt(oldHome, ['run', '--project', 'fixture', 'testo sintetico']);
  expect(run.code).toBe(1);
  expect(run.err).toContain('il gateway non supporta --project');
  expect(verbs).toEqual(['identify', 'run-project']);
  expect(readFileSync(dbPath)).toEqual(original);
  expect(inst.provider.requests).toEqual([]);
});
