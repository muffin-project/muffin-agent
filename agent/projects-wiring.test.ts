import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import { cmdProgetto } from '../cli/progetto.js';
import { toolContext } from './fixtures/tool-context.js';
import { buildRuntime } from './runtime.js';

/**
 * Il cablaggio di F1 (ADR-0117): la CLI scrive il registro nella casa, e il
 * **tool file registrato da `buildRuntime`** — non uno scope ricostruito a mano
 * — lo legge a ogni chiamata. Se `scope.roots` sparisce da `runtime.ts`, questo
 * test fallisce; il test di `fs-projects.test.ts` no, e per questo esiste.
 */
describe('buildRuntime: i progetti concessi arrivano al tool file', () => {
  it('concesso dalla CLI → leggibile; revocato → non più, senza riavviare il runtime', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-proj-wiring-home-'));
    runInit({ home, apiKey: 'sk-never-called' });
    const progetto = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-proj-wiring-')));
    mkdirSync(join(progetto, 'src'));
    writeFileSync(join(progetto, 'src', 'a.ts'), 'export const a = 1;');
    const file = join(progetto, 'src', 'a.ts');

    const runtime = buildRuntime(home);
    try {
      const read = runtime.deps.tools.find((t) => t.spec.name === 'fs_read')!;
      const prova = async () => read.handler({ path: file }, toolContext());

      await expect(prova()).rejects.toThrow(/outside the working directory/);

      const righe: string[] = [];
      const io = { out: (l: string) => righe.push(l), err: (l: string) => righe.push(l) };
      expect(cmdProgetto(home, ['aggiungi', progetto, '--scrittura'], io)).toBe(0);
      expect((await prova()).content).toContain('export const a = 1;');

      expect(cmdProgetto(home, ['revoca', 'a'], io)).toBe(2); // id sbagliato: nessun effetto
      const id = righe.join('\n').match(/concesso: (\S+)/)![1]!;
      expect(cmdProgetto(home, ['revoca', id], io)).toBe(0);
      await expect(prova()).rejects.toThrow(/outside the working directory/);
    } finally {
      runtime.close();
    }
  }, 30_000);
});
