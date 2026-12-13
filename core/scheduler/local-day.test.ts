import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { JobError, JobStore } from './jobs.js';

const schedule = {
  cron: '30 10 * * *',
  timezone: 'Europe/Rome',
  channel: 'cli',
  goal: 'Daily lesson',
};
const start = new Date('2027-03-28T08:00:00Z');
const monday = new Date('2027-03-29T08:30:00Z');
const tuesday = new Date('2027-03-30T08:30:00Z');

describe('local-day routine policy', () => {
  it('retains the first slot through a half-hour rollback, including on late startup', () => {
    const db = new Database(':memory:');
    let now = new Date('2027-04-02T22:30:00Z');
    try {
      const jobs = new JobStore(db, () => now);
      const spec = {
        ...schedule,
        cron: '0 10,16 * * *',
        timezone: 'Australia/Lord_Howe',
        oncePerLocalDay: true,
      };
      const live = jobs.add(spec);
      const offline = jobs.add(spec);
      const sunday = new Date('2027-04-03T23:30:00Z');
      now = live.nextFireAt;
      expect(jobs.markRan(live.id)?.nextFireAt).toEqual(sunday);
      now = new Date('2027-04-04T01:00:00Z');
      expect(jobs.prepareDue(offline, now)?.nextFireAt).toEqual(sunday);
    } finally {
      db.close();
    }
  });

  it('migrates an existing identical reminder without changing its catch-up or provenance', () => {
    const db = new Database(':memory:');
    try {
      const old = new JobStore(db, () => start);
      const reminder = old.add({
        ...schedule,
        origin: {
          tenant: 'host',
          surface: 'telegram',
          principal: 'owner',
          turnId: 'original',
          tier: 2,
        },
      });
      db.exec('ALTER TABLE jobs DROP COLUMN once_per_local_day');
      // The same ISO instant without fractional seconds must still advance.
      db.prepare('UPDATE jobs SET next_fire_at = ? WHERE id = ?').run(
        reminder.nextFireAt.toISOString().replace('.000Z', 'Z'),
        reminder.id,
      );
      const jobs = new JobStore(db, () => monday);
      const [due] = jobs.due();
      expect(due).toEqual({ ...reminder, oncePerLocalDay: false });
      if (!due) throw new Error('Missing legacy job');
      expect(jobs.prepareDue(due, monday)).toEqual(reminder);
      expect(jobs.markRan(reminder.id)?.nextFireAt).toEqual(tuesday);
    } finally {
      db.close();
    }
  });

  it('rejects one-shots, scripts and non-booleans before persistence', () => {
    const db = new Database(':memory:');
    try {
      const jobs = new JobStore(db, () => start);
      expect(() => jobs.add({ ...schedule, oncePerLocalDay: true, once: true })).toThrow(JobError);
      expect(() =>
        jobs.add({
          cron: schedule.cron,
          timezone: schedule.timezone,
          channel: 'cli',
          oncePerLocalDay: true,
          kind: 'script',
          script: 'true',
        }),
      ).toThrow(JobError);
      expect(() =>
        jobs.add({ ...schedule, oncePerLocalDay: 'false' as unknown as boolean }),
      ).toThrow(JobError);
      expect(jobs.list()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('keeps the first eligible slot including midnight and ignores stale cursor updates', () => {
    const db = new Database(':memory:');
    let now = start;
    try {
      const jobs = new JobStore(db, () => now);
      const job = jobs.add({ ...schedule, cron: '0 0,11 * * *', oncePerLocalDay: true });
      expect(job.nextFireAt.toISOString()).toBe('2027-03-28T09:00:00.000Z');
      now = new Date('2027-03-28T22:00:00Z'); // Monday midnight in Rome
      const eligible = jobs.prepareDue(job, now);
      expect(eligible).toMatchObject({ nextFireAt: now, lastRunAt: null });
      expect(jobs.markRan(job.id, job.nextFireAt)).toBeNull();
      expect(jobs.markRan(job.id, now)?.nextFireAt.toISOString()).toBe('2027-03-29T22:00:00.000Z');
      expect(jobs.prepareDue(job, now)).toBeNull();
      expect(jobs.due(new Date('2027-03-29T12:00:00Z'))).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('skips only missed dates and does not fabricate a run on a non-cron day', () => {
    const db = new Database(':memory:');
    try {
      const jobs = new JobStore(db, () => start);
      const job = jobs.add({ ...schedule, cron: '30 10 * * 0', oncePerLocalDay: true });
      const stamp = job.nextFireAt.toISOString();
      jobs.fires.claim(job.id, stamp);
      expect(jobs.prepareDue(job, monday)).toBeNull();
      expect(jobs.get(job.id)).toMatchObject({
        lastRunAt: null,
        nextFireAt: new Date('2027-04-04T08:30:00Z'),
      });
      expect(jobs.fires.get(job.id, stamp)).toMatchObject({
        turnId: null,
        silent: false,
        settledAt: expect.any(String),
      });
    } finally {
      db.close();
    }
  });
});
