import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { HARD_STALE_MULTIPLIER } from '../lock/durable.js';
import { JobFireStore } from '../scheduler/job-fires.js';
import { JobStore } from '../scheduler/jobs.js';
import { type FireDeferred, type RunJob, Scheduler } from '../scheduler/scheduler.js';
import { DELIVERED } from '../surface/types.js';
import { ModelLane } from '../turns/model-lane.js';
import { GatewayLock, readGateway, STALE_AFTER_MS } from './lock.js';
import { createNotifier } from './notify.js';
import { EXIT_STOPPED, Gateway, STATUS } from './service.js';

/**
 * The process, on the two things a process has that a command does not: it
 * keeps working while nobody is watching, and it has to be able to *stop*.
 *
 * Driven with a fake signal emitter and a millisecond tick so the lifecycle is
 * exercised rather than waited for. The scheduler and the job store are the
 * real ones — the point of ADR-0035 is that a job fires with no REPL open, and
 * a mock scheduler would prove that against a mock.
 */

function harness(
  over: {
    runJob?: RunJob;
    db?: DatabaseCtor.Database;
    close?: () => Promise<void>;
    tickMs?: number;
    /** Pass an array to make it supervised: every datagram lands here. */
    sent?: string[];
    /** A lane whose `isRunning` this test drives — for the drain that waits on it. */
    turnLane?: { tick: () => void; isRunning: () => boolean };
    /**
     * Wire `stillOwner` to this gateway's claim, the way `cli/gateway.ts` does.
     * The default stays always-true so the lifecycle tests keep their old
     * scheduler.
     */
    wireStillOwner?: boolean;
  } = {},
) {
  const db = over.db ?? new DatabaseCtor(':memory:');
  /**
   * One clock for this whole world, anchored to the real now and moved by hand.
   *
   * Two details make the anchoring necessary rather than decorative. `nextFire`
   * always returns a time in the *future* — no cron expression is ever already
   * due — so a gateway reading the true now waits up to a minute for
   * `* * * * *`; `advance(90_000)` steps past that boundary deterministically
   * instead of hoping the suite starts late in a minute. And the store must
   * share the clock, or `markRan` schedules the next fire behind the gateway's
   * now and the job re-fires on every tick.
   *
   * Anchored to the real now rather than a fixed date because the gateway lock
   * is judged stale against the wall clock: a world set in the far past would
   * read as a gateway that died an hour ago.
   */
  const base = new Date();
  let clock = base;
  const now = (): Date => clock;
  const jobs = new JobStore(db, now);
  const delivered: string[] = [];
  const logs: string[] = [];
  const signals = new EventEmitter();
  let closed = 0;

  const sent = over.sent;
  const lock = new GatewayLock(db, () => true);
  const scheduler = new Scheduler(
    jobs,
    over.runJob ?? (async () => ({ stopped: 'answered', text: 'fatto', turnId: 'turn-test' })),
    async (_channel, text) => (delivered.push(text), DELIVERED),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    new ModelLane(),
    over.wireStillOwner ? () => lock.isCurrentClaim(4242) : () => true,
  );

  const gateway = new Gateway({
    lock,
    // Supervised only when the test asked: `WATCHDOG_USEC` of 4 000 µs gives a
    // 2 ms ping, so a 50 ms drain is dozens of beats rather than a coin flip.
    notify: sent
      ? createNotifier({ NOTIFY_SOCKET: '/run/notify', WATCHDOG_USEC: '4000' }, (p) => sent.push(p))
      : createNotifier({}, () => {}),
    scheduler,
    // A lane with nothing in it, so this file keeps testing the lifecycle it is
    // about. `turnLane` is required on `GatewayDeps` — an optional one is one an
    // assembly forgets, and a forgotten lane means every suspended turn on that
    // install sleeps for ever with nobody looking. `gateway-lane.test.ts` is
    // where the real one is driven.
    turnLane: over.turnLane ?? { tick: () => {}, isRunning: () => false },
    jobs,
    close: () => {
      closed += 1;
      return over.close?.();
    },
    log: (line) => logs.push(line),
    signals,
    now,
    tickMs: over.tickMs ?? 1,
    drainBudgetMs: 50,
    sleep: () => new Promise((r) => setTimeout(r, 1)),
    pid: 4242,
  });

  return {
    db,
    jobs,
    lock,
    gateway,
    delivered,
    logs,
    signals,
    now,
    closed: () => closed,
    /** Step the world forward — past a cron boundary, so a job becomes due. */
    advance: (ms: number) => {
      clock = new Date(base.getTime() + ms);
    },
  };
}

