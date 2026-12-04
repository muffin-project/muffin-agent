import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * ADR-0118 U1: `/stato` esiste solo se **ogni** porta che esegue i comandi gli
 * dà il database. `eseguiComando` risponde «non so leggere» senza `attivita`:
 * il test di `agent/comandi.ts` prova quella risposta, questo prova che nessuna
 * superficie la lascia in produzione. Togli `attivita:` da `cli/repl.ts` o da
 * `cli/surface.ts` e questo diventa rosso.
 */

const CLI = dirname(fileURLToPath(import.meta.url));

describe('/stato è cablato su ogni superficie che esegue comandi', () => {
  for (const file of ['repl.ts', 'surface.ts']) {
    it(`${file}: ogni eseguiComando riceve \`attivita\` dalla proiezione di core/activity`, () => {
      const src = readFileSync(join(CLI, file), 'utf8');
      const calls = src.split('eseguiComando(').length - 1;
      expect(calls).toBeGreaterThan(0);
      expect(src.split('attivita: () =>').length - 1).toBe(calls);
      expect(src).toMatch(/formatActivity\(\s*collectActivity\(runtime\.db/);
    });
  }
});

describe('il contatore sul bordo del prompt (ADR-0118 U4)', () => {
  it("repl.ts mette footerCounter(collectActivity(...)) nell'etichetta della textzone", () => {
    const src = readFileSync(join(CLI, 'repl.ts'), 'utf8');
    expect(src).toMatch(
      /etichetta: style\.dim\([\s\S]*footerCounter\(collectActivity\(runtime\.db/,
    );
  });
});
