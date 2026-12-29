import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  applyInitiativeDeclaration,
  InitiativeStore,
  initiativeRails,
  settleInitiativeText,
  stripInitiativeDecision,
} from './initiative.js';
import { JobStore } from './jobs.js';

const QUIET = { from: '23:00', to: '08:00', timezone: 'Europe/Rome' };
const NOON = new Date('2026-06-15T12:00:00Z');
const NIGHT = new Date('2026-06-15T01:00:00Z');

const base = {
  kind: 'evening' as const,
  source: 'quiet_hours' as const,
  now: NOON,
  quietHours: QUIET,
  budgetExhausted: false,
  ownerPrivate: true,
  channel: 'telegram',
  trigger: { tier: 0 as const, kind: 'commitment_due' as const, anchor: 'commitment:s:1:x' },
};

describe('initiativeRails — decideProactive, not a copy', () => {
  it('passes when rails are clean (model judges)', () => {
    expect(initiativeRails(base)).toBeNull();
  });
  it('budget defers retryable, quiet defers to its end, observed wake beats quiet', () => {
    expect(initiativeRails({ ...base, budgetExhausted: true })).toMatchObject({
      verdict: 'defer',
      reason: 'budget',
      retryAt: NOON,
    });
    const quiet = initiativeRails({ ...base, now: NIGHT });
    expect(quiet).toMatchObject({ verdict: 'defer', reason: 'quiet_hours' });
    expect(quiet?.retryAt?.getTime()).toBeGreaterThan(NIGHT.getTime());
    expect(initiativeRails({ ...base, kind: 'wake', source: 'observed', now: NIGHT })).toBeNull();
    // A circadian wake inside quiet hours does not beat them.
    expect(
      initiativeRails({ ...base, kind: 'wake', source: 'circadian', now: NIGHT }),
    ).toMatchObject({ verdict: 'defer', reason: 'quiet_hours' });
  });
  it('ownerAwake expires with the anchor window', () => {
    const anchorAt = new Date('2026-06-15T04:40:00Z'); // observed wake 06:40 Rome
    // Inside the window, quiet is beaten.
    expect(
      initiativeRails({
        ...base,
        kind: 'wake',
        source: 'observed',
        anchorAt,
        now: new Date('2026-06-15T05:30:00Z'),
      }),
    ).toBeNull();
    // That night the morning observation proves nothing: quiet defers.
    expect(
      initiativeRails({
        ...base,
        kind: 'wake',
        source: 'observed',
        anchorAt,
        now: new Date('2026-06-15T21:30:00Z'),
      }),
    ).toMatchObject({ verdict: 'defer', reason: 'quiet_hours' });
  });
  it('tier and lineage denies come from the gate', () => {
    expect(initiativeRails({ ...base, trigger: { ...base.trigger, tier: 2 } })).toMatchObject({
      verdict: 'silence',
      reason: 'tainted_signal',
    });
    expect(
      initiativeRails({
        ...base,
        trigger: {
          ...base.trigger,
          lineage: { ownerBytes: false, untrusted: true },
        },
      }),
    ).toMatchObject({ verdict: 'silence', reason: 'tainted_signal' });
    expect(
      initiativeRails({
        ...base,
        trigger: {
          ...base.trigger,
          lineage: { ownerBytes: true, untrusted: true },
        },
      }),
    ).toBeNull();
  });
  it('non-owner-private defers retryable, never burns the day', () => {
    expect(initiativeRails({ ...base, ownerPrivate: false })).toMatchObject({
      verdict: 'defer',
      reason: 'not_owner_private',
    });
  });
});

describe('applyInitiativeDeclaration — model verdict, code enforcement', () => {
  it('share delivers the body, declaration stripped', () => {
    expect(
      applyInitiativeDeclaration(
        'INITIATIVE_DECISION: share concrete_signal\nDomani alle 9: dentista.',
      ),
    ).toEqual({
      verdict: 'share',
      reason: 'concrete_signal',
      deliverText: 'Domani alle 9: dentista.',
    });
  });
  it('silence delivers nothing', () => {
    expect(applyInitiativeDeclaration('INITIATIVE_DECISION: silence model_silence')).toEqual({
      verdict: 'silence',
      reason: 'model_silence',
      deliverText: '',
    });
  });
  it('no declaration = no unsolicited message', () => {
    expect(applyInitiativeDeclaration('Ciao! Ho notato una cosa.')).toEqual({
      verdict: 'silence',
      reason: 'invalid_declaration',
      deliverText: '',
    });
  });
  it('share with empty body or mismatched reason is silence', () => {
    expect(applyInitiativeDeclaration('INITIATIVE_DECISION: share concrete_signal').verdict).toBe(
      'silence',
    );
    expect(applyInitiativeDeclaration('INITIATIVE_DECISION: share model_silence\nx').verdict).toBe(
      'silence',
    );
    expect(applyInitiativeDeclaration('INITIATIVE_DECISION: silence concrete_signal').verdict).toBe(
      'silence',
    );
  });
  it('strip removes machinery variants anywhere', () => {
    expect(stripInitiativeDecision('Testo\n**initiative_decision:** share concrete_signal')).toBe(
      'Testo',
    );
  });
});

