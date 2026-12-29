import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import {
  makeRoutineFeedbackTool,
  routineFeedbackCapability,
} from '../../agent/tools/routine-feedback.js';
import { MemoryStore } from '../memory/store.js';
import { DELIVERED } from '../surface/types.js';
import { ModelLane } from '../turns/model-lane.js';
import { AnchorLane, AnchorStore, planAnchors } from './anchors.js';
import { JobFireStore } from './job-fires.js';
import { JobStore } from './jobs.js';
import {
  applyDeclaration,
  detectCandidate,
  EMPTY_BODY_FALLBACK,
  RoutineJudgmentStore,
  stripRoutineDecision,
} from './routine-judgment.js';
import { Scheduler } from './scheduler.js';

const NOW = new Date('2026-12-02T07:30:00+01:00');
const chargedFact = {
  id: 7,
  importance: 2,
  trustTier: 0,
  origin: 'said',
  recordedAt: '2026-12-01T19:00:00.000Z',
};
const lowSaid = {
  id: 3,
  dimension: 'inner_state',
  label: 'low',
  sourceKind: 'said',
  trustTier: 0,
  recordedAt: '2026-12-01T20:00:00.000Z',
  validFrom: null,
  validTo: null,
};

describe('detectCandidate', () => {
  it('charged said fact + low said state arm a skip-strength candidate', () => {
    const c = detectCandidate({
      policy: 'adapt_or_skip',
      facts: [chargedFact],
      assertions: [lowSaid],
      now: NOW,
    });
    expect(c?.strength).toBe('skip');
    expect(c?.signalIds).toEqual(['fact:7', 'state:3']);
  });

  it('never policy, stale facts and tier>1 evidence arm nothing', () => {
    expect(
      detectCandidate({ policy: 'never', facts: [chargedFact], assertions: [lowSaid], now: NOW }),
    ).toBeNull();
    expect(
      detectCandidate({
        policy: 'adapt_or_skip',
        facts: [{ ...chargedFact, recordedAt: '2026-11-20T00:00:00.000Z' }],
        assertions: [],
        now: NOW,
      }),
    ).toBeNull();
    expect(
      detectCandidate({
        policy: 'adapt_or_skip',
        facts: [{ ...chargedFact, trustTier: 2 }],
        assertions: [{ ...lowSaid, trustTier: 2 }],
        now: NOW,
      }),
    ).toBeNull();
  });

  it('intuited/inferred evidence is adapt-only, never skip', () => {
    const c = detectCandidate({
      policy: 'adapt_or_skip',
      facts: [{ ...chargedFact, origin: 'inferred' }],
      assertions: [{ ...lowSaid, sourceKind: 'intuited' }],
      now: NOW,
    });
    expect(c?.strength).toBe('adapt');
    const applied = applyDeclaration({
      policy: 'adapt_or_skip',
      candidate: c,
      text: 'ROUTINE_DECISION: skip weak_signal\n',
    });
    expect(applied.outcome).toBe('executed');
  });

  it('invalid declaration defaults to execute, text untouched', () => {
    const c = detectCandidate({
      policy: 'adapt_or_skip',
      facts: [chargedFact],
      assertions: [],
      now: NOW,
    });
    const applied = applyDeclaration({ policy: 'adapt_or_skip', candidate: c, text: 'ciao' });
    expect(applied).toEqual({
      outcome: 'executed',
      reason: 'invalid_declaration',
      deliverText: 'ciao',
    });
  });
});