/** A job that is due the moment the world advances past the next minute. */
function dueJob(h: ReturnType<typeof harness>): ReturnType<typeof h.jobs.add> {
  const job = h.jobs.add({
    cron: '* * * * *',
    timezone: 'Europe/Rome',
    goal: 'brief',
    channel: 'cli',
  });
  h.advance(90_000);
  return job;
}

describe('the gateway owns the scheduler', () => {
  it.each(['replaced', 'expired'] as const)(
    'does not tick the turn lane again after the gateway claim is %s',
    async (claim) => {
      let finish!: (outcome: FireDeferred) => void;
      const pending = new Promise<FireDeferred>((resolve) => (finish = resolve));
      const tick = vi.fn();
      const h = harness({ runJob: () => pending, turnLane: { tick, isRunning: () => false } });
      dueJob(h);
      expect(h.gateway.start()).toEqual({ started: true });
      h.gateway.tick();
      expect(h.gateway.scheduler.isRunning()).toBe(true);
      expect(tick).toHaveBeenCalledTimes(1);

      if (claim === 'replaced') {
        const replacement = new GatewayLock(h.db, () => false);
        expect(replacement.claim(h.now(), STATUS.starting, 4243)).not.toHaveProperty('held');
      } else {
        h.advance(90_001 + STALE_AFTER_MS * HARD_STALE_MULTIPLIER);
      }

      finish({ deferred: true });
      await vi.waitFor(() => expect(h.gateway.scheduler.isRunning()).toBe(false));
      expect(tick).toHaveBeenCalledTimes(1);
    },
  );

  it('fires a due job with no REPL anywhere', async () => {
    // The whole of ADR-0035 in one assertion: the ticker used to live in
    // `cli/repl.ts`, so closing the terminal stopped everything. Nothing here
    // opens a REPL.
    const h = harness();
    dueJob(h);

    const served = h.gateway.serve();
    await vi.waitFor(() => expect(h.delivered).toEqual(['fatto']), { timeout: 2000 });

    h.signals.emit('SIGTERM');
    expect(await served).toBe(EXIT_STOPPED);
  });

  it('refuses to be the second gateway, and names the pid of the first', async () => {
    const h = harness();
    new GatewayLock(h.db, () => true).claim(h.now(), 'in attesa', 9999);

    const outcome = h.gateway.start(h.now());

    expect(outcome).toMatchObject({ started: false, held: expect.stringContaining('9999') });
    // A refusal must not tear down the runtime the winner is using: the loser
    // closes its own, and `close` here belongs to this instance only.
    expect(h.closed()).toBe(0);
  });

  it('holds the lock while it serves and lets it go when it stops', async () => {
    const h = harness();
    expect(h.gateway.start().started).toBe(true);
    expect(h.gateway.isServing()).toBe(false);
    const served = h.gateway.serve();
    await vi.waitFor(() => expect(readGateway(h.db, h.now(), () => true)?.pid).toBe(4242));
    expect(h.gateway.isServing()).toBe(true);

    h.signals.emit('SIGTERM');
    expect(h.gateway.isServing()).toBe(false);
    await served;

    expect(readGateway(h.db, h.now(), () => true)).toBeNull();
  });

  it('ticks once at startup instead of waiting a whole interval', async () => {
    // Measured on a real gateway before this existed: `status` reported "avvio"
    // for thirty seconds while it was already serving, and a job that fell due
    // while the process was down — the restart case the job store's catch-up is
    // written for — sat there for a full interval. The tick interval here is an
    // hour, so nothing but the startup tick can satisfy this.
    const h = harness({ tickMs: 3_600_000 });
    dueJob(h);

    const served = h.gateway.serve();
    await vi.waitFor(() => expect(h.delivered).toEqual(['fatto']), { timeout: 2000 });
    expect(readGateway(h.db, h.now(), () => true)?.status).not.toBe(STATUS.starting);

    h.signals.emit('SIGTERM');
    expect(await served).toBe(EXIT_STOPPED);
  });

  it('says what it is doing, and the idle line names the next fire', async () => {
    const h = harness();
    h.jobs.add({ cron: '0 8 * * *', timezone: 'Europe/Rome', goal: 'brief', channel: 'cli' });
    h.gateway.start(h.now());
    h.gateway.tick(h.now());

    const status = readGateway(h.db, h.now(), () => true)?.status ?? '';
    expect(status).toContain(STATUS.idle);
    // Idle with nothing to say is a status that answers "is it stuck?" with
    // silence. The next fire is the cheapest thing that makes it an answer.
    expect(status).toMatch(/\d{2}:\d{2}/);
  });
});

