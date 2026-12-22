import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { buildRuntime } from '../agent/runtime.js';
import { makeJobRunner, SCHEDULED_DELIVERY_VERSION } from '../agent/scheduler-run.js';
import { makeLaneRunner } from '../agent/turn-lane.js';
import { TelegramApi } from '../connectors/telegram/api.js';
import { TelegramDeliveryStore } from '../connectors/telegram/delivery.js';
import { loadConfig, saveConfig, writeSecret } from '../core/config/config.js';
import { Scheduler } from '../core/scheduler/scheduler.js';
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
function gateway(channel: string, oncePerLocalDay: boolean) {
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
  const write = vi.fn(() => 'written');
  const open = () => {
    const runtime = buildRuntime(home, home);
    const surfaces = connectSurfaces(
      runtime,
      home,
      new ModelLane(),
      write,
      undefined,
      () => {},
      () => ({ pid: 4242 }),
    );
    return { runtime, surfaces };
  };
  let { runtime, surfaces } = open();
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
  const outbound = vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/users/@me/channels')) return Response.json({ id: '666666' });
    if (String(url).endsWith('/messages'))
      return Response.json({ id: '888888', channel_id: '666666' });
    return Response.json({ ok: true, result: { message_id: 23 } });
  });
  vi.stubGlobal('fetch', outbound);
  return {
    open,
    home,
    job,
    outbound,
    write,
    get runtime() {
      return runtime;
    },
    get surfaces() {
      return surfaces;
    },
    async restart() {
      await surfaces.stop();
      runtime.close();
      ({ runtime, surfaces } = open());
    },
  };
}

function setup({
  channel = 'telegram:7',
  oncePerLocalDay = true,
  outcome = 'answered',
}: {
  channel?: string;
  oncePerLocalDay?: boolean;
  outcome?: TurnOutcome;
} = {}) {
  const { home, runtime, job, surfaces, outbound, write } = gateway(channel, oncePerLocalDay);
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
    replyTo: {
      channel,
      scheduledDeliveryVersion: SCHEDULED_DELIVERY_VERSION,
      ...(oncePerLocalDay && channel !== 'cli'
        ? { routineOwner: runtime.deps.routineOwner?.(channel) ?? null }
        : {}),
    },
  });
  expect(
    runtime.deps.turns.finish(
      id,
      { outcome, messages: [], taint: 0, counters: turn.counters },
      turn.claimToken,
    ),
  ).toBe(true);
  return {
    home,
    runtime,
    outbound,
    write,
    delivery: () => runtime.deps.turns.get(id)?.delivery,
    deliver: (text = 'Lezione.') => surfaces.deliverToChannel(channel, text, { id }),
    recover: async () => {
      const current = runtime.deps.turns.get(id);
      if (!current) throw new Error('Missing scheduled Work');
      const result = await surfaces.deliver(current, 'Lezione.', true);
      if (typeof result !== 'object') return result;
      const receipt = result.commitReceipt();
      if (!receipt) return 'deferred';
      return receipt.delivered ? undefined : receipt.status;
    },
    silent: () => runtime.jobFires.get(job.id, slot)?.silent,
    journal: () =>
      runtime.db
        .prepare('SELECT status FROM telegram_delivery_parts WHERE turn_id = ? ORDER BY part_index')
        .pluck()
        .all(id),
  };
}

async function answer(app: ReturnType<typeof gateway>, text: string) {
  const { runtime } = app;
  const job = runtime.jobs.get(app.job.id);
  if (!job) throw new Error('Missing daily job');
  const run = makeJobRunner(
    {
      ...runtime.deps,
      provider: {
        kind: 'openai-compat',
        chat: async () => ({
          text,
          toolCalls: [],
          stopReason: 'end',
          model: 'fixture',
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        }),
      },
    },
    runtime.jobFires,
  );
  const result = await run(job, undefined);
  if (!('turnId' in result) || !result.turnId) throw new Error('Missing daily Work');
  const id = result.turnId;
  expect(app.outbound.mock.calls.some(([url]) => String(url).includes('/send'))).toBe(false);
  app.outbound.mockClear();
  expect(result).toMatchObject({ stopped: 'answered' });
  return { job, id };
}

