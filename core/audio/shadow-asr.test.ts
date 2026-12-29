import { describe, expect, it } from 'vitest';
import { SHIPPED_CATALOG } from '../capabilities/catalog.js';
import {
  type AsrSample,
  DEFAULT_SHADOW_GATE,
  evaluateShadow,
  runShadow,
  wordErrorRate,
} from './shadow-asr.js';

function sample(overrides: Partial<AsrSample> = {}): AsrSample {
  return {
    durationSeconds: 20,
    primaryMs: 1000,
    shadowMs: 500,
    primaryWer: 0.1,
    shadowWer: 0.05,
    ...overrides,
  };
}

describe('wordErrorRate', () => {
  it('is 0 for identical text modulo case and punctuation', () => {
    expect(wordErrorRate('Domani vado a Milano.', 'domani vado a milano')).toBe(0);
  });

  it('counts substitution, insertion and deletion over reference words', () => {
    expect(wordErrorRate('uno due tre quattro', 'uno due tre cinque')).toBe(0.25);
    expect(wordErrorRate('uno due', 'uno due tre')).toBe(0.5);
    expect(wordErrorRate('uno due tre', 'uno tre')).toBeCloseTo(1 / 3);
  });

  it('is null without a reference, never an invented 0', () => {
    expect(wordErrorRate('', 'qualcosa')).toBeNull();
    expect(wordErrorRate('...', 'qualcosa')).toBeNull();
  });
});

describe('evaluateShadow gate', () => {
  it('refuses a verdict below the declared sample count', () => {
    const verdict = evaluateShadow([sample(), sample()]);
    expect(verdict.status).toBe('insufficient');
    expect(verdict.samples).toBe(2);
  });

  it('beats the primary only when faster and no less accurate', () => {
    const samples = Array.from({ length: DEFAULT_SHADOW_GATE.minSamples }, () => sample());
    expect(evaluateShadow(samples).status).toBe('beats-primary');
  });

  it('does not beat on speed alone when accuracy is worse', () => {
    const samples = Array.from({ length: DEFAULT_SHADOW_GATE.minSamples }, () =>
      sample({ shadowWer: 0.2 }),
    );
    expect(evaluateShadow(samples).status).toBe('does-not-beat');
  });

  it('does not beat on accuracy alone when latency is not clearly lower', () => {
    const samples = Array.from({ length: DEFAULT_SHADOW_GATE.minSamples }, () =>
      sample({ shadowMs: 900 }),
    );
    expect(evaluateShadow(samples).status).toBe('does-not-beat');
  });

  it('excludes samples without an owner reference from the verdict', () => {
    const complete = Array.from({ length: DEFAULT_SHADOW_GATE.minSamples - 1 }, () => sample());
    const unmeasured = sample({ primaryWer: null, shadowWer: null });
    const verdict = evaluateShadow([...complete, unmeasured]);
    expect(verdict.status).toBe('insufficient');
    expect(verdict.excluded).toBe(1);
  });

  it('excludes samples with a negative WER, which cannot be a real measurement', () => {
    const complete = Array.from({ length: DEFAULT_SHADOW_GATE.minSamples - 1 }, () => sample());
    const verdict = evaluateShadow([
      ...complete,
      sample({ primaryWer: -0.1 }),
      sample({ shadowWer: -0.1 }),
    ]);
    expect(verdict.status).toBe('insufficient');
    expect(verdict.samples).toBe(DEFAULT_SHADOW_GATE.minSamples - 1);
    expect(verdict.excluded).toBe(2);
  });
});

describe('runShadow', () => {
  it('returns metrics only: the shadow text is not in the result', async () => {
    const result = await runShadow({
      durationSeconds: 12,
      primary: { text: 'domani vado a milano', ms: 900 },
      reference: 'domani vado a milano',
      shadow: async () => ({ text: 'domani vado a milano', ms: 300 }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sample).toEqual({
        durationSeconds: 12,
        primaryMs: 900,
        shadowMs: 300,
        primaryWer: 0,
        shadowWer: 0,
      });
      expect(JSON.stringify(result)).not.toContain('milano');
    }
  });

  it('a failing shadow is a fixed-code refusal, never a throw or arbitrary error text', async () => {
    const result = await runShadow({
      durationSeconds: 12,
      primary: { text: 'testo primario', ms: 900 },
      shadow: async () => {
        throw new Error('binary missing at /home/owner/segreto: testo shadow');
      },
    });
    expect(result).toEqual({ ok: false, why: 'shadow-failed' });
    expect(JSON.stringify(result)).not.toContain('segreto');
    expect(JSON.stringify(result)).not.toContain('testo shadow');
  });

  it('a non-Error throw is the same fixed-code refusal', async () => {
    const result = await runShadow({
      durationSeconds: 12,
      primary: { text: 'testo primario', ms: 900 },
      shadow: async () => {
        throw 'testo shadow arbitrario';
      },
    });
    expect(result).toEqual({ ok: false, why: 'shadow-failed' });
  });

  it('without a reference the sample carries null WER and cannot pass the gate', async () => {
    const result = await runShadow({
      durationSeconds: 12,
      primary: { text: 'testo primario', ms: 900 },
      shadow: async () => ({ text: 'testo shadow', ms: 100 }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sample.primaryWer).toBeNull();
      expect(result.sample.shadowWer).toBeNull();
    }
  });
});

describe('tinyasr catalog entry', () => {
  it('is blocked, artifact-free and owner-decision until license and artifacts are verified', () => {
    const tinyasr = SHIPPED_CATALOG.find((m) => m.id === 'tinyasr-voice-input');
    expect(tinyasr?.status).toBe('blocked');
    expect(tinyasr?.artifacts).toEqual([]);
    expect(tinyasr?.permissions.networkHosts).toEqual([]);
    expect(tinyasr?.license.redistribution).toBe('owner-decision');
    expect(tinyasr?.blockedReason).toMatch(/licenza/);
    // Local-only by declaration: no authority to send owner audio outward.
    expect(tinyasr?.permissions.authority).not.toContain('send-owner-content-outward');
    expect(tinyasr?.permissions.authority).not.toContain('network-runtime');
  });
});
