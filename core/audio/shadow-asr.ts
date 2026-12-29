/**
 * Shadow ASR benchmark (#1331): measure a candidate local transcription
 * engine against the consumed primary (Whisper, `trascrivi.ts`) on the
 * owner's own voice notes, without ever consuming the shadow transcript.
 *
 * The contract is structural, not a convention: `runShadow` returns only a
 * metrics sample. The shadow text is used inside this module to compute
 * word error rate against the owner's reference and is then discarded; no
 * caller can route it into a reply, history, or memory because it never
 * leaves this function. A shadow failure likewise cannot break the note:
 * it returns a refusal value and the primary result stands untouched.
 *
 * Promotion is a declared gate, not an impression. The candidate replaces
 * nothing until `evaluateShadow` says `beats-primary` on enough complete
 * samples (owner reference present) with both a faster median latency and
 * no-worse median WER. Vendor numbers (see
 * `docs/evidence/tinyasr-shadow-2026-12-29.md`) are never an input here:
 * only samples measured on the owner's machine and voice count.
 */

export type AsrSample = {
  /** Declared audio duration, seconds. Context for latency, never content. */
  durationSeconds: number;
  /** Wall time of the consumed primary transcription, ms. */
  primaryMs: number;
  /** Wall time of the shadow transcription, ms. */
  shadowMs: number;
  /** WER of the primary vs the owner reference, 0..n. Null: no reference. */
  primaryWer: number | null;
  /** WER of the shadow vs the owner reference, 0..n. Null: no reference. */
  shadowWer: number | null;
};

export type ShadowGate = {
  /** Complete samples (with owner reference) required before any verdict. */
  minSamples: number;
  /** Shadow median latency must be at most this fraction of the primary's. */
  maxMedianLatencyRatio: number;
  /** Shadow median WER may exceed the primary's by at most this much. */
  maxWerDelta: number;
};

/**
 * The declared default gate. It lives in exactly one place so the owner can
 * retune it from evidence; callers pass their own gate instead of copying
 * these numbers. 20 notes is a week of real use, not an afternoon of
 * dictating test sentences; 0.8 demands a latency win worth switching for;
 * 0 WER delta means accuracy may not be traded for speed.
 */
export const DEFAULT_SHADOW_GATE: ShadowGate = {
  minSamples: 20,
  maxMedianLatencyRatio: 0.8,
  maxWerDelta: 0,
};

export type ShadowVerdict = {
  status: 'insufficient' | 'beats-primary' | 'does-not-beat';
  /** Complete samples that counted toward the verdict. */
  samples: number;
  /** Samples dropped for a missing owner reference or invalid numbers. */
  excluded: number;
  medianPrimaryMs: number | null;
  medianShadowMs: number | null;
  medianPrimaryWer: number | null;
  medianShadowWer: number | null;
  /** Plain reasons, one per gate condition, for doctor/owner display. */
  reasons: string[];
};

/** Lowercase, punctuation-free word list. Accents stay: they carry meaning. */
export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

/**
 * Word error rate of `hypothesis` against the owner `reference`:
 * Levenshtein distance over normalized words, divided by reference length.
 * Null when the reference has no words — accuracy is then unmeasurable,
 * and inventing a 0 would let unmeasured samples pass the gate.
 */