async function handOff(app: ReturnType<typeof gateway>) {
  const { runtime } = app;
  const { job, id } = await answer(app, 'x'.repeat(4500));
  runtime.jobFires.settle(job.id, job.nextFireAt.toISOString());
  runtime.jobs.markRan(job.id, job.nextFireAt);
  const resume = async () => {
    const { runtime, surfaces } = app;
    const pending = runtime.jobFires.pendingScheduledReply();
    if (pending !== id) throw new Error('Missing pending daily answer');
    await makeLaneRunner(runtime.deps, surfaces.deliver)(pending);
    return runtime.deps.turns.get(id)?.delivery;
  };
  return { id, resume };
}

async function consume(
  { runtime, surfaces }: Pick<ReturnType<typeof gateway>, 'runtime' | 'surfaces'>,
  path: 'scheduler' | 'lane',
  id: string,
  events: string[],
  beforeReceipt?: () => Promise<void>,
) {
  if (path === 'lane') {
    const pending = runtime.jobFires.pendingScheduledReply();
    if (pending !== id) throw new Error('Missing daily answer');
    await makeLaneRunner(runtime.deps, async (...args) => {
      const outcome = await surfaces.deliver(...args);
      await beforeReceipt?.();
      return outcome;
    })(pending);
    return;
  }
  const lane = new ModelLane();
  const scheduler = new Scheduler(
    runtime.jobs,
    makeJobRunner(runtime.deps, runtime.jobFires),
    async (...args) => {
      const outcome = await surfaces.deliverToChannel(...args);
      await beforeReceipt?.();
      return outcome;
    },
    undefined,
    (event) => events.push(event.kind),
    undefined,
    undefined,
    (turnId, state) => runtime.deps.turns.delivered(turnId, state),
    lane,
    undefined,
    (job, opts) => runtime.jobFires.settle(job.id, job.nextFireAt.toISOString(), opts),
  );
  scheduler.tick();
  for (let i = 0; i < 8 && lane.busy(); ++i) await new Promise<void>((done) => setImmediate(done));
  if (lane.busy()) throw new Error('Scheduler did not finish');
}

for (const path of ['scheduler', 'lane'] as const) {
  it.each([
    ['late refusal', 200, 'sent'],
    ['late refusal', 502, 'possibly_sent'],
    ['late expiry', 200, 'sent'],
    ['late expiry', 502, 'possibly_sent'],
    ['refusal first', 200, 'failed'],
    ['expiry first', 200, 'pending'],
    ['both expire', 200, 'pending'],
  ] as const)(
    `preserves the winning Discord receipt in the ${path} (%s, HTTP %i)`,
    async (order, code, expected) => {
      const app = gateway('discord', true);
      const { id, job } = await answer(app, 'One lesson.');
      const { runtime, outbound } = app;
      const slot = job.nextFireAt.toISOString();
      if (path === 'lane') {
        runtime.jobFires.settle(job.id, slot);
        runtime.jobs.markRan(job.id, job.nextFireAt);
      }
      const peer = app.open();
      const events: string[] = [];
      const failures = vi.fn(() => 1);
      peer.runtime.db.function('note_failure', failures);
      peer.runtime.db.exec(`CREATE TEMP TRIGGER note_failure AFTER UPDATE OF delivery ON turns
        WHEN NEW.delivery LIKE 'failed:%' BEGIN SELECT note_failure(); END`);
      let lookups = 0;
      let sends = 0;
      const dm = () => Response.json({ id: '666666' });
      const deny = () => Response.json({ message: 'refused' }, { status: 403 });
      outbound.mockImplementation(async (url) => {
        if (String(url).endsWith('/users/@me/channels')) {
          if (++lookups === 1) {
            // A waits for its DM while B processes the very same Work.
            await consume(peer, path, id, events);
            if (order === 'late expiry') vi.setSystemTime(midnight);
            return order === 'late refusal' || order === 'expiry first' ? deny() : dm();
          }
          if (expected === 'pending') vi.setSystemTime(midnight);
          return order === 'refusal first' ? deny() : dm();
        }
        sends++;
        return Response.json({ id: '888888', channel_id: '666666' }, { status: code });
      });
      try {
        await consume(app, path, id, events);
        expect(lookups).toBe(2);
        expect(sends).toBe(expected === 'failed' || expected === 'pending' ? 0 : 1);
        expect(failures).toHaveBeenCalledTimes(expected === 'failed' ? 1 : 0);
        expect(runtime.deps.turns.get(id)?.delivery).toEqual(
          expected === 'failed' ? expect.stringMatching(/^failed:.*403/) : expected,
        );
        expect(runtime.jobFires.get(job.id, slot)?.silent).toBe(expected === 'pending');
        expect(runtime.jobs.get(job.id)?.nextFireAt.toISOString()).toBe('2027-03-29T21:59:00.000Z');
        expect(runtime.jobFires.pendingScheduledReply()).toBeUndefined();
        if (path === 'scheduler') {
          expect(events.filter((event) => event === 'ran')).toHaveLength(1);
          expect(events.includes('delivery_failed')).toBe(expected === 'failed');
        }
      } finally {
        await peer.surfaces.stop();
        peer.runtime.close();
      }
    },
  );
}

