import { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type FsScope, fsSearch, PathDenied } from './fs.js';
import { findRipgrep } from './fs-ripgrep.js';

function scoped(): { scope: FsScope; root: string; base: string } {
  const base = mkdtempSync(join(tmpdir(), 'muffin-rg-'));
  const root = join(base, 'work');
  mkdirSync(join(root, 'secrets'), { recursive: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  return {
    base,
    root,
    scope: { root, denyWrite: [join(root, 'secrets')], denyRead: [join(root, 'secrets')] },
  };
}

/** Un `rg` finto che ignora gli argomenti e stampa JSON di ripgrep: prova cosa fa il nostro codice con ciò che rg nomina. */
function fakeRg(base: string, matches: { file: string; line: number; text: string }[]): string {
  const out = matches
    .map((m) =>
      JSON.stringify({
        type: 'match',
        data: {
          path: { text: `./${m.file}` },
          lines: { text: `${m.text}\n` },
          line_number: m.line,
        },
      }),
    )
    .join('\n');
  const bin = join(base, 'fake-rg');
  writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\n${out}\nEOF\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('fs_search con ripgrep: rg nomina, TypeScript decide', () => {
  it('un file negato che rg nomina non compare, né per contenuto né per nome', () => {
    const { scope, root, base } = scoped();
    writeFileSync(join(root, 'secrets', 'provider_api_key'), 'sk-VERA-CHIAVE\n');
    writeFileSync(join(root, 'src', 'a.ts'), 'const pane = 1;\n');
    const rg = fakeRg(base, [
      { file: 'secrets/provider_api_key', line: 1, text: 'sk-VERA-CHIAVE' },
      { file: 'src/a.ts', line: 1, text: 'const pane = 1;' },
    ]);
    const out = fsSearch(scope, { query: 'pane' }, { rg });
    expect(out).toContain('src/a.ts:1: const pane = 1;');
    expect(out).not.toContain('sk-VERA');
    expect(out).not.toContain('provider_api_key');
  });

  it('i file più recenti per primi, e il tetto dei riscontri si dichiara', () => {
    const { scope, root, base } = scoped();
    writeFileSync(join(root, 'src', 'vecchio.ts'), 'pane\n');
    writeFileSync(join(root, 'src', 'nuovo.ts'), 'pane\n');
    utimesSync(join(root, 'src', 'vecchio.ts'), new Date(2020, 0, 1), new Date(2020, 0, 1));
    const rg = fakeRg(base, [
      { file: 'src/vecchio.ts', line: 1, text: 'pane' },
      { file: 'src/nuovo.ts', line: 1, text: 'pane' },
    ]);
    const out = fsSearch(scope, { query: 'pane' }, { rg });
    expect(out.indexOf('nuovo.ts')).toBeLessThan(out.indexOf('vecchio.ts'));
    writeFileSync(join(root, 'src', 'molti.ts'), 'x\n');
    const many = fsSearch(
      scope,
      { query: 'x' },
      {
        rg: fakeRg(
          base,
          Array.from({ length: 300 }, (_, i) => ({ file: 'src/molti.ts', line: i + 1, text: 'x' })),
        ),
      },
    );
    expect(many).toContain('fermata al tetto');
  });

  it('`regex` e `glob` senza ripgrep non rispondono a un’altra domanda: dicono che manca', () => {
    const { scope } = scoped();
    expect(() => fsSearch(scope, { query: 'a.*b', regex: true }, { rg: null })).toThrow(PathDenied);
    expect(() => fsSearch(scope, { query: 'a', glob: '*.ts' }, { rg: null })).toThrow(/ripgrep/);
    // Letterale senza opzioni: il ripiego risponde come prima.
    expect(fsSearch(scope, { query: 'a' }, { rg: null })).toBe('nessun riscontro');
  });

  it('un rg che fallisce o non c’è → camminatore letterale per la ricerca semplice', () => {
    const { scope, root, base } = scoped();
    writeFileSync(join(root, 'src', 'a.ts'), 'const pane = 1;\n');
    const rotto = join(base, 'rg-rotto');
    writeFileSync(rotto, '#!/bin/sh\nexit 3\n');
    chmodSync(rotto, 0o755);
    expect(fsSearch(scope, { query: 'pane' }, { rg: rotto })).toContain('src/a.ts:1');
    expect(fsSearch(scope, { query: 'pane' }, { rg: '/non/esiste/rg' })).toContain('src/a.ts:1');
  });
});

const REAL_RG = findRipgrep();
describe.skipIf(REAL_RG === null)('fs_search con il ripgrep vero', () => {
  it('regex e glob funzionano, e la deny-list tiene', () => {
    const { scope, root } = scoped();
    writeFileSync(join(root, 'secrets', 'k'), 'pane-segreto\n');
    writeFileSync(join(root, 'src', 'a.ts'), 'const pane42 = 1;\n');
    writeFileSync(join(root, 'src', 'b.md'), 'pane43\n');
    const out = fsSearch(scope, { query: 'pane\\d+', regex: true, glob: '*.ts' }, { rg: REAL_RG });
    expect(out).toContain('src/a.ts:1');
    expect(out).not.toContain('b.md');
    expect(out).not.toContain('secrets');
    expect(fsSearch(scope, { query: 'pane' }, { rg: REAL_RG })).not.toContain('pane-segreto');
    expect(() => fsSearch(scope, { query: '(', regex: true }, { rg: REAL_RG })).toThrow(/ripgrep/);
  });
});
