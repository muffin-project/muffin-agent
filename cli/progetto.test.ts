import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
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
    expect(run(h, ['aggiungi', dir, '--comandi']).code).toBe(2);
    const r = run(h, ['aggiungi', dir, '--scrittura', '--comandi', '--rete', 'registry.npmjs.org']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('lettura+scrittura');
    expect(r.out).toContain('partono senza chiedere dentro la sandbox');
    expect(r.out).toContain('rete: registrata, non ancora applicata');
    expect(run(h, ['lista']).out).toContain(dir);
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
