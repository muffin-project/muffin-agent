import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  it('requires an explicit pass on the rerun before classifying a failure as flaky', () => {
    const rerun = {
      testResults: [
        {
          ...file('a.test.ts', []),
          assertionResults: [{ fullName: 'a one', status: 'skipped' }],
        },
      ],
    };
    const { flaky, broken } = classify(first, rerun);
    expect(flaky).toEqual([]);
    expect(broken).toHaveLength(3);
  });

  it('renders both lists and says so when there is nothing to report', () => {
    expect(render('linux', classify(first, { testResults: [] }))).toContain('**Broken**');
    expect(render('linux', { flaky: [], broken: [] })).toContain('No failures.');
  });
});

describe.skipIf(process.platform === 'win32')('run-with-ledger exit status', () => {
  const passed = { testResults: [file('a.test.ts', [['a one', 'passed']])] };
  const failed = { testResults: [file('a.test.ts', [['a one', 'failed']], 'failed')] };

  function runWithReports(first: typeof passed, rerunStatus: number, unhandled = 0) {
    const dir = mkdtempSync(join(tmpdir(), 'muffin-flake-ledger-'));
    try {
      const firstReport = join(dir, 'first-fixture.json');
      const rerunReport = join(dir, 'rerun-fixture.json');
      writeFileSync(firstReport, JSON.stringify(first));
      writeFileSync(rerunReport, JSON.stringify(passed));
      writeFileSync(
        join(dir, 'npx'),
        [
          '#!/usr/bin/env bash',
          'for arg in "$@"; do',
          '  case "$arg" in',
          `    --outputFile.json=*/first.json) cp "$FIRST_REPORT" "\${arg#*=}"; printf '%s\\n' "$UNHANDLED" > "$MUFFIN_LEDGER_UNHANDLED_REPORT"; exit 1 ;;`,
          `    --outputFile.json=*/rerun.json) cp "$RERUN_REPORT" "\${arg#*=}"; exit "$RERUN_STATUS" ;;`,
          '  esac',
          'done',
          'exit 64',
        ].join('\n'),
        { mode: 0o755 },
      );
      return spawnSync('bash', ['scripts/ci/run-with-ledger.sh', 'fixture', join(dir, 'out')], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          FIRST_REPORT: firstReport,
          RERUN_REPORT: rerunReport,
          RERUN_STATUS: String(rerunStatus),
          UNHANDLED: String(unhandled),
          GITHUB_OUTPUT: '',
          GITHUB_STEP_SUMMARY: '',
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('preserves a lane failure when Vitest reports no failed assertions or files', () => {
    const result = runWithReports(passed, 0);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('no failed tests or files to classify');
  });

  it('preserves a rerun failure even if its reported assertions passed', () => {
    const result = runWithReports(failed, 1);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('the Vitest rerun failed');
  });

  it('refuses to classify assertion failures when the first run also had unhandled errors', () => {
    const result = runWithReports(failed, 0, 1);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('runner-level errors cannot be ruled out');
  });

  it('allows a successful, classified flaky rerun', () => {
    const result = runWithReports(failed, 0);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('0 broken, 1 flaky');
  });
});
