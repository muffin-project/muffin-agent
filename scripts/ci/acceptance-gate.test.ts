import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script shared with the workflow
import { mergeReports, verdict } from './acceptance-gate.mjs';

const needs = (dco: string, plan: string, run: string, shard: string, shards = '[1,2,3]') => ({
  dco: { result: dco },
  'accettazione-plan': { result: plan, outputs: { run, shards } },
  'accettazione-shard': { result: shard },
});

describe('accettazione aggregate verdict', () => {
  it('passes when the plan said run and every shard succeeded, and asks for the row report', () => {
    expect(verdict(needs('success', 'success', 'true', 'success'))).toMatchObject({
      ok: true,
      report: true,
      shards: 3,
    });
  });

  it('passes a legitimate skip only when the shards were skipped', () => {
    expect(verdict(needs('success', 'success', 'false', 'skipped'))).toMatchObject({
      ok: true,
      report: false,
    });
  });

  it.each([
    ['a failed shard', needs('success', 'success', 'true', 'failure')],
    ['a cancelled shard', needs('success', 'success', 'true', 'cancelled')],
    ['shards skipped although the plan said run', needs('success', 'success', 'true', 'skipped')],
    [
      'shards that ran although the plan said skip',
      needs('success', 'success', 'false', 'success'),
    ],
    ['a failed dco', needs('failure', 'success', 'false', 'skipped')],
    ['a failed plan', needs('success', 'failure', '', 'skipped')],
    ['no planned shards', needs('success', 'success', 'true', 'success', '[]')],
    ['a missing dependency', { dco: { result: 'success' } }],
  ])('fails on %s', (_name, n) => {
    const v = verdict(n);
    expect(v.ok).toBe(false);
    expect(v.report).toBe(false);
    expect(v.reasons.length).toBeGreaterThan(0);
  });
});

describe('shard report merge', () => {
  const shard = (name: string, passed: number, failed = 0) => ({
    numTotalTests: passed + failed,
    numPassedTests: passed,
    numFailedTests: failed,
    success: failed === 0,
    startTime: name === 'a' ? 20 : 10,
    testResults: [{ name, status: failed ? 'failed' : 'passed', assertionResults: [] }],
  });

  it('concatenates files, sums counters, keeps the worst success and the earliest start', () => {
    const m = mergeReports([shard('a', 3), shard('b', 2, 1)]);
    expect(m.testResults.map((t: { name: string }) => t.name)).toEqual(['a', 'b']);
    expect(m).toMatchObject({
      numTotalTests: 6,
      numPassedTests: 5,
      numFailedTests: 1,
      success: false,
      startTime: 10,
    });
  });

  it('refuses an empty set or a report without testResults', () => {
    expect(() => mergeReports([])).toThrow();
    expect(() => mergeReports([{}])).toThrow();
  });
});