describe('InitiativeStore diary', () => {
  it('claim-first, winner-only settle, replay delivers empty never null', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new InitiativeStore(db, () => NOON);
    expect(
      store.claim({
        kind: 'evening',
        localDate: '2026-06-15',
        verdict: 'prepare',
        reason: 'concrete_signal',
        signalIds: ['commitment:s:1:2026-06-16T07:00:00.000Z'],
      }),
    ).toBe(true);
    expect(
      store.claim({
        kind: 'evening',
        localDate: '2026-06-15',
        verdict: 'prepare',
        reason: 'concrete_signal',
        signalIds: [],
      }),
    ).toBe(false);
    expect(store.attachJob('evening', '2026-06-15', 'job-1')).toBe(true);
    expect(store.attachJob('evening', '2026-06-15', 'job-2')).toBe(false);
    expect(
      settleInitiativeText(
        store,
        'job-1',
        'INITIATIVE_DECISION: silence model_silence',
        'answered',
      ),
    ).toBe('');
    expect(store.get('evening', '2026-06-15')).toMatchObject({
      verdict: 'silence',
      reason: 'model_silence',
      jobId: 'job-1',
    });
    // Replay/loser: empty, so no caller falls through to raw delivery.
    expect(
      settleInitiativeText(
        store,
        'job-1',
        'INITIATIVE_DECISION: share concrete_signal\nx',
        'answered',
      ),
    ).toBe('');
    expect(settleInitiativeText(store, 'unknown-job', 'x', 'answered')).toBeNull();
    db.close();
  });

  it('every non-share final is recorded silence with its reason, delivering nothing', () => {
    for (const final of ['ask', 'error', 'budget', 'thrown'] as const) {
      const db = new DatabaseCtor(':memory:');
      const store = new InitiativeStore(db, () => NOON);
      store.claim({
        kind: 'wake',
        localDate: '2026-06-15',
        verdict: 'prepare',
        reason: 'concrete_signal',
        signalIds: [],
        jobId: 'job-2',
      });
      expect(settleInitiativeText(store, 'job-2', 'testo da non consegnare', final)).toBe('');
      expect(store.get('wake', '2026-06-15')).toMatchObject({
        verdict: 'silence',
        reason: final,
      });
      db.close();
    }
  });

  it('defer is retryable: superseded by the next verdict, terminal verdicts are not', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new InitiativeStore(db, () => NOON);
    expect(
      store.claim({
        kind: 'wake',
        localDate: '2026-06-15',
        verdict: 'defer',
        reason: 'budget',
        signalIds: [],
        retryAt: NOON,
      }),
    ).toBe(true);
    expect(store.dueDefers(NOON)).toHaveLength(1);
    expect(
      store.claim({
        kind: 'wake',
        localDate: '2026-06-15',
        verdict: 'prepare',
        reason: 'concrete_signal',
        signalIds: [],
      }),
    ).toBe(true);
    expect(store.dueDefers(NOON)).toHaveLength(0);
    expect(
      store.claim({
        kind: 'wake',
        localDate: '2026-06-15',
        verdict: 'silence',
        reason: 'no_sensor_event',
        signalIds: [],
      }),
    ).toBe(false);
    db.close();
  });

  it('anchor_at is preserved across defer refreshes: the window never slides', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new InitiativeStore(db, () => NOON);
    const anchorAt = new Date('2026-06-15T04:40:00Z');
    store.claim({
      kind: 'wake',
      localDate: '2026-06-15',
      verdict: 'defer',
      reason: 'budget',
      signalIds: [],
      retryAt: NOON,
      anchorAt,
    });
    store.claim({
      kind: 'wake',
      localDate: '2026-06-15',
      verdict: 'defer',
      reason: 'budget',
      signalIds: [],
      retryAt: NOON,
      anchorAt: new Date('2026-06-15T09:40:00Z'),
    });
    expect(store.get('wake', '2026-06-15')?.anchorAt).toBe(anchorAt.toISOString());
    db.close();
  });

  it('claim+job+attach are atomic: a fault rolls all three back', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new InitiativeStore(db, () => NOON);
    const jobs = new JobStore(db, () => NOON);
    expect(() =>
      store.claimPrepareWithJob(
        {
          kind: 'evening',
          localDate: '2026-06-15',
          reason: 'concrete_signal',
          signalIds: [],
        },
        () => {
          jobs.addOnce({ channel: 'telegram', goal: 'prepara' });
          throw new Error('fault injection');
        },
      ),
    ).toThrow('fault injection');
    expect(store.get('evening', '2026-06-15')).toBeNull();
    expect(jobs.list()).toHaveLength(0);
    const jobId = store.claimPrepareWithJob(
      {
        kind: 'evening',
        localDate: '2026-06-15',
        reason: 'concrete_signal',
        signalIds: [],
      },
      () => jobs.addOnce({ channel: 'telegram', goal: 'prepara' }).id,
    );
    expect(jobId).not.toBeNull();
    expect(store.get('evening', '2026-06-15')?.jobId).toBe(jobId);
    db.close();
  });

  it('claim+pull are atomic: a failed pull leaves no diary share', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new InitiativeStore(db, () => NOON);
    expect(
      store.claimBriefWithPull(
        {
          kind: 'wake',
          localDate: '2026-06-15',
          reason: 'armed_routine',
          signalIds: [],
          jobId: 'brief-1',
        },
        () => false,
      ),
    ).toBe(false);
    expect(store.get('wake', '2026-06-15')).toBeNull();
    expect(
      store.claimBriefWithPull(
        {
          kind: 'wake',
          localDate: '2026-06-15',
          reason: 'armed_routine',
          signalIds: [],
          jobId: 'brief-1',
        },
        () => true,
      ),
    ).toBe(true);
    // The brief job is not a preparation: its settle is the routine's.
    expect(settleInitiativeText(store, 'brief-1', 'brief text', 'answered')).toBeNull();
    db.close();
  });

  it('share burns the signal anchor; cooldown sees the other anchor', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new InitiativeStore(db, () => NOON);
    const signalId = 'commitment:s:1:2026-06-16T07:00:00.000Z';
    store.claim({
      kind: 'evening',
      localDate: '2026-06-15',
      verdict: 'prepare',
      reason: 'concrete_signal',
      signalIds: [signalId],
      jobId: 'job-3',
    });
    expect(store.hasSharedSignal(signalId)).toBe(false);
    expect(
      settleInitiativeText(
        store,
        'job-3',
        'INITIATIVE_DECISION: share concrete_signal\nDomani dentista.',
        'answered',
      ),
    ).toBe('Domani dentista.');
    expect(store.hasSharedSignal(signalId)).toBe(true);
    expect(store.sharedToday('2026-06-15', 'wake')).toBe(true);
    expect(store.sharedToday('2026-06-15', 'evening')).toBe(false);
    db.close();
  });
});

describe('JobStore.pullForward', () => {
  it('CAS: pulls earlier only against the exact cursor', () => {
    const db = new DatabaseCtor(':memory:');
    const jobs = new JobStore(db, () => new Date('2026-06-15T05:00:00Z'));
    const job = jobs.add({
      cron: '30 7 * * *',
      timezone: 'Europe/Rome',
      channel: 'telegram',
      goal: 'brief',
      routineFamily: 'morning_brief',
      deviationPolicy: 'adapt_or_skip',
      origin: { tenant: 'host', surface: 'telegram', principal: 'owner', tier: 0 },
    });
    const wake = new Date('2026-06-15T04:40:00Z');
    expect(jobs.pullForward(job.id, new Date('2026-06-15T00:00:00Z'), wake)).toBe(false);
    expect(jobs.pullForward(job.id, job.nextFireAt, wake)).toBe(true);
    expect(jobs.get(job.id)?.nextFireAt.toISOString()).toBe(wake.toISOString());
    expect(jobs.due(new Date('2026-06-15T04:41:00Z')).map((j) => j.id)).toContain(job.id);
    db.close();
  });
});