describe('ledger, feedback, metrics', () => {
  it('records idempotently, attributes feedback compatibly, counts honestly', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new RoutineJudgmentStore(db, () => NOW);
    const base = {
      jobId: 'job-1',
      scheduledFor: '2026-12-02T06:30:00.000Z',
      family: 'morning_brief' as const,
      policy: 'adapt_or_skip' as const,
      reasonCode: 'charged_event' as const,
      signalIds: ['fact:7'],
      turnId: 't1',
    };
    store.record({ ...base, outcome: 'skipped' });
    store.record({ ...base, outcome: 'executed' }); // replay: no second row
    expect(store.listRecent()).toHaveLength(1);
    expect(store.listRecent()[0]?.outcome).toBe('skipped');
    store.markDelivered('job-1', base.scheduledFor, false);
    // accepted cannot judge a skip; should_have_told can.
    expect(store.recordFeedback('accepted')).toBeNull();
    expect(store.recordFeedback('should_have_told')?.ownerVerdict).toBe('should_have_told');

    store.record({
      ...base,
      jobId: 'job-2',
      scheduledFor: '2026-12-02T06:31:00.000Z',
      outcome: 'adapted',
    });
    store.markDelivered('job-2', '2026-12-02T06:31:00.000Z', true);
    expect(store.recordFeedback('false_alarm')?.jobId).toBe('job-2');

    const m = store.metrics(7, NOW);
    expect(m.wakes).toBe(2);
    expect(m.skipped).toBe(1);
    expect(m.adapted).toBe(1);
    expect(m.verdicts).toBe(2);
    expect(m.acceptedPct).toBe(0);
    expect(m.falseAlarms).toBe(1);
    expect(m.shouldHaveTold).toBe(1);
    expect(m.costPerDayUsd).toBe(0);
  });
});

describe('anchors', () => {
  const quiet = { from: '23:00', to: '08:00', timezone: 'Europe/Rome' };

  it('observed wake beats circadian; recent owner message suppresses sleep', () => {
    const evening = new Date('2026-12-02T21:30:00+01:00');
    const planned = planAnchors({
      now: evening,
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: {
        start: new Date('2026-12-02T23:30:00+01:00'),
        end: new Date('2026-12-03T07:30:00+01:00'),
      },
      lastOwnerMessageAt: new Date('2026-12-02T07:05:00+01:00'),
    });
    expect(planned.find((a) => a.kind === 'wake' && a.localDate === '2026-12-02')?.source).toBe(
      'observed',
    );
    expect(planned.find((a) => a.kind === 'evening' && a.localDate === '2026-12-02')).toBeDefined();

    const late = planAnchors({
      now: new Date('2026-12-02T23:45:00+01:00'),
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: {
        start: new Date('2026-12-02T23:30:00+01:00'),
        end: new Date('2026-12-03T07:30:00+01:00'),
      },
      lastOwnerMessageAt: new Date('2026-12-02T23:40:00+01:00'),
    });
    expect(late.find((a) => a.kind === 'sleep')).toBeUndefined();
  });

  it('lane emits once per local date, stale sleep is missed not recovered', () => {
    const db = new DatabaseCtor(':memory:');
    const lane = new AnchorLane({
      store: new AnchorStore(db, () => NOW),
      inputs: (now) => ({
        now,
        timezone: 'Europe/Rome',
        quietHours: quiet,
        sleepWindow: null,
        lastOwnerMessageAt: null,
      }),
    });
    const first = lane.tick(new Date('2026-12-02T08:05:00+01:00'));
    expect(first.map((a) => a.kind)).toEqual(['wake']);
    expect(lane.tick(new Date('2026-12-02T08:06:00+01:00'))).toEqual([]);
    // Next day at noon: yesterday-style sleep anchor for today is not due;
    // wake is stale beyond catch-up and recorded missed, not emitted.
    const noon = lane.tick(new Date('2026-12-03T13:00:00+01:00'));
    expect(noon).toEqual([]);
    const rows = new AnchorStore(db).listRecent();
    expect(rows.find((a) => a.localDate === '2026-12-03' && a.kind === 'wake')?.status).toBe(
      'missed',
    );
  });
});

describe('anchor wiring on the scheduler tick', () => {
  it('tick calls anchors; pause silences them (removing the passenger fails this)', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new JobStore(db, () => NOW);
    const anchors = { tick: vi.fn() };
    let paused = false;
    const sched = new Scheduler(
      store,
      async () => ({ stopped: 'answered' as const, text: 'x', turnId: 't' }),
      async () => DELIVERED,
      undefined,
      () => {},
      () => NOW,
      undefined,
      undefined,
      new ModelLane(),
      undefined,
      undefined,
      () => paused,
      null,
      null,
      anchors,
    );
    sched.tick(NOW);
    expect(anchors.tick).toHaveBeenCalledOnce();
    paused = true;
    sched.tick(NOW);
    expect(anchors.tick).toHaveBeenCalledOnce();
  });
});

