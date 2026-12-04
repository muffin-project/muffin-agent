import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { install } from '../harness.js';
import { HEADLESS_TURN_TIMEOUT_SECONDS, headlessTestTimeoutMs } from '../turn-budget.js';

/**
 * `fs_edit` sul binario vero — non un `Provider` iniettato.
 *
 * `agent/runtime-wiring.test.ts` prova la stessa cucitura in-process (kernel
 * `draft`, snapshot, modifica chirurgica). Ciò che solo questa prova è che
 * l'intera pila — parsing degli argv di `cli/main.ts`, `buildRuntime`,
 * l'esposizione del tool al modello, il kernel, l'handler — tiene insieme
 * attraverso un confine di processo reale, contro un provider (finto ma via
 * socket) che sceneggia la chiamata. Come `lane-concurrency.accept.ts`, è un
 * `it()` plain: nessun difetto di prodotto qui ha una riga di manifest.
 */
describe('acceptance · fs_edit chirurgico', () => {
  it(
    'a short owner follow-up offers a reversible edit on the first round',
    async () => {
      const filename = 'bersaglio.txt';
      const before = 'alfa\nBETA\nomega\n';
      const inst = await install({
        compiled: true,
        main: (request) => {
          if (request.messages.some((message) => message.role === 'tool')) {
            return { text: 'sistemato' };
          }
          if (!request.tools.includes('fs_edit')) return { text: 'editor assente' };
          return {
            tool: { name: 'fs_edit', args: { path: filename, oldText: 'BETA', newText: 'beta' } },
          };
        },
      });
      try {
        const file = join(inst.workspace, filename);
        writeFileSync(file, before);
        const run = await inst.muffin([
          'run',
          '--timeout',
          String(HEADLESS_TURN_TIMEOUT_SECONDS),
          'Correggi quel refuso.',
        ]);
        if (run.code !== 0) throw new Error(`exit ${run.code} invece di 0:\n${run.err}`);
        expect(inst.provider.main()[0]?.tools).toEqual(
          expect.arrayContaining(['fs_read', 'fs_edit']),
        );
        expect(run.out).toContain('sistemato');
        expect(readFileSync(file, 'utf8')).toBe('alfa\nbeta\nomega\n');
        const effect = inst.db(
          (db) =>
            db
              .prepare(
                "SELECT turn_id AS turnId, decision, is_error AS error FROM turn_tool_calls WHERE tool = 'fs_edit'",
              )
              .get() as { turnId: string; decision: string; error: number } | undefined,
        );
        expect(effect).toMatchObject({ decision: 'draft', error: 0 });
        if (!effect) throw new Error('missing editor receipt');
        const undo = await inst.muffin(['undo', effect.turnId, '--yes']);
        expect(undo.code, undo.err).toBe(0);
        expect(readFileSync(file, 'utf8')).toBe(before);
      } finally {
        await inst.cleanup();
      }
    },
    headlessTestTimeoutMs(1),
  );
});
