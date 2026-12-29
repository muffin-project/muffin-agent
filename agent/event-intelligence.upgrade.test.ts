import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  attachEventIntelligence,
  createMuffinEventIntelligence,
  type EventWakePort,
} from './event-intelligence.js';
import { isEventIntelligenceLegacyStartupRefusal } from './event-intelligence-startup.js';
import type { LoopDeps, RegisteredTool } from './loop.js';

// Safety-only negative control. Hand-written JSONL is not a 0.11.0-produced
// Home and is not a live migration. The compiled-package proof lives in
// event-intelligence.legacy-home.test.ts.
describe('Event Intelligence historical stored-state refusal', () => {
  it('does not change an unmarked populated Home or fabricate a v1 marker', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-ei-upgrade-block-'));
    const dataDir = join(home, 'event-intelligence');
    mkdirSync(dataDir);

    const triggerBytes = `${JSON.stringify({
      triggerId: 'legacy-watch',
      version: '1',
      clauses: [{ id: 'a', event: 'legacy.changed', where: [], arguments: {} }],
      pattern: { version: '2', root: { kind: 'event', ref: 'a' } },
      withinMs: 60000,
    })}\n`;
    const receiptBytes = `${JSON.stringify({
      wakeId: 'legacy-wake',
      triggerId: 'legacy-watch',
      matchId: 'legacy-match',
      runtime: 'muffin',
      status: 'delivered',
      runtimeReceiptId: 'legacy-host-receipt',
    })}\n`;

    const triggerFile = join(dataDir, 'triggers.jsonl');
    const receiptFile = join(dataDir, 'wake-deliveries.jsonl');
    writeFileSync(triggerFile, triggerBytes);
    writeFileSync(receiptFile, receiptBytes);

    const port: EventWakePort = {
      source: () => null,
      has: () => false,
      openSession: (id) => ({ id, file: join(home, 'stub-session.jsonl') }),
      enqueue: () => {
        throw new Error('No wake may execute during upgrade preflight');
      },
    };

    try {
      await expect(createMuffinEventIntelligence([], home, port)).rejects.toSatisfy(
        isEventIntelligenceLegacyStartupRefusal,
      );
      expect(readFileSync(triggerFile, 'utf8')).toBe(triggerBytes);
      expect(readFileSync(receiptFile, 'utf8')).toBe(receiptBytes);
      expect(existsSync(join(dataDir, 'pattern-v2-signature-contract.json'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

function stubRuntime(home: string) {
  const registered: RegisteredTool[] = [];
  return {
    registered,
    runtime: {
      deps: {
        turns: { get: () => null },
        sessions: { open: (id: string) => ({ id, file: join(home, `${id}.jsonl`) }) },
      } as unknown as LoopDeps,
      register: (tool: RegisteredTool) => registered.push(tool),
      onClose: () => {},
    },
  };
}

async function directorySnapshot(dataDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dataDir)).sort()) {
    out[name] = await readFile(join(dataDir, name), 'utf8');
  }
  return out;
}

describe('Event Intelligence pre-open refusal for markerless leftovers', () => {
  it('refuses a cursor-only legacy store before open and leaves EI bytes unchanged', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-ei-cursor-only-'));
    const dataDir = join(home, 'event-intelligence');
    mkdirSync(dataDir);
    const cursorBytes = `${JSON.stringify({
      connectionId: 'demo',
      cursor: 'legacy-cursor-1',
    })}\n`;
    writeFileSync(join(dataDir, 'mcp-client-states.jsonl'), cursorBytes);
    const before = await directorySnapshot(dataDir);
    const { runtime, registered } = stubRuntime(home);

    try {
      await expect(attachEventIntelligence(runtime, [], home)).rejects.toSatisfy(
        isEventIntelligenceLegacyStartupRefusal,
      );
      expect(registered).toEqual([]);
      expect(await directorySnapshot(dataDir)).toEqual(before);
      expect(existsSync(join(dataDir, 'pattern-v2-signature-contract.json'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses an empty-watch legacy store before open and leaves EI bytes unchanged', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-ei-empty-watch-'));
    const dataDir = join(home, 'event-intelligence');
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, 'triggers.jsonl'), '');
    writeFileSync(join(dataDir, 'wake-deliveries.jsonl'), '');
    const before = await directorySnapshot(dataDir);
    const { runtime, registered } = stubRuntime(home);

    try {
      await expect(attachEventIntelligence(runtime, [], home)).rejects.toSatisfy(
        isEventIntelligenceLegacyStartupRefusal,
      );
      expect(registered).toEqual([]);
      expect(await directorySnapshot(dataDir)).toEqual(before);
      expect(existsSync(join(dataDir, 'pattern-v2-signature-contract.json'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses an empty markerless Event Intelligence directory before open', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-ei-empty-dir-'));
    const dataDir = join(home, 'event-intelligence');
    mkdirSync(dataDir);
    const { runtime, registered } = stubRuntime(home);

    try {
      await expect(attachEventIntelligence(runtime, [], home)).rejects.toSatisfy(
        isEventIntelligenceLegacyStartupRefusal,
      );
      expect(registered).toEqual([]);
      expect(await directorySnapshot(dataDir)).toEqual({});
      expect(existsSync(join(dataDir, 'pattern-v2-signature-contract.json'))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('still opens a fresh Home that has no Event Intelligence directory yet', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muffin-ei-fresh-open-'));
    const { runtime } = stubRuntime(home);
    try {
      const report = await attachEventIntelligence(runtime, [], home);
      expect(report.some((line) => line.includes('event-intelligence'))).toBe(true);
      expect(
        existsSync(join(home, 'event-intelligence', 'pattern-v2-signature-contract.json')),
      ).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
