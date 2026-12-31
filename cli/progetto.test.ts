import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cmdProgetto } from './progetto.js';

function run(home: string, argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = cmdProgetto(home, argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('muffin progetto', () => {
  const home = () => realpathSync(mkdtempSync(join(tmpdir(), 'muffin-progetto-')));

  it('elenca, concede in sola lettura per default, e dice cosa non è ancora applicato', () => {
    const h = home();
    const dir = join(home(), 'foo');
    mkdirSync(dir, { recursive: true });
    expect(run(h, []).out).toContain('nessun progetto concesso');
    // Comandi senza scrittura: rifiutati, concessioni separate (#1339).
    expect(run(h, ['aggiungi', dir, '--comandi']).code).toBe(2);
    const r = run(h, ['aggiungi', dir, '--scrittura', '--comandi', '--rete', 'registry.npmjs.org']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('lettura+scrittura');
    expect(r.out).toContain('comandi: coding_run sandboxed');
    expect(r.out).toContain('rete: registrata, non ancora applicata');
    expect(run(h, ['lista']).out).toContain(dir);
  });

  it('lists unavailable grants by ID until the owner revokes them', ({ onTestFinished }) => {
    const root = home();
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const h = join(root, 'installation');
    const live = join(root, 'live');
    const missing = join(root, 'missing');
    const alias = join(root, 'alias');
    for (const dir of [h, live, missing, alias]) mkdirSync(dir);

    expect(run(h, ['aggiungi', live, '--scrittura']).code).toBe(0);
    expect(run(h, ['aggiungi', missing]).code).toBe(0);
    expect(run(h, ['aggiungi', alias, '--scrittura', '--comandi']).code).toBe(0);
    renameSync(missing, join(root, 'moved'));
    rmSync(alias, { recursive: true });
    symlinkSync(live, alias, 'dir');

    const listing = run(h, ['lista']);
    expect(listing.code).toBe(0);
    expect(listing.out.split('\n')).toEqual([
      expect.stringMatching(/^live\s+lettura\+scrittura\s/),
      expect.stringMatching(/^missing\s+non disponibile\s/),
      expect.stringMatching(/^alias\s+non disponibile\s/),
    ]);
    expect(listing.out).toContain(live);
    expect(listing.out).toContain(missing);
    expect(listing.out).toContain(alias);

    expect(run(h, ['revoca', 'live']).code).toBe(0);
    expect(run(h, ['revoca', 'alias']).code).toBe(0);
    expect(run(h, ['lista']).out).toMatch(/^missing\s+non disponibile\s[^\n]+$/);
    expect(run(h, ['revoca', 'missing']).code).toBe(0);
    expect(run(h, ['lista']).out).toContain('nessun progetto concesso');
  });

  it('base: scelta esplicita owner salvata per repo, senza concedere nulla', () => {
    const h = home();
    const dir = join(home(), 'repo');
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
    const r = run(h, ['base', dir, 'dev']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('base configurata');
    const saved = JSON.parse(readFileSync(join(h, 'repos.json'), 'utf8')) as {
      repos: { defaultBase?: string; defaultBaseSource?: string }[];
    };
    expect(saved.repos[0]).toMatchObject({ defaultBase: 'dev', defaultBaseSource: 'configured' });
    // Configuring a base grants nothing by itself.
    expect(run(h, []).out).toContain('nessun progetto concesso');
    expect(run(h, ['base', dir]).code).toBe(2);
    expect(run(h, ['base', dir, '..evil']).code).toBe(2);
    expect(run(h, ['base', join(dir, 'nope'), 'dev']).code).toBe(2);
  });

  it('rifiuta opzioni sconosciute, doppi livelli e la casa di Muffin', () => {
    const h = home();
    const p = join(home(), 'p');
    mkdirSync(p);
    expect(run(h, ['aggiungi', p, '--boh']).code).toBe(2);
    expect(run(h, ['aggiungi', p, '--scrittura', '--lettura']).code).toBe(2);
    const dentro = run(h, ['aggiungi', h]);
    expect(dentro.code).toBe(2);
    expect(dentro.err).toContain('installazione');
    expect(run(h, ['revoca']).code).toBe(2);
    expect(run(h, ['boh']).code).toBe(2);
  });
});
