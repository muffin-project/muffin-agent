import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { secretDir } from '../../../core/config/config.js';
import { connectServer } from '../../../core/mcp/connect.js';
import { pinTools, saveMcpRegistry } from '../../../core/mcp/registry.js';
import { install } from '../harness.js';

it.for(['tail10', 'tail17', 'rich'])(
  'checks private MCP readback after exit for %s',
  { timeout: 60000 },
  async (message, { onTestFinished }) => {
    const inst = await install({
      compiled: true,
      env: { MUFFIN_EXEC_LOCAL: '1', MUFFIN_WORKSPACE: '' },
      main: [
        { tool: { name: 'mcp_fixture_echo', args: { message } } },
        { text: 'Fixture done.' },
        { text: 'Second Work.' },
      ],
    });
    onTestFinished(() => inst.cleanup());
    const configPath = join(inst.home, 'config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.embedder = { kind: 'ollama', enabled: false };
    writeFileSync(configPath, JSON.stringify(config));
    const entry = {
      command: process.execPath,
      args: [join(process.cwd(), 'core/mcp/fixtures/echo-server.mjs')],
      env: { FIXTURE_READ_ONLY: '1' },
      approvedAt: '2026-08-08T00:00:00Z',
      tools: {},
    };
    const server = await connectServer(entry);
    try {
      saveMcpRegistry(
        { schemaVersion: 1, servers: { fixture: { ...entry, tools: pinTools(server.tools) } } },
        inst.home,
      );
    } finally {
      await server.close();
    }
    const run = async (session: string) => {
      const result = await inst.muffin(['run', '--session', session, '--json', 'Get the fixture.']);
      expect(result.code, result.err).toBe(0);
      return JSON.parse(result.out).turnId as string;
    };
    const session = 'private-a';
    const turn = await run(session);
    const other = await run(session);
    const count = inst.provider.main().length;
    const preview = inst.provider
      .main()
      .map((c) => c.transcript)
      .join('\n');
    const memory = JSON.stringify(
      inst.db((db) => db.prepare('SELECT content FROM episodes').all()),
    );
    const tail = (id: string, session: string, n: number) =>
      inst.muffin([
        'effects',
        '--artifacts',
        '--turn',
        id,
        '--session',
        session,
        '--mcp',
        '--tail-bytes',
        String(n),
      ]);
    const denied = async (id: string, session: string) => {
      const result = await tail(id, session, 64);
      expect(result.code).toBe(1);
      expect(result.out).toBe('');
    };
    await denied(other, session);
    await denied(turn, 'private-b');
    if (message === 'rich') {
      expect(preview).toContain('[resource_link content]');
      expect(preview).not.toContain('fixture://private-link');
      await denied(turn, session);
    } else {
      const size = message === 'tail10' ? 10000 : 17000;
      expect(preview).toContain(
        message === 'tail10'
          ? '[MCP output truncated]'
          : '[MCP output omitted: processing limit exceeded]',
      );
      const end = `Private end ${message} λ.\n`;
      expect(preview).not.toContain(end.trim());
      expect(memory).not.toContain(end.trim());
      const read = await tail(turn, session, Buffer.byteLength(end));
      expect(read.code, read.err).toBe(0);
      expect(JSON.parse(read.out)).toEqual({
        encoding: 'base64',
        tail: Buffer.from(end).toString('base64'),
      });
      const path = join(
        secretDir('home', inst.home),
        'terminal-work-artifact-receipts',
        `mcp-${createHash('sha256').update(turn).digest('hex')}`,
      );
      const snapshot = JSON.parse(readFileSync(path, 'utf8'));
      expect(snapshot).toMatchObject({ bytes: size, tier: 3, source: 'mcp.fixture.echo' });
      snapshot.text = `X${snapshot.text.slice(1)}`;
      writeFileSync(path, JSON.stringify(snapshot));
      await denied(turn, session);
    }

    expect(inst.provider.main()).toHaveLength(count);
  },
);
