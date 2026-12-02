import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script shared with the workflow
import { evaluate, PRERELEASE_TAG } from './release-gate.mjs';

const contexts = ['dco', 'verifica', 'accettazione'];
const required = contexts.map((context) => ({ context, integration_id: 15368 }));
const run = (
  name: string,
  conclusion = 'success',
  status = 'completed',
  id = 1,
  integration_id = 15368,
) => ({
  name,
  status,
  conclusion,
  id,
  integration_id,
});
const green = contexts.map((name) => run(name));
const extendedOk = [
  { event: 'push', status: 'completed', conclusion: 'success', created_at: '2026-12-01T10:05:00Z' },
];

describe('release gate', () => {
  it('passes when every required check and the extended run are green on the commit', () => {
    expect(evaluate({ required, checkRuns: green, extended: extendedOk })).toEqual({
      ok: true,
      reasons: [],
    });
  });

  it('counts a skipped scope-gated check as passing, like GitHub does', () => {
    expect(
      evaluate({
        required,
        checkRuns: [run('dco'), run('verifica'), run('accettazione', 'skipped')],
        extended: extendedOk,
      }).ok,
    ).toBe(true);
  });

  it.each([
    ['a missing required check', { required, checkRuns: green.slice(1), extended: extendedOk }],
    [
      'a failed required check',
      {
        required,
        checkRuns: [...green.slice(0, 2), run('accettazione', 'failure')],
        extended: extendedOk,
      },
    ],
    [
      'a required check still running',
      {
        required,
        checkRuns: [...green.slice(0, 2), run('accettazione', '', 'in_progress')],
        extended: extendedOk,
      },
    ],
    ['no extended run', { required, checkRuns: green, extended: [] }],
    [
      'a failed extended run',
      {
        required,
        checkRuns: green,
        extended: [{ event: 'push', status: 'completed', conclusion: 'failure' }],
      },
    ],
    [
      'an extended run still going',
      {
        required,
        checkRuns: green,
        extended: [{ event: 'push', status: 'in_progress', conclusion: null }],
      },
    ],
    ['an empty required list', { required: [], checkRuns: green, extended: extendedOk }],
  ])('refuses %s', (_name, facts) => {
    const v = evaluate(facts);
    expect(v.ok).toBe(false);
    expect(v.reasons.length).toBeGreaterThan(0);
  });

  it('judges the latest run of a re-run check, not the first', () => {
    const runs = [
      run('verifica', 'failure', 'completed', 10),
      run('verifica', 'success', 'completed', 11),
      run('dco'),
      run('accettazione'),
    ];
    expect(evaluate({ required, checkRuns: runs, extended: extendedOk }).ok).toBe(true);
    const reversed = [
      run('verifica', 'failure', 'completed', 11),
      run('verifica', 'success', 'completed', 10),
      run('dco'),
      run('accettazione'),
    ];
    expect(evaluate({ required, checkRuns: reversed, extended: extendedOk }).ok).toBe(false);
  });

  it('refuses a queued rerun even when an older run passed', () => {
    expect(
      evaluate({
        required,
        checkRuns: [...green, run('verifica', '', 'queued', 2)],
        extended: extendedOk,
      }).reasons,
    ).toEqual(['required check "verifica" is queued']);
  });

  it('requires the GitHub App selected in the ruleset', () => {
    expect(
      evaluate({
        required,
        checkRuns: [
          run('dco'),
          run('accettazione'),
          run('verifica', 'success', 'completed', 2, 42),
        ],
        extended: extendedOk,
      }).ok,
    ).toBe(false);
  });

  it('refuses scheduled and manual extended runs as release evidence', () => {
    const extended = [
      { ...extendedOk[0], event: 'schedule' },
      { ...extendedOk[0], event: 'workflow_dispatch' },
    ];
    expect(evaluate({ required, checkRuns: green, extended }).ok).toBe(false);
  });

  it('only accepts pre-release alpha tags; stable tags are the owner’s', () => {
    expect(PRERELEASE_TAG.test('v0.1.0-alpha.1')).toBe(true);
    expect(PRERELEASE_TAG.test('v0.12.3-alpha.10')).toBe(true);
    for (const bad of [
      'v0.1.0',
      'v1.0.0-alpha.1',
      'v0.1.0-beta.1',
      '0.1.0-alpha.1',
      'v0.1.0-alpha.1; rm -rf',
    ])
      expect(PRERELEASE_TAG.test(bad)).toBe(false);
  });
});
