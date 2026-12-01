import { expect, it } from 'vitest';
import { ALL_CASES } from './fixtures.js';
import { scoreCase, summarise } from './score.js';

it('scores a noul by Brier and a choice by the sum of squared errors, and counts a missing answer as a failure', () => {
  const noul = ALL_CASES.find((c) => c.id === 'grief-grandmother');
  const choice = ALL_CASES.find((c) => c.id === 'kind-loss');
  if (!noul || !choice) throw new Error('fixture missing');
  const right = scoreCase(noul, { kind: 'noul', probability: 0.9 }, 100);
  expect(right.correct).toBe(true);
  expect(right.brier).toBeCloseTo(0.01, 10);
  const wrong = scoreCase(noul, { kind: 'noul', probability: 0.2 }, 300);
  expect(wrong.correct).toBe(false);
  const picked = scoreCase(
    choice,
    {
      kind: 'choice',
      choice: 'loss',
      confidence: 0.5,
      probabilities: { loss: 0.8, health: 0.1, work: 0.1, leisure: 0 },
    },
    200,
  );
  expect(picked.correct).toBe(true);
  expect(picked.brier).toBeCloseTo(0.04 + 0.01 + 0.01, 10);
  const missing = scoreCase(noul, undefined, 50);
  expect(missing.correct).toBeNull();
  const s = summarise([right, wrong, picked, missing]);
  expect(s).toMatchObject({ cases: 4, answered: 3, medianMs: 100, maxMs: 300 });
  expect(s.accuracy).toBeCloseTo(2 / 3, 10);
});

it('every fixture has an answerable label', () => {
  for (const c of ALL_CASES) {
    if (c.question.kind === 'choice') expect(Object.keys(c.question.options)).toContain(c.label);
    else expect(typeof c.label).toBe('boolean');
  }
});
