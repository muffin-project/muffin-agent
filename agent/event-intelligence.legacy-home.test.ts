import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { cp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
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
import { runHeadless } from '../cli/run.js';
import * as surfaces from '../cli/surface.js';
import { TelegramConnector } from '../connectors/telegram/connector.js';
import { loadConfig, saveConfig, writeSecret } from '../core/config/config.js';
import { schemaVersionOf } from '../core/db/migrate.js';
import * as controlSocket from '../core/gateway/control-socket.js';
import {
  GatewayLock,
  HEARTBEAT_MS,
  readGateway,
  readGatewayDeparture,
} from '../core/gateway/lock.js';
import { EXIT_PERMANENT } from '../core/gateway/unit.js';
import { saveMcpRegistry } from '../core/mcp/registry.js';
import { JobStore } from '../core/scheduler/jobs.js';
import { Scheduler } from '../core/scheduler/scheduler.js';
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

function homeSchema(home: string): number {
  const db = new Database(join(home, 'muffin.db'), { readonly: true, fileMustExist: true });
  try {
    const version = schemaVersionOf(db);
    if (version === null) throw new Error('missing fixture database schema');
    return version;
  } finally {
    db.close();
  }
}

/** Exercise the real REPL, surface watcher and scheduler with a live claim.
 * Stub only the Telegram connector's run boundary to prevent network access.
 * Removing ingressReady from shouldReceive must start the registered poller
 * on the next heartbeat and fail this test.
 */
async function checkBlockedHandover(home: string): Promise<void> {
  const config = loadConfig(home);
  writeSecret('telegram_token', '000:ei-handover-fixture', home, 'home');
  saveConfig(
    {
      ...config,
      surfaces: {
        ...config.surfaces,
        enabled: ['cli', 'telegram'],
        telegram: { ownerUserId: 7, ownerChatId: 7, apiBase: 'http://127.0.0.1:1' },
      },
    },
    home,
  );
  const db = new Database(join(home, 'muffin.db'));
  const lock = new GatewayLock(db);
  const stdin = new PassThrough();
  const lines: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  const connect = vi.spyOn(surfaces, 'connectSurfaces');
  const startPolling = vi.spyOn(TelegramConnector.prototype, 'run').mockResolvedValue(undefined);
  const startup = vi.spyOn(runtimeModule, 'readMcpStartup');
  const due = vi.spyOn(JobStore.prototype, 'due');
  const ticking = vi.spyOn(Scheduler.prototype, 'tick');
  const previousHatch = process.env.MUFFIN_EXEC_LOCAL;
  delete process.env.MUFFIN_EXEC_LOCAL;
  // Drive actual interval callbacks without advancing the wall clock or
  // waiting thirty seconds. Leave stream I/O and timeouts real.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let running: Promise<number> | undefined;
  try {
    expect('release' in lock.claim(new Date(), 'synthetic gateway')).toBe(true);
    running = runRepl(home, { stdin });
    await vi.waitFor(() => expect(ticking).toHaveBeenCalled());
    const connected = connect.mock.results[0];
    if (connected?.type !== 'return') throw new Error('missing surface registration');
    expect(connected.value.registry.all().map((surface) => surface.id)).toContain('telegram');
    expect(startPolling).not.toHaveBeenCalled();
    expect(startup).not.toHaveBeenCalled();
    const ticksBefore = ticking.mock.calls.length;
    expect(lock.completeDrain(process.pid, new Date().toISOString(), 'synthetic-loss')).toBe(1);
    due.mockClear();
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(ticking.mock.calls.length).toBeGreaterThan(ticksBefore);
    // Both the surface watcher and scheduler have observed the lost claim.
    // No direct invocation of the callbacks: the production consumers decide.
    expect(startPolling).not.toHaveBeenCalled();
    expect(due).not.toHaveBeenCalled();
    expect(startup).not.toHaveBeenCalled();
    const output = lines.join('');
    expect(output).toContain('job bloccati: Event Intelligence non verificato');
    expect(output).toContain('ricezione bloccata: Event Intelligence non verificato');
    expect(output).not.toContain('i job tornano a girare in questa finestra');
    expect(output).not.toContain('questa finestra ricomincia a ricevere');
    expect(output).toContain('ripristina il gateway compatibile');
  } finally {
    stdin.end();
    try {
      if (running) expect(await running).toBe(0);
    } finally {
      vi.useRealTimers();
      ticking.mockRestore();
      due.mockRestore();
      startup.mockRestore();
      startPolling.mockRestore();
      connect.mockRestore();
      stderr.mockRestore();
      if (previousHatch === undefined) delete process.env.MUFFIN_EXEC_LOCAL;
      else process.env.MUFFIN_EXEC_LOCAL = previousHatch;
      lock.release();
      db.close();
    }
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
      const schemaBefore = homeSchema(original);
      const originalEi = await directoryHashes(join(original, 'event-intelligence'));

      // A protocol-2 gateway can still serve the old Home. The modern headless
      // client must forward without constructing a local runtime or migrating
      // the gateway's SQLite database. Use the real control socket and frames.
      process.env.MUFFIN_EVENT_INTELLIGENCE = '1';
      const forwarded: unknown[] = [];
      const server = await controlSocket.serveControlSocket(
        original,
        (verb) => (verb === 'identify' ? { protocol: 2, pid: process.pid } : null),
        {
          onStream(sock, request) {
            forwarded.push(request.text);
            sock.end(
              `${JSON.stringify({
                kind: 'result',
                result: {
                  text: 'legacy gateway answer',
                  iterations: 1,
                  traceId: 'legacy-gateway-trace',
                  turnId: 'legacy-gateway-turn',
                  stopped: 'answered',
                  taint: 0,
                  usage,
                },
              })}\n`,
            );
          },
        },
      );
      const localBuild = vi.spyOn(runtimeModule, 'buildRuntime');
      try {
        expect(await runHeadless({ home: original, goal: 'forward to old gateway' })).toBe(0);
        expect(forwarded).toEqual(['forward to old gateway']);
        expect(localBuild).not.toHaveBeenCalled();
      } finally {
        localBuild.mockRestore();
        await server.close();
      }
      expect(homeSchema(original)).toBe(schemaBefore);
      expect(turnIds(original)).toEqual(idsBefore);
      expect(await directoryHashes(join(original, 'event-intelligence'))).toEqual(originalEi);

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
      // Even if verifying a connected peer throws, a populated legacy
      // store must still refuse startup instead of becoming a warning.
      const failedPeerRuntime = buildRuntime(cold, workspace);
      const closeFailedPeer = vi.fn(async () => {});
      try {
        const failedPeerStartup = await readMcpStartup(failedPeerRuntime, cold, {
          connectFn: async () => ({
            get tools(): never {
              throw new Error('synthetic tool verification failure');
            },
            call: async () => ({ content: [], isError: false }),
            close: closeFailedPeer,
          }),
        });
        expect(failedPeerStartup).toMatchObject({
          ok: false,
          refusal: { action: 'ABORT_AND_KEEP_OLD_RUNTIME', safeToResumeOrDeploy: false },
        });
        expect(closeFailedPeer).toHaveBeenCalledOnce();
      } finally {
        failedPeerRuntime.close();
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
        // The explicitly permitted local headless test path must refuse too.
        const previousHatch = process.env.MUFFIN_EXEC_LOCAL;
        process.env.MUFFIN_EXEC_LOCAL = '1';
        try {
          expect(await runHeadless({ home: cold, goal: 'must not execute locally' })).toBe(1);
          expect(startup).toHaveBeenCalledTimes(3);
        } finally {
          if (previousHatch === undefined) delete process.env.MUFFIN_EXEC_LOCAL;
          else process.env.MUFFIN_EXEC_LOCAL = previousHatch;
        }
      } finally {
        socket.mockRestore();
        connect.mockRestore();
        startup.mockRestore();
      }

      await checkBlockedHandover(cold);
      expect(await directoryHashes(join(cold, 'event-intelligence'))).toEqual(before);
      expect(
        existsSync(join(cold, 'event-intelligence', 'pattern-v2-signature-contract.json')),
      ).toBe(false);
      expect(readFileSync(join(cold, 'event-intelligence', 'wake-deliveries.jsonl'), 'utf8')).toBe(
        receiptText,
      );
      expect(turnIds(cold)).toEqual(idsBefore);

      // Muffin's independent SQLite schema can advance before EI refuses.
      // Never reopen that upgraded database with old code or imply in-place
      // rollback. Verify the real pre-migration backup on a separate copy of
      // the original Home, including the historical TurnStore receipt.
      const schemaAfter = homeSchema(cold);
      const rollback = join(root, 'rollback');
      await cp(original, rollback, { recursive: true });
      if (schemaAfter !== schemaBefore) {
        expect(schemaAfter).toBeGreaterThan(schemaBefore);
        const backups = await readdir(join(cold, 'backups'));
        const backup = backups.find((name) => name.startsWith(`pre-migrate-v${schemaBefore}-`));
        if (!backup) throw new Error('missing pre-migration SQLite backup');
        rmSync(join(rollback, 'muffin.db-wal'), { force: true });
        rmSync(join(rollback, 'muffin.db-shm'), { force: true });
        await cp(join(cold, 'backups', backup), join(rollback, 'muffin.db'));
      }
      expect(homeSchema(rollback)).toBe(schemaBefore);
      expect(turnIds(rollback)).toEqual(idsBefore);
      expect(await directoryHashes(join(rollback, 'event-intelligence'))).toEqual(originalEi);
      const reread = buildOldRuntime(rollback, workspace);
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
      expect(sourceBefore).toEqual(originalEi);
      expect(homeSchema(original)).toBe(schemaBefore);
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