describe('judge round 1 regressions', () => {
  it('empty body is never silence for a non-skip outcome', () => {
    const skipCandidate = detectCandidate({
      policy: 'adapt_or_skip',
      facts: [chargedFact],
      assertions: [],
      now: NOW,
    });
    // Skip refused by adapt policy, body empty: fallback delivered.
    expect(
      applyDeclaration({
        policy: 'adapt',
        candidate: skipCandidate,
        text: 'ROUTINE_DECISION: skip charged_event\n',
      }),
    ).toEqual({
      outcome: 'executed',
      reason: 'invalid_declaration',
      deliverText: EMPTY_BODY_FALLBACK,
    });
    // Adapt with empty body, execute with empty body, invalid empty, no candidate empty.
    for (const text of [
      'ROUTINE_DECISION: adapt charged_event\n',
      'ROUTINE_DECISION: execute model_execute\n  ',
      '',
      'ROUTINE_DECISION: nonsense\n',
    ]) {
      const applied = applyDeclaration({ policy: 'adapt_or_skip', candidate: skipCandidate, text });
      expect(applied.outcome).not.toBe('skipped');
      expect(applied.deliverText).toBe(EMPTY_BODY_FALLBACK);
    }
    expect(
      applyDeclaration({ policy: 'adapt_or_skip', candidate: null, text: '' }).deliverText,
    ).toBe(EMPTY_BODY_FALLBACK);
    // Honoured skip stays silent; never policy keeps legacy empty semantics.
    expect(
      applyDeclaration({
        policy: 'adapt_or_skip',
        candidate: skipCandidate,
        text: 'ROUTINE_DECISION: skip charged_event\n',
      }).deliverText,
    ).toBe('');
    expect(applyDeclaration({ policy: 'never', candidate: null, text: '' }).deliverText).toBe('');
  });

  it('ROUTINE_DECISION is stripped unconditionally, wherever it sits', () => {
    expect(stripRoutineDecision('ciao\nROUTINE_DECISION: skip charged_event\nmondo')).toBe(
      'ciao\nmondo',
    );
    expect(
      applyDeclaration({
        policy: 'never',
        candidate: null,
        text: 'ROUTINE_DECISION: skip charged_event\ntesto vero',
      }).deliverText,
    ).toBe('testo vero');
    const c = detectCandidate({ policy: 'adapt', facts: [chargedFact], assertions: [], now: NOW });
    expect(
      applyDeclaration({
        policy: 'adapt',
        candidate: c,
        text: 'ROUTINE_DECISION: adapt charged_event\ntesto\nROUTINE_DECISION: skip charged_event',
      }).deliverText,
    ).toBe('testo');
  });

  it('detector: conflict needs credible, fresh, valid, owner evidence', () => {
    const ok = { ...lowSaid, id: 10, label: 'ok', sourceKind: 'observed' };
    const conflict = (assertions: unknown[]) =>
      detectCandidate({
        policy: 'adapt_or_skip',
        facts: [],
        assertions: assertions as never[],
        now: NOW,
      });
    expect(conflict([{ ...lowSaid, sourceKind: 'intuited' }, ok])?.reason).toBe('state_conflict');
    // tier 3 read row, stale row, expired window, future window, self subject: no conflict.
    expect(conflict([{ ...lowSaid, sourceKind: 'read', trustTier: 3 }, ok])).toBeNull();
    expect(conflict([{ ...lowSaid, sourceKind: 'derived' }, ok])).toBeNull();
    expect(
      conflict([
        { ...lowSaid, sourceKind: 'intuited', recordedAt: '2026-11-20T00:00:00.000Z' },
        ok,
      ]),
    ).toBeNull();
    expect(
      conflict([{ ...lowSaid, sourceKind: 'intuited', validTo: '2026-12-01T00:00:00.000Z' }, ok]),
    ).toBeNull();
    expect(
      conflict([{ ...lowSaid, sourceKind: 'intuited', validFrom: '2026-12-03T00:00:00.000Z' }, ok]),
    ).toBeNull();
    expect(conflict([{ ...lowSaid, sourceKind: 'intuited', subject: 'self' }, ok])).toBeNull();
  });

  it('detector: lowSaid and charged facts respect validity windows', () => {
    expect(
      detectCandidate({
        policy: 'adapt_or_skip',
        facts: [],
        assertions: [{ ...lowSaid, validTo: '2026-12-02T00:00:00.000Z' }],
        now: NOW,
      }),
    ).toBeNull();
    expect(
      detectCandidate({
        policy: 'adapt_or_skip',
        facts: [{ ...chargedFact, validTo: '2026-12-01T00:00:00.000Z' }],
        assertions: [],
        now: NOW,
      }),
    ).toBeNull();
    expect(
      detectCandidate({
        policy: 'adapt_or_skip',
        facts: [],
        assertions: [{ ...lowSaid, subject: 'self' }],
        now: NOW,
      }),
    ).toBeNull();
  });

  it('gate persists and is reused; settle only writes the final ledger row', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new RoutineJudgmentStore(db, () => NOW);
    const gate = store.claimGate({
      jobId: 'job-g',
      scheduledFor: '2026-12-02T06:30:00.000Z',
      family: 'standard',
      policy: 'adapt_or_skip',
      ownerPrivate: true,
      candidate: { strength: 'skip', reason: 'charged_event', signalIds: ['fact:7'] },
      turnId: 'turn-g',
    });
    // A second claim with moved state cannot re-decide the occurrence.
    const again = store.claimGate({ ...gate, candidate: null, ownerPrivate: false });
    expect(again.candidate?.strength).toBe('skip');
    expect(again.ownerPrivate).toBe(true);
    expect(store.getGateByTurn('job-g', 'turn-g')?.candidate?.signalIds).toEqual(['fact:7']);
    // Final non-answer: executed, speaks, candidate signals recorded.
    const text = store.settleByTurn({
      jobId: 'job-g',
      turnId: 'turn-g',
      text: 'ROUTINE_DECISION: skip charged_event\n',
      final: 'non_answer',
    });
    expect(text).toBe(EMPTY_BODY_FALLBACK);
    expect(store.listRecent()[0]).toMatchObject({
      outcome: 'executed',
      reasonCode: 'invalid_declaration',
      signalIds: ['fact:7'],
      delivered: null,
    });
    // Budget final writes its own ledger reason.
    const budgetGate = store.claimGate({
      jobId: 'job-b',
      scheduledFor: '2026-12-02T06:30:00.000Z',
      family: 'morning_brief',
      policy: 'adapt_or_skip',
      ownerPrivate: true,
      candidate: null,
      turnId: 'turn-b',
    });
    expect(
      store.settleOccurrence({
        gate: budgetGate,
        turnId: 'turn-b',
        text: 'tetto raggiunto',
        final: 'budget',
      }),
    ).toBe('tetto raggiunto');
    expect(store.get('job-b', '2026-12-02T06:30:00.000Z')).toMatchObject({
      outcome: 'executed',
      reasonCode: 'budget',
      delivered: null,
    });
  });

  it('feedback: window, no skipping over, immutable verdict, history', () => {
    const db = new DatabaseCtor(':memory:');
    let clock = NOW;
    const store = new RoutineJudgmentStore(db, () => clock);
    const base = {
      family: 'standard' as const,
      policy: 'adapt_or_skip' as const,
      reasonCode: 'charged_event' as const,
      signalIds: [],
      turnId: 't',
    };
    store.record({
      ...base,
      jobId: 'old-skip',
      scheduledFor: '2026-11-01T06:30:00.000Z',
      outcome: 'skipped',
    });
    // Outside the attribution window: refused, history written.
    clock = new Date(NOW.getTime() + 72 * 60 * 60 * 1000);
    expect(store.recordFeedback('should_have_told')).toBeNull();
    expect(store.listFeedbackHistory()[0]?.refusal).toBe('no_occurrence_in_window');

    clock = NOW;
    store.record({
      ...base,
      jobId: 'job-a',
      scheduledFor: '2026-12-02T06:30:00.000Z',
      outcome: 'skipped',
    });
    store.record({
      ...base,
      jobId: 'job-b',
      scheduledFor: '2026-12-02T06:31:00.000Z',
      outcome: 'adapted',
    });
    store.markDelivered('job-b', '2026-12-02T06:31:00.000Z', true);
    // Most recent is adapted: should_have_told must not reach back to the skip.
    expect(store.recordFeedback('should_have_told')).toBeNull();
    expect(store.recordFeedback('accepted')?.jobId).toBe('job-b');
    // Immutable: a second verdict on the same occurrence is refused.
    expect(store.recordFeedback('false_alarm', { jobId: 'job-b' })).toBeNull();
    expect(store.get('job-b', '2026-12-02T06:31:00.000Z')?.ownerVerdict).toBe('accepted');
    const history = store.listFeedbackHistory(10);
    expect(history.some((h) => h.applied && h.verdict === 'accepted')).toBe(true);
    expect(history.some((h) => !h.applied && h.refusal === 'verdict_immutable')).toBe(true);
    // Named job still judges its own most recent occurrence.
    expect(store.recordFeedback('should_have_told', { jobId: 'job-a' })?.jobId).toBe('job-a');
  });

  it('feedback tool refuses when the room is absent', async () => {
    const db = new DatabaseCtor(':memory:');
    const store = new RoutineJudgmentStore(db, () => NOW);
    store.record({
      jobId: 'job-a',
      scheduledFor: '2026-12-02T06:30:00.000Z',
      family: 'standard',
      policy: 'adapt_or_skip',
      outcome: 'adapted',
      reasonCode: 'charged_event',
      signalIds: [],
      turnId: 't',
    });
    const tool = makeRoutineFeedbackTool(store);
    const ctx = {
      tenant: 'host',
      principal: { kind: 'owner' },
      turnId: 'x',
      sessionId: 's',
      taint: () => 0,
      intrinsicTaint: () => 0,
    } as never;
    const refused = await tool.handler({ verdict: 'accepted' }, ctx);
    expect(refused.isError).toBe(true);
    expect(store.listRecent()[0]?.ownerVerdict).toBeNull();
  });

  it('anchors: yesterday sleep across midnight, first morning message, source branch', () => {
    const quiet = { from: '23:00', to: '08:00', timezone: 'Europe/Rome' };
    // 00:30: last night's 23:30 sleep is yesterday's occurrence, in catch-up.
    const afterMidnight = planAnchors({
      now: new Date('2026-12-03T00:30:00+01:00'),
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: {
        start: new Date('2026-12-02T23:30:00+01:00'),
        end: new Date('2026-12-03T07:30:00+01:00'),
      },
      lastOwnerMessageAt: new Date('2026-12-02T22:00:00+01:00'),
    });
    const sleep = afterMidnight.find((a) => a.kind === 'sleep' && a.localDate === '2026-12-02');
    expect(sleep?.source).toBe('circadian');
    expect(sleep?.scheduledFor.toISOString()).toBe(
      new Date('2026-12-02T23:30:00+01:00').toISOString(),
    );
    // Sleep starting after midnight belongs to the previous night.
    const lateSleep = planAnchors({
      now: new Date('2026-12-03T01:00:00+01:00'),
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: {
        start: new Date('2026-12-03T00:30:00+01:00'),
        end: new Date('2026-12-03T08:30:00+01:00'),
      },
      lastOwnerMessageAt: null,
    });
    expect(lateSleep.find((a) => a.kind === 'sleep' && a.localDate === '2026-12-02')?.source).toBe(
      'circadian',
    );

    // Wake observed = FIRST morning message, not the latest one.
    const morning = planAnchors({
      now: new Date('2026-12-02T09:05:00+01:00'),
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: null,
      lastOwnerMessageAt: new Date('2026-12-02T09:00:00+01:00'),
      ownerMessageTimes: [
        new Date('2026-12-02T07:05:00+01:00'),
        new Date('2026-12-02T09:00:00+01:00'),
      ],
    });
    const wake = morning.find((a) => a.kind === 'wake' && a.localDate === '2026-12-02');
    expect(wake?.source).toBe('observed');
    expect(wake?.scheduledFor.toISOString()).toBe(
      new Date('2026-12-02T07:05:00+01:00').toISOString(),
    );

    // An evening message is not a wake; a night message inside quiet is not either.
    const eveningMsg = planAnchors({
      now: new Date('2026-12-02T21:35:00+01:00'),
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: null,
      lastOwnerMessageAt: new Date('2026-12-02T21:30:00+01:00'),
    });
    expect(eveningMsg.find((a) => a.kind === 'wake' && a.localDate === '2026-12-02')?.source).toBe(
      'quiet_hours',
    );
    const nightMsg = planAnchors({
      now: new Date('2026-12-02T08:05:00+01:00'),
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: null,
      lastOwnerMessageAt: new Date('2026-12-02T03:30:00+01:00'),
    });
    expect(nightMsg.find((a) => a.kind === 'wake' && a.localDate === '2026-12-02')?.source).toBe(
      'quiet_hours',
    );

    // Source names the effective branch: a sleep window ending yesterday
    // does not make today's quiet-hours wake "circadian".
    const staleWindow = planAnchors({
      now: new Date('2026-12-02T08:05:00+01:00'),
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: {
        start: new Date('2026-12-01T23:30:00+01:00'),
        end: new Date('2026-12-02T07:30:00+01:00'),
      },
      lastOwnerMessageAt: null,
    });
    // Window end IS today here: circadian is the effective branch.
    expect(staleWindow.find((a) => a.kind === 'wake' && a.localDate === '2026-12-02')?.source).toBe(
      'circadian',
    );
    const otherDay = planAnchors({
      now: new Date('2026-12-03T08:05:00+01:00'),
      timezone: 'Europe/Rome',
      quietHours: quiet,
      sleepWindow: {
        start: new Date('2026-12-01T23:30:00+01:00'),
        end: new Date('2026-12-02T07:30:00+01:00'),
      },
      lastOwnerMessageAt: null,
    });
    expect(otherDay.find((a) => a.kind === 'wake' && a.localDate === '2026-12-03')?.source).toBe(
      'quiet_hours',
    );
    expect(otherDay.find((a) => a.kind === 'sleep' && a.localDate === '2026-12-02')?.source).toBe(
      'quiet_hours',
    );
  });
});

