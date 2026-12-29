import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  applyInitiativeDeclaration,
  initiativeRails,
  InitiativeStore,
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
  signal: null,
  armedRoutine: false,
};

describe('initiativeRails — boundaries only, no opinion', () => {
  it('passes when rails are clean (model judges)', () => {
    expect(initiativeRails(base)).toBeNull();
  });
  it('budget defers, quiet defers, observed wake beats quiet', () => {
    expect(initiativeRails({ ...base, budgetExhausted: true })).toEqual({ verdict: 'defer', reason: 'budget' });
    expect(initiativeRails({ ...base, now: NIGHT })).toEqual({ verdict: 'defer', reason: 'quiet_hours' });
    expect(initiativeRails({ ...base, kind: 'wake', source: 'observed', now: NIGHT })).toBeNull();
  });
  it('tainted signal never arms; armed routine is not blocked by it', () => {
    const signal = { id: 'commitment:s:1', tier: 2 as const, dueAt: NOON };
    expect(initiativeRails({ ...base, signal })).toEqual({ verdict: 'silence', reason: 'tainted_signal' });
    expect(initiativeRails({ ...base, kind: 'wake', signal, armedRoutine: true })).toBeNull();
  });
  it('non-owner-private silences', () => {
    expect(initiativeRails({ ...base, ownerPrivate: false })).toEqual({ verdict: 'silence', reason: 'not_owner_private' });
  });
});

describe('applyInitiativeDeclaration — model verdict, code enforcement', () => {
  it('share delivers the body, declaration stripped', () => {
    expect(applyInitiativeDeclaration('INITIATIVE_DECISION: share concrete_signal\nDomani alle 9: dentista.')).toEqual({
      verdict: 'share', reason: 'concrete_signal', deliverText: 'Domani alle 9: dentista.',
    });
  });
  it('silence delivers nothing', () => {
    expect(applyInitiativeDeclaration('INITIATIVE_DECISION: silence model_silence')).toEqual({
      verdict: 'silence', reason: 'model_silence', deliverText: '',
    });
  });
  it('no declaration = no unsolicited message', () => {
    expect(applyInitiativeDeclaration('Ciao! Ho notato una cosa.')).toEqual({
      verdict: 'silence', reason: 'invalid_declaration', deliverText: '',
    });
  });
  it('share with empty body is silence, not a blank bubble', () => {
    expect(applyInitiativeDeclaration('INITIATIVE_DECISION: share concrete_signal').verdict).toBe('silence');
  });
  it('strip removes machinery variants anywhere', () => {
    expect(stripInitiativeDecision('Testo\n**initiative_decision:** share concrete_signal')).toBe('Testo');
  });
});

describe('InitiativeStore diary', () => {
  it('claim-first: one verdict per kind/day, settle closes prepare once', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new InitiativeStore(db, () => NOON);
    expect(store.claim({ kind: 'evening', localDate: '2026-06-15', verdict: 'prepare', reason: 'concrete_signal', signalIds: ['commitment:s:1'] })).toBe(true);
    expect(store.claim({ kind: 'evening', localDate: '2026-06-15', verdict: 'prepare', reason: 'concrete_signal', signalIds: [] })).toBe(false);
    store.attachJob('evening', '2026-06-15', 'job-1');
    expect(settleInitiativeText(store, 'job-1', 'INITIATIVE_DECISION: silence model_silence', 'answered')).toBe('');
    expect(store.get('evening', '2026-06-15')).toMatchObject({ verdict: 'silence', reason: 'model_silence', jobId: 'job-1' });
    expect(settleInitiativeText(store, 'job-1', 'INITIATIVE_DECISION: share concrete_signal\nx', 'answered')).toBeNull();
    db.close();
  });
  it('non-answered final delivers stripped error text, diary silence', () => {
    const db = new DatabaseCtor(':memory:');
    const store = new InitiativeStore(db, () => NOON);
    store.claim({ kind: 'wake', localDate: '2026-06-15', verdict: 'prepare', reason: 'concrete_signal', signalIds: [], jobId: 'job-2' });
    expect(settleInitiativeText(store, 'job-2', 'budget esaurito', 'budget')).toBe('budget esaurito');
    expect(store.get('wake', '2026-06-15')?.verdict).toBe('silence');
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
