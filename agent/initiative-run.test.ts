import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { Anchor } from '../core/scheduler/anchors.js';
import { InitiativeStore } from '../core/scheduler/initiative.js';
import { JobStore } from '../core/scheduler/jobs.js';
import { TodoStore } from '../core/turns/todo.js';
import { runInitiative } from './initiative-run.js';
import type { Runtime } from './runtime.js';

/**
 * Wiring falsification (#1329): removing the onAnchor call or the
 * pull/prepare logic turns these red. Sensors and stores are real;
 * only the runtime shell around them is a fixture.
 */
function fixture(now: Date, opts: { budget?: boolean } = {}) {
  const db = new DatabaseCtor(':memory:');
  const jobs = new JobStore(db, () => now);
  const todos = new TodoStore(db, () => now);
  const initiative = new InitiativeStore(db, () => now);
  const runtime = {
    db,
    jobs,
    quietHours: { from: '23:00', to: '08:00', timezone: 'Europe/Rome' },
    budget: { exhausted: () => opts.budget === true },
    defaultChannel: () => 'telegram',
    deps: { todos, initiative },
  } as unknown as Runtime;
  return { db, jobs, todos, initiative, runtime };
}

function anchor(kind: 'wake' | 'evening', at: string, source: Anchor['source'] = 'observed'): Anchor {
  return {
    kind,
    localDate: '2026-06-15',
    timezone: 'Europe/Rome',
    source,
    status: 'emitted',
    scheduledFor: at,
    emittedAt: at,
  };
}

describe('runInitiative', () => {
  it('wake + armed brief: pulls occurrence to now, acks once, replay does nothing', async () => {
    const now = new Date('2026-06-15T04:40:00Z'); // 06:40 Rome, brief cron 07:30
    const { db, jobs, initiative, runtime } = fixture(now);
    const brief = jobs.add({
      cron: '30 7 * * *',
      timezone: 'Europe/Rome',
      channel: 'telegram',
      goal: 'brief del mattino',
      routineFamily: 'morning_brief',
      deviationPolicy: 'adapt_or_skip',
      origin: { tenant: 'host', surface: 'telegram', principal: 'owner', tier: 0 },
    });
    const deliver = vi.fn(async (_channel: string, _text: string) => ({ delivered: true }));
    runInitiative(runtime, anchor('wake', now.toISOString()), deliver as never);
    expect(jobs.get(brief.id)?.nextFireAt.toISOString()).toBe(now.toISOString());
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.[1]).toContain('Preparo il brief');
    await vi.waitFor(() =>
      expect(initiative.get('wake', '2026-06-15')).toMatchObject({
        verdict: 'share', reason: 'armed_routine', ackStatus: 'sent', jobId: brief.id,
      }),
    );
    runInitiative(runtime, anchor('wake', now.toISOString()), deliver as never);
    expect(deliver).toHaveBeenCalledTimes(1);
    db.close();
  });

  it('evening + commitment tomorrow: prepares one consideration job, no ack', () => {
    const now = new Date('2026-06-15T19:00:00Z'); // 21:00 Rome
    const { db, jobs, todos, initiative, runtime } = fixture(now);
    todos.plan('host', 's1', ['dentista'], 0);
    todos.setDue('host', 's1', 1, new Date('2026-06-16T07:00:00Z'), { intrinsic: 0, arming: 0 });
    const deliver = vi.fn(async () => ({ delivered: true }));
    runInitiative(runtime, anchor('evening', now.toISOString(), 'quiet_hours'), deliver as never);
    const row = initiative.get('evening', '2026-06-15');
    expect(row).toMatchObject({ verdict: 'prepare', reason: 'concrete_signal' });
    expect(row?.jobId).not.toBeNull();
    const job = jobs.get(row?.jobId as string);
    expect(job?.kind).toBe('goal');
    if (job?.kind === 'goal') {
      expect(job.goal).toContain('INITIATIVE-DECISION');
      expect(job.goal).toContain('dentista');
      expect(job.origin.principal).toBe('system');
    }
    expect(deliver).not.toHaveBeenCalled();
    db.close();
  });

  it('evening + no sensor event: recorded silence, no job, no model', () => {
    const now = new Date('2026-06-15T19:00:00Z');
    const { db, jobs, initiative, runtime } = fixture(now);
    runInitiative(runtime, anchor('evening', now.toISOString(), 'quiet_hours'), undefined);
    expect(initiative.get('evening', '2026-06-15')).toMatchObject({
      verdict: 'silence', reason: 'no_sensor_event',
    });
    expect(jobs.list()).toHaveLength(0);
    db.close();
  });

  it('tainted commitment never arms a preparation', () => {
    const now = new Date('2026-06-15T19:00:00Z');
    const { db, jobs, todos, initiative, runtime } = fixture(now);
    todos.plan('host', 's1', ['piantato dal gruppo'], 2);
    todos.setDue('host', 's1', 1, new Date('2026-06-16T07:00:00Z'), { intrinsic: 2, arming: 2 });
    runInitiative(runtime, anchor('evening', now.toISOString(), 'quiet_hours'), undefined);
    expect(initiative.get('evening', '2026-06-15')).toMatchObject({
      verdict: 'silence', reason: 'tainted_signal',
    });
    expect(jobs.list()).toHaveLength(0);
    db.close();
  });

  it('budget exhausted defers even the armed brief (cron keeps its slot)', () => {
    const now = new Date('2026-06-15T04:40:00Z');
    const { db, jobs, initiative, runtime } = fixture(now, { budget: true });
    const brief = jobs.add({
      cron: '30 7 * * *',
      timezone: 'Europe/Rome',
      channel: 'telegram',
      goal: 'brief',
      routineFamily: 'morning_brief',
      deviationPolicy: 'adapt_or_skip',
      origin: { tenant: 'host', surface: 'telegram', principal: 'owner', tier: 0 },
    });
    runInitiative(runtime, anchor('wake', now.toISOString()), undefined);
    expect(initiative.get('wake', '2026-06-15')).toMatchObject({ verdict: 'defer', reason: 'budget' });
    expect(jobs.get(brief.id)?.nextFireAt.getTime()).toBeGreaterThan(now.getTime());
    db.close();
  });
});