describe('judge round 2 regressions', () => {
  it('strip: markdown/case variants and inline token never leak', () => {
    for (const text of [
      '**ROUTINE_DECISION:** skip charged_event\ntesto',
      '> routine_decision: skip charged_event\ntesto',
      '`Routine-Decision: skip charged_event`\ntesto',
      '- **routine_decision:** skip charged_event\ntesto',
      '### ROUTINE_DECISION : skip charged_event\ntesto',
      'ROUTINE_DECISION skip charged_event\ntesto',
      // Underscore-wrapped and decorations (`_*~`) after the token.
      '_ROUTINE_DECISION:_ skip charged_event\ntesto',
      '__ROUTINE_DECISION:__ skip charged_event\ntesto',
      '_ROUTINE_DECISION_ skip charged_event\ntesto',
      'ROUTINE_DECISION_: skip charged_event\ntesto',
      'ROUTINE_DECISION*: skip charged_event\ntesto',
      'ROUTINE_DECISION~: skip charged_event\ntesto',
      '*ROUTINE_DECISION:* skip charged_event\ntesto',
      '~ROUTINE_DECISION:~ skip charged_event\ntesto',
      '~~ROUTINE_DECISION:~~ skip charged_event\ntesto',
    ]) {
      expect(stripRoutineDecision(text)).toBe('testo');
    }
    expect(stripRoutineDecision('ciao **ROUTINE_DECISION:** skip charged_event')).toBe('ciao');
    expect(stripRoutineDecision('ciao _ROUTINE_DECISION:_ skip charged_event')).toBe('ciao');
    expect(stripRoutineDecision('parliamo di routine_decision in generale')).toBe(
      'parliamo di routine_decision in generale',
    );
    expect(stripRoutineDecision('parliamo di _routine_decision_ in generale')).toBe(
      'parliamo di _routine_decision_ in generale',
    );
    expect(stripRoutineDecision('my_routine_decision: skip charged_event')).toBe(
      'my_routine_decision: skip charged_event',
    );
  });

  it('ungated settleByTurn: candidate null, fallback + ledger executed, no retroactive skip', () => {
    const db = new DatabaseCtor(':memory:');
    const jobs = new JobStore(db, () => NOW);
    const job = jobs.add({
      cron: '30 7 * * *',
      timezone: 'Europe/Rome',
      goal: 'brief',
      channel: 'cli',
      deviationPolicy: 'adapt_or_skip',
    });
    const fires = new JobFireStore(db);
    const scheduledFor = job.nextFireAt.toISOString();
    fires.claim(job.id, scheduledFor);
    fires.bind(job.id, scheduledFor, 'turn-ungated');
    const store = new RoutineJudgmentStore(db, () => NOW);
    // No gate was persisted before the model ran: the skip declaration
    // in the text is unarmed and must not silence the occurrence.
    const text = store.settleByTurn({
      jobId: job.id,
      turnId: 'turn-ungated',
      text: 'ROUTINE_DECISION: skip charged_event\n',
      final: 'answered',
    });
    expect(text).toBe(EMPTY_BODY_FALLBACK);
    expect(store.get(job.id, scheduledFor)).toMatchObject({
      outcome: 'executed',
      reasonCode: 'no_candidate',
      delivered: null,
    });
    expect(store.getGate(job.id, scheduledFor)).toBeNull();
  });

  it('delivered: settle leaves null, skip marks false, feedback needs delivered true', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new RoutineJudgmentStore(db, () => NOW);
    const gate = store.claimGate({
      jobId: 'job-d',
      scheduledFor: '2026-12-02T06:30:00.000Z',
      family: 'standard',
      policy: 'adapt_or_skip',
      ownerPrivate: true,
      candidate: { strength: 'skip', reason: 'charged_event', signalIds: ['fact:7'] },
      turnId: 'turn-d',
    });
    expect(
      store.settleOccurrence({
        gate,
        turnId: 'turn-d',
        text: 'ROUTINE_DECISION: adapt charged_event\nciao',
        final: 'answered',
      }),
    ).toBe('ciao');
    expect(store.get('job-d', gate.scheduledFor)?.delivered).toBeNull();
    expect(store.recordFeedback('accepted')).toBeNull();
    store.markDeliveredForTurn('turn-d', true);
    expect(store.recordFeedback('accepted')?.ownerVerdict).toBe('accepted');

    const skipGate = store.claimGate({
      jobId: 'job-s',
      scheduledFor: '2026-12-02T06:31:00.000Z',
      family: 'standard',
      policy: 'adapt_or_skip',
      ownerPrivate: true,
      candidate: { strength: 'skip', reason: 'charged_event', signalIds: [] },
      turnId: 'turn-s',
    });
    expect(
      store.settleOccurrence({
        gate: skipGate,
        turnId: 'turn-s',
        text: 'ROUTINE_DECISION: skip charged_event\n',
        final: 'answered',
      }),
    ).toBe('');
    expect(store.get('job-s', skipGate.scheduledFor)?.delivered).toBe(false);
  });

  it('feedback: direct window query reaches past 200 newer rows', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new RoutineJudgmentStore(db, () => NOW);
    const base = {
      family: 'standard' as const,
      policy: 'adapt_or_skip' as const,
      reasonCode: 'no_candidate' as const,
      signalIds: [],
      turnId: 't',
      outcome: 'executed' as const,
    };
    store.record({ ...base, jobId: 'target-job', scheduledFor: '2026-12-02T06:00:00.000Z' });
    store.markDelivered('target-job', '2026-12-02T06:00:00.000Z', true);
    for (let i = 0; i < 250; i++) {
      store.record({
        ...base,
        jobId: `noise-${i}`,
        scheduledFor: `2026-12-02T06:${String(10 + (i % 40)).padStart(2, '0')}:00.000Z`,
      });
    }
    expect(store.recordFeedback('accepted', { jobId: 'target-job' })?.jobId).toBe('target-job');
  });

  it('feedback capability: maxTaint 1, honestly irreversible, handler refuses taint > 1', async () => {
    expect(routineFeedbackCapability.maxTaint).toBe(1);
    expect(routineFeedbackCapability.reversible).toBe('no');
    const db = new DatabaseCtor(':memory:');
    const store = new RoutineJudgmentStore(db, () => NOW);
    store.record({
      jobId: 'job-t',
      scheduledFor: '2026-12-02T06:30:00.000Z',
      family: 'standard',
      policy: 'adapt_or_skip',
      outcome: 'adapted',
      reasonCode: 'charged_event',
      signalIds: [],
      turnId: 't',
    });
    store.markDelivered('job-t', '2026-12-02T06:30:00.000Z', true);
    const tool = makeRoutineFeedbackTool(store);
    const ctx = (taint: number) =>
      ({
        tenant: 'host',
        principal: { kind: 'owner' },
        room: { audience: { kind: 'owner-private' } },
        turnId: 'x',
        sessionId: 's',
        taint: () => taint,
        intrinsicTaint: () => taint,
      }) as never;
    const refused = await tool.handler({ verdict: 'accepted' }, ctx(2));
    expect(refused.isError).toBe(true);
    expect(store.listRecent()[0]?.ownerVerdict).toBeNull();
    const ok = await tool.handler({ verdict: 'accepted' }, ctx(1));
    expect(ok.isError).toBeUndefined();
    expect(store.listRecent()[0]?.ownerVerdict).toBe('accepted');
  });

  it('detector query: eligibility before cap — ineligible charged rows cannot starve the said fact', () => {
    const db = new DatabaseCtor(':memory:');
    const memory = new MemoryStore(db);
    const owner = memory.upsertEntity('host', 'Owner', 'person', '2026-12-01T00:00:00Z');
    const ep = memory.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 'x',
      role: 'user',
      kind: 'message',
      content: 'x',
      trustTier: 0,
      createdAt: '2026-12-01T00:00:00Z',
    });
    const fact = (over: Record<string, unknown>) =>
      memory.addFact({
        tenantId: 'host',
        subjectId: owner,
        predicate: `p_${Math.random()}`,
        objectValue: 'x',
        episodeId: ep,
        trustTier: 0,
        confidence: 0.9,
        importance: 2,
        extractionV: 1,
        recordedAt: '2026-12-01T19:00:00.000Z',
        ...over,
      } as never);
    const saidId = fact({ origin: 'said' });
    // Five newer charged rows the detector must ignore: imported origin and
    // an expired validity window among them.
    for (let i = 0; i < 5; i++) {
      fact({
        origin: i === 0 ? 'said' : 'imported',
        recordedAt: `2026-12-02T0${i}:00:00.000Z`,
        ...(i === 0 ? { validTo: '2026-12-02T01:00:00.000Z' } : {}),
      });
    }
    const facts = memory.routineDeviationFacts('host', NOW);
    expect(facts.map((f) => f.id)).toContain(saidId);
    const candidate = detectCandidate({
      policy: 'adapt_or_skip',
      facts: facts.map((f) => ({
        id: f.id,
        importance: f.importance,
        trustTier: f.trustTier,
        origin: f.origin,
        recordedAt: f.recordedAt,
        validFrom: f.validFrom,
        validTo: f.validTo,
      })),
      assertions: [],
      now: NOW,
    });
    expect(candidate?.strength).toBe('skip');
    expect(candidate?.signalIds).toContain(`fact:${saidId}`);
  });
});
