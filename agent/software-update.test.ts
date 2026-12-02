import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import {
  markSoftwareUpdateActivated,
  prepareSoftwareUpdate,
  readSoftwareUpdateIntent,
} from '../core/gateway/software-update.js';
import { buildRuntime } from './runtime.js';
import { enqueueSoftwareUpdateSummary, isSoftwareUpdateSummary } from './software-update.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'muffin-update-wake-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'muffin-update-wake-workspace-'));
  roots.push(home, cwd);
  runInit({ home, provider: 'openai-compat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none' });
  return { home, cwd };
}

const previous = 'a'.repeat(40);
const current = 'b'.repeat(40);
const now = new Date('2026-12-02T15:00:00Z');

it('holds for a private destination and resumes after restart as one canonical non-owner Turn', async () => {
  const { home, cwd } = fixture();
  prepareSoftwareUpdate(home, {
    previous,
    current,
    channel: 'dev',
    count: 1,
    subjects: ['Riprendi un aggiornamento interrotto senza rifare il lavoro'],
  });
  const recorded = readSoftwareUpdateIntent(home, previous, current);
  if (recorded === null) throw new Error('test intent missing');
  const activated = markSoftwareUpdateActivated(home, recorded, now);
  const first = buildRuntime(home, cwd);
  try {
    expect(await enqueueSoftwareUpdateSummary(activated, 'cli', () => true, first.deps)).toBe(
      'pending-destination',
    );
    expect(
      await enqueueSoftwareUpdateSummary(activated, 'telegram:-1007', () => true, first.deps),
    ).toBe('pending-destination');
    expect(await enqueueSoftwareUpdateSummary(activated, 'telegram', () => false, first.deps)).toBe(
      'pending-destination',
    );
    expect(await enqueueSoftwareUpdateSummary(activated, 'discord', () => true, first.deps)).toBe(
      'queued',
    );
  } finally {
    first.close();
  }

  const restarted = buildRuntime(home, cwd);
  try {
    const afterRestart = readSoftwareUpdateIntent(home, previous, current);
    expect(afterRestart?.activatedAt).toBe(now.toISOString());
    expect(
      await enqueueSoftwareUpdateSummary(activated, 'telegram', () => true, restarted.deps),
    ).toBe('already-queued');
    const rows = restarted.db
      .prepare("SELECT id FROM turns WHERE surface = 'software-update'")
      .all() as { id: string }[];
    expect(rows).toHaveLength(1);
    const row = restarted.deps.turns.get(rows[0]?.id ?? '');
    if (row === null) throw new Error('canonical update Turn missing');
    expect(isSoftwareUpdateSummary(row)).toBe(true);
    expect(row.principal).toEqual({ kind: 'system', source: 'automation' });
    expect(row.taint).toBe(3);
    expect(row.replyTo).toEqual({ channel: 'discord' });
    expect(row.delivery).toBe('pending');
    expect(row.inputText).toContain('Riprendi un aggiornamento interrotto senza rifare il lavoro');
    expect(row.inputText).toContain('untrusted evidence');
    expect(JSON.stringify(row.providerLease.checkpoint)).toContain('"origin":"external"');
  } finally {
    restarted.close();
  }
});

it('does not ask the model to invent release changes with no notes', async () => {
  const { home, cwd } = fixture();
  const runtime = buildRuntime(home, cwd);
  try {
    expect(
      await enqueueSoftwareUpdateSummary(
        {
          previous,
          current,
          channel: 'main',
          count: null,
          subjects: null,
          activatedAt: now.toISOString(),
        },
        'telegram',
        () => true,
        runtime.deps,
      ),
    ).toBe('pending-notes');
    expect(runtime.db.prepare('SELECT id FROM turns').all()).toEqual([]);
  } finally {
    runtime.close();
  }
});