export function wordErrorRate(reference: string, hypothesis: string): number | null {
  const ref = normalizeWords(reference);
  const hyp = normalizeWords(hypothesis);
  if (ref.length === 0) return null;
  let previous = Array.from({ length: hyp.length + 1 }, (_, i) => i);
  for (let i = 1; i <= ref.length; i++) {
    const current = [i];
    for (let j = 1; j <= hyp.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (ref[i - 1] === hyp[j - 1] ? 0 : 1);
      current[j] = Math.min(substitution, (previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1);
    }
    previous = current;
  }
  return (previous[hyp.length] ?? 0) / ref.length;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? null)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function isComplete(sample: AsrSample): boolean {
  return (
    Number.isFinite(sample.durationSeconds) &&
    sample.durationSeconds > 0 &&
    Number.isFinite(sample.primaryMs) &&
    sample.primaryMs >= 0 &&
    Number.isFinite(sample.shadowMs) &&
    sample.shadowMs >= 0 &&
    sample.primaryWer !== null &&
    Number.isFinite(sample.primaryWer) &&
    sample.primaryWer >= 0 &&
    sample.shadowWer !== null &&
    Number.isFinite(sample.shadowWer) &&
    sample.shadowWer >= 0
  );
}

/**
 * Judge collected samples against the declared gate. Both conditions must
 * hold: strictly faster median latency within the ratio, and median WER no
 * worse than the primary plus the allowed delta. Anything else — too few
 * samples, slower, less accurate — keeps the primary consumed and the
 * shadow a measurement only.
 */
export function evaluateShadow(
  samples: readonly AsrSample[],
  gate: ShadowGate = DEFAULT_SHADOW_GATE,
): ShadowVerdict {
  const complete = samples.filter(isComplete);
  const base = {
    samples: complete.length,
    excluded: samples.length - complete.length,
    medianPrimaryMs: median(complete.map((s) => s.primaryMs)),
    medianShadowMs: median(complete.map((s) => s.shadowMs)),
    medianPrimaryWer: median(complete.map((s) => s.primaryWer ?? 0)),
    medianShadowWer: median(complete.map((s) => s.shadowWer ?? 0)),
  };
  if (complete.length < gate.minSamples) {
    return {
      ...base,
      status: 'insufficient',
      reasons: [
        `servono ${gate.minSamples} vocali con trascrizione di riferimento, finora ${complete.length}`,
      ],
    };
  }
  const reasons: string[] = [];
  const latencyOk =
    base.medianPrimaryMs !== null &&
    base.medianShadowMs !== null &&
    base.medianPrimaryMs > 0 &&
    base.medianShadowMs <= base.medianPrimaryMs * gate.maxMedianLatencyRatio;
  reasons.push(
    latencyOk
      ? `latenza mediana ${Math.round(base.medianShadowMs ?? 0)}ms contro ${Math.round(base.medianPrimaryMs ?? 0)}ms`
      : `latenza mediana non abbastanza più bassa (${Math.round(base.medianShadowMs ?? 0)}ms contro ${Math.round(base.medianPrimaryMs ?? 0)}ms)`,
  );
  const werOk =
    base.medianPrimaryWer !== null &&
    base.medianShadowWer !== null &&
    base.medianShadowWer <= base.medianPrimaryWer + gate.maxWerDelta;
  reasons.push(
    werOk
      ? `errori mediani ${(base.medianShadowWer ?? 0).toFixed(3)} contro ${(base.medianPrimaryWer ?? 0).toFixed(3)}`
      : `errori mediani peggiori (${(base.medianShadowWer ?? 0).toFixed(3)} contro ${(base.medianPrimaryWer ?? 0).toFixed(3)})`,
  );
  return { ...base, status: latencyOk && werOk ? 'beats-primary' : 'does-not-beat', reasons };
}

/**
 * Failure carries a fixed code only, never the runner's error text: an
 * arbitrary message could embed transcript fragments or local paths, and
 * nothing from the shadow side may leave this module except metrics.
 */
export type ShadowRun = { ok: true; sample: AsrSample } | { ok: false; why: 'shadow-failed' };

/**
 * Run the shadow engine on one note whose primary transcript is already
 * decided. Returns metrics only — the shadow text never leaves this
 * function, so it cannot be consumed by construction. The runner is
 * injected: while the capability is blocked there is no runner in
 * production, and tests drive this with fixtures. A throwing or slow
 * runner is the caller's deadline problem; a throwing runner here becomes
 * a refusal value, never an exception into the voice path.
 */
export async function runShadow(input: {
  durationSeconds: number;
  primary: { text: string; ms: number };
  /** Owner-confirmed reference transcript, when the owner provided one. */
  reference?: string;
  shadow: () => Promise<{ text: string; ms: number }>;
}): Promise<ShadowRun> {
  let shadow: { text: string; ms: number };
  try {
    shadow = await input.shadow();
  } catch {
    return { ok: false, why: 'shadow-failed' };
  }
  const reference = input.reference;
  return {
    ok: true,
    sample: {
      durationSeconds: input.durationSeconds,
      primaryMs: input.primary.ms,
      shadowMs: shadow.ms,
      primaryWer: reference === undefined ? null : wordErrorRate(reference, input.primary.text),
      shadowWer: reference === undefined ? null : wordErrorRate(reference, shadow.text),
    },
  };
}
