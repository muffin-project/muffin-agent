import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createDecide } from '../core/policy/decide.js';
import { POLICY_FLOOR } from '../core/policy/matrix.js';
import { commitmentAnchor } from '../core/scheduler/commitments.js';
import { InitiativeStore } from '../core/scheduler/initiative.js';
import { JobFireStore } from '../core/scheduler/job-fires.js';
import { JobStore } from '../core/scheduler/jobs.js';
import { Scheduler, type SchedulerEvent } from '../core/scheduler/scheduler.js';
import { SessionStore } from '../core/session/store.js';
import { DELIVERED } from '../core/surface/types.js';
import { JsonlExporter, SimpleTracer } from '../core/tracing/tracer.js';
import { ModelLane } from '../core/turns/model-lane.js';
import { TurnStore } from '../core/turns/store.js';
import { TodoStore } from '../core/turns/todo.js';
import { revalidateInitiative, settleInitiativeFinal } from './initiative-gate.js';
import type { LoopDeps } from './loop.js';
import { CONSERVATIVE } from './profiles/profile.js';
import type { ChatResult, Provider } from './providers/types.js';
import { makeJobRunner } from './scheduler-run.js';

/**
 * The one revalidation gate (#1329): every way a prepared initiative
 * can stop being true between prepare and fire/resume/delivery, and
 * the scheduler wiring that makes removing the gate call turn red.
 */
const EVENING = new Date('2026-06-15T19:00:00Z'); // 21:00 Rome
const DUE = new Date('2026-06-16T07:00:00Z');

function fixture(now: Date = EVENING) {
  const db = new DatabaseCtor(':memory:');
  const jobs = new JobStore(db, () => now);
  const todos = new TodoStore(db, () => now);
  const initiative = new InitiativeStore(db, () => now);
  const budget = { exhausted: false };
  const state = { assertions: [] as unknown[] };
  const deps = {
    todos,
    initiative,
    jobs,
    turns: { get: () => ({ inputText: 'dentista domani' }) },
    state: { activeAssertions: () => state.assertions },
    budgetExhausted: () => budget.exhausted,
    quietHours: { from: '23:00', to: '08:00', timezone: 'Europe/Rome' },
    now: () => now,
  } as unknown as LoopDeps;
  todos.plan('host', 's1', ['dentista domani'], 0);
  todos.setDue('host', 's1', 1, DUE, { intrinsic: 0, arming: 0 });
  const signalId = commitmentAnchor(todos.dueCommitments('host', DUE)[0] as never);
  const job = jobs.addOnce({
    channel: 'telegram',
    goal: 'valuta iniziativa',
    origin: { tenant: 'host', surface: 'scheduler', principal: 'system', tier: 0 },
  });
  initiative.claim({
    kind: 'evening',
    localDate: '2026-06-15',
    verdict: 'prepare',
    reason: 'concrete_signal',
    signalIds: [signalId],
    jobId: job.id,
    source: 'quiet_hours',
  });
  return { db, jobs, todos, initiative, deps, budget, state, job, signalId };
}

