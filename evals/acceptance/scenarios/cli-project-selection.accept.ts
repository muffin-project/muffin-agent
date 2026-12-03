import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { expect, it } from 'vitest';
import { serveControlSocket } from '../../../core/gateway/control-socket.js';
import { install } from '../harness.js';

it('binds an explicit terminal project to Work and rechecks it without tools or new approval', async ({
  onTestFinished,
}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-project-choice-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const alias = join(root, 'alias');
  const other = join(root, 'other');
  for (const path of [project, other]) mkdirSync(path);
  writeFileSync(join(project, 'note.txt'), 'selected\n');
  writeFileSync(join(other, 'note.txt'), 'unselected\n');
  symlinkSync(project, alias, 'dir');

  let witness: string | undefined;
  const inst = await install({
    env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_WORKSPACE: '' },
    main: () => {
      if (witness !== undefined) {
        const path = witness;
        witness = undefined;
        return { tool: { name: 'fs_write', args: { path, content: 'fixture' } } };
      }
      return { text: 'fixture partial', finishReason: 'length' };
    },
  });
  onTestFinished(() => inst.cleanup());
  const grant = await inst.muffin([
    'progetto',
    'aggiungi',
    alias,
    '--lettura',
    '--nome',
    'fixture',
  ]);
  expect(grant.code, grant.err).toBe(0);
  expect((await inst.muffin(['workspace', 'set', inst.workspace])).code).toBe(0);
  const outsideFile = join(inst.workspace, 'witness.txt');
  witness = outsideFile;
  const gateway = await inst.gateway();
  await gateway.waitFor(/muffin gateway/, 20_000);

  const work = () =>
    inst.db(
      (db) =>
        db
          .prepare(
            'SELECT id, lease_index, project_selection FROM turns WHERE project_selection IS NOT NULL',
          )
          .all() as { id: string; lease_index: number; project_selection: string }[],
    );
  const rejected = await inst.muffin(['run', '--project', 'unknown', 'non avviare il turno']);
  expect(rejected.code).toBe(1);
  expect(rejected.err).toContain('progetto sconosciuto');
  expect(work()).toEqual([]);
  expect(inst.provider.main()).toHaveLength(0);

  // The original alias may move. The selected ID still names the pinned canonical grant.
  rmSync(alias);
  symlinkSync(other, alias, 'dir');
  const opened = await inst.muffin([
    'run',
    '--project',
    'fixture',
    'Rispondi con un testo di prova.',
  ]);
  expect(opened.code, opened.err).toBe(7);
  expect(opened.err).toContain(`progetto selezionato: fixture (${JSON.stringify(project)})`);
  const [first] = work();
  if (!first) throw new Error('project selection was not persisted');
  expect(JSON.parse(first.project_selection)).toMatchObject({
    id: 'fixture',
    path: project,
    version: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  const resumed = await inst.muffin(['resume', first.id]);
  expect(resumed.code, resumed.err).toBe(7);
  expect(work()).toEqual([{ ...first, lease_index: expect.any(Number) }]);
  expect(work()[0]?.lease_index).toBeGreaterThan(first.lease_index);
  const calls = inst.provider.main().length;
  expect(calls).toBeGreaterThan(0);
  expect(inst.provider.main().every((request) => request.tools.length === 0)).toBe(true);
  expect(inst.db((db) => db.prepare('SELECT capability FROM approvals').all())).toEqual([]);

  const parked = join(root, 'parked');
  renameSync(project, parked);
  symlinkSync(other, project, 'dir');
  const moved = await inst.muffin(['resume', first.id]);
  expect(moved.code).toBe(1);
  expect(moved.err).toContain('progetto scelto non è più disponibile');
  rmSync(project);
  renameSync(parked, project);

  expect((await inst.muffin(['progetto', 'revoca', 'fixture'])).code).toBe(0);
  const revoked = await inst.muffin(['resume', first.id]);
  expect(revoked.code).toBe(1);
  expect(revoked.err).toContain('progetto scelto non è più disponibile');
  expect((await inst.muffin(['run', '--project', 'fixture', 'progetto revocato'])).code).toBe(1);
  expect(inst.provider.main()).toHaveLength(calls);
  expect(work()).toHaveLength(1);
  expect(inst.db((db) => db.prepare('SELECT count(*) AS count FROM turns').get())).toEqual({
    count: 1,
  });
  expect(existsSync(outsideFile)).toBe(false);
  expect(readFileSync(join(project, 'note.txt'), 'utf8')).toBe('selected\n');
  expect(readFileSync(join(other, 'note.txt'), 'utf8')).toBe('unselected\n');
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
  const inst = await install({ main: [] });
  onTestFinished(() => inst.cleanup());
  const run = await inst.muffinAt(oldHome, ['run', '--project', 'fixture', 'testo sintetico']);
  expect(run.code).toBe(1);
  expect(run.err).toContain('il gateway non supporta --project');
  expect(verbs).toEqual(['identify', 'run-project']);
  expect(readFileSync(dbPath)).toEqual(original);
  expect(inst.provider.requests).toEqual([]);
});