for (const path of ['scheduler', 'lane'] as const) {
  it.each([
    'disabled',
    'rejected',
    'confirmed before Work',
    'in flight',
    'uncertain',
    'no peer',
  ] as const)(
    `reconciles a Telegram prefix when the ${path} commits its receipt (%s)`,
    async (mode) => {
      const app = gateway('telegram', true);
      const { id, job } = await answer(app, 'x'.repeat(4500));
      const { home, outbound, runtime } = app;
      const slot = job.nextFireAt.toISOString();
      if (path === 'lane') {
        runtime.jobFires.settle(job.id, slot);
        runtime.jobs.markRan(job.id, job.nextFireAt);
      }
      const events: string[] = [];
      const config = loadConfig(home);
      const parts = () =>
        runtime.db
          .prepare(
            'SELECT status FROM telegram_delivery_parts WHERE turn_id = ? ORDER BY part_index',
          )
          .pluck()
          .all(id);
      outbound.mockResolvedValueOnce(rejection(400)).mockImplementationOnce(async () => {
        if (mode === 'disabled')
          saveConfig({ ...config, surfaces: { ...config.surfaces, enabled: ['cli'] } }, home);
        return Response.json({ ok: true, result: { message_id: 24 } });
      });
      if (mode === 'disabled') await consume(app, path, id, events);
      else outbound.mockResolvedValueOnce(rejection(403));
      if (mode === 'uncertain') outbound.mockResolvedValueOnce(rejection(502));
      let complete: (() => void) | undefined;
      let sending: ReturnType<typeof app.surfaces.deliverToChannel> | undefined;
      if (mode === 'in flight')
        outbound.mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              complete = () => resolve(Response.json({ ok: true, result: { message_id: 25 } }));
            }),
        );

      const peer = app.open();
      const writes: unknown[] = [];
      for (const { db } of [runtime, peer.runtime]) {
        db.function('receipt_write', (state) => writes.push(state));
        db.exec(`CREATE TEMP TRIGGER receipt_write AFTER UPDATE OF delivery ON turns
          BEGIN SELECT receipt_write(NEW.delivery); END`);
      }
      const reader = mode === 'disabled' ? peer : app;
      const sender = mode === 'disabled' ? app : peer;
      try {
        await consume(reader, path, id, events, async () => {
          // Pause after the first reader observed a prefix, before its Work write.
          expect(runtime.deps.turns.get(id)?.delivery).toBe('pending');
          expect(parts()).toEqual([
            'rejected',
            'sent',
            mode === 'disabled' ? 'pending' : 'rejected',
          ]);
          if (mode === 'disabled') saveConfig(config, home);
          if (mode === 'confirmed before Work' || mode === 'in flight') {
            sending = sender.surfaces.deliverToChannel('telegram', 'x'.repeat(4500), {
              id,
              recovered: true,
            });
            if (mode === 'in flight') {
              await new Promise<void>((done) => setImmediate(done));
              expect(parts()).toEqual(['rejected', 'sent', 'attempting']);
            } else expect(await sending).toMatchObject({ delivered: true });
            expect(runtime.deps.turns.get(id)?.delivery).toBe('pending');
          } else if (mode !== 'no peer') await consume(sender, path, id, events);
        });
        if (mode === 'in flight') {
          expect(runtime.deps.turns.get(id)?.delivery).toBe('pending');
          expect(events).toEqual([]);
          if (!complete || !sending) throw new Error('Suffix never started');
          complete();
          expect(await sending).toMatchObject({ delivered: true });
          await consume(sender, path, id, events);
        }
        const uncertain = mode === 'uncertain' || mode === 'no peer';
        expect(runtime.deps.turns.get(id)?.delivery).toBe(uncertain ? 'possibly_sent' : 'sent');
        expect(writes).toEqual([uncertain ? 'possibly_sent' : 'sent']);
        expect(parts()).toEqual([
          'rejected',
          'sent',
          mode === 'no peer' ? 'rejected' : mode === 'uncertain' ? 'possibly_sent' : 'sent',
        ]);
        const lengths = outbound.mock.calls
          .slice(1)
          .map(([, init]) => JSON.parse(String(init?.body)).text.length);
        expect(lengths).toEqual(
          mode === 'disabled' || mode === 'no peer' ? [4096, 404] : [4096, 404, 404],
        );
        expect(runtime.jobFires.pendingScheduledReply()).toBeUndefined();
        expect(runtime.jobs.get(job.id)?.nextFireAt.toISOString()).toBe('2027-03-29T21:59:00.000Z');
        if (path === 'scheduler')
          expect(events).toEqual(uncertain ? ['delivery_uncertain', 'ran'] : ['ran']);
      } finally {
        await peer.surfaces.stop();
        peer.runtime.close();
      }
    },
  );
}

