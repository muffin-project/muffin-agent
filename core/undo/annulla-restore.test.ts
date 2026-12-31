import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { cmdUndoAll } from '../../cli/undo.js';
import { CheckpointStore } from '../checkpoint/shadow.js';
import { paths } from '../config/config.js';
import { annulla } from './annulla.js';
import { UndoJournal } from './journal.js';

function setup(onTestFinished: (cleanup: () => void) => void) {
  const base = mkdtempSync(join(tmpdir(), 'muffin-dual-undo-'));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const workspace = join(base, 'workspace');
  mkdirSync(workspace);
  const journal = new UndoJournal(paths(home).undo);
  const store = new CheckpointStore(paths(home).checkpoints, workspace, {
    limits: { maxFileBytes: 16 },
  });
  return { base, home, workspace, journal, store };
}

describe('undo with shadow Git and the per-file journal', () => {
  it('refuses uncovered shell effects in legacy intent rows before restoring a journal', async ({
    onTestFinished,
  }) => {
    const { home, workspace, journal } = setup(onTestFinished);
    const file = join(workspace, 'note.txt');
    writeFileSync(file, 'original');
    journal.take('legacy', { callId: 'w1', capability: 'fs.write', path: file });
    writeFileSync(file, 'changed');
    const db = new Database(paths(home).db);
    db.exec(`
      CREATE TABLE turn_tool_calls (
        turn_id TEXT, call_id TEXT, capability TEXT, PRIMARY KEY (turn_id, call_id)
      );
      INSERT INTO turn_tool_calls VALUES
        ('legacy', 's1', 'sys.shell.write'), ('legacy', 'w1', 'fs.write');
    `);
    db.close();

    const undo = await annulla(home, { turnId: 'legacy', yes: true });
    expect(undo.code).toBe(1);
    expect(undo.lines.map((l) => l.text).join('')).toContain('mancano copie per sys.shell.write');
    expect(readFileSync(file, 'utf8')).toBe('changed');
    expect(journal.read('legacy')).not.toBeNull();
    expect(journal.read('annulla-legacy')).toBeNull();
  });

  it('keeps the journal and current bytes when the effect evidence cannot be read', async ({
    onTestFinished,
  }) => {
    const { home, workspace, journal } = setup(onTestFinished);
    const file = join(workspace, 'note.txt');
    writeFileSync(file, 'original');
    journal.take('unreadable', { callId: 'w1', capability: 'fs.write', path: file });
    writeFileSync(file, 'changed');
    writeFileSync(paths(home).db, 'unreadable fixture');

    const undo = await annulla(home, { turnId: 'unreadable', yes: true });
    expect(undo.code).toBe(1);
    expect(undo.lines.map((l) => l.text).join('')).toContain('non posso verificare gli effetti');
    expect(readFileSync(file, 'utf8')).toBe('changed');
    expect(journal.read('unreadable')).not.toBeNull();
    expect(journal.read('annulla-unreadable')).toBeNull();
  });

  it('keeps the Home mutex through journal restore and serializes redo from the CLI', async ({
    onTestFinished,
  }) => {
    const { base, home, workspace, journal, store } = setup(onTestFinished);
    const tracked = join(workspace, 'tracked.txt');
    const external = join(base, 'external.txt');
    writeFileSync(tracked, 'original');
    writeFileSync(external, 'original');
    expect(
      (
        await store.before({
          turnId: 'mixed',
          callId: 'exec',
          cause: 'pre-exec',
          mayStartTurn: true,
        })
      ).ok,
    ).toBe(true);
    journal.take('mixed', { callId: 'file', capability: 'fs.write', path: external });
    writeFileSync(tracked, 'changed');
    writeFileSync(external, 'changed');

    let pauseReached = () => {};
    const paused = new Promise<void>((done) => {
      pauseReached = done;
    });
    let resumeUndo = () => {};
    const resume = new Promise<void>((done) => {
      resumeUndo = done;
    });
    const restore = CheckpointStore.prototype.restore;
    const probe = vi.spyOn(CheckpointStore.prototype, 'restore').mockImplementation(async function (
      this: CheckpointStore,
      ...args
    ) {
      const result = await restore.apply(this, args);
      if (result.ok) {
        pauseReached();
        await resume;
      }
      return result;
    });
    const undo = annulla(home, { turnId: 'mixed', yes: true });
    const reached = await Promise.race([paused.then(() => true), undo.then(() => false)]);
    try {
      expect(reached).toBe(true);
      expect(readFileSync(tracked, 'utf8')).toBe('original');
      expect(readFileSync(external, 'utf8')).toBe('changed');
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `import Database from 'better-sqlite3';
           import { cmdUndoAll } from './cli/undo.ts';
           const [home, file] = process.argv.slice(1);
           const db = new Database(file, { timeout: 0 });
           let state = 'unlocked';
           try { db.exec('BEGIN IMMEDIATE'); }
           catch (error) {
             if (error.code !== 'SQLITE_BUSY') throw error;
             state = 'locked';
           } finally { db.close(); }
           process.stdout.write(state);
           process.exitCode = state === 'locked'
             ? await cmdUndoAll(['annulla-mixed', '--yes'], home)
             : 1;`,
          home,
          join(paths(home).undo, 'operation-lock.sqlite'),
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      onTestFinished(() => void child.kill());
      const exited = once(child, 'exit');
      const state = await Promise.race([
        once(child.stdout, 'data').then(([chunk]) => String(chunk)),
        exited.then(() => 'exited without a lock result'),
      ]);
      expect(state).toBe('locked');
      resumeUndo();
      expect((await undo).code).toBe(0);
      expect((await exited)[0]).toBe(0);
      expect(readFileSync(tracked, 'utf8')).toBe('changed');
      expect(readFileSync(external, 'utf8')).toBe('changed');
    } finally {
      resumeUndo();
      await undo;
      probe.mockRestore();
    }
  }, 15_000);

  it('restores a journal-only file outside the workspace and preserves redo through a retry', async ({
    onTestFinished,
  }) => {
    const { base, home, workspace, journal, store } = setup(onTestFinished);
    const tracked = join(workspace, 'tracked.txt');
    const external = join(base, 'external.txt');
    writeFileSync(tracked, 'original');
    writeFileSync(external, 'original');
    expect(
      await store.before({
        turnId: 'mixed',
        callId: 'exec',
        cause: 'pre-exec',
        mayStartTurn: true,
      }),
    ).toMatchObject({
      ok: true,
    });
    const before = journal.take('mixed', {
      callId: 'file',
      capability: 'fs.write',
      path: external,
    });
    expect(before.copy).not.toBeNull();
    const copy = join(paths(home).undo, 'mixed', before.copy ?? '');
    writeFileSync(tracked, 'changed');
    writeFileSync(external, 'changed');

    rmSync(copy);
    const partial = await annulla(home, { turnId: 'mixed', yes: true });
    expect(partial.code).toBe(1);
    expect(partial.lines.some((line) => line.text.includes('solo in parte'))).toBe(true);
    expect(store.has('mixed')).toBe(true);
    expect(journal.read('mixed')).not.toBeNull();
    expect(readFileSync(tracked, 'utf8')).toBe('original');
    expect(readFileSync(external, 'utf8')).toBe('changed');

    writeFileSync(copy, 'original');
    expect((await annulla(home, { turnId: 'mixed', yes: true })).code).toBe(0);
    expect(readFileSync(tracked, 'utf8')).toBe('original');
    expect(readFileSync(external, 'utf8')).toBe('original');
    expect((await annulla(home, { turnId: 'annulla-mixed', yes: true })).code).toBe(0);
    expect(readFileSync(tracked, 'utf8')).toBe('changed');
    expect(readFileSync(external, 'utf8')).toBe('changed');
  });

  it('leaves workspace files untouched if the journal safety copy cannot be taken', async ({
    onTestFinished,
  }) => {
    const { base, home, workspace, journal, store } = setup(onTestFinished);
    const tracked = join(workspace, 'tracked.txt');
    const external = join(base, 'external.txt');
    writeFileSync(tracked, 'original');
    writeFileSync(external, 'original');
    expect(
      (await store.before({ turnId: 't', callId: 'exec', cause: 'pre-exec', mayStartTurn: true }))
        .ok,
    ).toBe(true);
    journal.take('t', { callId: 'file', capability: 'fs.write', path: external });
    writeFileSync(tracked, 'changed');
    rmSync(external);
    mkdirSync(external);

    const failed = await annulla(home, { turnId: 't', yes: true });
    expect(failed.code).toBe(1);
    expect(failed.lines.some((line) => line.text.includes('non ho potuto mettere da parte'))).toBe(
      true,
    );
    expect(readFileSync(tracked, 'utf8')).toBe('changed');
    expect(store.has('t')).toBe(true);
    expect(store.has('annulla-t')).toBe(false);
  });

  it('refuses a combined restore when a journal path moved into shadow coverage', async ({
    onTestFinished,
  }) => {
    const { base, home, workspace, journal, store } = setup(onTestFinished);
    const alias = join(base, 'workspace-alias');
    symlinkSync(workspace, alias, 'dir');
    const file = join(workspace, 'sample.txt');
    writeFileSync(file, 'original\n'.repeat(8));
    expect(
      (await store.before({ turnId: 't', callId: 'file', cause: 'pre-turn', mayStartTurn: true }))
        .ok,
    ).toBe(true);
    journal.take('t', { callId: 'file', capability: 'fs.write', path: join(alias, 'sample.txt') });
    writeFileSync(file, 'changed');
    expect((await annulla(home, { turnId: 't', yes: true })).code).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('changed');
    expect(store.has('t')).toBe(true);
    expect(journal.read('t')).not.toBeNull();
    expect(store.has('annulla-t')).toBe(false);
  });

  it('refuses a path that entered through a workspace alias before leaving it', async ({
    onTestFinished,
  }) => {
    const { base, home, workspace, journal, store } = setup(onTestFinished);
    const alias = join(base, 'workspace-alias');
    const folder = join(workspace, 'nested');
    const external = join(base, 'outside');
    symlinkSync(workspace, alias, 'dir');
    mkdirSync(folder);
    mkdirSync(external);
    writeFileSync(join(folder, 'sample.txt'), 'original');
    writeFileSync(join(external, 'sample.txt'), 'outside');
    expect(
      await store.before({
        turnId: 'mixed',
        callId: 'file',
        cause: 'pre-turn',
        mayStartTurn: true,
      }),
    ).toMatchObject({ ok: true });
    journal.take('mixed', {
      callId: 'file',
      capability: 'fs.write',
      path: join(alias, 'nested', 'sample.txt'),
    });
    rmSync(folder, { recursive: true });
    symlinkSync(external, folder, 'dir');

    const undo = await annulla(home, { turnId: 'mixed', yes: true });
    expect(undo.code).toBe(1);
    expect(undo.lines.some((line) => line.text.includes('ora esce dal workspace'))).toBe(true);
    expect(readFileSync(join(external, 'sample.txt'), 'utf8')).toBe('outside');
    expect(store.has('mixed')).toBe(true);
    expect(store.has('annulla-mixed')).toBe(false);
  });

  it('multi-radice: preview, restore e drop toccano tutti gli store del turno', async ({
    onTestFinished,
  }) => {
    const { base, home, workspace, store } = setup(onTestFinished);
    const project = join(base, 'project');
    mkdirSync(project);
    const store2 = new CheckpointStore(paths(home).checkpoints, project);
    writeFileSync(join(workspace, 'a.txt'), 'ws-original');
    writeFileSync(join(project, 'b.txt'), 'proj-original');
    for (const s of [store, store2]) {
      expect(
        (await s.before({ turnId: 'multi', callId: 'c', cause: 'pre-exec', mayStartTurn: true }))
          .ok,
      ).toBe(true);
    }
    writeFileSync(join(workspace, 'a.txt'), 'ws-changed');
    writeFileSync(join(project, 'b.txt'), 'proj-changed');
    writeFileSync(join(project, 'nuovo.txt'), 'new');
    const preview = await annulla(home, { turnId: 'multi', yes: false });
    const previewText = preview.lines.map((l) => l.text).join('');
    expect(previewText).toContain(workspace);
    expect(previewText).toContain(project);
    expect(previewText).toContain('a.txt');
    expect(previewText).toContain('b.txt');
    expect(readFileSync(join(workspace, 'a.txt'), 'utf8')).toBe('ws-changed');
    const undo = await annulla(home, { turnId: 'multi', yes: true });
    expect(undo.code).toBe(0);
    expect(readFileSync(join(workspace, 'a.txt'), 'utf8')).toBe('ws-original');
    expect(readFileSync(join(project, 'b.txt'), 'utf8')).toBe('proj-original');
    expect(() => readFileSync(join(project, 'nuovo.txt'), 'utf8')).toThrow();
    // Drop di tutti: il turno sparisce da entrambi, la rete resta in entrambi.
    expect(store.has('multi')).toBe(false);
    expect(store2.has('multi')).toBe(false);
    expect(store.has('annulla-multi')).toBe(true);
    expect(store2.has('annulla-multi')).toBe(true);
    // --dimentica butta tutte le radici, non solo la prima.
    for (const s of [store, store2]) {
      await s.before({ turnId: 'dropme', callId: 'c', cause: 'pre-exec', mayStartTurn: true });
    }
    expect(await cmdUndoAll(['--dimentica', 'dropme'], home)).toBe(1);
    expect(store.has('dropme')).toBe(true);
    expect(store2.has('dropme')).toBe(true);
    expect(await cmdUndoAll(['--dimentica', 'dropme', '--yes'], home)).toBe(0);
    expect(store.has('dropme')).toBe(false);
    expect(store2.has('dropme')).toBe(false);
  });

  it('multi-radice parziale: dichiarato, copie di tutte le radici restano', async ({
    onTestFinished,
  }) => {
    const { base, home, workspace, store } = setup(onTestFinished);
    const project = join(base, 'project');
    mkdirSync(project);
    const store2 = new CheckpointStore(paths(home).checkpoints, project);
    writeFileSync(join(workspace, 'a.txt'), 'ws-original');
    writeFileSync(join(project, 'b.txt'), 'proj-original');
    for (const s of [store, store2]) {
      await s.before({ turnId: 'multi', callId: 'c', cause: 'pre-exec', mayStartTurn: true });
    }
    writeFileSync(join(workspace, 'a.txt'), 'ws-changed');
    // Cartella nata nel turno che contiene solo esclusi: resta, dichiarato.
    mkdirSync(join(project, 'x', 'node_modules'), { recursive: true });
    writeFileSync(join(project, 'x', 'node_modules', 'd.js'), 'dep');
    const undo = await annulla(home, { turnId: 'multi', yes: true });
    expect(undo.code).toBe(1);
    const text = undo.lines.map((l) => l.text).join('');
    expect(text).toContain('solo in parte');
    expect(text).toContain('parziale');
    expect(readFileSync(join(workspace, 'a.txt'), 'utf8')).toBe('ws-original');
    expect(store.has('multi')).toBe(true);
    expect(store2.has('multi')).toBe(true);
  });
});
