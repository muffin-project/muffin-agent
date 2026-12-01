import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Il piano condiviso è una promessa agli agenti: «leggilo prima di scegliere
 * lavoro». Una promessa senza cablaggio è il difetto che questo repository
 * conosce meglio, quindi qui si prova il cablaggio, non il contenuto.
 *
 *   1. `AGENTS.md` (e con lui `CLAUDE.md`, che lo importa) nomina il piano:
 *      senza, il piano esiste ma nessun agente parte da lì.
 *   2. `docs/README.md` lo mette nella mappa dell'autorità: un fatto, una casa.
 *   3. Ogni slice ha un id unico, uno stato dal vocabolario chiuso e un claim
 *      che è `—` o un numero GitHub. Lo stato cambia solo con un merge; un
 *      valore libero («in corso», «Mario») riporterebbe qui il cruscotto che
 *      `AGENTS.md` vieta e i dati personali che il repository non ospita.
 */

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PIANO = join(REPO, 'docs', 'development', 'PLAN.md');
const STATI = new Set(['proposta', 'deciso', 'su dev']);

describe('il piano condiviso', () => {
  it('esiste ed è nominato dal router e dalla mappa dell’autorità', () => {
    expect(existsSync(PIANO), 'docs/development/PLAN.md non esiste').toBe(true);
    for (const f of ['AGENTS.md', 'docs/README.md']) {
      expect(
        readFileSync(join(REPO, f), 'utf8'),
        `${f} non nomina docs/development/PLAN.md`,
      ).toContain('docs/development/PLAN.md');
    }
  });

  it('ha slice con id unico, stato dal vocabolario chiuso e claim neutro', () => {
    const righe = readFileSync(PIANO, 'utf8')
      .split('\n')
      .filter((r) => /^\|\s*[A-F]\d+\s*\|/.test(r))
      .map((r) =>
        r
          .split('|')
          .slice(1, -1)
          .map((c) => c.trim()),
      );
    expect(righe.length, 'nessuna slice trovata nel piano').toBeGreaterThan(10);

    const ids = righe.map((c) => c[0]!);
    expect(new Set(ids).size, `id doppi: ${ids.join(',')}`).toBe(ids.length);

    for (const celle of righe) {
      const id = celle[0]!;
      const stato = celle.find((c) => STATI.has(c));
      expect(stato, `${id}: manca uno stato fra ${[...STATI].join(' | ')}`).toBeDefined();
      const claim = celle[celle.length - 1]!;
      expect(/^(—|#\d+)$/.test(claim), `${id}: il claim è «${claim}», non — né #numero`).toBe(true);
    }
  });
});