describe('revalidateInitiative', () => {
  it('ok while evidence, rails and room still hold', () => {
    const f = fixture();
    expect(revalidateInitiative(f.deps, f.job.id, 'telegram', EVENING).state).toBe('ok');
    f.db.close();
  });
  it('signal resolved before fire cancels', () => {
    const f = fixture();
    f.todos.setState('host', 's1', 1, 'done', null, 0);
    expect(revalidateInitiative(f.deps, f.job.id, 'telegram', EVENING)).toMatchObject({
      state: 'blocked',
      reason: 'cancelled',
    });
    f.db.close();
  });
  it('expiry: next local date, or the commitment moment arrived', () => {
    const f = fixture();
    expect(
      revalidateInitiative(f.deps, f.job.id, 'telegram', new Date('2026-06-16T05:00:00Z')),
    ).toMatchObject({ state: 'blocked', reason: 'stale' });
    f.db.close();
  });
  it('quiet hours and budget at fire/resume block', () => {
    const f = fixture();
    expect(
      revalidateInitiative(f.deps, f.job.id, 'telegram', new Date('2026-06-15T21:30:00Z')),
    ).toMatchObject({ state: 'blocked', reason: 'quiet_hours' });
    f.budget.exhausted = true;
    expect(revalidateInitiative(f.deps, f.job.id, 'telegram', EVENING)).toMatchObject({
      state: 'blocked',
      reason: 'budget',
    });
    f.db.close();
  });
  it('observed wake ownerAwake expires: resumed that night, quiet blocks', () => {
    const f = fixture();
    f.db
      .prepare(`UPDATE initiative_decisions SET kind = 'wake', source = 'observed', anchor_at = ?`)
      .run('2026-06-15T04:40:00.000Z');
    // 23:30 Rome: the 06:40 observation no longer beats quiet hours.
    expect(
      revalidateInitiative(f.deps, f.job.id, 'telegram', new Date('2026-06-15T21:30:00Z')),
    ).toMatchObject({ state: 'blocked', reason: 'quiet_hours' });
    f.db.close();
  });
  it('tier raised after prepare blocks', () => {
    const f = fixture();
    f.db.prepare(`UPDATE todos SET tier = 2, due_tier = 2`).run();
    expect(revalidateInitiative(f.deps, f.job.id, 'telegram', EVENING)).toMatchObject({
      state: 'blocked',
      reason: 'tainted_signal',
    });
    f.db.close();
  });
  it('privacy lost after prepare blocks', () => {
    const f = fixture();
    expect(revalidateInitiative(f.deps, f.job.id, 'telegram:-100123', EVENING)).toMatchObject({
      state: 'blocked',
      reason: 'stale',
    });
    f.db.close();
  });
  it('cooldown: other anchor shared today blocks', () => {
    const f = fixture();
    f.initiative.claim({
      kind: 'wake',
      localDate: '2026-06-15',
      verdict: 'share',
      reason: 'concrete_signal',
      signalIds: [],
    });
    expect(revalidateInitiative(f.deps, f.job.id, 'telegram', EVENING)).toMatchObject({
      state: 'blocked',
      reason: 'cooldown',
    });
    f.db.close();
  });
  it('candidate gone after prepare cancels', () => {
    const f = fixture();
    // Re-claim as candidate-only preparation on a fresh diary row.
    f.db.prepare(`DELETE FROM initiative_decisions`).run();
    f.initiative.claim({
      kind: 'evening',
      localDate: '2026-06-15',
      verdict: 'prepare',
      reason: 'state_deviation',
      signalIds: ['state:7'],
      jobId: f.job.id,
      source: 'quiet_hours',
    });
    expect(revalidateInitiative(f.deps, f.job.id, 'telegram', EVENING)).toMatchObject({
      state: 'blocked',
      reason: 'cancelled',
    });
    f.db.close();
  });
});

describe('settleInitiativeFinal', () => {
  it('share delivers only while revalidation holds at delivery', () => {
    const f = fixture();
    expect(
      settleInitiativeFinal(
        f.deps,
        f.job.id,
        'telegram',
        'INITIATIVE_DECISION: share concrete_signal\nDomani dentista.',
        'answered',
        EVENING,
      ),
    ).toBe('Domani dentista.');
    f.db.close();
  });
  it('share landing in quiet hours after a resume is recorded silence', () => {
    const f = fixture();
    expect(
      settleInitiativeFinal(
        f.deps,
        f.job.id,
        'telegram',
        'INITIATIVE_DECISION: share concrete_signal\nDomani dentista.',
        'answered',
        new Date('2026-06-15T21:30:00Z'),
      ),
    ).toBe('');
    expect(f.initiative.get('evening', '2026-06-15')).toMatchObject({
      verdict: 'silence',
      reason: 'quiet_hours',
    });
    f.db.close();
  });
  it('ask/error/budget/thrown finals deliver nothing, recorded', () => {
    for (const final of ['ask', 'error', 'budget', 'thrown'] as const) {
      const f = fixture();
      expect(settleInitiativeFinal(f.deps, f.job.id, 'telegram', 'testo', final, EVENING)).toBe('');
      expect(f.initiative.get('evening', '2026-06-15')).toMatchObject({
        verdict: 'silence',
        reason: final,
      });
      f.db.close();
    }
  });
});

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  calls = 0;
  constructor(private readonly script: Array<ChatResult | Error>) {}
  async chat(): Promise<ChatResult> {
    const next = this.script[this.calls++];
    if (next === undefined) throw new Error('script finito');
    if (next instanceof Error) throw next;
    return next;
  }
}