describe('a drain does not lose work', () => {
  it('SIGTERM stops new work, waits for what is in flight, then closes', async () => {
    let release!: () => void;
    const inFlight = new Promise<void>((r) => (release = r));
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const h = harness({
      runJob: async () => {
        markStarted();
        await inFlight;
        return { stopped: 'answered', text: 'fatto', turnId: 'turn-test' };
      },
    });
    dueJob(h);

    const served = h.gateway.serve();
    await vi.waitFor(() => expect(h.gateway.scheduler.isRunning()).toBe(true));
    // `isRunning()` can become true before the scheduler has entered runJob.
    // Drain only after the controlled job is actually in flight, so this test
    // proves the wait rather than racing the scheduler's first microtask.
    await started;

    h.signals.emit('SIGTERM');
    // The drain is a wait, not a kill: while the turn is in flight the gateway
    // has neither closed the runtime nor exited. Closing here would pull the
    // database out from under a turn that is still writing to it.
    await new Promise((r) => setTimeout(r, 10));
    expect(h.closed()).toBe(0);

    release();
    expect(await served).toBe(EXIT_STOPPED);
    expect(h.closed()).toBe(1);
    expect(h.delivered).toEqual(['fatto']);
  });

  it('SIGUSR1 drains the same way — the ADR calls it the restart signal', async () => {
    const h = harness();
    const served = h.gateway.serve();
    h.signals.emit('SIGUSR1');
    expect(await served).toBe(0);
    expect(h.closed()).toBe(1);
  });

  it('exits 0 on SIGUSR1 and EXIT_STOPPED on SIGTERM — the two verbs, in the code', async () => {
    // The same drain, two different instructions to the supervisor, and until
    // this line they were the same instruction. Under `Restart=always` a drained
    // `muffin gateway stop` came back five seconds later — stop did not stop —
    // and under launchd's `SuccessfulExit: false` the SIGUSR1 restart exited 0
    // and stayed down. `unit.test.ts` holds the supervisor half; this is the
    // process half, and neither is worth anything without the other.
    const restart = harness();
    const restarted = restart.gateway.serve();
    restart.signals.emit('SIGUSR1');
    expect(await restarted).toBe(0);

    const stop = harness();
    const stopped = stop.gateway.serve();
    stop.signals.emit('SIGTERM');
    expect(await stopped).toBe(EXIT_STOPPED);
    expect(EXIT_STOPPED).not.toBe(0);
  });

  it('a SIGUSR1 arriving mid-drain does not turn a stop into a restart', async () => {
    // The drain is idempotent, so the second signal is absorbed — but the exit
    // code is what the supervisor reads, and it must be absorbed too. Otherwise
    // `muffin gateway stop` racing anything that restarts comes back up.
    const h = harness({ runJob: () => new Promise(() => {}) });
    dueJob(h);
    const served = h.gateway.serve();
    await vi.waitFor(() => expect(h.gateway.scheduler.isRunning()).toBe(true));

    h.signals.emit('SIGTERM');
    h.signals.emit('SIGUSR1');

    expect(await served).toBe(EXIT_STOPPED);
  });

  it('says that a second Ctrl-C will not help, and what does', async () => {
    // Handlers are registered and idempotent, so Ctrl-C twice does nothing for
    // up to the whole budget while the terminal looks hung. Correct, intended,
    // and indistinguishable from a wedge unless the way out is in the log.
    const h = harness();
    await h.gateway.drain('SIGINT');
    expect(h.logs.join(' ')).toMatch(/Ctrl-C/);
    expect(h.logs.join(' ')).toMatch(/kill -9 4242/);
  });

  it('starts no further work once the drain has begun', async () => {
    // `clearInterval` stops future timers; it does not unqueue a callback that
    // already fired. Without the flag, a tick already on the event loop starts a
    // turn during shutdown and the drain it was supposed to wait for is over.
    const h = harness();
    dueJob(h);
    h.gateway.start(h.now());

    const drained = h.gateway.drain('SIGTERM');
    h.gateway.tick(new Date());
    await drained;

    expect(h.delivered).toEqual([]);
  });

  it('gives up on a turn that overruns the budget instead of hanging forever', async () => {
    // A drain without a ceiling is a process that never dies, and the supervisor
    // SIGKILLs it at TimeoutStopSec anyway — losing the same turn, later, with
    // no line in the log saying why.
    const h = harness({ runJob: () => new Promise(() => {}) });
    dueJob(h);

    const served = h.gateway.serve();
    await vi.waitFor(() => expect(h.gateway.scheduler.isRunning()).toBe(true));

    h.signals.emit('SIGTERM');
    expect(await served).toBe(EXIT_STOPPED);
    expect(h.closed()).toBe(1);
    expect(h.logs.join(' ')).toMatch(/budget|volo/i);
  });

  it('leaves an interrupted job due rather than consumed', async () => {
    // ADR-0035 constraint 5: "la sua morte non perde lavoro — i job restano
    // dovuti, non consumati". Verified rather than assumed: `markRan` is what
    // moves `next_fire_at`, and it runs only after delivery, so a turn killed
    // mid-flight leaves the row exactly as due as it was.
    const h = harness({ runJob: () => new Promise(() => {}) });
    const job = dueJob(h);
    const due = new Date(job.nextFireAt.getTime() + 1000);

    const served = h.gateway.serve();
    await vi.waitFor(() => expect(h.gateway.scheduler.isRunning()).toBe(true));
    h.signals.emit('SIGTERM');
    await served;

    expect(h.jobs.get(job.id)!.lastRunAt).toBeNull();
    expect(h.jobs.due(due).map((j) => j.id)).toEqual([job.id]);
  });
});

