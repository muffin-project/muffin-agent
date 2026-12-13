import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import {
  inspectLegacyJsonlStore,
  stageLegacyWatchesPaused,
} from 'mcp-event-intelligence/host/recovery';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { cmdGatewayRun } from '../cli/gateway.js';
import { runInit } from '../cli/init.js';
import { runRepl } from '../cli/repl.js';
import * as surfaces from '../cli/surface.js';
import * as controlSocket from '../core/gateway/control-socket.js';
import { readGateway, readGatewayDeparture } from '../core/gateway/lock.js';
import { EXIT_PERMANENT } from '../core/gateway/unit.js';
import { saveMcpRegistry } from '../core/mcp/registry.js';
import { attachEventIntelligence, getAttachedEventIntelligence } from './event-intelligence.js';
import { toolContext } from './fixtures/tool-context.js';
import * as runtimeModule from './runtime.js';

const { buildRuntime, readMcpStartup } = runtimeModule;

const OLD_MUFFIN_SHA = 'f31bb607ea918305aae3cb44a34999321359f619';
const PUBLISHED_110_INTEGRITY =
  'sha512-7NAREUI31on0Bdiiv5JgRTZgLAohEZdjo6kBVpFw2nWAQ8BCT21V/lLMm1Xazkp2vxXSVeoWOraxv8SReJSTYA==';
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const oldRoot = join(tmpdir(), `muffin-ei-old-${OLD_MUFFIN_SHA.slice(0, 12)}`);

const usage = {
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

function openingCounters() {
  return {
    iterations: 0,
    recoveriesUsed: 0,
    transportRetriesLeft: 10,
    truncationsUsed: 0,
    toolCallsMade: 0,
    nudgedForCompletion: false,
    usage: { ...usage },
    spentUsd: 0,
    resumes: 0,
    contextBuilt: true,
    activeModelMs: 0,
  };
}

async function directoryHashes(root: string): Promise<Array<[string, string]>> {
  const files: Array<[string, string]> = [];
  async function walk(dir: string, prefix = ''): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = join(prefix, entry.name);
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, rel);
      else if (entry.isFile()) {
        files.push([
          rel,
          createHash('sha256')
            .update(await readFile(full))
            .digest('hex'),
        ]);
      } else {
        throw new Error(`unexpected entry in ${full}`);
      }
    }
  }
  await walk(root);
  return files.sort(([a], [b]) => a.localeCompare(b));
}

function turnIds(home: string): string[] {
  const db = new Database(join(home, 'muffin.db'), { readonly: true, fileMustExist: true });
  try {
    return (db.prepare('SELECT id FROM turns ORDER BY id').all() as Array<{ id: string }>).map(
      (row) => row.id,
    );
  } finally {
    db.close();
  }
}

function eventsConnection(eventsForPoll: () => unknown) {
  return {
    connectionId: 'demo',
    serverId: 'demo',
    getCapabilities: () => ({ extensions: { 'io.modelcontextprotocol/events': {} } }),
    request: async (method: string) => {
      if (method === 'events/list') {
        return {
          events: [
            {
              name: 'demo.ready',
              description: 'A demo item became ready.',
              delivery: ['poll'],
              inputSchema: { type: 'object' },
              payloadSchema: { type: 'object', properties: { value: { type: 'number' } } },
            },
          ],
          nextCursor: null,
        };
      }
      if (method === 'events/poll') return eventsForPoll();
      throw new Error(`unexpected Events method ${method}`);
    },
    pollIntervalMs: 60_000,
  };
}

