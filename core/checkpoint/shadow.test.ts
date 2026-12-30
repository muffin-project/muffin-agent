import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CheckpointStore, type GitRunner, listCheckpointStores } from './shadow.js';

function setup(limits?: ConstructorParameters<typeof CheckpointStore>[2]) {
  const base = mkdtempSync(join(tmpdir(), 'muffin-cp-'));
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  const store = new CheckpointStore(join(base, 'checkpoints'), work, limits);
  return { base, work, store };
}

const gitInFixture: GitRunner = async (args, opts) => {
  const result = spawnSync('git', args, { ...opts, encoding: 'utf8' });
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

describe('git ombra', () => {
  it('keeps both manifest updates when different stores capture the same workspace', async ({
    onTestFinished,
  }) => {
    const { base, work, store } = setup();
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const file = join(work, 'sample.txt');
    writeFileSync(file, 'seed');
    expect(
      (await store.before({ turnId: 'seed', callId: '0', cause: 'pre-turn', mayStartTurn: true }))
        .ok,
    ).toBe(true);
    writeFileSync(file, 'changed');

    let enter = () => {};
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let resume = () => {};
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const first = new CheckpointStore(join(base, 'checkpoints'), work, {
      git: async (args, opts) => {
        if (args.includes('update-ref')) {
          enter();
          await release;
        }
        return gitInFixture(args, opts);
      },
    });
    const second = new CheckpointStore(join(base, 'checkpoints'), work, { git: gitInFixture });
    const a = first.before({ turnId: 'a', callId: '1', cause: 'pre-turn', mayStartTurn: true });
    await entered;
    const b = second.before({ turnId: 'b', callId: '2', cause: 'pre-turn', mayStartTurn: true });
    // Let the synchronous fixture runner finish all ready Git operations
    // while store A is paused after reading its manifest.
    await new Promise<void>((done) => setImmediate(done));
    resume();
    expect((await Promise.all([a, b])).map((result) => result.ok)).toEqual([true, true]);
    expect(
      store
        .turns()
        .map(({ turnId }) => turnId)
        .sort(),
    ).toEqual(['a', 'b', 'seed']);
  });

  it('reports a busy lock and recovers after the holder process is killed', async ({
    onTestFinished,
  }) => {
    const { base, work, store } = setup({ lockWaitMs: 0 });
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    writeFileSync(join(work, 'sample.txt'), 'seed');
    expect(
      (await store.before({ turnId: 'seed', callId: '0', cause: 'pre-turn', mayStartTurn: true }))
        .ok,
    ).toBe(true);

    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import Database from 'better-sqlite3';
         const db = new Database(process.argv[1]);
         db.exec('BEGIN IMMEDIATE');
         process.stdout.write('locked');
         // Keep the connection reachable until SIGKILL. A timer that only
         // keeps the process alive allows SQLite's finalizer to release it.
         setInterval(() => { if (!db.inTransaction) process.exit(1); }, 1000);`,
        join(store.dir, 'operation-lock.sqlite'),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = once(child, 'exit');
    try {
      const state = await Promise.race([
        once(child.stdout, 'data').then(([chunk]) => String(chunk)),
        exited.then(() => 'exited before locking'),
      ]);
      expect(state).toBe('locked');
      const next = { turnId: 'next', callId: '1', cause: 'pre-turn', mayStartTurn: true } as const;
      expect(await store.before(next)).toMatchObject({
        ok: false,
        reason: 'git_failed',
        detail: expect.stringContaining('occupato'),
      });
      expect(await store.preview('seed')).toMatchObject({ ok: false });
      expect(await store.restore('seed', 'safety')).toMatchObject({ ok: false });
      expect(store.has('next')).toBe(false);
      expect(store.has('safety')).toBe(false);
      child.kill('SIGKILL');
      await exited;
      expect((await store.before(next)).ok).toBe(true);
      expect(store.has('next')).toBe(true);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
  });

  it('un comando che cancella 3 file → il checkpoint pre-exec li riporta, e toglie ciò che è nato dopo', async () => {
    const { work, store } = setup();
    writeFileSync(join(work, 'a.txt'), 'A\n');
    writeFileSync(join(work, 'b.txt'), 'B\n');
    mkdirSync(join(work, 'sub'));
    writeFileSync(join(work, 'sub', 'c.txt'), 'C\n');
    const cp = await store.before({
      turnId: 't1',
      callId: 'c1',
      cause: 'pre-exec',
      mayStartTurn: true,
    });
    expect(cp.ok).toBe(true);
    // "Il comando": cancella 3 file, ne crea uno e ne cambia un altro.
    rmSync(join(work, 'a.txt'));
    rmSync(join(work, 'b.txt'));
    rmSync(join(work, 'sub'), { recursive: true });
    writeFileSync(join(work, 'nuovo.txt'), 'x\n');

    const r = await store.restore('t1', 'annulla-t1');
    expect(r.ok).toBe(true);
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('A\n');
    expect(readFileSync(join(work, 'b.txt'), 'utf8')).toBe('B\n');
    expect(readFileSync(join(work, 'sub', 'c.txt'), 'utf8')).toBe('C\n');
    expect(existsSync(join(work, 'nuovo.txt'))).toBe(false);
    if (r.ok) expect(r.changes.join('\n')).toMatch(/rimesso: a\.txt[\s\S]*tolto: nuovo\.txt/);
  });

  it('l’undo si disfa: il turno `annulla-…` riporta lo stato di prima dell’undo', async () => {
    const { work, store } = setup();
    writeFileSync(join(work, 'a.txt'), 'vecchio\n');
    await store.before({ turnId: 't1', callId: 'c1', cause: 'pre-turn', mayStartTurn: true });
    writeFileSync(join(work, 'a.txt'), 'nuovo\n');
    await store.restore('t1', 'annulla-t1');
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('vecchio\n');
    await store.restore('annulla-t1', 'annulla-annulla-t1');
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('nuovo\n');
  });

  it('pre-turn: il primo effetto fotografa, i successivi riusano; pre-exec fotografa ancora', async () => {
    const { work, store } = setup();
    writeFileSync(join(work, 'a.txt'), '1\n');
    const first = await store.before({
      turnId: 't',
      callId: 'c1',
      cause: 'pre-turn',
      mayStartTurn: true,
    });
    writeFileSync(join(work, 'a.txt'), '2\n');
    const second = await store.before({
      turnId: 't',
      callId: 'c2',
      cause: 'pre-turn',
      mayStartTurn: false,
    });
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.created).toBe(false);
      expect(second.sha).toBe(first.sha);
    }
    const third = await store.before({
      turnId: 't',
      callId: 'c3',
      cause: 'pre-exec',
      mayStartTurn: false,
    });
    if (first.ok && third.ok) expect(third.sha).not.toBe(first.sha);
    // L'undo del turno porta a prima del primo effetto, non al pre-exec.
    await store.restore('t', 'annulla-t');
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('1\n');
  });

  it('un file ignorato da .gitignore (.env, dist/) si ripristina come gli altri; node_modules no', async () => {
    const { work, store } = setup();
    writeFileSync(join(work, '.gitignore'), '.env\ndist/\nnode_modules/\n');
    writeFileSync(join(work, '.env'), 'CHIAVE=1\n');
    mkdirSync(join(work, 'dist'));
    writeFileSync(join(work, 'dist', 'out.js'), 'out\n');
    mkdirSync(join(work, 'node_modules'));
    writeFileSync(join(work, 'node_modules', 'd.js'), 'dep\n');
    await store.before({ turnId: 't', callId: 'c', cause: 'pre-exec', mayStartTurn: true });
    rmSync(join(work, '.env'));
    rmSync(join(work, 'dist'), { recursive: true });
    rmSync(join(work, 'node_modules'), { recursive: true });
    await store.restore('t', 'annulla-t');
    expect(readFileSync(join(work, '.env'), 'utf8')).toBe('CHIAVE=1\n');
    expect(readFileSync(join(work, 'dist', 'out.js'), 'utf8')).toBe('out\n');
    expect(existsSync(join(work, 'node_modules'))).toBe(false);
  });

  it('non tocca il repo dell’owner e nessun suo hook gira', async () => {
    const { work, store } = setup();
    mkdirSync(join(work, '.git', 'hooks'), { recursive: true });
    const marker = join(work, 'HOOK-RAN');
    for (const hook of ['pre-commit', 'post-commit', 'reference-transaction', 'post-checkout']) {
      writeFileSync(join(work, '.git', 'hooks', hook), `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(join(work, '.git', 'hooks', hook), 0o755);
    }
    writeFileSync(
      join(work, '.git', 'config'),
      '[core]\n\thooksPath = .git/hooks\n[filter "x"]\n\tclean = touch HOOK-RAN\n',
    );
    writeFileSync(join(work, '.gitattributes'), '* filter=x text eol=crlf\n');
    writeFileSync(join(work, 'a.txt'), 'riga\n');
    const cp = await store.before({
      turnId: 't',
      callId: 'c',
      cause: 'pre-turn',
      mayStartTurn: true,
    });
    expect(cp.ok).toBe(true);
    writeFileSync(join(work, 'a.txt'), 'cambiata\n');
    await store.restore('t', 'annulla-t');
    expect(existsSync(marker)).toBe(false);
    // Nessuna conversione di a-capo: i byte tornano identici.
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('riga\n');
    // Il `.git` dell'owner è com'era.
    expect(readFileSync(join(work, '.git', 'config'), 'utf8')).toContain('hooksPath');
  });

  it('esclude node_modules e un file oltre il tetto (e lo dice); un workspace troppo grande non si fotografa', async () => {
    const { work, store } = setup({ limits: { maxFileBytes: 100, maxFiles: 50 } });
    mkdirSync(join(work, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(work, 'node_modules', 'x', 'i.js'), 'dep\n');
    writeFileSync(join(work, 'grosso.bin'), 'g'.repeat(500));
    writeFileSync(join(work, 'piccolo.txt'), 'p\n');
    const cp = await store.before({
      turnId: 't',
      callId: 'c',
      cause: 'pre-turn',
      mayStartTurn: true,
    });
    expect(cp.ok).toBe(true);
    if (cp.ok) expect(cp.skipped).toEqual(['grosso.bin']);
    rmSync(join(work, 'node_modules'), { recursive: true });
    rmSync(join(work, 'grosso.bin'));
    rmSync(join(work, 'piccolo.txt'));
    await store.restore('t', 'annulla-t');
    expect(existsSync(join(work, 'piccolo.txt'))).toBe(true);
    // Ciò che non è nel checkpoint non si inventa.
    expect(existsSync(join(work, 'node_modules'))).toBe(false);
    expect(existsSync(join(work, 'grosso.bin'))).toBe(false);

    const { work: w2, store: s2 } = setup({ limits: { maxFiles: 3 } });
    for (let i = 0; i < 5; i++) writeFileSync(join(w2, `f${i}`), 'x');
    const big = await s2.before({
      turnId: 't',
      callId: 'c',
      cause: 'pre-turn',
      mayStartTurn: true,
    });
    expect(big).toMatchObject({ ok: false, reason: 'too_large' });
  });

  it('git assente o guasto → ok:false con il motivo, mai un lancio', async () => {
    const { work, base } = setup();
    writeFileSync(join(work, 'a.txt'), 'a\n');
    const senzaGit: GitRunner = async () => ({ code: 127, stdout: '', stderr: '' });
    const store = new CheckpointStore(join(base, 'cp2'), work, { git: senzaGit });
    expect(
      await store.before({ turnId: 't', callId: 'c', cause: 'pre-turn', mayStartTurn: true }),
    ).toMatchObject({
      ok: false,
      reason: 'git_unavailable',
    });
    expect(store.has('t')).toBe(false);
  });

  it('un restore che non riesce a mettere da parte lo stato attuale non tocca niente', async () => {
    const { work, base, store } = setup();
    writeFileSync(join(work, 'a.txt'), '1\n');
    await store.before({ turnId: 't', callId: 'c', cause: 'pre-turn', mayStartTurn: true });
    writeFileSync(join(work, 'a.txt'), '2\n');
    const rotto: GitRunner = async () => ({ code: 1, stdout: '', stderr: 'disco pieno' });
    const guasto = new CheckpointStore(join(base, 'checkpoints'), work, { git: rotto });
    const r = await guasto.restore('t', 'annulla-t');
    expect(r.ok).toBe(false);
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('2\n');
  });

  it('refuses to overwrite a current file excluded from the safety checkpoint', async ({
    onTestFinished,
  }) => {
    const { base, work, store } = setup({ limits: { maxFileBytes: 16 } });
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const file = join(work, 'sample.txt');
    writeFileSync(file, 'original\n');
    expect(
      await store.before({ turnId: 't', callId: 'c', cause: 'pre-exec', mayStartTurn: true }),
    ).toMatchObject({
      ok: true,
    });
    rmSync(file);
    expect(await store.preview('t')).toMatchObject({ ok: true });

    const oversized = 'new contents\n'.repeat(8);
    writeFileSync(file, oversized);
    expect(await store.restore('t', 'annulla-t')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('sample.txt'),
    });
    expect(readFileSync(file, 'utf8')).toBe(oversized);
    expect(store.has('annulla-t')).toBe(false);
  });

  it('restores a changed file while leaving an unrelated oversized file in place', async ({
    onTestFinished,
  }) => {
    const { base, work, store } = setup({ limits: { maxFileBytes: 16 } });
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const excluded = join(work, 'oversized.txt');
    const changed = join(work, 'changed.txt');
    writeFileSync(changed, 'original\n');
    expect(
      (
        await store.before({
          turnId: 'original',
          callId: 'a',
          cause: 'pre-exec',
          mayStartTurn: true,
        })
      ).ok,
    ).toBe(true);
    writeFileSync(excluded, 'small\n');
    expect(
      (await store.before({ turnId: 'second', callId: 'b', cause: 'pre-exec', mayStartTurn: true }))
        .ok,
    ).toBe(true);

    const oversized = 'new contents\n'.repeat(8);
    writeFileSync(excluded, oversized);
    writeFileSync(changed, 'changed\n');
    expect(await store.restore('original', 'annulla-original')).toMatchObject({ ok: true });
    expect(readFileSync(changed, 'utf8')).toBe('original\n');
    expect(readFileSync(excluded, 'utf8')).toBe(oversized);
  });

  it('refuses to delete a file that was excluded from the initial checkpoint', async ({
    onTestFinished,
  }) => {
    const { base, work, store } = setup({ limits: { maxFileBytes: 16 } });
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const file = join(work, 'sample.txt');
    writeFileSync(file, 'original contents\n'.repeat(8));
    expect(
      await store.before({ turnId: 't', callId: 'c', cause: 'pre-exec', mayStartTurn: true }),
    ).toMatchObject({ ok: true, skipped: ['sample.txt'] });
    writeFileSync(file, 'shorter\n');

    const blocked = { ok: false, detail: expect.stringContaining('sample.txt') };
    expect(await store.preview('t')).toMatchObject(blocked);
    expect(await store.restore('t', 'annulla-t')).toMatchObject(blocked);
    expect(readFileSync(file, 'utf8')).toBe('shorter\n');
    expect(store.has('annulla-t')).toBe(false);
  });

  it('retention: i turni oltre i giorni o oltre il tetto vengono dimenticati', async () => {
    let now = new Date('2026-01-01T00:00:00Z');
    const { work, store } = setup({ now: () => now, limits: { retentionDays: 30, maxTurns: 2 } });
    writeFileSync(join(work, 'a.txt'), '1\n');
    await store.before({ turnId: 'vecchio', callId: 'c', cause: 'pre-turn', mayStartTurn: true });
    now = new Date('2026-03-01T00:00:00Z');
    for (const id of ['r1', 'r2', 'r3']) {
      writeFileSync(join(work, 'a.txt'), id);
      now = new Date(now.getTime() + 1000);
      await store.before({ turnId: id, callId: 'c', cause: 'pre-turn', mayStartTurn: true });
    }
    const { removed } = await store.prune();
    expect(removed).toBe(2); // 'vecchio' per età, 'r1' per tetto
    expect(
      store
        .turns()
        .map((t) => t.turnId)
        .sort(),
    ).toEqual(['r2', 'r3']);
  });

  it('retains the first snapshot of a multi-effect turn when pruning an older turn', async ({
    onTestFinished,
  }) => {
    let now = new Date('2026-01-01T00:00:00Z');
    const { base, work, store } = setup({ now: () => now, limits: { retentionDays: 2 } });
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const file = join(work, 'sample.txt');
    writeFileSync(file, 'old\n');
    expect(
      (await store.before({ turnId: 'old', callId: 'a', cause: 'pre-exec', mayStartTurn: true }))
        .ok,
    ).toBe(true);
    now = new Date('2026-01-05T00:00:00Z');
    writeFileSync(file, 'before turn\n');
    expect(
      (
        await store.before({
          turnId: 'current',
          callId: 'b',
          cause: 'pre-exec',
          mayStartTurn: true,
        })
      ).ok,
    ).toBe(true);
    writeFileSync(file, 'between effects\n');
    expect(
      (
        await store.before({
          turnId: 'current',
          callId: 'c',
          cause: 'pre-exec',
          mayStartTurn: true,
        })
      ).ok,
    ).toBe(true);
    writeFileSync(file, 'after turn\n');
    expect(await store.prune()).toEqual({ removed: 1 });
    expect(store.has('old')).toBe(false);
    expect(await store.preview('current')).toMatchObject({ ok: true });
    expect(await store.restore('current', 'annulla-current')).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('before turn\n');
  });

  it('un symlink nel workspace resta un symlink e non viene seguito', async () => {
    const { work, base, store } = setup();
    mkdirSync(join(base, 'fuori'));
    writeFileSync(join(base, 'fuori', 'segreto.txt'), 'S\n');
    symlinkSync(join(base, 'fuori'), join(work, 'ponte'));
    writeFileSync(join(work, 'a.txt'), '1\n');
    await store.before({ turnId: 't', callId: 'c', cause: 'pre-turn', mayStartTurn: true });
    rmSync(join(work, 'ponte'));
    await store.restore('t', 'annulla-t');
    expect(readFileSync(join(base, 'fuori', 'segreto.txt'), 'utf8')).toBe('S\n');
    expect(existsSync(join(work, 'ponte', 'segreto.txt'))).toBe(true);
  });

  it('listCheckpointStores ritrova i workspace con un git ombra', async () => {
    const { base, work, store } = setup();
    writeFileSync(join(work, 'a.txt'), '1\n');
    await store.before({ turnId: 't', callId: 'c', cause: 'pre-turn', mayStartTurn: true });
    const found = listCheckpointStores(join(base, 'checkpoints'));
    expect(found).toHaveLength(1);
    expect(found[0]?.has('t')).toBe(true);
  });

  it('directory vuote e mode: registrati nel checkpoint e ripristinati da /annulla', async () => {
    const { base, work, store } = setup();
    mkdirSync(join(work, 'vuota'));
    mkdirSync(join(work, 'privata'));
    chmodSync(join(work, 'privata'), 0o700);
    writeFileSync(join(work, 'privata', 'a.txt'), 'A\n');
    writeFileSync(join(work, 'segreto.txt'), 'S\n');
    chmodSync(join(work, 'segreto.txt'), 0o600);
    const cp = await store.before({
      turnId: 't',
      callId: 'c',
      cause: 'pre-exec',
      mayStartTurn: true,
    });
    expect(cp.ok && cp.omitted).toEqual([]);
    // "Il comando": cancella la vuota, allarga i mode, crea una cartella nuova.
    rmSync(join(work, 'vuota'), { recursive: true });
    chmodSync(join(work, 'privata'), 0o755);
    chmodSync(join(work, 'segreto.txt'), 0o644);
    mkdirSync(join(work, 'nata'));
    const preview = await store.preview('t');
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      const text = preview.changes.join('\n');
      expect(text).toContain('rimessa cartella: vuota');
      expect(text).toContain('tolta cartella: nata');
      expect(text).toContain('mode cartella ripristinato: privata');
      expect(text).toContain('mode file ripristinato: segreto.txt');
      expect(preview.partial).toEqual([]);
    }
    const r = await store.restore('t', 'annulla-t');
    expect(r).toMatchObject({ ok: true, partial: [] });
    expect(existsSync(join(work, 'vuota'))).toBe(true);
    expect(existsSync(join(work, 'nata'))).toBe(false);
    expect(statSync(join(work, 'privata')).mode & 0o777).toBe(0o700);
    expect(statSync(join(work, 'segreto.txt')).mode & 0o777).toBe(0o600);
    // E l'undo si disfa anche sulle directory.
    await store.restore('annulla-t', 'annulla-annulla-t');
    expect(existsSync(join(work, 'vuota'))).toBe(false);
    expect(existsSync(join(work, 'nata'))).toBe(true);
    rmSync(base, { recursive: true, force: true });
  });

  it('checkpoint senza metadati directory: copertura incompleta, restore dichiarato', async () => {
    const { base, work, store } = setup();
    writeFileSync(join(work, 'a.txt'), '1\n');
    await store.before({ turnId: 't', callId: 'c', cause: 'pre-turn', mayStartTurn: true });
    // Simula un manifest di prima dei metadati directory.
    const manifestPath = join(store.dir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      turns: Record<string, Record<string, unknown>>;
    };
    delete manifest.turns.t?.directories;
    delete manifest.turns.t?.fileModes;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const again = await store.before({
      turnId: 't',
      callId: 'c2',
      cause: 'pre-turn',
      mayStartTurn: false,
    });
    expect(again.ok && again.omitted.join(' ')).toContain('directory e mode non registrati');
    writeFileSync(join(work, 'a.txt'), '2\n');
    const r = await store.restore('t', 'annulla-t');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.changes.join(' ')).toContain('non registrati');
      expect(r.partial).toEqual([]);
    }
    expect(readFileSync(join(work, 'a.txt'), 'utf8')).toBe('1\n');
    rmSync(base, { recursive: true, force: true });
  });

  it('restore: genitore symlink a -> fuori, rmdir a/b non rimuove fuori e dichiara parziale', async () => {
    const { base, work, store } = setup();
    const outside = join(base, 'fuori');
    mkdirSync(join(outside, 'b'), { recursive: true });
    symlinkSync(outside, join(work, 'a'), 'dir');
    writeFileSync(join(work, 'keep.txt'), 'k\n');
    await store.before({ turnId: 't', callId: 'c', cause: 'pre-exec', mayStartTurn: true });
    // The turn replaces the symlink with a real tree holding an added
    // empty a/b. Undo restores the symlink via read-tree; removing the
    // added a/b must not follow it and delete outside/b.
    rmSync(join(work, 'a'));
    mkdirSync(join(work, 'a', 'b'), { recursive: true });
    writeFileSync(join(work, 'a', 'file.txt'), 'f\n');
    const r = await store.restore('t', 'annulla-t');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.partial.join(' ')).toContain('a/b');
    expect(existsSync(join(outside, 'b'))).toBe(true);
    rmSync(base, { recursive: true, force: true });
  });

  it('restore: a symlink con a/b nel manifest, mkdir/chmod/fileModes non escono e dichiarano parziale', async () => {
    const { base, work, store } = setup();
    const outside = join(base, 'fuori');
    mkdirSync(outside);
    writeFileSync(join(outside, 'segreto.txt'), 'S\n');
    chmodSync(join(outside, 'segreto.txt'), 0o644);
    symlinkSync(outside, join(work, 'a'), 'dir');
    writeFileSync(join(work, 'keep.txt'), 'k\n');
    await store.before({ turnId: 't', callId: 'c', cause: 'pre-exec', mayStartTurn: true });
    // Directory/file metadata naming paths under the symlink (a swapped
    // parent between read-tree and apply, or a hand-edited manifest):
    // restoring a/b and a/segreto.txt modes must not create or chmod
    // anything outside, and the shortfall is declared partial.
    const manifestPath = join(store.dir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      turns: Record<string, { directories?: unknown; fileModes?: unknown }>;
    };
    const turn = manifest.turns.t as { directories?: unknown; fileModes?: unknown };
    turn.directories = [
      { path: '', mode: 0o755 },
      { path: 'a/b', mode: 0o700 },
    ];
    turn.fileModes = [{ path: 'a/segreto.txt', mode: 0o600 }];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const r = await store.restore('t', 'annulla-t');
    expect(r.ok).toBe(true);
    if (r.ok) {
      const partial = r.partial.join(' ');
      expect(partial).toContain('a/b');
      expect(partial).toContain('a/segreto.txt');
    }
    expect(existsSync(join(outside, 'b'))).toBe(false);
    expect(statSync(join(outside, 'segreto.txt')).mode & 0o777).toBe(0o644);
    rmSync(base, { recursive: true, force: true });
  });
});