describe('supervision hooks', () => {
  it('reports ready only once it is actually serving, and stopping on the way out', async () => {
    const sent: string[] = [];
    const db = new DatabaseCtor(':memory:');
    const jobs = new JobStore(db);
    const signals = new EventEmitter();
    const gateway = new Gateway({
      lock: new GatewayLock(db, () => true),
      // A supervisor that is listening, faked at the transport so no systemd is
      // involved: the module under test is the cadence, not the socket.
      notify: createNotifier({ NOTIFY_SOCKET: '/run/notify', WATCHDOG_USEC: '4000' }, (p) =>
        sent.push(p),
      ),
      scheduler: new Scheduler(
        jobs,
        async () => ({ stopped: 'answered', text: '', turnId: 'turn-test' }),
        async () => DELIVERED,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        new ModelLane(),
      ),
      turnLane: { tick: () => {}, isRunning: () => false },
      jobs,
      close: () => {},
      log: () => {},
      signals,
      tickMs: 1,
      drainBudgetMs: 50,
      sleep: () => new Promise((r) => setTimeout(r, 1)),
      pid: 4242,
    });

    const served = gateway.serve();
    // READY is sent after the claim succeeded, never before: under Type=notify
    // that is the difference between "the process started" and "it is serving",
    // and a gateway that announced ready and then lost the lock would have told
    // systemd a crash-loop was a healthy boot.
    await vi.waitFor(() => expect(sent[0]).toMatch(/^READY=1/));
    await vi.waitFor(
      () => expect(sent.filter((p) => p.startsWith('WATCHDOG=1')).length).toBeGreaterThan(1),
      {
        timeout: 2000,
      },
    );

    signals.emit('SIGTERM');
    await served;

    expect(sent.some((p) => p.startsWith('STOPPING=1'))).toBe(true);
    expect(sent.filter((p) => p.startsWith('WATCHDOG=1')).length).toBeGreaterThan(1);
  });

  it('keeps feeding the watchdog for the whole drain', async () => {
    // `drain` used to clear every timer, this one included, and then wait up to
    // DRAIN_BUDGET_MS (60 s) against a WatchdogSec of 60 s — so a drain systemd
    // did not initiate (SIGUSR1, or the SIGTERM `gateway stop` sends straight to
    // the pid) meant up to 90 s of silence against a 60 s deadline. It was
    // *presumed* that `STOPPING=1` suspends the watchdog; that presumption
    // cannot be executed here, and `sd_notify(3)` documents STOPPING=1 without
    // mentioning the watchdog at all. So the presumption is gone instead.
    const sent: string[] = [];
    const h = harness({ sent, runJob: () => new Promise(() => {}) });
    dueJob(h);

    const served = h.gateway.serve();
    await vi.waitFor(() => expect(h.gateway.scheduler.isRunning()).toBe(true));
    h.signals.emit('SIGTERM');
    await served;

    // Counted from the STOPPING=1 marker, not from a timestamp: what has to be
    // true is that pings kept arriving *after the drain began*, and with the
    // old code that slice of the transcript was empty.
    const from = sent.findIndex((p) => p.startsWith('STOPPING=1'));
    expect(from).toBeGreaterThanOrEqual(0);
    const during = sent.slice(from).filter((p) => p.startsWith('WATCHDOG=1'));
    expect(during.length).toBeGreaterThan(0);
    // And they say what is happening. Without the draining branch in `state()`
    // the first ping after STOPPING=1 republishes "in attesa" over it, and a
    // stop in progress reads from outside as a gateway that just went quiet.
    expect(during.every((p) => p === `WATCHDOG=1\nSTATUS=${STATUS.draining}`)).toBe(true);
  });

  it('publishes the live status on the ping, not only into the row', async () => {
    // `systemctl status` used to show the boot-time line for the life of the
    // process: the status was computed every tick and written only to SQLite,
    // and the method that could have sent it had no callers at all.
    const sent: string[] = [];
    const h = harness({ sent });
    h.jobs.add({ cron: '0 8 * * *', timezone: 'Europe/Rome', goal: 'brief', channel: 'cli' });
    h.gateway.start(h.now());

    // Both timers, as in production: the tick publishes into the row, the beat
    // publishes to the supervisor. They must say the same thing.
    h.gateway.tick(h.now());
    h.gateway.beat(h.now());

    const last = sent.at(-1) ?? '';
    expect(last.startsWith(`WATCHDOG=1\nSTATUS=${STATUS.idle}`)).toBe(true);
    // The same string the claim row carries — one vocabulary for one state, or
    // "is it stuck" stops having an answer depending on where you ask.
    expect(last).toContain(readGateway(h.db, h.now(), () => true)?.status ?? 'nope');
  });

  it('starts, and keeps ticking, with no supervisor at all', async () => {
    // macOS is the dev machine: NOTIFY_SOCKET is never set there. A gateway that
    // needed it would be a gateway the owner cannot run.
    const h = harness();
    dueJob(h);
    const served = h.gateway.serve();
    await vi.waitFor(() => expect(h.delivered).toEqual(['fatto']), { timeout: 2000 });
    h.signals.emit('SIGTERM');
    expect(await served).toBe(EXIT_STOPPED);
  });

  it('removes its signal handlers when it stops', async () => {
    // A `serve()` that leaked handlers would make a second one in the same
    // process drain twice on one SIGTERM — and the CLI is a process that can
    // legitimately do more than one thing.
    const h = harness();
    const served = h.gateway.serve();
    expect(h.signals.listenerCount('SIGTERM')).toBe(1);
    h.signals.emit('SIGTERM');
    await served;
    expect(h.signals.listenerCount('SIGTERM')).toBe(0);
  });
});