function installOldMuffin(): void {
  const marker = join(oldRoot, 'node_modules/mcp-event-intelligence/package.json');
  const compiled = join(oldRoot, 'dist/agent/event-intelligence.js');
  if (existsSync(marker) && existsSync(compiled)) {
    const installed = JSON.parse(readFileSync(marker, 'utf8')) as { version?: string };
    try {
      const cachedSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: oldRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (installed.version === '0.11.0' && cachedSha === OLD_MUFFIN_SHA) return;
    } catch {
      // An incomplete cached worktree must be rebuilt from the pinned commit.
    }
  }
  try {
    execFileSync('git', ['worktree', 'remove', '--force', oldRoot], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
  } catch {
    // The detached worktree is absent on the first run.
  }
  execFileSync('git', ['worktree', 'prune'], { cwd: repoRoot, stdio: 'pipe' });
  rmSync(oldRoot, { recursive: true, force: true });
  // Extended CI uses depth-one checkouts. Fetch only the immutable historical
  // object, from the canonical public repository, without relying on fork refs.
  try {
    execFileSync('git', ['cat-file', '-e', `${OLD_MUFFIN_SHA}^{commit}`], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
  } catch {
    execFileSync(
      'git',
      [
        'fetch',
        '--no-tags',
        '--depth=1',
        'https://github.com/muffin-project/muffin-agent.git',
        OLD_MUFFIN_SHA,
      ],
      { cwd: repoRoot, stdio: 'pipe', timeout: 120_000 },
    );
  }
  execFileSync('git', ['worktree', 'add', '--detach', oldRoot, OLD_MUFFIN_SHA], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  execFileSync('npm', ['ci'], {
    cwd: oldRoot,
    stdio: 'pipe',
    timeout: 600_000,
    env: { ...process.env, MUFFIN_SKIP_GIT_HOOKS: '1' },
  });
  execFileSync('npm', ['run', 'compile'], {
    cwd: oldRoot,
    stdio: 'pipe',
    timeout: 600_000,
    env: { ...process.env, MUFFIN_SKIP_GIT_HOOKS: '1' },
  });
}

describe('stable EI 1.1.0 startup against a populated 0.11 home', () => {
  beforeAll(() => {
    installOldMuffin();
  }, 600_000);

  it('keeps the published 1.1.0 integrity and the source-pinned 0.11 package', () => {
    const lock = JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string; integrity?: string }>;
    };
    const pinned = lock.packages['node_modules/mcp-event-intelligence'];
    expect(pinned?.version).toBe('1.1.0');
    expect(pinned?.integrity).toBe(PUBLISHED_110_INTEGRITY);
    const oldPackage = JSON.parse(
      readFileSync(join(oldRoot, 'node_modules/mcp-event-intelligence/package.json'), 'utf8'),
    ) as { version: string };
    expect(oldPackage.version).toBe('0.11.0');
  });

  it('aborts production startup on a real 0.11 watch and TurnStore receipt without changing EI bytes', async () => {
    const loaded = await import(pathToFileURL(join(oldRoot, 'dist/cli/init.js')).href);
    const runtimeMod = await import(pathToFileURL(join(oldRoot, 'dist/agent/runtime.js')).href);
    const eiMod = await import(
      pathToFileURL(join(oldRoot, 'dist/agent/event-intelligence.js')).href
    );
    const runOldInit = loaded.runInit as typeof runInit;
    const buildOldRuntime = runtimeMod.buildRuntime as typeof buildRuntime;
    const attachOld = eiMod.attachEventIntelligence as typeof attachEventIntelligence;
    const attachedOld = eiMod.getAttachedEventIntelligence as typeof getAttachedEventIntelligence;

    const root = mkdtempSync(join(tmpdir(), 'muffin-ei-legacy-home-'));
    const original = join(root, 'original');
    const workspace = join(root, 'workspace');
    const cold = join(root, 'cold');
    const previousFlag = process.env.MUFFIN_EVENT_INTELLIGENCE;
    let oldRuntime: ReturnType<typeof buildOldRuntime> | null = null;
    try {
      runOldInit({ home: original, apiKey: 'sk-legacy-home-never-used' });
      oldRuntime = buildOldRuntime(original, workspace);
      const source = oldRuntime.deps.turns.create({
        id: 'legacy-source-turn',
        principal: { kind: 'owner', connector: 'cli', externalId: 'local' },
        tenant: 'host',
        surface: 'cli',
        sessionId: 'owner',
        providerLease: {
          model: oldRuntime.deps.model,
          checkpoint: [
            {
              role: 'user',
              origin: 'owner',
              content: [{ type: 'text', text: 'watch demo.ready' }],
            },
          ],
        },
        taint: 0,
        counters: openingCounters(),
        replyTo: { channel: 'cli' },
      });
      let polls = 0;
      const connection = eventsConnection(() => {
        polls += 1;
        return polls === 1
          ? {
              events: [
                {
                  eventId: 'legacy-home-event',
                  name: 'demo.ready',
                  timestamp: '2026-10-07T10:00:00.000Z',
                  data: { value: 42 },
                },
              ],
              cursor: 'legacy-cursor-1',
              hasMore: false,
              nextPollMs: 60_000,
            }
          : { events: [], cursor: 'legacy-cursor-1', hasMore: false, nextPollMs: 60_000 };
      });
      await attachOld(oldRuntime, [connection], original);
      const create = oldRuntime.deps.tools.find((tool) => tool.spec.name === 'event_watch_create');
      if (!create) throw new Error('old adapter did not register event_watch_create');
      const armed = await create.handler(
        {
          trigger_id: 'legacy-home-watch',
          events: [{ event: 'demo.ready', where: [{ path: 'value', op: 'gt', value: 10 }] }],
          instruction: 'Investigate the synthetic ready event.',
          one_shot: false,
        },
        toolContext({ turnId: source.id }),
      );
      expect(armed.isError).not.toBe(true);
      const embedded = attachedOld(oldRuntime);
      if (!embedded) throw new Error('old adapter did not attach');
      await embedded.host.runtime.mcpEventsClient.pollAll();
      const wakes = oldRuntime.deps.turns
        .due(new Date('2026-10-07T10:01:00.000Z'), 20)
        .filter((turn) => turn.id !== source.id);
      expect(wakes).toHaveLength(1);
      const wake = wakes[0];
      if (!wake) throw new Error('missing legacy wake');
      expect(wake.principal).toMatchObject({ kind: 'system', source: 'automation' });
      const receiptText = readFileSync(
        join(original, 'event-intelligence', 'wake-deliveries.jsonl'),
        'utf8',
      );
      expect(receiptText).toContain(wake.id);
      oldRuntime.close();
      oldRuntime = null;
      const idsBefore = turnIds(original);

      await cp(original, cold, { recursive: true });
      const before = await directoryHashes(join(cold, 'event-intelligence'));
      saveMcpRegistry(
        {
          schemaVersion: 1,
          servers: {
            demo: {
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
              env: {},
              approvedAt: '2026-12-04T00:00:00.000Z',
              tools: {},
            },
          },
        },
        cold,
      );
      process.env.MUFFIN_EVENT_INTELLIGENCE = '1';
      const modern = buildRuntime(cold, workspace);
      try {
        const started = await readMcpStartup(modern, cold, {
          connectFn: async () => ({
            tools: [],
            call: async () => ({ content: [], isError: false }),
            request: connection.request,
            getCapabilities: connection.getCapabilities,
            close: async () => {},
          }),
        });
        expect(started.ok).toBe(false);
        if (started.ok) return;
        expect(started.refusal.action).toBe('ABORT_AND_KEEP_OLD_RUNTIME');
        expect(started.refusal.safeToResumeOrDeploy).toBe(false);
        expect(started.refusal.sourceMutatedByDiagnosis).toBe(false);
        expect(started.refusal.message).toContain('not a live migration');
      } finally {
        modern.close();
      }
      // Exercise the real gateway entry point with the same populated Home.
      // Stub only the MCP transport; the compatibility check and store open
      // still run. Either ingress function being reached falsifies the gate.
      const startup = vi.spyOn(runtimeModule, 'readMcpStartup').mockImplementation((rt, dir) =>
        readMcpStartup(rt, dir, {
          connectFn: async () => ({
            tools: [],
            call: async () => ({ content: [], isError: false }),
            request: connection.request,
            getCapabilities: connection.getCapabilities,
            close: async () => {},
          }),
        }),
      );
      const connect = vi.spyOn(surfaces, 'connectSurfaces').mockImplementation(() => {
        throw new Error('Surface ingress reached before legacy refusal');
      });
      const socket = vi.spyOn(controlSocket, 'serveControlSocket').mockImplementation(async () => {
        throw new Error('Control ingress reached before legacy refusal');
      });
      try {
        expect(await cmdGatewayRun(cold)).toBe(EXIT_PERMANENT);
        expect(startup).toHaveBeenCalledOnce();
        expect(connect).not.toHaveBeenCalled();
        expect(socket).not.toHaveBeenCalled();
        const db = new Database(join(cold, 'muffin.db'), { readonly: true });
        try {
          expect(readGateway(db)).toBeNull();
          expect(readGatewayDeparture(db)?.reason).toBe('event-intelligence-legacy-startup');
        } finally {
          db.close();
        }
        // The local REPL must refuse before its own surface connectors start.
        expect(await runRepl(cold)).toBe(1);
        expect(startup).toHaveBeenCalledTimes(2);
        expect(connect).not.toHaveBeenCalled();
      } finally {
        socket.mockRestore();
        connect.mockRestore();
        startup.mockRestore();
      }

      expect(await directoryHashes(join(cold, 'event-intelligence'))).toEqual(before);
      expect(
        existsSync(join(cold, 'event-intelligence', 'pattern-v2-signature-contract.json')),
      ).toBe(false);
      expect(readFileSync(join(cold, 'event-intelligence', 'wake-deliveries.jsonl'), 'utf8')).toBe(
        receiptText,
      );
      expect(turnIds(cold)).toEqual(idsBefore);

      const reread = buildOldRuntime(cold, workspace);
      try {
        expect(reread.deps.turns.get(wake.id)?.principal).toMatchObject({
          kind: 'system',
          source: 'automation',
        });
      } finally {
        reread.close();
      }

      const sourceDir = join(original, 'event-intelligence');
      const sourceBefore = await directoryHashes(sourceDir);
      const inventory = await inspectLegacyJsonlStore(sourceDir, { declaredVersion: '0.11.0' });
      expect(inventory.status).toBe('blocked');
      expect(inventory.migrationPerformed).toBe(false);
      const deniedTarget = join(root, 'denied-target');
      await expect(
        stageLegacyWatchesPaused({
          sourceDir,
          targetDir: deniedTarget,
          expectedSourceSnapshotSha256: inventory.sourceSnapshotSha256,
          declaredVersion: '0.11.0',
          authorizeReset: async () => null,
          authorizeWatch: async () => null,
        }),
      ).rejects.toThrow();
      expect(existsSync(deniedTarget)).toBe(false);
      expect(await directoryHashes(sourceDir)).toEqual(sourceBefore);

      const staged = join(root, 'staged-paused');
      const manifest = await stageLegacyWatchesPaused({
        sourceDir,
        targetDir: staged,
        expectedSourceSnapshotSha256: inventory.sourceSnapshotSha256,
        declaredVersion: '0.11.0',
        authorizeReset: async (request) => ({
          ...request,
          approvalId: 'snapshot-bound-test-approval',
          acceptsHistoricalLoss: true,
          acceptsDowntime: true,
          backupVerifiedByHost: true,
        }),
        authorizeWatch: async () => ({
          owner: { type: 'owner', principal_id: 'muffin:legacy-home-test', tenant_id: 'host' },
          actor: { type: 'agent', principal_id: 'muffin:event-intelligence', tenant_id: 'host' },
        }),
      });
      expect(manifest.safeToResumeOrDeploy).toBe(false);
      expect(manifest.allWatchesPaused).toBe(true);
      expect(manifest.oldReceiptsImported).toBe(false);
      expect(manifest.sourceCursorImported).toBe(false);
      expect(await directoryHashes(sourceDir)).toEqual(sourceBefore);
      expect(staged).not.toBe(join(cold, 'event-intelligence'));
    } finally {
      if (previousFlag === undefined) delete process.env.MUFFIN_EVENT_INTELLIGENCE;
      else process.env.MUFFIN_EVENT_INTELLIGENCE = previousFlag;
      oldRuntime?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it('restarts a fresh 1.1.0 home once, keeps the receipt, and wakes once for a new event', async () => {
    const root = mkdtempSync(join(tmpdir(), 'muffin-ei-fresh-v1-'));
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    runInit({ home, apiKey: 'sk-fresh-v1-never-used' });
    let polls = 0;
    const connection = eventsConnection(() => {
      polls += 1;
      if (polls === 1) {
        return {
          events: [
            {
              eventId: 'fresh-event-a',
              name: 'demo.ready',
              timestamp: '2026-10-08T10:00:00.000Z',
              data: { value: 42 },
            },
          ],
          cursor: 'fresh-cursor-a',
          hasMore: false,
          nextPollMs: 60_000,
        };
      }
      if (polls === 2) {
        return {
          events: [
            {
              eventId: 'fresh-event-a',
              name: 'demo.ready',
              timestamp: '2026-10-08T10:00:00.000Z',
              data: { value: 42 },
            },
          ],
          cursor: 'fresh-cursor-a',
          hasMore: false,
          nextPollMs: 60_000,
        };
      }
      if (polls === 3) {
        return {
          events: [
            {
              eventId: 'fresh-event-b',
              name: 'demo.ready',
              timestamp: '2026-10-08T11:00:00.000Z',
              data: { value: 7 },
            },
          ],
          cursor: 'fresh-cursor-b',
          hasMore: false,
          nextPollMs: 60_000,
        };
      }
      return { events: [], cursor: 'fresh-cursor-b', hasMore: false, nextPollMs: 60_000 };
    });
    let runtime = buildRuntime(home, workspace);
    try {
      const source = runtime.deps.turns.create({
        id: 'fresh-source-turn',
        principal: { kind: 'owner', connector: 'cli', externalId: 'local' },
        tenant: 'host',
        surface: 'cli',
        sessionId: 'owner',
        providerLease: {
          model: runtime.deps.model,
          checkpoint: [
            {
              role: 'user',
              origin: 'owner',
              content: [{ type: 'text', text: 'watch demo.ready' }],
            },
          ],
        },
        taint: 0,
        counters: openingCounters(),
        replyTo: { channel: 'cli' },
      });
      await attachEventIntelligence(runtime, [connection], home);
      const create = runtime.deps.tools.find((tool) => tool.spec.name === 'event_watch_create');
      if (!create) throw new Error('event_watch_create missing');
      const armed = await create.handler(
        {
          trigger_id: 'fresh-watch',
          events: [{ event: 'demo.ready', where: [{ path: 'value', op: 'gt', value: 1 }] }],
          instruction: 'Read the fresh synthetic event.',
          one_shot: false,
        },
        toolContext({ turnId: source.id }),
      );
      expect(armed.isError).not.toBe(true);
      const embedded = getAttachedEventIntelligence(runtime);
      if (!embedded) throw new Error('fresh adapter did not attach');
      await embedded.host.runtime.mcpEventsClient.pollAll();
      const firstWakes = runtime.deps.turns
        .due(new Date('2026-10-08T10:01:00.000Z'), 20)
        .filter((turn) => turn.id !== source.id);
      expect(firstWakes).toHaveLength(1);
      const firstWake = firstWakes[0];
      if (!firstWake) throw new Error('missing fresh wake');
      runtime.close();

      runtime = buildRuntime(home, workspace);
      expect(runtime.deps.turns.get(firstWake.id)?.id).toBe(firstWake.id);
      const reopened = await attachEventIntelligence(runtime, [connection], home);
      expect(reopened.some((line) => line.includes('event-intelligence'))).toBe(true);
      const again = getAttachedEventIntelligence(runtime);
      if (!again) throw new Error('restart did not attach');
      await again.host.runtime.mcpEventsClient.pollAll();
      const afterReplay = runtime.deps.turns
        .due(new Date('2026-10-08T10:02:00.000Z'), 20)
        .filter((turn) => turn.id !== source.id);
      expect(afterReplay.map((turn) => turn.id)).toEqual([firstWake.id]);
      await again.host.runtime.mcpEventsClient.pollAll();
      const afterNew = runtime.deps.turns
        .due(new Date('2026-10-08T11:01:00.000Z'), 20)
        .filter((turn) => turn.id !== source.id);
      expect(afterNew).toHaveLength(2);
      expect(afterNew.some((turn) => turn.id === firstWake.id)).toBe(true);
      const created = afterNew.filter((turn) => turn.id !== firstWake.id);
      expect(created).toHaveLength(1);
    } finally {
      runtime.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('wires the refusal into the three production entry points', () => {
    for (const rel of ['cli/gateway.ts', 'cli/repl.ts', 'cli/run.ts']) {
      const text = readFileSync(join(repoRoot, rel), 'utf8');
      expect(text, rel).toContain('readMcpStartup');
      expect(text, rel).toContain('if (!mcpStartup.ok)');
      expect(text, rel).toContain('runtime.close()');
    }
  });
});
