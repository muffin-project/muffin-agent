import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { install } from '../harness.js';

const peer = fileURLToPath(
  new URL('../../../core/mcp/fixtures/discovery-server.mjs', import.meta.url),
);

it('checks only the named local server and keeps a bad sibling out of the verified gateway tools', async () => {
  const inst = await install({ compiled: true, main: () => ({ text: 'done' }) });
  try {
    const run = inst.muffin;
    const good = join(inst.home, 'good');
    const bad = join(inst.home, 'bad');
    const file = join(inst.home, 'mcp.json');
    const add = await run(['mcp', 'add', 'one', '--', process.execPath, peer, 'good', good]);
    expect(add.code, add.err).toBe(0);
    expect(existsSync(good + '.closed')).toBe(true);
    const cycle = join(inst.home, 'cycle');
    const before = readFileSync(file, 'utf8');
    const rejected = await run([
      'mcp',
      'add',
      'loop',
      '--',
      process.execPath,
      peer,
      'cycle',
      cycle,
    ]);
    expect(rejected.code, rejected.err).toBe(1);
    expect(existsSync(cycle + '.closed')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
    const reserved = join(inst.home, 'reserved');
    const replace = await run([
      'mcp',
      'add',
      'one',
      '--',
      process.execPath,
      peer,
      'reserved',
      reserved,
    ]);
    expect(replace.code, replace.err).toBe(1);
    expect(existsSync(`${reserved}.closed`)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(before);
    const registry = JSON.parse(before);
    registry.servers.loop = {
      ...registry.servers.one,
      args: [peer, 'cycle', join(inst.home, 'loop')],
      tools: { first: registry.servers.one.tools.first },
    };
    registry.servers.two = { ...registry.servers.one, args: [peer, 'broken', bad] };
    writeFileSync(file, JSON.stringify(registry));
    const input = readFileSync(file, 'utf8');

    expect((await run(['mcp', 'list'])).code).toBe(0);
    expect(existsSync(bad)).toBe(false);
    const missing = await run(['mcp', 'list', '--verify', 'absent']);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('absent');
    expect((await run(['mcp', 'list', '--verify', 'one', 'two'])).code).toBe(78);
    const check = await run(['mcp', 'list', '--verify', 'one']);
    expect(check.code, check.err).toBe(0);
    expect(check.out).toContain('PIN OK');
    expect(check.out).not.toContain('two');
    expect(existsSync(bad)).toBe(false);

    const loop = await run(['mcp', 'list', '--verify', 'loop']);
    expect(loop.code, loop.err).toBe(1);
    expect(loop.out).toContain('CONNESSIONE FALLITA');
    expect(loop.out).not.toContain('PIN OK');
    expect(existsSync(join(inst.home, 'loop.closed'))).toBe(true);
    const full = await run(['mcp', 'list', '--verify']);
    expect(full.code).toBe(1);
    expect(full.out).toContain('CONNESSIONE FALLITA');
    expect(full.out + full.err).not.toContain('private-error-from-peer');
    expect(existsSync(bad + '.closed')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(input);

    const gateway = await inst.gateway();
    try {
      await gateway.waitFor(/muffin gateway/, 20_000);
      const output = gateway.stderr() + gateway.stdout();
      expect(output).toContain('mcp:one — 2 tool verificati e attivi');
      expect(output).toContain('mcp:two — connessione fallita');
      expect(output).toContain('mcp:loop — connessione fallita');
      expect(output).not.toContain('private-error-from-peer');
    } finally {
      await gateway.stop();
    }
  } finally {
    await inst.cleanup();
  }
}, 90_000);