describe('ADR-0106 slice 1 — re-acquire, and the message', () => {
  type LockRow = {
    holder_id: string | null;
    since: string | null;
    taken_at: string | null;
    status: string | null;
    pid: number | null;
    exited_at: string | null;
    exit_reason: string | null;
  };

  const rowOf = (db: ReturnType<typeof harness>['db']): LockRow =>
    db
      .prepare(
        `SELECT holder_id, since, taken_at, status, pid, exited_at, exit_reason FROM gateway_lock WHERE id = 1`,
      )
      .get() as LockRow;

  it('re-acquires past the hard horizon, finishes the in-flight model call, and does not call claim', async () => {
    const calls: string[] = [];
    let release!: (outcome: { stopped: 'answered'; text: string; turnId: string }) => void;
    const pending = new Promise<{ stopped: 'answered'; text: string; turnId: string }>(
      (resolve) => {
        release = resolve;
      },
    );
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const claimFire: { run?: (jobId: string, scheduledFor: string) => void } = {};
    const laneTicks = vi.fn();
    const h = harness({
      wireStillOwner: true,
      turnLane: { tick: laneTicks, isRunning: () => false },
      runJob: async (job) => {
        calls.push(job.id);
        claimFire.run?.(job.id, job.nextFireAt.toISOString());
        markStarted();
        return pending;
      },
    });
    const fires = new JobFireStore(h.db);
    claimFire.run = (jobId, scheduledFor) => {
      fires.claim(jobId, scheduledFor);
    };
    const claims = vi.spyOn(h.lock, 'claim');
    dueJob(h);
    expect(h.gateway.start()).toEqual({ started: true });
    expect(claims).toHaveBeenCalledTimes(1);
    const before = rowOf(h.db);
    h.gateway.tick();
    await started;
    expect(calls).toEqual([expect.any(String)]);

    laneTicks.mockClear();
    const schedTicks = vi.spyOn(h.gateway.scheduler, 'tick');
    h.advance(90_001 + STALE_AFTER_MS * HARD_STALE_MULTIPLIER);
    h.gateway.tick(h.now());

    const after = rowOf(h.db);
    expect(schedTicks).not.toHaveBeenCalled();
    expect(laneTicks).not.toHaveBeenCalled();
    expect(claims).toHaveBeenCalledTimes(1);
    expect(after.holder_id).not.toBe(before.holder_id);
    expect(after.holder_id).toBe(h.lock.ownHolderId());
    expect(after.since).toBe(before.since);
    expect(after.exited_at).toBeNull();
    expect(after.exit_reason).toBeNull();
    expect(h.logs.join('\n')).not.toContain('presa da un altro processo');
    expect(h.logs.join('\n')).toContain('ri-acquisisco');
    expect(h.lock.isCurrentClaim(4242)).toBe(true);
    // The refresh predicate, with the token this process no longer holds.
    const stale = h.db
      .prepare(`UPDATE gateway_lock SET taken_at = ? WHERE id = 1 AND pid = ? AND holder_id = ?`)
      .run(h.now().toISOString(), 4242, before.holder_id);
    expect(stale.changes).toBe(0);

    release({ stopped: 'answered', text: 'fatto', turnId: 'turn-test' });
    await vi.waitFor(() => expect(h.delivered).toEqual(['fatto']));
    expect(calls).toHaveLength(1);
    expect((h.db.prepare(`SELECT count(*) AS n FROM job_fires`).get() as { n: number }).n).toBe(1);
    expect(h.closed()).toBe(0);
    expect(rowOf(h.db).exited_at).toBeNull();
  });

  it('drains outside the transaction without changing a successor with the same PID', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const dir = mkdtempSync(join(tmpdir(), 'muffin-gateway-drain-'));
    const file = join(dir, 'gateway.db');
    const db = new DatabaseCtor(file);
    const observer = new DatabaseCtor(file, { timeout: 0 });
    const h = harness({
      db,
      wireStillOwner: true,
      runJob: async () => {
        markStarted();
        await gate;
        return { stopped: 'answered', text: 'fatto', turnId: 'turn-test' };
      },
    });
    dueJob(h);
    const served = h.gateway.serve();
    try {
      await started;
      const ours = h.lock.ownHolderId();
      h.advance(90_000 + STALE_AFTER_MS * HARD_STALE_MULTIPLIER + 5_000);
      const successor = new GatewayLock(observer, () => true);
      expect(successor.claim(h.now(), 'in attesa', 4242)).not.toHaveProperty('held');
      const winner = rowOf(observer);

      await vi.waitFor(() => expect(h.logs.join('\n')).toContain('la riga è tenuta dal pid 4242'));
      expect(h.lock.ownHolderId()).toBe(ours);
      expect(h.lock.isCurrentClaim(4242)).toBe(false);
      expect(winner.holder_id).not.toBe(ours);
      expect(h.lock.markDraining()).toBe(0);
      expect(rowOf(observer)).toEqual(winner);
      // `.immediate()` on the other connection would fail if drain held a writer.
      expect(observer.transaction(() => 1).immediate()).toBe(1);

      release();
      expect(await served).toBe(0);
      expect(h.delivered).toEqual([]);
      expect(rowOf(observer)).toEqual(winner);
    } finally {
      release();
      h.signals.emit('SIGTERM');
      await served;
      observer.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes drenaggio with the fenced update and records the exit only when the process leaves', async () => {
    let finishClose!: () => void;
    const close = new Promise<void>((resolve) => {
      finishClose = resolve;
    });
    const h = harness({ close: () => close });
    h.gateway.start(h.now());
    const before = rowOf(h.db);
    const drained = h.gateway.drain('SIGTERM');
    const marked = rowOf(h.db);
    const closing = h.closed();
    h.advance(5_000);
    finishClose();
    await drained;

    expect(closing).toBe(1);
    expect(marked.pid).toBe(before.pid);
    expect(marked.status).toBe('drenaggio');
    expect(marked.taken_at).toBe(before.taken_at);
    expect(marked.exited_at).toBeNull();

    const after = rowOf(h.db);
    expect(after.status).toBe('drenaggio');
    expect(after.taken_at).toBe(before.taken_at);
    expect(after.pid).toBeNull();
    expect(after.exited_at).toBe(h.now().toISOString());
    expect(after.exit_reason).toBe('SIGTERM');
  });

  it.each(['markDraining', 'close', 'completeDrain'] as const)(
    'settles serve without a clean departure when %s fails',
    async (stage) => {
      const failure = new Error(`synthetic ${stage} failure`);
      const h = harness({
        close: async () => {
          if (stage === 'close') throw failure;
        },
      });
      if (stage !== 'close') {
        vi.spyOn(h.lock, stage).mockImplementation(() => {
          throw failure;
        });
      }
      const served = h.gateway.serve();
      await h.gateway.drain('SIGTERM');

      expect(await served).toBe(1);
      expect(h.closed()).toBe(1);
      expect(h.signals.listenerCount('SIGTERM')).toBe(0);
      expect(h.logs.join('\n')).toContain(failure.message);
      expect(rowOf(h.db)).toMatchObject({ pid: 4242, exited_at: null, exit_reason: null });
      h.db.close();
    },
  );
});
