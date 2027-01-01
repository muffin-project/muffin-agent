import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import { GatewayLock } from '../core/gateway/lock.js';
import { EXIT_PERMANENT } from '../core/gateway/unit.js';
import {
  activatePausedLegacyHome,
  backupWholeHome,
  diagnoseLegacyHome,
  LegacyHomeRecoveryError,
  launchdPermanentExitWarning,
  reconcileLegacyReceipts,
  rollbackWholeHome,
  stageLegacyHomePaused,
  verifyWholeHomeBackup,
} from './event-intelligence-legacy-home.js';
import { buildRuntime } from './runtime.js';

function tempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeLegacyWatch(home: string, receiptId: string): void {
  const dataDir = join(home, 'event-intelligence');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'triggers.jsonl'),
    `${JSON.stringify({
      triggerId: 'legacy-watch',
      version: '1',
      conditionOnly: true,
      clauses: [{ id: 'a', event: 'legacy.changed', where: [], arguments: {} }],
      pattern: { version: '2', root: { kind: 'event', ref: 'a' } },
      withinMs: 60000,
    })}\n`,
  );
  writeFileSync(
    join(dataDir, 'trigger-states.jsonl'),
    `${JSON.stringify({
      triggerId: 'legacy-watch',
      version: '1',
      status: 'active',
      owner: { type: 'owner', principal_id: 'muffin:legacy-home-test', tenant_id: 'host' },
    })}\n`,
  );
  writeFileSync(
    join(dataDir, 'wake-deliveries.jsonl'),
    `${JSON.stringify({
      wakeId: 'legacy-wake',
      triggerId: 'legacy-watch',
      matchId: 'legacy-match',
      runtime: 'muffin',
      status: 'delivered',
      runtimeReceiptId: receiptId,
    })}\n`,
  );
}

