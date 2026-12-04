import type { JudgmentAnswer } from '../../core/judgment/port.js';
import type { Case } from './fixtures.js';

export type Scored = {
  id: string;
  family: Case['family'];
  /** `null` = the judge did not answer (failure). */
  correct: boolean | null;
  /** Brier contribution: (p − label)² for a noul, Σ(p_o − 1[o=label])² for a choice. */
  brier: number | null;
  latencyMs: number;
  failure?: string;
};

export function scoreCase(c: Case, answer: JudgmentAnswer | undefined, latencyMs: number): Scored {
  if (answer === undefined) {
    return {
      id: c.id,
      family: c.family,
      correct: null,
      brier: null,
      latencyMs,
      failure: 'no answer',
    };
  }
  if (c.question.kind === 'noul' && answer.kind === 'noul') {
    const y = c.label === true ? 1 : 0;
    return {
      id: c.id,
      family: c.family,
      correct: answer.probability >= 0.5 === (y === 1),
      brier: (answer.probability - y) ** 2,
      latencyMs,
    };
  }
  if (c.question.kind === 'choice' && answer.kind === 'choice') {
    const brier = Object.keys(c.question.options).reduce(
      (sum, o) => sum + ((answer.probabilities[o] ?? 0) - (o === c.label ? 1 : 0)) ** 2,
      0,
    );
    return { id: c.id, family: c.family, correct: answer.choice === c.label, brier, latencyMs };
  }
  return {
    id: c.id,
    family: c.family,
    correct: null,
    brier: null,
    latencyMs,
    failure: 'wrong kind',
  };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : (s[Math.floor((s.length - 1) / 2)] ?? 0);
};

export function summarise(rows: readonly Scored[]) {
  const answered = rows.filter((r) => r.correct !== null);
  const lat = rows.map((r) => r.latencyMs);
  return {
    cases: rows.length,
    answered: answered.length,
    accuracy:
      answered.length === 0 ? 0 : answered.filter((r) => r.correct).length / answered.length,
    brier:
      answered.length === 0
        ? 0
        : answered.reduce((s, r) => s + (r.brier ?? 0), 0) / answered.length,
    medianMs: median(lat),
    maxMs: Math.max(0, ...lat),
  };
}
