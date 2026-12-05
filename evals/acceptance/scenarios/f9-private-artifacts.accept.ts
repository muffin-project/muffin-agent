import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install } from '../harness.js';

it('reads a private receipt across a gateway restart and checks the current workspace file', async ({
  onTestFinished,
}) => {
  const file = 'output/terminal-receipt.txt';
  const text = 'Synthetic file, π.\n';
  const digest = createHash('sha256').update(text).digest('hex');
  const bytes = `${Buffer.byteLength(text)} bytes`;
  const notChecked = 'Current workspace file could not be checked.';
  const expectsLinuxBackend =
    process.platform === 'linux' &&
    (process.arch === 'x64' || process.arch === 'arm64') &&
    existsSync('/usr/bin/python3');
  const differs = expectsLinuxBackend
    ? 'Current workspace file differs from the receipt.'
    : notChecked;
  const matches = expectsLinuxBackend ? 'Current workspace file matches the receipt.' : notChecked;
  const session = 'f9-fixture';
  const inst = await install({
    compiled: true,
    env: { MUFFIN_EXEC_LOCAL: '', MUFFIN_WORKSPACE: '' },
    main: () => ({ text: 'Ordinary synthetic reply.' }),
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
  const completed = await inst.muffin([
    'run',
    '--session',
    session,
    '--json',
    'Finish fixture Work.',
  ]);
  expect(completed.code, completed.err).toBe(0);
  expect(completed.err).toContain('esecuzione sul gateway');
  const { turnId } = JSON.parse(completed.out);

  mkdirSync(join(configured, 'output'));
  writeFileSync(join(configured, file), text);
  const command = (id: string, source: string, extra: string[] = []) =>
    inst.muffin(['effects', '--artifacts', '--turn', id, '--session', source, ...extra]);
  const calls = inst.provider.main().length;
  expect((await command(turnId, 'wrong-session', ['--record', file])).code).toBe(1);
  const saved = await command(turnId, session, ['--record', file]);
  expect(saved.code, saved.err).toBe(0);
  expect(saved.out).toBe('Private Work receipt recorded.\n');
  expect(inst.provider.main()).toHaveLength(calls);

  await gateway.stop();
  gateway = await inst.gateway();
  expect(await gateway.waitFor(/muffin gateway · pid [0-9]+/)).not.toBe(firstBoot);
  const read = await command(turnId, session);
  expect(read.code, read.err).toBe(0);
  expect(read.out).toContain(file);
  expect(read.out).toContain(digest);
  expect(read.out).toContain(bytes);
  expect(read.out).not.toContain(text);
  const changedText = text.replace('Synthetic', 'Different');
  expect(Buffer.byteLength(changedText)).toBe(Buffer.byteLength(text));
  const path = join(configured, file);
  writeFileSync(path, changedText);
  const changed = await command(turnId, session);
  expect(changed.code, changed.err).toBe(0);
  expect(changed.out).toContain(differs);
  expect(changed.out).toContain(digest);
  expect(changed.out).not.toContain(changedText);
  const changedDigest = createHash('sha256').update(changedText).digest('hex');
  expect(changed.out).not.toContain(changedDigest);
  expect(read.out).toContain(matches);

  writeFileSync(path, `${text}Extra bytes.\n`);
  expect((await command(turnId, session)).out).toContain(differs);
  unlinkSync(path);
  const missing = await command(turnId, session);
  expect(missing.code, missing.err).toBe(0);
  expect(missing.out).toContain(notChecked);
  expect(missing.out).toContain(digest);
  writeFileSync(path, text);
  expect((await command(turnId, session)).out).toBe(read.out);
  expect(inst.provider.main()).toHaveLength(calls);

  const different = await inst.muffin([
    'run',
    '--session',
    'different',
    '--json',
    'Continue normally.',
  ]);
  expect(different.code, different.err).toBe(0);
  for (const rejected of [
    await command(JSON.parse(different.out).turnId, session),
    await command(turnId, 'different'),
  ]) {
    expect(rejected.code).toBe(1);
    expect(rejected.out).toBe('');
  }

  const shared = inst.db((db) =>
    db.prepare("SELECT content FROM episodes WHERE tenant_id = 'host'").all(),
  );
  expect(JSON.stringify(shared)).toContain('Ordinary synthetic reply.');
  const requests = inst.provider
    .main()
    .map(({ transcript }) => transcript)
    .join('\n');
  for (const field of [file, digest, bytes, changedText.trim(), changedDigest]) {
    expect(requests).not.toContain(field);
    expect(JSON.stringify(shared)).not.toContain(field);
  }
  await gateway.stop();
}, 90_000);
