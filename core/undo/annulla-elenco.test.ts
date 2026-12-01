import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { paths } from '../config/config.js';
import { elencoDisfacibili } from './annulla.js';
import { UndoJournal } from './journal.js';

function casa(): { home: string; work: string; journal: UndoJournal } {
  const base = mkdtempSync(join(tmpdir(), 'muffin-elenco-'));
  const home = join(base, 'home');
  const work = join(base, 'work');
  mkdirSync(work, { recursive: true });
  return { home, work, journal: new UndoJournal(paths(home).undo) };
}

describe('muffin undo senza argomenti: la lista dice quali file', () => {
  it('un file: «1 modifica: nuovo.txt»', () => {
    const { home, work, journal } = casa();
    const f = join(work, 'nuovo.txt');
    journal.take('t1', { callId: 'c', capability: 'fs.write', path: f });
    writeFileSync(f, 'ciao', 'utf8');
    const riga = elencoDisfacibili(home).join('\n');
    expect(riga).toContain(`1 modifica: ${f}`);
    expect(riga).toContain('nuovo.txt');
  });

  it('molti file: i nomi sono col tetto e il resto è contato', () => {
    const { home, work, journal } = casa();
    for (let i = 0; i < 8; i++) {
      const f = join(work, `f${i}.txt`);
      journal.take('t1', { callId: `c${i}`, capability: 'fs.write', path: f });
      writeFileSync(f, 'x', 'utf8');
    }
    const riga = elencoDisfacibili(home).join('\n');
    expect(riga).toContain('8 modifiche:');
    expect(riga).toContain('f4.txt');
    expect(riga).not.toContain('f5.txt');
    expect(riga).toContain('e altri 3');
  });
});
