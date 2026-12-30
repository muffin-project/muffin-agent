import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  SHADOW_FREEZE,
  System1ShadowLedger,
  shadowBaselineAction,
  shadowGateAction,
  shadowThreshold,
} from './system1-shadow.js';

const base = {
  day: '2026-12-30',
  channelClass: 'owner-private' as const,
  incumbentAction: 'silence' as const,
  modelVersion: 'scorer-v0',
  featureVersion: 'features-v0',
  createdAt: '2026-12-30T08:00:00Z',
};

describe('system1 shadow freeze', () => {
  it('thresholds derive from ratified costs 5/2 and group 10/2', () => {
    expect(shadowThreshold('proactive')).toBeCloseTo(5 / 7);
    expect(shadowThreshold('group-public')).toBeCloseTo(10 / 12);
    expect(SHADOW_FREEZE.baselineThreshold).toBe(0.5);
    // Between baseline and gate threshold the two policies disagree:
    // that disagreement is exactly what the shadow window measures.
    expect(shadowBaselineAction(0.6)).toBe('act');
    expect(shadowGateAction({ context: 'proactive', score: 0.6 })).toBe('silence');
    expect(shadowGateAction({ context: 'proactive', score: 0.8 })).toBe('act');
    expect(shadowGateAction({ context: 'group-public', score: 0.8 })).toBe('silence');
  });

  it('guardrail veto silences whatever the score', () => {
    expect(
      shadowGateAction({ context: 'proactive', score: 0.99, guardrailVeto: 'quiet-hours' }),
    ).toBe('silence');
  });

  it('ledger records suppressed candidates, labels once, costs frozen', () => {
    const ledger = new System1ShadowLedger(new DatabaseCtor(':memory:'));
    const id = ledger.record({ ...base, context: 'proactive', score: 0.8 });
    ledger.record({ ...base, context: 'group-public', channelClass: 'group', score: 0.2 });
    expect(ledger.coverage().proactive).toMatchObject({ candidates: 1, labelled: 0, days: 1 });
    expect(
      ledger.label(id, { positive: false, source: 'observed', closedAt: '2026-12-31T08:00:00Z' }),
    ).toBe(true);
    // Second label = rewriting history, refused.
    expect(
      ledger.label(id, { positive: true, source: 'observed', closedAt: '2026-12-31T09:00:00Z' }),
    ).toBe(false);
    expect(ledger.coverage().proactive).toMatchObject({ labelled: 1, negative: 1 });
    expect(ledger.coverage().wake.candidates).toBe(0);
  });

  it('no text or channel id can enter the ledger', () => {
    const ledger = new System1ShadowLedger(new DatabaseCtor(':memory:'));
    expect(() =>
      ledger.record({ ...base, context: 'proactive', score: 0.5, guardrailVeto: 'chat -100123' }),
    ).toThrow(/reason code/);
    expect(() => ledger.record({ ...base, context: 'proactive', score: 1.5 })).toThrow(/\[0,1\]/);
    const db = new DatabaseCtor(':memory:');
    new System1ShadowLedger(db);
    const cols = (
      db.prepare(`PRAGMA table_info(system1_shadow_ledger)`).all() as { name: string }[]
    )
      .map((c) => c.name)
      .join(' ');
    expect(cols).not.toMatch(/\b(text|content|channel_id|chat_id)\b/);
  });
});
