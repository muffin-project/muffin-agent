import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script shared with the workflow
import { classify, failedFiles, render } from './flake-ledger.mjs';

const file = (name: string, tests: Array<[string, 'passed' | 'failed']>, status = 'passed') => ({
  name,
  status,
  assertionResults: tests.map(([fullName, s]) => ({
    fullName,
    status: s,
    failureMessages: s === 'failed' ? ['boom'] : [],
  })),
});

describe('flake ledger', () => {
  const first = {
    testResults: [
      file(
        'a.test.ts',
        [
          ['a one', 'failed'],
          ['a two', 'passed'],
        ],
        'failed',
      ),
      file('b.test.ts', [['b one', 'failed']], 'failed'),
      file('c.test.ts', [], 'failed'),
    ],
  };

  it('lists each failing file once, including a file that failed to load', () => {
    expect(failedFiles(first)).toEqual(['a.test.ts', 'b.test.ts', 'c.test.ts']);
  });

  it('calls a test flaky only if it passed when re-run alone, broken otherwise', () => {
    const rerun = {
      testResults: [
        file('a.test.ts', [
          ['a one', 'passed'],
          ['a two', 'passed'],
        ]),
        file('b.test.ts', [['b one', 'failed']], 'failed'),
      ],
    };
    const { flaky, broken } = classify(first, rerun);
    expect(flaky.map((f: { test: string }) => f.test)).toEqual(['a one']);
    expect(broken.map((f: { file: string }) => f.file).sort()).toEqual(['b.test.ts', 'c.test.ts']);
  });

  it('treats a test that did not run again as broken, never as flaky', () => {
    const { flaky, broken } = classify(first, { testResults: [] });
    expect(flaky).toEqual([]);
    expect(broken).toHaveLength(3);
  });

  it('renders both lists and says so when there is nothing to report', () => {
    expect(render('linux', classify(first, { testResults: [] }))).toContain('**Broken**');
    expect(render('linux', { flaky: [], broken: [] })).toContain('No failures.');
  });
});
