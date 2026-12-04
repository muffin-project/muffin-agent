import { join } from 'node:path';
import { expect, it } from 'vitest';
import { install } from '../harness.js';

it('isolates recurring jobs across two Muffin Homes in the same account', async () => {
  const inst = await install({ compiled: true, env: { MUFFIN_EXEC_LOCAL: '' }, main: [] });
  try {
    // Keep the account, XDG config, workspace, and command identical.
    const secondHome = join(inst.workspace, 'second-home');
    const firstGoal = 'Water the synthetic greenhouse';
    const secondGoal = 'Count the synthetic weather balloons';
    const addJob = ['jobs', 'add', '--cron', '0 8 * * *', '--tz', 'UTC', '--channel', 'cli'];
    const listJobs = ['jobs', 'list'];

    const firstAdd = await inst.muffin([...addJob, firstGoal]);
    expect(firstAdd.code, firstAdd.err).toBe(0);
    const firstBefore = await inst.muffin(listJobs);
    expect(firstBefore.code, firstBefore.err).toBe(0);
    expect(firstBefore.out).toContain(firstGoal);

    const initSecond = await inst.muffinAt(
      secondHome,
      ['init', '--provider', 'openai-compat', '--base-url', inst.provider.baseUrl],
      'sk-acceptance-fake-key',
    );
    expect(initSecond.code, initSecond.err).toBe(0);
    const secondBefore = await inst.muffinAt(secondHome, listJobs);
    expect(secondBefore.code, secondBefore.err).toBe(0);
    expect(secondBefore.out).not.toContain(firstGoal);

    const secondAdd = await inst.muffinAt(secondHome, [...addJob, secondGoal]);
    expect(secondAdd.code, secondAdd.err).toBe(0);
    const secondAfter = await inst.muffinAt(secondHome, listJobs);
    expect(secondAfter.code, secondAfter.err).toBe(0);
    expect(secondAfter.out).toContain(secondGoal);
    expect(secondAfter.out).not.toContain(firstGoal);

    const firstAfter = await inst.muffin(listJobs);
    expect(firstAfter.code, firstAfter.err).toBe(0);
    expect(firstAfter.out).toBe(firstBefore.out);
    expect(inst.provider.main()).toHaveLength(0);
  } finally {
    await inst.cleanup();
  }
}, 60_000);
