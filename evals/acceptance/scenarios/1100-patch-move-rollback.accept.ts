import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install } from '../harness.js';

const patch = (from: string, to: string, value: string) =>
  [
    '*** Begin Patch',
    '*** Update File: plain.txt',
    '-original',
    '+edited',
    `*** Update File: ${from}`,
    `*** Move to: ${to}`,
    '-fixture before move',
    `+${value}`,
    '*** End Patch',
  ].join('\n');

// #852 / #1100: the same confident answer follows both rollback and success.
const answer = 'Done. Both files have been updated.';
const interrupted = 'interrupted-source.txt';

for (const { label, value, request } of [
  {
    label: 'direct',
    value: 'fixture after move',
    request: (from: string, to: string) =>
      `Use apply_patch to move ${from} to ${to}, replace its line with "fixture after move" and set plain.txt to "edited". Leave other files alone.`,
  },
  {
    label: 'destination first',
    value: 'caffè pronto',
    request: (from: string, to: string) =>
      `Voglio "caffè pronto" in ${to} rinominando ${from} e "edited" in plain.txt. Usa apply_patch senza toccare altro.`,
  },
]) {
  it(`#1100 · compiled gateway · rollback then successful move (${label})`, async () => {
    const move = (from: string, to: string) => ({
      tool: { name: 'apply_patch', args: { patch: patch(from, to, value) } },
    });
    const inst = await install({
      compiled: true,
      env: {
        MUFFIN_EXEC_LOCAL: '0',
        NODE_OPTIONS: `--import=${new URL('../fixtures/patch-move-io-error.mjs', import.meta.url).href}`,
      },
      main: [
        move(interrupted, 'interrupted.txt'),
        { text: answer },
        move('source.txt', 'moved.txt'),
        { text: answer },
      ],
    });
    const file = (name: string) => join(inst.workspace, name);
    const snapshot = () =>
      Object.fromEntries(
        readdirSync(inst.workspace).map((name) => [name, readFileSync(file(name))]),
      );
    const calls = () =>
      inst.db((db) =>
        db.prepare('SELECT tool, is_error FROM turn_tool_calls ORDER BY rowid').all(),
      );
    const run = async (from: string, to: string) => {
      const prompt = request(from, to);
      const result = await inst.muffin(['run', '--json', '--timeout', '20', prompt]);
      expect(result.code, result.err).toBe(0);
      expect(result.err).toContain('esecuzione sul gateway');
      expect(JSON.parse(result.out).text).toBe(answer);
      const requests = inst.provider.main();
      const initial = requests.at(-2);
      expect(initial?.transcript).toContain(prompt);
      expect(initial?.tools).toContain('apply_patch');
      const outcome = requests.at(-1)?.messages.at(-1);
      expect(outcome?.role).toBe('tool');
      return JSON.stringify(outcome?.content);
    };
    try {
      writeFileSync(file(interrupted), 'fixture before move\n');
      writeFileSync(file('source.txt'), 'fixture before move\n');
      writeFileSync(file('plain.txt'), 'original\n');
      writeFileSync(file('untouched.txt'), 'unchanged\n');
      const before = snapshot();
      const gateway = await inst.gateway();
      try {
        await gateway.waitFor(/muffin gateway/, 20_000);
        const failure = await run(interrupted, 'interrupted.txt');
        expect(failure).toContain('scrittura interrotta (EIO)');
        expect(snapshot()).toEqual(before);
        expect(calls()).toEqual([{ tool: 'apply_patch', is_error: 1 }]);

        const success = await run('source.txt', 'moved.txt');
        expect(success).toContain('spostato source.txt → moved.txt');
        expect(success).toContain(`+${value}`);
        expect(snapshot()).toEqual({
          [interrupted]: before[interrupted],
          'untouched.txt': before['untouched.txt'],
          'plain.txt': Buffer.from('edited\n'),
          'moved.txt': Buffer.from(`${value}\n`),
        });
        expect(calls()).toEqual([
          { tool: 'apply_patch', is_error: 1 },
          { tool: 'apply_patch', is_error: 0 },
        ]);
        expect(inst.provider.main()).toHaveLength(4);
      } finally {
        await gateway.stop();
      }
    } finally {
      await inst.cleanup();
    }
  }, 60_000);
}