describe('whole-Home Event Intelligence 0.11 recovery', () => {
  it('copies muffin.db, WAL sidecars, event-intelligence and the rest of Home, then verifies SHA-256', async () => {
    const root = tempRoot('muffin-ei-home-backup-');
    const home = join(root, 'home');
    const backup = join(root, 'backup');
    runInit({ home, apiKey: 'sk-legacy-backup-never-used' });
    writeLegacyWatch(home, 'legacy-host-receipt');
    writeFileSync(join(home, 'owner-note.txt'), 'keep me\n');
    const sock = join(home, 'gateway.sock');
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.listen(sock, () => resolve());
      server.on('error', reject);
    });

    try {
      const manifest = backupWholeHome(home, backup);
      expect(manifest.sqlite.quickCheck).toBe('ok');
      expect(manifest.files.some((file) => file.path === 'muffin.db')).toBe(true);
      expect(manifest.files.some((file) => file.path === 'owner-note.txt')).toBe(true);
      expect(manifest.files.some((file) => file.path.startsWith('event-intelligence/'))).toBe(true);
      expect(manifest.skippedRuntimeEntries).toContain('gateway.sock');
      expect(existsSync(join(backup, 'gateway.sock'))).toBe(false);
      expect(verifyWholeHomeBackup(backup).files).toEqual(manifest.files);
      writeFileSync(join(backup, 'owner-note.txt'), 'tampered\n');
      expect(() => verifyWholeHomeBackup(backup)).toThrow(LegacyHomeRecoveryError);
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses backup while the gateway claim is live', () => {
    const root = tempRoot('muffin-ei-home-live-');
    const home = join(root, 'home');
    runInit({ home, apiKey: 'sk-legacy-live-never-used' });
    const db = new Database(join(home, 'muffin.db'));
    const lock = new GatewayLock(db);
    try {
      expect('release' in lock.claim(new Date(), 'synthetic gateway')).toBe(true);
      expect(() => backupWholeHome(home, join(root, 'backup'))).toThrow(/gateway is live/);
    } finally {
      lock.release();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('diagnoses a cursor-only store read-only and reconciles delivered receipts against TurnStore', async () => {
    const root = tempRoot('muffin-ei-home-diagnose-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    runInit({ home, apiKey: 'sk-legacy-diagnose-never-used' });
    const runtime = buildRuntime(home, workspace);
    const receipt = runtime.deps.turns.create({
      id: 'legacy-host-receipt',
      principal: { kind: 'system', source: 'automation' },
      tenant: 'host',
      surface: 'cli',
      sessionId: 'owner',
      providerLease: {
        model: runtime.deps.model,
        checkpoint: [
          {
            role: 'user',
            origin: 'owner',
            content: [{ type: 'text', text: 'legacy wake' }],
          },
        ],
      },
      taint: 3,
      counters: {
        iterations: 0,
        recoveriesUsed: 0,
        transportRetriesLeft: 10,
        truncationsUsed: 0,
        toolCallsMade: 0,
        nudgedForCompletion: false,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        spentUsd: 0,
        resumes: 0,
        contextBuilt: true,
        activeModelMs: 0,
      },
      replyTo: { channel: 'cli' },
    });
    runtime.close();
    mkdirSync(join(home, 'event-intelligence'));
    writeFileSync(
      join(home, 'event-intelligence', 'mcp-client-states.jsonl'),
      `${JSON.stringify({ connectionId: 'demo', cursor: 'legacy-cursor-1' })}\n`,
    );
    const before = readFileSync(join(home, 'event-intelligence', 'mcp-client-states.jsonl'));

    try {
      const disposition = await diagnoseLegacyHome(home);
      expect(disposition.status).toBe('refused');
      expect(disposition.safeToResumeOrDeploy).toBe(false);
      expect(readFileSync(join(home, 'event-intelligence', 'mcp-client-states.jsonl'))).toEqual(
        before,
      );
      writeLegacyWatch(home, receipt.id);
      const matched = reconcileLegacyReceipts(home);
      expect(matched.matchedTurns).toBe(1);
      expect(matched.missingTurns).toEqual([]);
      writeLegacyWatch(home, 'missing-turn');
      const missing = reconcileLegacyReceipts(home);
      expect(missing.missingTurns).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stages a paused candidate, refuses activation without --yes, then activates and rolls back', async () => {
    const root = tempRoot('muffin-ei-home-stage-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const backup = join(root, 'backup');
    const staged = join(root, 'staged');
    runInit({ home, apiKey: 'sk-legacy-stage-never-used' });
    const runtime = buildRuntime(home, workspace);
    runtime.deps.turns.create({
      id: 'legacy-host-receipt',
      principal: { kind: 'system', source: 'automation' },
      tenant: 'host',
      surface: 'cli',
      sessionId: 'owner',
      providerLease: {
        model: runtime.deps.model,
        checkpoint: [
          {
            role: 'user',
            origin: 'owner',
            content: [{ type: 'text', text: 'legacy wake' }],
          },
        ],
      },
      taint: 3,
      counters: {
        iterations: 0,
        recoveriesUsed: 0,
        transportRetriesLeft: 10,
        truncationsUsed: 0,
        toolCallsMade: 0,
        nudgedForCompletion: false,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        spentUsd: 0,
        resumes: 0,
        contextBuilt: true,
        activeModelMs: 0,
      },
      replyTo: { channel: 'cli' },
    });
    runtime.close();
    writeLegacyWatch(home, 'legacy-host-receipt');
    const original = readFileSync(join(home, 'event-intelligence', 'triggers.jsonl'), 'utf8');
    backupWholeHome(home, backup);

    try {
      const manifest = await stageLegacyHomePaused({
        home,
        targetDir: staged,
        backupDir: backup,
        approvalId: 'legacy-home-test-approval',
        ownerPrincipalId: 'muffin:legacy-home-test',
        tenantId: 'host',
      });
      expect(manifest.safeToResumeOrDeploy).toBe(false);
      expect(manifest.allWatchesPaused).toBe(true);
      expect(manifest.oldReceiptsImported).toBe(false);
      expect(readFileSync(join(home, 'event-intelligence', 'triggers.jsonl'), 'utf8')).toBe(
        original,
      );
      expect(() =>
        activatePausedLegacyHome({ home, stagedDir: staged, backupDir: backup, yes: false }),
      ).toThrow(/pass --yes/);
      const activated = activatePausedLegacyHome({
        home,
        stagedDir: staged,
        backupDir: backup,
        yes: true,
      });
      expect(existsSync(activated.archivedStore)).toBe(true);
      expect(existsSync(join(home, 'event-intelligence', 'legacy-recovery-quarantine.json'))).toBe(
        true,
      );
      expect(activated.launchdWarning).toContain(String(EXIT_PERMANENT));
      writeFileSync(join(home, 'event-intelligence', 'triggers.jsonl'), 'mutated\n');
      rollbackWholeHome({ home, backupDir: backup, yes: true });
      expect(readFileSync(join(home, 'event-intelligence', 'triggers.jsonl'), 'utf8')).toBe(
        original,
      );
      expect(launchdPermanentExitWarning()).toContain('launchd');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
