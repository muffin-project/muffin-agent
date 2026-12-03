import DatabaseCtor from 'better-sqlite3';
import { expect, it } from 'vitest';
import { JobError, JobStore } from './jobs.js';

it.each(['Not/AZone', ''])('rejects the immediate job timezone %j before writing', (timezone) => {
  const db = new DatabaseCtor(':memory:');
  try {
    const store = new JobStore(db);
    expect(() => store.addOnce({ timezone, channel: 'cli', goal: 'fixture' })).toThrow(JobError);
    expect(store.list()).toEqual([]);
  } finally {
    db.close();
  }
});