it('does not send a stale Telegram plan if another writer already recorded a refusal', async () => {
  const app = gateway('telegram', true);
  const { id, resume } = await handOff(app);
  const peer = app.open();
  const original = TelegramDeliveryStore.prototype.claim;
  const claim = vi.spyOn(TelegramDeliveryStore.prototype, 'claim').mockImplementationOnce(function (
    this: TelegramDeliveryStore,
    ...args
  ) {
    peer.runtime.deps.turns.delivered(id, 'failed:concurrent refusal');
    return original.apply(this, args);
  });
  try {
    expect(await resume()).toBe('failed:concurrent refusal');
    expect(claim).toHaveBeenCalledOnce();
    expect(app.outbound).not.toHaveBeenCalled();
  } finally {
    claim.mockRestore();
    await peer.surfaces.stop();
    peer.runtime.close();
  }
});

function removeBinding(app: ReturnType<typeof gateway>, id: string) {
  app.runtime.db
    .prepare("UPDATE turns SET reply_to = json_remove(reply_to, '$.routineOwner') WHERE id = ?")
    .run(id);
}

it.each([
  ['disabled', false],
  ['rebound', false],
  ['restored', false],
  ['disabled', true],
  ['rebound', true],
  ['restored', true],
] as const)(
  'reconciles an accepted Telegram prefix after restart (%s, legacy %s)',
  async (change, legacy) => {
    const app = gateway('telegram', true);
    const { id, resume } = await handOff(app);
    const { home, outbound } = app;
    const config = loadConfig(home);
    outbound.mockResolvedValueOnce(rejection(400)).mockImplementationOnce(async () => {
      saveConfig({ ...config, surfaces: { ...config.surfaces, enabled: ['cli'] } }, home);
      return Response.json({ ok: true, result: { message_id: 24 } });
    });
    expect(await resume()).toBe('pending');
    expect(outbound).toHaveBeenCalledTimes(2);
    if (legacy) removeBinding(app, id);
    if (change !== 'disabled') {
      if (change === 'rebound')
        config.surfaces.telegram = { ...config.surfaces.telegram, ownerUserId: 9, ownerChatId: 9 };
      saveConfig(config, home);
    }
    await app.restart();
    const restored = change === 'restored';
    expect(await resume()).toBe(restored ? 'sent' : 'possibly_sent');
    expect(app.runtime.jobFires.pendingScheduledReply()).toBeUndefined();
    expect(outbound).toHaveBeenCalledTimes(restored ? 3 : 2);
    if (restored)
      expect(JSON.parse(String(outbound.mock.calls[2]?.[1]?.body))).toMatchObject({
        chat_id: 7,
        text: 'x'.repeat(404),
      });
    expect(
      app.runtime.db
        .prepare('SELECT status FROM telegram_delivery_parts WHERE turn_id = ? ORDER BY part_index')
        .pluck()
        .all(id),
    ).toEqual(['rejected', 'sent', restored ? 'sent' : 'pending']);
  },
);

