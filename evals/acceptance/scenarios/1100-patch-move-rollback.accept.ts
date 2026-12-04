import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install } from '../harness.js';

const patch = (from: string, to: string) =>
  [
    '*** Begin Patch',
    '*** Update File: plain.txt',
    '-original',
    '+edited',
    `*** Update File: ${from}`,
    `*** Move to: ${to}`,
    '-fixture before move',
    '+fixture after move',
    '*** End Patch',
  ].join('\n');

it('cleans up an interrupted move and preserves the successful move path on the compiled gateway', async () => {
  const failedSource = 'interrupted-source.txt';
  const failedDestination = 'interrupted.txt';
  const goodSource = 'source.txt';
  const goodDestination = 'moved.txt';
  const inst = await install({
    env: {
      MUFFIN_EXEC_LOCAL: '0',
      NODE_OPTIONS: `--import=${new URL('../fixtures/patch-move-io-error.mjs', import.meta.url).href}`,
    },
    main: [
      { tool: { name: 'apply_patch', args: { patch: patch(failedSource, failedDestination) } } },
      { text: 'Fixture first turn complete.' },
      { tool: { name: 'apply_patch', args: { patch: patch(goodSource, goodDestination) } } },
      { text: 'Fixture second turn complete.' },
    ],
  });
  const file = (relative: string) => join(inst.workspace, relative);
  try {
    writeFileSync(file(failedSource), 'fixture before move\n');
    writeFileSync(file(goodSource), 'fixture before move\n');
    writeFileSync(file('plain.txt'), 'original\n');
    const gateway = await inst.gateway();
    try {
      await gateway.waitFor(/muffin gateway/, 20_000);
      const red = await inst.muffin([
        'run',
        '--json',
        '--timeout',
        '20',
        'Use apply_patch to edit and move fixture files.',
      ]);
      expect(red.code, red.err).toBe(0);
      expect(red.err).toContain('esecuzione sul gateway');
      const first = inst.provider.main();
      expect(first).toHaveLength(2);
      expect(first[0]?.tools).toContain('apply_patch');
      const failedTool = first[1]?.messages.at(-1);
      expect(failedTool?.role).toBe('tool');
      expect(JSON.stringify(failedTool?.content)).toContain('scrittura interrotta (EIO)');
      expect(readFileSync(file(failedSource), 'utf8')).toBe('fixture before move\n');
      expect(readFileSync(file('plain.txt'), 'utf8')).toBe('original\n');
      expect(
        existsSync(file(failedDestination)),
        'failed move must remove its new destination',
      ).toBe(false);

      const green = await inst.muffin([
        'run',
        '--json',
        '--timeout',
        '20',
        'Use apply_patch to edit and move fixture files.',
      ]);
      expect(green.code, green.err).toBe(0);
      expect(green.err).toContain('esecuzione sul gateway');
      const all = inst.provider.main();
      expect(all).toHaveLength(4);
      const updatedTool = all[3]?.messages.at(-1);
      expect(updatedTool?.role).toBe('tool');
      expect(JSON.stringify(updatedTool?.content)).toContain(
        `spostato ${goodSource} → ${goodDestination}`,
      );
      expect(JSON.stringify(updatedTool?.content)).toContain('+fixture after move');
      expect(readFileSync(file(goodDestination), 'utf8')).toBe('fixture after move\n');
      expect(readFileSync(file('plain.txt'), 'utf8')).toBe('edited\n');
      expect(existsSync(file(goodSource))).toBe(false);
      console.log(
        '1100: failed unlink restores original files and removes new destination; successful move returns diff',
      );
    } finally {
      await gateway.stop();
    }
  } finally {
    await inst.cleanup();
  }
}, 60_000);
