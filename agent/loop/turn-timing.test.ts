import { describe, expect, it } from 'vitest';
import {
  createTurnTimingRegistry,
  HISTORY_TOKEN_BUDGET,
  renderDebugReport,
  renderDiagnostic,
  trimHistoryToTokenBudget,
} from './turn-timing.js';

describe('trimHistoryToTokenBudget', () => {
  const msg = (chars: number) => ({ content: 'x'.repeat(chars) });

  it('keeps history under budget untouched', () => {
    const kept = [msg(400), msg(400)];
    expect(trimHistoryToTokenBudget(kept)).toBe(kept);
  });

  it('trims oldest first until the estimated-token ceiling holds', () => {
    const kept = Array.from({ length: 40 }, () => msg(4_000));
    const trimmed = trimHistoryToTokenBudget(kept);
    const tokens = trimmed.reduce((n, m) => n + Math.ceil(m.content.length / 4), 0);
    expect(tokens).toBeLessThanOrEqual(HISTORY_TOKEN_BUDGET);
    expect(trimmed.length).toBeLessThan(40);
  });

  it('never trims below the recent-messages floor', () => {
    const kept = Array.from({ length: 8 }, () => msg(40_000));
    expect(trimHistoryToTokenBudget(kept)).toHaveLength(6);
  });
});

describe('renderDiagnostic / renderDebugReport', () => {
  const last = {
    totalMs: 20_000,
    modelMs: 17_000,
    toolMs: 0,
    otherMs: 3_000,
    model: 'openrouter/free',
    at: '2026-12-29T12:00:00Z',
    toolsCalled: [],
    inputTokens: 9_000,
    outputTokens: 2,
    retries: 1,
    outcome: 'answered',
    stateIncluded: true,
    toolsExposed: 8,
  };
  const facts = {
    model: 'openrouter/free',
    providerKind: 'openai-compat',
    providerBaseUrl: 'https://openrouter.ai/api/v1',
    lightModel: 'some/light',
    last,
    totals: [1_000, 2_000, 20_000],
  };

  it('says model, lane and where the seconds went, in plain words', () => {
    const text = renderDiagnostic(facts);
    expect(text).toContain('openrouter/free');
    expect(text).toContain('lane principale su OpenRouter');
    expect(text).toContain('rotta free');
    expect(text).toContain('20,0 s');
    expect(text).toContain('modello 17,0 s');
    expect(text).toContain('lane light');
  });

  it('admits when no turn is measured yet instead of inventing one', () => {
    expect(renderDiagnostic({ model: 'm' })).toContain('Non ho ancora un turno misurato');
  });

  it('/debug simple: doctor summary, percentiles, fix actions offered not run', () => {
    const text = renderDebugReport(
      {
        ...facts,
        doctor: [
          { name: 'database', level: 'ok', detail: 'ok' },
          { name: 'sandbox', level: 'warn', detail: 'non disponibile', remedy: 'installa bwrap' },
        ],
      },
      false,
    );
    expect(text).toContain('1 da guardare');
    expect(text).toContain('dimmi tu se farlo');
    expect(text).toContain('Turni misurati: 3');
    expect(text).toContain('/debug dettaglio');
    expect(text).not.toContain('dettaglio tecnico —');
  });

  it('/debug dettaglio: phases, context, tools, retries, doctor levels', () => {
    const text = renderDebugReport(
      { ...facts, doctor: [{ name: 'database', level: 'ok', detail: 'ok' }] },
      true,
    );
    expect(text).toContain('totale 20000 ms = modello 17000 ms');
    expect(text).toContain('9000 token in');
    expect(text).toContain('stato compilato incluso: sì');
    expect(text).toContain('tool esposti: 8');
    expect(text).toContain('tool chiamati: nessuno');
    expect(text).toContain('retry/fallback: 1');
    expect(text).toContain('database=ok');
    expect(text).toContain('Plugin: nessun controllo dedicato');
  });
});

describe('createTurnTimingRegistry', () => {
  it('keeps the last turn, totals and noted context', () => {
    const r = createTurnTimingRegistry();
    expect(r.last()).toBeUndefined();
    r.noteContext({ stateIncluded: true, toolsExposed: 8 });
    r.record({ totalMs: 5, modelMs: 4, toolMs: 0, otherMs: 1, model: 'm', at: 'x' });
    expect(r.last()?.totalMs).toBe(5);
    expect(r.totals()).toEqual([5]);
    expect(r.context()?.toolsExposed).toBe(8);
  });
});
