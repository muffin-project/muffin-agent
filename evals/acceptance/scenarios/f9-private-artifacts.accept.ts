import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install } from '../harness.js';
import type { ScriptedReply } from '../provider.js';

it('renders a declared receipt only to its local owner after gateway restart', async ({
  onTestFinished,
}) => {
  const path = 'output/synthetic.txt';
  const text = 'Synthetic file, π.\n';
  const digest = createHash('sha256').update(text).digest('hex');
  const bytes = `${Buffer.byteLength(text)} bytes`;
  const session = 'f9-fixture';
  const script: ScriptedReply[] = [
    { tool: { name: 'fs_write', args: { path, content: text, artifact: true } } },
    { text: 'Synthetic write complete.' },
    {
      tool: {
        name: 'capability_search',
        args: { query: 'sys_effects recorded effects', max_results: 1 },
      },
    },
    { tool: { name: 'sys_effects', args: { scope: 'today' } } },
    { text: 'Synthetic follow-up complete.' },
  ];
  const inst = await install({
    compiled: true,
    env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_WORKSPACE: '' },
    main: script,
  });
  onTestFinished(() => inst.cleanup());
  const configPath = join(inst.home, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.embedder = { kind: 'ollama', enabled: false };
  const configured = join(inst.workspace, 'gateway-workspace');
  mkdirSync(configured);
  config.workspace = configured;
  writeFileSync(configPath, JSON.stringify(config));

  let gateway = await inst.gateway();
  const firstBoot = await gateway.waitFor(/muffin gateway · pid [0-9]+/);
  const wrote = await inst.muffin([
    'run',
    '--session',
    session,
    '--json',
    'Write the synthetic file.',
  ]);
  expect(wrote.code, wrote.err).toBe(0);
  expect(wrote.err).toContain('esecuzione sul gateway');
  expect(readFileSync(join(configured, path), 'utf8')).toBe(text);
  const { turnId } = JSON.parse(wrote.out);
  const ownerRead = (id: string, originalSession: string) =>
    inst.muffin(['effects', '--artifacts', '--turn', id, '--session', originalSession]);

  await gateway.stop();
  gateway = await inst.gateway();
  expect(await gateway.waitFor(/muffin gateway · pid [0-9]+/)).not.toBe(firstBoot);
  const first = await ownerRead(turnId, session);
  expect(first.code, first.err).toBe(0);
  expect(first.out).toContain(path);
  expect(first.out).toContain(digest);
  expect(first.out).toContain(bytes);
  expect(first.out).not.toContain(text);

  const next = await inst.muffin([
    'run',
    '--session',
    'other-work',
    '--json',
    'Summarize effects.',
  ]);
  expect(next.code, next.err).toBe(0);
  const differentWork = JSON.parse(next.out).turnId;
  for (const result of [
    await ownerRead(turnId, 'other-work'),
    await ownerRead(differentWork, session),
  ]) {
    expect(result.code).toBe(1);
    expect(result.out).toBe('');
    expect(result.err).not.toContain(digest);
  }
  expect((await ownerRead(turnId, session)).out).toBe(first.out);
  const modelRequests = inst.provider.main();
  expect(
    modelRequests.some(({ transcript }) => transcript.includes('private receipt recorded')),
  ).toBe(true);
  expect(modelRequests.some(({ tools }) => tools.includes('sys_effects'))).toBe(true);
  expect(
    modelRequests.every(
      ({ transcript }) => !transcript.includes(digest) && !transcript.includes(bytes),
    ),
  ).toBe(true);
  await gateway.stop();
}, 90_000);
