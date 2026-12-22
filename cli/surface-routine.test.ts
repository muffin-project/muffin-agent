import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { buildRuntime } from '../agent/runtime.js';
import { SCHEDULED_DELIVERY_VERSION } from '../agent/scheduler-run.js';
import { loadConfig, saveConfig, writeSecret } from '../core/config/config.js';
import { ModelLane } from '../core/turns/model-lane.js';
import type { TurnOutcome } from '../core/turns/store.js';
import { runInit } from './init.js';
import { connectSurfaces } from './surface.js';

const midnight = new Date('2027-03-28T22:00:00Z');
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Real Work, fire, connector, HTTP client and journal. Step Rome's clock only
// after a specific request, keeping the process time zone out of the decision.
function setup({
  channel = 'telegram:7',
  oncePerLocalDay = true,
  outcome = 'answered',
}: {
  channel?: string;
  oncePerLocalDay?: boolean;
  outcome?: TurnOutcome;
} = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-03-28T21:30:00Z'));
  const home = mkdtempSync(join(tmpdir(), 'muffin-routine-'));
  runInit({ home, apiKey: 'fixture' });
  writeSecret('telegram_token', '000:fixture', home, 'home');
  const config = loadConfig(home);
  saveConfig(
    {
      ...config,
      surfaces: {
        ...config.surfaces,
        enabled: ['telegram'],
        telegram: { ownerUserId: 7, ownerChatId: 7, apiBase: 'https://fixture.invalid' },
      },
    },
    home,
  );
  const runtime = buildRuntime(home, home);
  const surfaces = connectSurfaces(
    runtime,
    home,
    new ModelLane(),
    () => {},
    undefined,
    () => {},
    () => ({ pid: 4242 }),
  );
  onTestFinished(async () => {
    await surfaces.stop();
    runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const job = runtime.jobs.add({
    channel,
    cron: '59 23 * * *',
    timezone: 'Europe/Rome',
    oncePerLocalDay,
    goal: 'Lezione.',
  });
  vi.setSystemTime(new Date('2027-03-28T21:59:15Z'));
  const slot = job.nextFireAt.toISOString();
  runtime.jobFires.claim(job.id, slot);
  const id = runtime.jobFires.bind(job.id, slot, 'scheduled');
  const turn = runtime.deps.turns.create({
    id,
    principal: { kind: 'system', source: 'scheduler' },
    tenant: 'host',
    surface: channel,
    jobId: job.id,
    sessionId: 'fixture',
    providerLease: { model: 'fixture', checkpoint: [] },
    taint: 0,
    counters: {
      iterations: 1,
      recoveriesUsed: 0,
      transportRetriesLeft: 2,
      truncationsUsed: 0,
      toolCallsMade: 0,
      nudgedForCompletion: false,
      spentUsd: 0,
      resumes: 0,
      contextBuilt: true,
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    replyTo: { channel, scheduledDeliveryVersion: SCHEDULED_DELIVERY_VERSION },
  });
  expect(
    runtime.deps.turns.finish(
      id,
      { outcome, messages: [], taint: 0, counters: turn.counters },
      turn.claimToken,
    ),
  ).toBe(true);
  const outbound = vi.fn<typeof fetch>(async () =>
    Response.json({ ok: true, result: { message_id: 23 } }),
  );
  vi.stubGlobal('fetch', outbound);
  return {
    outbound,
    deliver: (text = 'Lezione.') => surfaces.deliverToChannel(channel, text, { id }),
    recover: () => {
      const current = runtime.deps.turns.get(id);
      if (!current) throw new Error('Missing scheduled Work');
      return surfaces.deliver(current, 'Lezione.', true);
    },
    silent: () => runtime.jobFires.get(job.id, slot)?.silent,
    journal: () =>
      runtime.db
        .prepare('SELECT status FROM telegram_delivery_parts WHERE turn_id = ? ORDER BY part_index')
        .pluck()
        .all(id),
  };
}

function rejection(status: number) {
  return Response.json(
    { ok: false, error_code: status, description: 'rejected', parameters: { retry_after: 0 } },
    { status },
  );
}

it.each([true, false])(
  'allows a definite 429 retry for an eligible answer (daily %s)',
  async (daily) => {
    const { outbound, deliver, journal } = setup({ oncePerLocalDay: daily });
    outbound.mockImplementationOnce(async () => {
      if (!daily) vi.setSystemTime(midnight);
      return rejection(429);
    });
    expect(await deliver()).toEqual({ delivered: true });
    expect(outbound).toHaveBeenCalledTimes(2);
    expect(outbound.mock.calls[0]?.[0]).toContain('/sendRichMessage');
    expect(outbound.mock.calls[1]?.[1]?.body).toEqual(outbound.mock.calls[0]?.[1]?.body);
    expect(journal()).toEqual(['sent']);
  },
);

it('silences a legacy topic retry after midnight even on the recovered Work lane', async () => {
  const { outbound, recover, journal, silent } = setup({ channel: 'telegram:-100#12' });
  outbound.mockResolvedValueOnce(rejection(400)).mockImplementationOnce(async () => {
    vi.setSystemTime(midnight);
    return rejection(429);
  });
  expect(await recover()).toBe('silent');
  expect(journal()).toEqual(['rejected', 'rejected']);
  expect(silent()).toBe(true);
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(outbound.mock.calls[1]?.[0]).toContain('/sendMessage');
  expect(outbound.mock.calls[1]?.[1]?.redirect).toBe('error');
});

it('preserves a partial delivery when a registered private route crosses midnight between chunks', async () => {
  const { outbound, deliver, recover, journal, silent } = setup({ channel: 'telegram:8' });
  outbound.mockResolvedValueOnce(rejection(400)).mockImplementationOnce(async () => {
    vi.setSystemTime(midnight);
    return Response.json({ ok: true, result: { message_id: 24 } });
  });
  expect(await deliver('x'.repeat(4500))).toMatchObject({
    delivered: false,
    status: 'possibly_sent',
  });
  expect(await recover()).toBe('possibly_sent');
  expect(journal()).toEqual(['rejected', 'sent', 'pending']);
  expect(silent()).toBe(false);
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(outbound.mock.calls[1]?.[0]).toContain('/sendMessage');
});

it.each([502, 429])(
  'does not retry or silence an ambiguous HTTP %i after midnight',
  async (status) => {
    const { outbound, deliver, recover, silent, journal } = setup();
    outbound.mockImplementationOnce(async () => {
      vi.setSystemTime(midnight);
      return Response.json({ ok: false, description: 'unknown' }, { status });
    });
    expect(await deliver()).toMatchObject({ delivered: false, status: 'possibly_sent' });
    expect(await recover()).toBe('possibly_sent');
    expect(journal()).toEqual(['possibly_sent']);
    expect(silent()).toBe(false);
    expect(outbound).toHaveBeenCalledTimes(1);
  },
);

it('keeps the result of a confirmed send that returned after midnight', async () => {
  const { outbound, deliver, recover, silent, journal } = setup();
  outbound.mockImplementationOnce(async () => {
    vi.setSystemTime(midnight);
    return Response.json({ ok: true, result: { message_id: 25 } });
  });
  expect(await deliver()).toEqual({ delivered: true });
  expect(await recover()).toBeUndefined();
  expect(journal()).toEqual(['sent']);
  expect(silent()).toBe(false);
  expect(outbound).toHaveBeenCalledTimes(1);
});

it.each(['ask', 'error'] as const)('still delivers %s after midnight', async (outcome) => {
  const { outbound, deliver, silent } = setup({ outcome });
  vi.setSystemTime(midnight);
  expect(await deliver()).toEqual({ delivered: true });
  expect(silent()).toBe(false);
  expect(outbound).toHaveBeenCalledTimes(1);
});