it.each(['telegram', 'telegram:7', 'telegram:8', 'telegram:-100#12', 'discord', 'discord:666666'])(
  'refuses a daily answer generated before the %s connector was rebound',
  async (channel) => {
    const app = gateway(channel, true);
    const { id, resume } = await handOff(app);
    const config = loadConfig(app.home);
    config.surfaces.telegram = { ...config.surfaces.telegram, ownerUserId: 9, ownerChatId: 9 };
    config.surfaces.discord = { ownerUserId: '777779' };
    saveConfig(config, app.home);
    await app.restart();
    expect(await resume()).toMatch(/^failed:/);
    expect(app.outbound).not.toHaveBeenCalled();
    expect(app.runtime.jobFires.pendingScheduledReply()).toBeUndefined();
    expect(app.runtime.deps.turns.get(id)?.replyTo?.routineOwner).toBe(
      channel.startsWith('discord') ? 'discord:777777' : 'telegram:7',
    );
    if (channel !== 'telegram' && channel !== 'discord') return;
    // The job still resolves its alias for the next day's fresh Work.
    vi.setSystemTime(new Date('2027-03-29T21:59:15Z'));
    const fresh = await handOff(app);
    expect(await fresh.resume()).toBe('sent');
    expect(JSON.parse(String(app.outbound.mock.calls[0]?.[1]?.body))).toMatchObject(
      channel === 'telegram' ? { chat_id: 9 } : { recipient_id: '777779' },
    );
  },
);

it.each(['telegram', 'discord'])(
  'does not infer an old %s recipient from a new pairing',
  async (channel) => {
    const app = gateway(channel, true);
    const { id, resume } = await handOff(app);
    removeBinding(app, id);
    await app.restart();
    expect(await resume()).toMatch(/^failed:/);
    expect(app.outbound).not.toHaveBeenCalled();
  },
);

it.each(['telegram', 'discord'])(
  'refuses a daily answer opened while %s was disconnected even after restoration',
  async (channel) => {
    const app = gateway(channel, true);
    const config = loadConfig(app.home);
    saveConfig({ ...config, surfaces: { ...config.surfaces, enabled: ['cli'] } }, app.home);
    await app.restart();
    const { id, resume } = await handOff(app);
    expect(app.runtime.deps.turns.get(id)?.replyTo?.routineOwner).toBeNull();
    saveConfig(config, app.home);
    await app.restart();
    expect(await resume()).toMatch(/^failed:/);
    expect(app.outbound).not.toHaveBeenCalled();
  },
);

it.each(['telegram', 'discord'])(
  'keeps a legacy attempt uncertain when %s is offline and no receipt version exists',
  async (channel) => {
    const app = gateway(channel, true);
    const { id, resume } = await handOff(app);
    app.runtime.db
      .prepare('UPDATE turns SET reply_to = ? WHERE id = ?')
      .run(JSON.stringify({ channel }), id);
    const config = loadConfig(app.home);
    saveConfig({ ...config, surfaces: { ...config.surfaces, enabled: ['cli'] } }, app.home);
    await app.restart();
    expect(await resume()).toBe('possibly_sent');
    expect(app.outbound).not.toHaveBeenCalled();
  },
);

it('leaves ordinary Telegram reminders on their existing delivery path', async () => {
  const app = gateway('telegram', false);
  const { id, resume } = await handOff(app);
  expect(app.runtime.deps.turns.get(id)?.replyTo).toEqual({
    channel: 'telegram',
    scheduledDeliveryVersion: SCHEDULED_DELIVERY_VERSION,
  });
  await app.restart();
  expect(await resume()).toBe('sent');
  expect(app.outbound).toHaveBeenCalledOnce();
});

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
    expect(await deliver()).toEqual({
      delivered: true,
      ...(daily ? { commitReceipt: expect.any(Function) } : {}),
    });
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
  expect(await deliver()).toEqual({ delivered: true, commitReceipt: expect.any(Function) });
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
    expect(await deliver()).toEqual({
      delivered: true,
      ...(channel === 'telegram:7' ? { commitReceipt: expect.any(Function) } : {}),
    });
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
