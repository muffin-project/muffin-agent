import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { capability, withReason } from '../../test-support/requires.js';
import { SandboxExecutor } from './executor.js';

/**
 * F12 (ADR-0117 D-6/D-7): i due campi che un harness esterno chiede alla sandbox.
 * `onStdout` dà il flusso intero a chi lo legge prima del taglio head-and-tail;
 * `readAllow` rende leggibile (solo leggibile) un percorso fuori dalla superficie
 * di lettura. Girano sul sandbox vero, dove c'è (CI Linux, Mac di prova).
 */
const sandboxCap = capability('sandbox');

describe.runIf(sandboxCap.ok)(
  withReason('F12: onStdout e readAllow nel sandbox vero', sandboxCap),
  () => {
    const executor = new SandboxExecutor({ denyWrite: [], denyRead: [] });
    afterAll(async () => {
      await executor.close();
    });
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-hx-')));

    it('onStdout vede ogni byte anche quando il risultato è tagliato', async () => {
      let seen = '';
      const r = await executor.run({
        command: 'seq 1 20000',
        cwd,
        writeScope: [cwd],
        onStdout: (c) => {
          seen += c;
        },
      });
      expect(r.truncated).toBe(true);
      expect(seen.trim().split('\n')).toHaveLength(20000);
      expect(seen.startsWith('1\n')).toBe(true);
      expect(seen.trimEnd().endsWith('\n20000')).toBe(true);
    });

    it('readAllow: un file fuori dalla superficie è illeggibile senza, leggibile con — e mai scrivibile', async () => {
      const fuori = realpathSync(mkdtempSync(join(tmpdir(), 'muffin-hx-fuori-')));
      const file = join(fuori, 'login.json');
      writeFileSync(file, 'ciao');
      mkdirSync(join(cwd, 'x'), { recursive: true });
      const senza = await executor.run({ command: `cat ${file}`, cwd, writeScope: [cwd] });
      expect(senza.code).not.toBe(0);
      const con = await executor.run({
        command: `cat ${file}`,
        cwd,
        writeScope: [cwd],
        readAllow: [file],
      });
      expect(con.stdout).toBe('ciao');
      const scrive = await executor.run({
        command: `echo x >> ${file}`,
        cwd,
        writeScope: [cwd],
        readAllow: [file],
      });
      expect(scrive.code).not.toBe(0);
    });
  },
);
