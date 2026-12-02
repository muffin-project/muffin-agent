import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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
  it('restores a journal-only file outside the workspace and preserves redo through a retry', async ({
    onTestFinished,
  }) => {
    const { base, home, workspace, journal, store } = setup(onTestFinished);
    const tracked = join(workspace, 'tracked.txt');
    const external = join(base, 'external.txt');
    writeFileSync(tracked, 'original');
    writeFileSync(external, 'original');
    expect(
      await store.before({ turnId: 'mixed', callId: 'exec', cause: 'pre-exec' }),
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
    expect((await store.before({ turnId: 't', callId: 'exec', cause: 'pre-exec' })).ok).toBe(true);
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
    const { home, workspace, journal, store } = setup(onTestFinished);
    const file = join(workspace, 'sample.txt');
    writeFileSync(file, 'original\n'.repeat(8));
    expect((await store.before({ turnId: 't', callId: 'file', cause: 'pre-turn' })).ok).toBe(true);
    journal.take('t', { callId: 'file', capability: 'fs.write', path: file });
    writeFileSync(file, 'changed');
    expect((await annulla(home, { turnId: 't', yes: true })).code).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('changed');
    expect(store.has('t')).toBe(true);
    expect(journal.read('t')).not.toBeNull();
    expect(store.has('annulla-t')).toBe(false);
  });
});