const answer = (text: string): ChatResult => ({
  text,
  toolCalls: [],
  stopReason: 'end',
  usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  model: 'test',
});

/** Scheduler wiring: removing the gate call in runGoal turns these red. */
function schedulerFixture(script: Array<ChatResult | Error>) {
  const f = fixture();
  const home = mkdtempSync(join(tmpdir(), 'muffin-initiative-gate-'));
  const turns = new TurnStore(f.db);
  const provider = new Scripted(script);
  const deps = {
    ...(f.deps as unknown as Record<string, unknown>),
    provider,
    profile: CONSERVATIVE,
    model: 'test-model',
    tools: [],
    decide: createDecide({
      matrix: POLICY_FLOOR,
      capabilities: new Map(),
      budgetExhausted: () => false,
      hardened: true,
    }),
    capabilities: new Map(),
    tracer: new SimpleTracer(new JsonlExporter(home)),
    sessions: new SessionStore(home),
    turns,
    systemPrompts: { owner: 'Sei Muffin.', group: 'Sei Muffin, ospite in un gruppo.' },
  } as unknown as LoopDeps;
  const fires = new JobFireStore(f.db, () => EVENING);
  const deliver = vi.fn(async (_channel: string, _text: string) => DELIVERED);
  const events: SchedulerEvent[] = [];
  const scheduler = new Scheduler(
    f.jobs,
    makeJobRunner(deps, fires),
    deliver,
    undefined,
    (event) => events.push(event),
    () => EVENING,
    undefined,
    (id, state) => turns.delivered(id, state),
    new ModelLane(),
    undefined,
    (j, opts) => fires.settle(j.id, j.nextFireAt.toISOString(), opts),
  );
  return { ...f, provider, deliver, events, scheduler };
}

describe('scheduler wiring', () => {
  it('signal resolved before fire: no model call, no delivery, diary cancelled', async () => {
    const f = schedulerFixture([
      answer('INITIATIVE_DECISION: share concrete_signal\nDomani dentista.'),
    ]);
    f.todos.setState('host', 's1', 1, 'done', null, 0);
    f.scheduler.tick(EVENING);
    await vi.waitFor(() => expect(f.events.some((e) => e.kind === 'ran')).toBe(true));
    expect(f.provider.calls).toBe(0);
    expect(f.deliver).not.toHaveBeenCalled();
    expect(f.initiative.get('evening', '2026-06-15')).toMatchObject({
      verdict: 'silence',
      reason: 'cancelled',
    });
    f.db.close();
  });

  it('provider thrown final: no delivery attempt, diary silence thrown', async () => {
    const f = schedulerFixture([new Error('provider down')]);
    f.scheduler.tick(EVENING);
    await vi.waitFor(() => expect(f.events.some((e) => e.kind === 'ran')).toBe(true));
    expect(f.deliver).not.toHaveBeenCalled();
    expect(f.initiative.get('evening', '2026-06-15')).toMatchObject({
      verdict: 'silence',
      reason: 'thrown',
    });
    f.db.close();
  });

  it('share final delivers exactly once; replay settles empty', async () => {
    const f = schedulerFixture([
      answer('INITIATIVE_DECISION: share concrete_signal\nDomani dentista.'),
    ]);
    f.scheduler.tick(EVENING);
    await vi.waitFor(() => expect(f.events.some((e) => e.kind === 'ran')).toBe(true));
    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(f.deliver.mock.calls[0]?.[1]).toBe('Domani dentista.');
    expect(f.initiative.get('evening', '2026-06-15')).toMatchObject({
      verdict: 'share',
      reason: 'concrete_signal',
    });
    f.scheduler.tick(EVENING);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    f.db.close();
  });
});
