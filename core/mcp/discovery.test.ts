import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMcpTools } from '../../agent/tools/mcp.js';
import { writeSecret } from '../config/config.js';
import { connectServer } from './connect.js';
import { type McpServerEntry, pinTools } from './registry.js';

const fixture = fileURLToPath(new URL('./fixtures/discovery-server.mjs', import.meta.url));
const tools = pinTools(
  ['first', 'second'].map((name) => ({
    name,
    description: name,
    inputSchema: { type: 'object' },
  })),
);

describe('MCP discovery over a real local stdio transport', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'muffin-discovery-'));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function server(mode: string, env: Record<string, string> = {}): McpServerEntry {
    return {
      command: process.execPath,
      args: [fixture, mode, join(home, mode)],
      approvedAt: '2026-12-22',
      env,
      tools,
    };
  }
  it('does not let stderr fill an unread pipe before initialization, and gets every page', async () => {
    const connection = await connectServer(server('flood'));
    try {
      expect(connection.tools.map((t) => t.name)).toEqual(['first', 'second']);
    } finally {
      await connection.close();
    }
  }, 12_000);

  it('closes on list rejection, omits peer diagnostics and continues to the next service', async () => {
    const attachment = await buildMcpTools({
      schemaVersion: 1,
      servers: { bad: server('broken'), good: server('good') },
    });
    try {
      expect(existsSync(join(home, 'broken.closed'))).toBe(true);
      expect(attachment.report[0]).toContain('connessione fallita');
      expect(attachment.report.join(' ')).not.toContain('private-error-from-peer');
      expect(attachment.tools.map((t) => t.spec.name)).toEqual([
        'mcp_good_first',
        'mcp_good_second',
      ]);
      expect(attachment.eventConnections.map((c) => c.serverId)).toEqual(['good']);
    } finally {
      await attachment.close();
    }
  }, 12_000);

  it('rejects duplicate names before a partial inventory can be approved', async () => {
    await expect(connectServer(server('duplicate'))).rejects.toMatchObject({ reason: 'discovery' });
    expect(existsSync(join(home, 'duplicate.closed'))).toBe(true);
  });

  it('keeps later peers available and closes the transport when verification throws', async () => {
    const badClose = vi.fn(async () => {});
    const healthyClose = vi.fn(async () => {});
    const bad = server('bad');
    const healthy = server('healthy');
    const attachment = await buildMcpTools(
      { schemaVersion: 1, servers: { bad, healthy } },
      {
        connectFn: async (entry) => ({
          tools: ['first', 'second'].map((name) => ({
            name,
            description: name,
            get inputSchema() {
              if (entry === bad) throw new Error('private-schema-error');
              return { type: 'object' };
            },
          })),
          call: async () => ({ content: [], isError: false }),
          request: async () => ({}),
          getCapabilities: () => ({}),
          close: entry === bad ? badClose : healthyClose,
        }),
      },
    );
    try {
      expect(badClose).toHaveBeenCalledOnce();
      expect(healthyClose).not.toHaveBeenCalled();
      expect(attachment.report[0]).toContain('connessione fallita');
      expect(attachment.report.join(' ')).not.toContain('private-schema-error');
      expect(attachment.tools.map((t) => t.spec.name)).toEqual([
        'mcp_healthy_first',
        'mcp_healthy_second',
      ]);
      expect(attachment.eventConnections.map((c) => c.serverId)).toEqual(['healthy']);
    } finally {
      await attachment.close();
    }
    expect(badClose).toHaveBeenCalledOnce();
    expect(healthyClose).toHaveBeenCalledOnce();
  });

  it('rejects a name the registry cannot round-trip before handing the session to a consumer', async () => {
    await expect(connectServer(server('reserved'))).rejects.toMatchObject({ reason: 'discovery' });
    expect(existsSync(join(home, 'reserved.closed'))).toBe(true);
  });

  it('rejects a repeating nonterminal page even when the first page matches every pin', async () => {
    const attachment = await buildMcpTools({
      schemaVersion: 1,
      servers: {
        stale: { ...server('cycle'), tools: { first: tools['first'] ?? '' } },
        healthy: server('good'),
      },
    });
    try {
      expect(existsSync(join(home, 'cycle.closed'))).toBe(true);
      expect(attachment.report[0]).toContain('connessione fallita');
      expect(attachment.tools.map((t) => t.spec.name)).toEqual([
        'mcp_healthy_first',
        'mcp_healthy_second',
      ]);
      expect(attachment.eventConnections.map((c) => c.serverId)).toEqual(['healthy']);
    } finally {
      await attachment.close();
    }
  });

  it.each([
    ['empty', 2],
    ['events', 0],
    ['limit', 64],
  ] as const)('accepts a complete %s inventory', async (mode, size) => {
    const connection = await connectServer(server(mode));
    try {
      expect(connection.tools).toHaveLength(size);
    } finally {
      await connection.close();
    }
  });

  it('rejects a repeated cursor even when every page has a different tool', async () => {
    await expect(connectServer(server('same-cursor'))).rejects.toMatchObject({
      reason: 'discovery',
    });
    expect(existsSync(join(home, 'same-cursor.closed'))).toBe(true);
  });

  it('rejects a nonterminal page 64 and releases the peer', async () => {
    await expect(connectServer(server('long'))).rejects.toMatchObject({ reason: 'discovery' });
    expect(existsSync(join(home, 'long.closed'))).toBe(true);
  });

  it('retains the SDK output schema check when calling a discovered tool', async () => {
    const connection = await connectServer(server('schema'));
    try {
      expect((await connection.call('typed', { count: 4 })).structuredContent).toEqual({
        count: 4,
      });
      await expect(connection.call('typed', { count: 'four' })).rejects.toThrow(/schema|valid/i);
    } finally {
      await connection.close();
    }
  });

  it.each(['silent', 'stuck'])(
    'bounds %s discovery and releases the peer without partial registration',
    async (mode) => {
      const connection = connectServer(server(mode), { startupTimeoutMs: 1800 });
      await expect(connection).rejects.toMatchObject({ reason: 'timeout' });
      expect(existsSync(join(home, mode + '.closed'))).toBe(true);
    },
    12_000,
  );

  it('resolves server credentials in the selected Home and keeps the ambient Home separate', async () => {
    const other = join(home, 'other');
    vi.stubEnv('MUFFIN_HOME', other);
    writeSecret('fixture_key', 'different-home', other);
    writeSecret('fixture_key', 'selected-home', home);
    const attachment = await buildMcpTools(
      {
        schemaVersion: 1,
        servers: { one: server('credential', { FIXTURE_KEY: 'secret://fixture_key' }) },
      },
      { home },
    );
    try {
      expect(attachment.tools.map((t) => t.spec.name)).toEqual(['mcp_one_first', 'mcp_one_second']);
      expect(attachment.report.join(' ')).not.toMatch(/different-home|selected-home/);
    } finally {
      await attachment.close();
    }
  }, 12_000);
});
