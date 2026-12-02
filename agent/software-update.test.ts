import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runInit } from '../cli/init.js';
import {
  isSoftwareUpdateSummary,
  markSoftwareUpdateActivated,
  prepareSoftwareUpdate,
  readSoftwareUpdateIntent,
  scanActivatedSoftwareUpdates,
  UPDATE_WITHOUT_DETAILS,
} from '../core/gateway/software-update.js';
import type { LoopDeps } from './loop.js';
import type { ChatCall } from './providers/types.js';
import { buildRuntime } from './runtime.js';
import { deliverSoftwareUpdateSummary, enqueueSoftwareUpdateSummary } from './software-update.js';
import { makeLaneRunner } from './turn-lane.js';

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

const example =
  'Ora Muffin riprende un aggiornamento interrotto senza rifare il lavoro già concluso.';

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
    const deps: LoopDeps = {
      ...runtime.deps,
      prepareTurn: undefined,
      budgetExhausted: () => true,
      provider: {
        kind: 'openai-compat',
        async chat() {
          throw new Error('there is no model call for a deterministic update confirmation');
        },
      },
    };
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
        deps,
      ),
    ).toBe('queued');
    const row = runtime.db.prepare('SELECT id FROM turns').get() as { id: string };
    const notices: string[] = [];
    const run = makeLaneRunner(deps, async (turn, text) =>
      deliverSoftwareUpdateSummary(
        deps.turns,
        turn.id,
        'telegram',
        text,
        async (_channel, sent) => {
          notices.push(sent);
          return { delivered: true };
        },
      ),
    );
    expect(await run(row.id)).toEqual({ stopped: 'answered' });
    expect(notices).toEqual([UPDATE_WITHOUT_DETAILS]);
    expect(deps.turns.get(row.id)).toMatchObject({ delivery: 'sent', counters: { iterations: 0 } });
    expect(await run(row.id)).toEqual({ refused: 'delivery already reconciled' });
  } finally {
    runtime.close();
  }
});

it('retains older activated receipts after a newer install and refuses another Home’s receipt directory', () => {
  const { home } = fixture();
  const next = 'c'.repeat(40);
  for (const [from, to] of [
    [previous, current],
    [current, next],
  ] as const) {
    prepareSoftwareUpdate(home, {
      previous: from,
      current: to,
      channel: 'dev',
      count: 1,
      subjects: [example],
    });
    const intent = readSoftwareUpdateIntent(home, from, to);
    if (intent === null) throw new Error('test intent missing');
    markSoftwareUpdateActivated(home, intent, now);
  }
  const unbooted = 'd'.repeat(40);
  prepareSoftwareUpdate(home, {
    previous: next,
    current: unbooted,
    channel: 'dev',
    count: 1,
    subjects: [example],
  });
  expect(scanActivatedSoftwareUpdates(home, null).receipts.map((row) => row.current)).toEqual([
    current,
    next,
  ]);

  const other = fixture().home;
  symlinkSync(join(home, 'software-updates'), join(other, 'software-updates'));
  expect(() => scanActivatedSoftwareUpdates(other, null)).toThrow('non privato');
  expect(() => readSoftwareUpdateIntent(other, previous, current)).toThrow('non privato');
});

it.each(['sent', 'possibly_sent'] as const)(
  'renders without memory or tools and recovers private delivery as %s without replay',
  async (delivery) => {
    const { home, cwd } = fixture();
    const first = buildRuntime(home, cwd);
    const calls: ChatCall[] = [];
    let turnId: string;
    const intent = {
      previous,
      current,
      channel: 'main' as const,
      count: 1,
      subjects: [example],
      activatedAt: now.toISOString(),
    };
    try {
      const deps: LoopDeps = {
        ...first.deps,
        prepareTurn: undefined,
        memory: new Proxy(
          {},
          {
            get: () => {
              throw new Error('memory accessed');
            },
          },
        ) as NonNullable<LoopDeps['memory']>,
        istanza: () => {
          throw new Error('instance context accessed');
        },
        provider: {
          kind: 'openai-compat',
          async chat(request) {
            calls.push(request);
            return {
              text: example,
              toolCalls: [],
              stopReason: 'end',
              usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
              model: deps.model,
            };
          },
        },
      };
      expect(await enqueueSoftwareUpdateSummary(intent, 'discord', () => true, deps)).toBe(
        'queued',
      );
      const row = first.db.prepare('SELECT id FROM turns').get() as { id: string };
      turnId = row.id;
      const renderWhileUnpaired = makeLaneRunner(deps, async () => 'deferred');
      expect(await renderWhileUnpaired(turnId)).toEqual({ stopped: 'answered' });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.tools?.length ?? 0).toBe(0);
      expect(JSON.stringify(calls[0]?.system)).toContain(
        'Summarize only the supplied release evidence',
      );
      expect(first.deps.turns.pendingSoftwareUpdateDelivery()?.id).toBe(turnId);
    } finally {
      first.close();
    }

    const second = buildRuntime(home, cwd);
    try {
      const pending = second.deps.turns.pendingSoftwareUpdateDelivery();
      expect(pending?.id).toBe(turnId);
      let attempts = 0;
      const recover = makeLaneRunner(second.deps, (row, text) =>
        deliverSoftwareUpdateSummary(
          second.deps.turns,
          row.id,
          'telegram',
          text,
          async (channel, sent) => {
            attempts += 1;
            expect(channel).toBe('telegram');
            expect(sent).toBe(example);
            expect(second.deps.turns.get(row.id)?.delivery).toBe('possibly_sent');
            if (delivery === 'possibly_sent') throw new Error('transport response was lost');
            return { delivered: true };
          },
        ),
      );
      expect(await recover(turnId)).toEqual({ stopped: 'answered' });
      expect(second.deps.turns.get(turnId)?.replyTo).toEqual({ channel: 'telegram' });
      expect(second.deps.turns.get(turnId)?.delivery).toBe(delivery);
      expect(second.deps.turns.pendingSoftwareUpdateDelivery()).toBeNull();
      expect(await recover(turnId)).toEqual({ refused: 'delivery already reconciled' });
      expect(
        await deliverSoftwareUpdateSummary(
          second.deps.turns,
          turnId,
          'discord',
          example,
          async () => {
            throw new Error('a second delivery must never be attempted');
          },
        ),
      ).toBe('deferred');
      expect(second.deps.turns.get(turnId)?.delivery).toBe(delivery);
      expect(attempts).toBe(1);
    } finally {
      second.close();
    }
  },
);
