import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { buildRuntime } from '../agent/runtime.js';
import { SCHEDULED_DELIVERY_VERSION } from '../agent/scheduler-run.js';
import { TelegramApi } from '../connectors/telegram/api.js';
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
// at an identified boundary, keeping the process time zone out of the decision.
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
  writeSecret('discord_token', 'discord-fixture', home, 'home');
  const config = loadConfig(home);
  saveConfig(
    {
      ...config,
      surfaces: {
        ...config.surfaces,
        enabled: [channel.startsWith('discord') ? 'discord' : 'telegram'],
        discord: { ownerUserId: '777777' },
        telegram: { ownerUserId: 7, ownerChatId: 7, apiBase: 'https://fixture.invalid' },
      },
    },
    home,
  );
  const runtime = buildRuntime(home, home);
  const write = vi.fn(() => 'written');
  const surfaces = connectSurfaces(
    runtime,
    home,
    new ModelLane(),
    write,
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
  const outbound = vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/users/@me/channels')) return Response.json({ id: '666666' });
    if (String(url).endsWith('/messages'))
      return Response.json({ id: '888888', channel_id: '666666' });
    return Response.json({ ok: true, result: { message_id: 23 } });
  });
  vi.stubGlobal('fetch', outbound);
  return {
    home,
    runtime,
    outbound,
    write,
    delivery: () => runtime.deps.turns.get(id)?.delivery,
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

function onClaim(channel: string, advance: (home: string) => void) {
  const fixture = setup({ channel });
  const { db } = fixture.runtime;
  const when = channel.startsWith('telegram')
    ? "status ON telegram_delivery_parts WHEN NEW.status = 'attempting'"
    : "delivery ON turns WHEN NEW.delivery = 'possibly_sent'";
  db.function('step_on_claim', () => {
    advance(fixture.home);
    return 1;
  });
  db.exec(`CREATE TEMP TRIGGER step_claim AFTER UPDATE OF ${when}
           BEGIN SELECT step_on_claim(); END`);
  return fixture;
}

for (const channel of [
  'discord',
  'discord:666666',
  'telegram',
  'telegram:7',
  'telegram:8',
  'telegram:-100#12',
]) {
  const discord = channel.startsWith('discord');
  it.each(['disable', 'rebind', 'rotate'])(
    `stops a routine on ${channel} when the binding changes during the claim (%s)`,
    async (change) => {
      const revoke = vi.fn((home: string) => {
        if (change === 'rotate') {
          writeSecret(discord ? 'discord_token' : 'telegram_token', '001:rotated', home, 'home');
          return;
        }
        const config = loadConfig(home);
        if (change === 'disable') config.surfaces.enabled = ['cli'];
        else if (discord) config.surfaces.discord = { ownerUserId: '777778' };
        else
          config.surfaces.telegram = {
            ...config.surfaces.telegram,
            ownerUserId: 9,
            ownerChatId: 9,
          };
        saveConfig(config, home);
      });
      const { outbound, deliver, delivery, journal, silent } = onClaim(channel, revoke);
      expect(await deliver()).toMatchObject({ delivered: false });
      expect(revoke).toHaveBeenCalledOnce();
      expect(silent()).toBe(false);
      if (discord) expect(delivery()).toBe('possibly_sent');
      else expect(journal()).toEqual(['pending']);
      const next = await deliver();
      expect(next).toMatchObject({ delivered: false });
      if (!discord) expect(next).not.toHaveProperty('status', 'deferred');
      expect(outbound).toHaveBeenCalledTimes(channel === 'discord' ? 1 : 0);
      if (channel === 'discord')
        expect(outbound.mock.calls[0]?.[0]).toContain('/users/@me/channels');
    },
  );
}

it('refuses a stale Telegram endpoint before a fallback without exposing the answer', async () => {
  const { home, outbound, deliver, journal } = setup({ channel: 'telegram:8' });
  outbound.mockImplementationOnce(async () => {
    const config = loadConfig(home);
    config.surfaces.telegram = { ...config.surfaces.telegram, apiBase: 'https://other.invalid' };
    saveConfig(config, home);
    return rejection(400);
  });
  expect(await deliver()).toMatchObject({ delivered: false });
  expect(journal()).toEqual(['rejected', 'pending']);
  expect(outbound).toHaveBeenCalledOnce();
});

it.each([200, 502])(
  'preserves an in-flight Telegram send across revocation (HTTP %i)',
  async (status) => {
    const { home, outbound, deliver, recover, journal } = setup();
    let concurrent: Awaited<ReturnType<typeof deliver>> | undefined;
    outbound.mockImplementationOnce(async () => {
      const config = loadConfig(home);
      config.surfaces.enabled = ['cli'];
      saveConfig(config, home);
      concurrent = await deliver();
      return status === 200
        ? Response.json({ ok: true, result: { message_id: 25 } })
        : rejection(status);
    });
    const result = await deliver();
    expect(concurrent).toMatchObject({ delivered: false, status: 'deferred' });
    expect(result).toMatchObject(
      status === 200 ? { delivered: true } : { status: 'possibly_sent' },
    );
    expect(journal()).toEqual([status === 200 ? 'sent' : 'possibly_sent']);
    expect(await recover()).toBe(status === 200 ? undefined : 'possibly_sent');
    expect(outbound).toHaveBeenCalledOnce();
  },
);

it('does not resume a partially delivered Telegram answer after revocation', async () => {
  const { home, outbound, deliver, recover, journal } = setup({ channel: 'telegram:8' });
  outbound.mockResolvedValueOnce(rejection(400)).mockImplementationOnce(async () => {
    const config = loadConfig(home);
    config.surfaces.enabled = ['cli'];
    saveConfig(config, home);
    return Response.json({ ok: true, result: { message_id: 24 } });
  });
  expect(await deliver('x'.repeat(4500))).toMatchObject({ delivered: false });
  expect(await recover()).toBe('possibly_sent');
  expect(journal()).toEqual(['rejected', 'sent', 'pending']);
  expect(outbound).toHaveBeenCalledTimes(2);
});

it.each(['cli', 'discord', 'discord:666666', 'telegram:7'])(
  'checks the date after the SQLite claim on %s and records that no message started',
  async (channel) => {
    const advance = vi.fn(() => vi.setSystemTime(midnight));
    const { outbound, write, deliver, recover, journal, silent, delivery } = onClaim(
      channel,
      advance,
    );
    const sendRich = vi.spyOn(TelegramApi.prototype, 'sendRichMessage');
    onTestFinished(() => {
      sendRich.mockRestore();
    });
    const result = await deliver();
    expect(advance).toHaveBeenCalledOnce();
    expect(sendRich).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    // Opening the owner's DM may precede the claim. Sending text may not.
    expect(outbound).toHaveBeenCalledTimes(channel === 'discord' ? 1 : 0);
    if (channel === 'discord') expect(outbound.mock.calls[0]?.[0]).toContain('/users/@me/channels');
    expect(result).toMatchObject({ delivered: false, silent: true });
    expect(delivery()).toBe('pending');
    expect(silent()).toBe(true);
    if (channel === 'telegram:7') expect(journal()).toEqual(['pending']);
    expect(await recover()).toBe('silent');
    expect(write).not.toHaveBeenCalled();
    expect(outbound).toHaveBeenCalledTimes(channel === 'discord' ? 1 : 0);
  },
);

it.each(['cli', 'discord', 'discord:666666', 'telegram:7'])(
  'still sends after an SQLite claim on %s just before midnight',
  async (channel) => {
    const advance = vi.fn(() => vi.setSystemTime(new Date(midnight.getTime() - 1)));
    const { outbound, write, deliver, silent } = onClaim(channel, advance);
    expect(await deliver()).toEqual({ delivered: true });
    expect(advance).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledTimes(channel === 'cli' ? 1 : 0);
    expect(outbound).toHaveBeenCalledTimes(channel === 'discord' ? 2 : channel === 'cli' ? 0 : 1);
    expect(silent()).toBe(false);
  },
);

it('rechecks the date after Telegram reads the private destination from disk', async () => {
  const { runtime, outbound, deliver, journal, silent } = setup();
  const owner = runtime.deps.workMessageOwner;
  if (!owner) throw new Error('Missing private destination lookup');
  runtime.deps.workMessageOwner = () => {
    const binding = owner();
    const claimed = runtime.db
      .prepare("SELECT 1 FROM telegram_delivery_parts WHERE status = 'attempting'")
      .get();
    if (claimed) vi.setSystemTime(midnight);
    return binding;
  };
  expect(await deliver()).toMatchObject({ delivered: false, silent: true });
  expect(outbound).not.toHaveBeenCalled();
  expect(journal()).toEqual(['pending']);
  expect(silent()).toBe(true);
});

it.each(['cli', 'discord:666666', 'telegram:7'])(
  'keeps an uncertain result when the unstarted %s attempt cannot be released',
  async (channel) => {
    const { runtime, deliver, outbound, write, delivery, silent, journal } = onClaim(channel, () =>
      vi.setSystemTime(midnight),
    );
    runtime.db.exec(
      channel === 'telegram:7'
        ? `CREATE TEMP TRIGGER fail_release BEFORE UPDATE OF status ON telegram_delivery_parts
         WHEN OLD.status = 'attempting' AND NEW.status = 'pending'
         BEGIN SELECT RAISE(ABORT, 'no release'); END`
        : `CREATE TEMP TRIGGER fail_silence BEFORE UPDATE OF silent ON job_fires
         BEGIN SELECT RAISE(ABORT, 'no silence'); END`,
    );
    expect(await deliver()).toMatchObject({ delivered: false, status: 'possibly_sent' });
    expect(silent()).toBe(false);
    if (channel === 'telegram:7') expect(journal()).toEqual(['attempting']);
    else expect(delivery()).toBe('possibly_sent');
    expect(outbound).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  },
);

it.each(['discord:666666', 'telegram:7'])(
  'does not release a changed claim on %s',
  async (channel) => {
    const { runtime, deliver, outbound, delivery, silent, journal } = onClaim(channel, () =>
      vi.setSystemTime(midnight),
    );
    runtime.db.exec(
      channel === 'telegram:7'
        ? `CREATE TEMP TRIGGER changed AFTER UPDATE OF status ON telegram_delivery_parts
         WHEN NEW.status = 'attempting'
         BEGIN UPDATE telegram_delivery_parts SET attempt_id = 'other' WHERE turn_id = NEW.turn_id; END`
        : `CREATE TEMP TRIGGER changed AFTER UPDATE OF delivery ON turns
         WHEN NEW.delivery = 'possibly_sent'
         BEGIN UPDATE turns SET updated_at = '2027-03-28T22:00:00.001Z' WHERE id = NEW.id; END`,
    );
    expect(await deliver()).toMatchObject({ delivered: false, status: 'possibly_sent' });
    expect(silent()).toBe(false);
    if (channel === 'telegram:7') expect(journal()).toEqual(['attempting']);
    else expect(delivery()).toBe('possibly_sent');
    expect(outbound).not.toHaveBeenCalled();
  },
);

it('releases only the unstarted last Telegram part when a claim crosses midnight', async () => {
  let claims = 0;
  const { outbound, deliver, recover, journal, silent } = onClaim('telegram:8', () => {
    if (++claims === 3) vi.setSystemTime(midnight);
  });
  outbound.mockResolvedValueOnce(rejection(400));
  expect(await deliver('x'.repeat(4500))).toMatchObject({
    delivered: false,
    status: 'possibly_sent',
  });
  expect(await recover()).toBe('possibly_sent');
  expect(journal()).toEqual(['rejected', 'sent', 'pending']);
  expect(silent()).toBe(false);
  expect(outbound).toHaveBeenCalledTimes(2);
});
