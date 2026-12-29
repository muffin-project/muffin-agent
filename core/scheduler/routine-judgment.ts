import type Database from 'better-sqlite3';
import type { DeviationPolicy, RoutineFamily } from './jobs.js';

/**
 * Routine judgment (#1311): the deviation gate's deterministic half, the
 * decision ledger, owner feedback and the counters that make judgment
 * measured instead of asserted.
 *
 * Division of labour, deliberately:
 *
 * - **Code decides whether a deviation candidate exists** (`detectCandidate`):
 *   a recent charged fact the owner said (importance 2, tier ≤ 1), a fresh
 *   owner-said low inner state, or an open state conflict. Intuited/inferred
 *   evidence can only ever arm *adaptation*, never a skip — a planted or
 *   guessed signal must not be able to silence a routine the owner armed.
 * - **The model deliberates inside the routine turn itself**, only when a
 *   candidate exists, and declares `execute|adapt|skip` + a closed reason
 *   code on a structured first line. No candidate → no contract in the
 *   prompt, no extra call, zero added cost on an ordinary day.
 * - **Code applies the declaration** (`applyDeclaration`): `skip` is
 *   honoured only under `adapt_or_skip` with a skip-strength candidate;
 *   anything else executes. A `never` routine cannot be skipped by any
 *   signal or any model output.
 * - **Every policy routine fire writes a ledger row** — executed, adapted
 *   or skipped, with reason code and signal ids (never free-text detail) —
 *   so "why did you skip / not skip" is a query, and owner feedback
 *   (accepted / false-alarm / should-have-told) lands on the occurrence
 *   it judges.
 */

export type DeviationOutcome = 'executed' | 'adapted' | 'skipped';
export type OwnerVerdict = 'accepted' | 'false_alarm' | 'should_have_told';

export const DEVIATION_REASONS = [
  'no_candidate',
  'charged_event',
  'inner_state_low',
  'state_conflict',
  'weak_signal',
  'model_execute',
  'invalid_declaration',
  'not_owner_private',
  'budget',
] as const;
export type DeviationReason = (typeof DEVIATION_REASONS)[number];

export type Candidate = {
  /** `skip` strength may close the occurrence; `adapt` may only reshape it. */
  strength: 'skip' | 'adapt';
  reason: DeviationReason;
  /** Fact ids (`fact:12`) and assertion ids (`state:34`). Ids, never text. */
  signalIds: string[];
};

export type CandidateFact = {
  id: number;
  importance: number;
  trustTier: number;
  origin: string;
  recordedAt: string;
  validFrom?: string | null;
  validTo?: string | null;
};

export type CandidateAssertion = {
  id: number;
  dimension: string;
  label: string;
  sourceKind: string;
  trustTier: number;
  recordedAt: string;
  validFrom: string | null;
  validTo: string | null;
  /** Only the owner's inner state may arm a deviation; absent = owner (legacy callers). */
  subject?: string;
};

const CHARGED_WINDOW_MS = 72 * 60 * 60 * 1000;
const INNER_WINDOW_MS = 48 * 60 * 60 * 1000;
const LOW_LABELS = new Set(['low', 'unwell', 'stressed']);

/**
 * The deterministic candidate detector. Pure: same inputs, same answer,
 * no model, no clock of its own. Returns null on an ordinary day — that
 * null is the cost guarantee (no deliberation contract is injected).
 */
export function detectCandidate(input: {
  policy: DeviationPolicy;
  facts: readonly CandidateFact[];
  assertions: readonly CandidateAssertion[];
  now: Date;
}): Candidate | null {
  if (input.policy === 'never') return null;
  const nowMs = input.now.getTime();
  const fresh = (iso: string, window: number): boolean => {
    const t = Date.parse(iso);
    return Number.isFinite(t) && t <= nowMs && nowMs - t <= window;
  };
  // Validity is part of the signal, not decoration: a state whose window
  // already ended (or has not started) describes another day, however
  // recently it was recorded. Unparseable bounds fail closed.
  const validNow = (validFrom: string | null | undefined, validTo: string | null | undefined) => {
    if (validFrom != null) {
      const from = Date.parse(validFrom);
      if (!Number.isFinite(from) || from > nowMs) return false;
    }
    if (validTo != null) {
      const to = Date.parse(validTo);
      if (!Number.isFinite(to) || to <= nowMs) return false;
    }
    return true;
  };

  const charged = input.facts.filter(
    (f) =>
      f.importance >= 2 &&
      f.trustTier <= 1 &&
      f.origin === 'said' &&
      fresh(f.recordedAt, CHARGED_WINDOW_MS) &&
      validNow(f.validFrom, f.validTo),
  );
  const lowSaid = input.assertions.filter(
    (a) =>
      a.dimension === 'inner_state' &&
      (a.subject === undefined || a.subject === 'owner') &&
      LOW_LABELS.has(a.label) &&
      a.sourceKind === 'said' &&
      a.trustTier <= 1 &&
      fresh(a.recordedAt, INNER_WINDOW_MS) &&
      validNow(a.validFrom, a.validTo),
  );
  if (charged.length > 0 || lowSaid.length > 0) {
    return {
      strength: 'skip',
      reason: charged.length > 0 ? 'charged_event' : 'inner_state_low',
      signalIds: [...charged.map((f) => `fact:${f.id}`), ...lowSaid.map((a) => `state:${a.id}`)],
    };
  }

  // Adapt-only evidence: an open inner_state conflict (two credible active
  // values), intuited low state, or an inferred charged fact. None of these
  // may silence a routine; they may only change how it speaks. A conflict
  // is only credible from owner-state evidence — said/observed/intuited at
  // tier ≤ 1, fresh, and valid now. `read`/`derived` rows, stale rows and
  // expired windows are history or third-party text, not a conflict today.
  const inner = input.assertions.filter(
    (a) =>
      a.dimension === 'inner_state' &&
      (a.subject === undefined || a.subject === 'owner') &&
      a.trustTier <= 1 &&
      (a.sourceKind === 'said' || a.sourceKind === 'observed' || a.sourceKind === 'intuited') &&
      fresh(a.recordedAt, INNER_WINDOW_MS) &&
      validNow(a.validFrom, a.validTo),
  );
  const innerLabels = new Set(inner.map((a) => a.label));
  if (innerLabels.size > 1) {
    return {
      strength: 'adapt',
      reason: 'state_conflict',
      signalIds: inner.map((a) => `state:${a.id}`),
    };
  }
  const weak = [
    ...input.facts
      .filter(
        (f) =>
          f.importance >= 2 &&
          f.trustTier <= 1 &&
          f.origin === 'inferred' &&
          fresh(f.recordedAt, CHARGED_WINDOW_MS) &&
          validNow(f.validFrom, f.validTo),
      )
      .map((f) => `fact:${f.id}`),
    ...inner
      .filter((a) => LOW_LABELS.has(a.label) && a.sourceKind !== 'said')
      .map((a) => `state:${a.id}`),
  ];
  if (weak.length > 0) return { strength: 'adapt', reason: 'weak_signal', signalIds: weak };
  return null;
}

/**
 * The structured contract injected into the routine turn when — and only
 * when — a candidate exists. The declaration is the first line; code
 * strips it before delivery, so the owner never reads the machinery.
 */
export function deviationContract(policy: DeviationPolicy, candidate: Candidate): string {
  const skipLine =
    policy === 'adapt_or_skip' && candidate.strength === 'skip'
      ? 'You may also choose skip: deliver nothing today.'
      : 'Skip is not available for this routine today: execute or adapt.';
  return [
    '',
    '--- ROUTINE-DECISION contract (code-enforced, stripped before delivery) ---',
    `Compiled owner state suggests today may not be an ordinary day for this routine (signal: ${candidate.reason}).`,
    'Decide from the state and recent-events context already in this turn. Do not name or re-expose private details in what you deliver.',
    skipLine,
    'Start your reply with exactly one line:',
    'ROUTINE_DECISION: execute|adapt|skip <reason_code>',
    `reason_code is one of: ${DEVIATION_REASONS.join(', ')}.`,
    'Then write the message to deliver (empty after the line when skipping).',
    'adapt = same routine, reshaped for today (shorter, gentler, different content). execute = run it as written.',
  ].join('\n');
}

export type Declaration = { action: 'execute' | 'adapt' | 'skip'; reason: DeviationReason };

/**
 * Remove every ROUTINE_DECISION machinery line, wherever it sits. The
 * declaration is code's contract, never owner-facing text: a model that
 * emits it mid-message, twice, malformed, or on a routine where no
 * candidate armed it must not leak it. Unconditional by design — callers
 * on every routine delivery path apply this, not only the happy parse.
 */
export function stripRoutineDecision(text: string): string {
  // Markdown/case variants are still machinery: `**routine_decision:**`,
  // `_ROUTINE_DECISION:_`, `> Routine-Decision:`, a backticked or bulleted
  // line, decorations (`_*~`) after the token (`ROUTINE_DECISION_:`), or
  // the token trailing real text on the same line. Cut from the token to
  // end of line; a decoration-only prefix (`**`, `> -`) goes with it, real
  // text before the token stays. The lookbehind keeps an identifier that
  // merely contains the token (`my_routine_decision:`) owner-facing.
  const token =
    /(?<![A-Za-z0-9]_*)ROUTINE[_-]DECISION[\s*_~`]*(?::|：|\s+(?:execute|adapt|skip)\b)/i;
  return text
    .split('\n')
    .flatMap((line) => {
      const match = token.exec(line);
      if (match === null) return [line];
      const prefix = line
        .slice(0, match.index)
        .trimEnd()
        .replace(/\s*[*_~`]+$/, '');
      return /[^\s*_~`>#+\-[\]()]/.test(prefix) ? [prefix] : [];
    })
    .join('\n')
    .trim();
}

/**
 * Deterministic non-silence fallback. A non-skip outcome with an empty
 * body is effective silence wearing an `executed`/`adapted` ledger row —
 * exactly what the gate exists to prevent. Code speaks one honest line
 * instead of inventing routine content or paying a second model call
 * whose own empty answer would need the same guard.
 */
export const EMPTY_BODY_FALLBACK =
  'La routine di oggi non ha prodotto un messaggio completo, quindi te lo segnalo invece di restare in silenzio.';

/** Parse the structured first line. Anything else is not a declaration. */
export function parseDeclaration(text: string): { declaration: Declaration; rest: string } | null {
  const match = /^\s*ROUTINE_DECISION:\s*(execute|adapt|skip)\s+([a-z_]+)\s*\n?/.exec(text);
  if (match === null) return null;
  const reason = match[2] as DeviationReason;
  if (!(DEVIATION_REASONS as readonly string[]).includes(reason)) return null;
  return {
    declaration: { action: match[1] as Declaration['action'], reason },
    rest: stripRoutineDecision(text.slice(match[0].length)),
  };
}

/**
 * Apply a declaration under policy. This is the enforcement point: the
 * model proposes, code disposes. Returns the outcome to ledger and the
 * text to deliver (empty = deliver nothing, occurrence settles).
 */
export function applyDeclaration(input: {
  policy: DeviationPolicy;
  candidate: Candidate | null;
  text: string;
}): { outcome: DeviationOutcome; reason: DeviationReason; deliverText: string } {
  const body = stripRoutineDecision(input.text);
  if (input.candidate === null || input.policy === 'never') {
    return {
      outcome: 'executed',
      reason: 'no_candidate',
      // A policy routine that produced nothing still speaks (fallback);
      // a `never` reminder keeps its legacy empty-answer semantics.
      deliverText: body === '' && input.policy !== 'never' ? EMPTY_BODY_FALLBACK : body,
    };
  }
  const parsed = parseDeclaration(input.text);
  if (parsed === null) {
    // No structured declaration: default is execute, recorded as such.
    // The routine text goes out as written rather than being swallowed —
    // and an empty one goes out as the fallback, never as silence.
    return {
      outcome: 'executed',
      reason: 'invalid_declaration',
      deliverText: body === '' ? EMPTY_BODY_FALLBACK : body,
    };
  }
  const { declaration, rest } = parsed;
  if (declaration.action === 'skip') {
    if (input.policy === 'adapt_or_skip' && input.candidate.strength === 'skip') {
      return { outcome: 'skipped', reason: declaration.reason, deliverText: '' };
    }
    // Skip refused by policy/strength: the occurrence executes, so it
    // must deliver text — the body when there is one, the deterministic
    // fallback when the model wrote only the refused declaration.
    return {
      outcome: 'executed',
      reason: 'invalid_declaration',
      deliverText: rest === '' ? EMPTY_BODY_FALLBACK : rest,
    };
  }
  if (declaration.action === 'adapt') {
    return {
      outcome: 'adapted',
      reason: declaration.reason,
      deliverText: rest === '' ? EMPTY_BODY_FALLBACK : rest,
    };
  }
  return {
    outcome: 'executed',
    reason: 'model_execute',
    deliverText: rest === '' ? EMPTY_BODY_FALLBACK : rest,
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS routine_deviations (
  job_id         TEXT NOT NULL,
  scheduled_for  TEXT NOT NULL,
  family         TEXT NOT NULL DEFAULT 'standard',
  policy         TEXT NOT NULL,
  outcome        TEXT NOT NULL CHECK (outcome IN ('executed','adapted','skipped')),
  reason_code    TEXT NOT NULL,
  signal_ids     TEXT NOT NULL DEFAULT '[]',
  turn_id        TEXT,
  delivered      INTEGER,
  owner_verdict  TEXT CHECK (owner_verdict IN ('accepted','false_alarm','should_have_told')),
  verdict_at     TEXT,
  decided_at     TEXT NOT NULL,
  PRIMARY KEY (job_id, scheduled_for)
);
CREATE INDEX IF NOT EXISTS idx_routine_deviations_decided
  ON routine_deviations(decided_at);
-- The gate decision for one occurrence, persisted BEFORE the model runs:
-- candidate, strength, signals and room verdict are facts of the
-- occurrence, so crash recovery and lane completion reuse them instead
-- of re-detecting against state that has since moved.
CREATE TABLE IF NOT EXISTS routine_occurrence_gates (
  job_id             TEXT NOT NULL,
  scheduled_for      TEXT NOT NULL,
  family             TEXT NOT NULL DEFAULT 'standard',
  policy             TEXT NOT NULL,
  owner_private      INTEGER NOT NULL DEFAULT 0,
  candidate_strength TEXT CHECK (candidate_strength IN ('skip','adapt')),
  candidate_reason   TEXT,
  signal_ids         TEXT NOT NULL DEFAULT '[]',
  turn_id            TEXT,
  created_at         TEXT NOT NULL,
  PRIMARY KEY (job_id, scheduled_for)
);
CREATE INDEX IF NOT EXISTS idx_routine_gates_turn
  ON routine_occurrence_gates(turn_id);
-- Every feedback attempt, applied or refused. The ledger verdict itself
-- is immutable (first verdict wins); this is the audit trail behind it.
CREATE TABLE IF NOT EXISTS routine_feedback_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id        TEXT,
  scheduled_for TEXT,
  verdict       TEXT NOT NULL,
  applied       INTEGER NOT NULL,
  refusal       TEXT,
  recorded_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS routine_anchors (
  kind          TEXT NOT NULL CHECK (kind IN ('wake','evening','sleep')),
  local_date    TEXT NOT NULL,
  tenant_id     TEXT NOT NULL DEFAULT 'host',
  timezone      TEXT NOT NULL,
  source        TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('emitted','missed')),
  scheduled_for TEXT NOT NULL,
  emitted_at    TEXT NOT NULL,
  PRIMARY KEY (kind, local_date, tenant_id)
);
`;

export type DeviationRow = {
  jobId: string;
  scheduledFor: string;
  family: RoutineFamily;
  policy: DeviationPolicy;
  outcome: DeviationOutcome;
  reasonCode: string;
  signalIds: string[];
  turnId: string | null;
  delivered: boolean | null;
  ownerVerdict: OwnerVerdict | null;
  decidedAt: string;
};

type RawDeviation = {
  job_id: string;
  scheduled_for: string;
  family: string;
  policy: string;
  outcome: string;
  reason_code: string;
  signal_ids: string;
  turn_id: string | null;
  delivered: number | null;
  owner_verdict: string | null;
  decided_at: string;
};

function hydrateDeviation(r: RawDeviation): DeviationRow {
  let signalIds: string[] = [];
  try {
    const parsed = JSON.parse(r.signal_ids) as unknown;
    if (Array.isArray(parsed)) signalIds = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    signalIds = [];
  }
  return {
    jobId: r.job_id,
    scheduledFor: r.scheduled_for,
    family: r.family === 'morning_brief' ? 'morning_brief' : 'standard',
    policy: r.policy === 'adapt' || r.policy === 'adapt_or_skip' ? r.policy : 'never',
    outcome: r.outcome === 'adapted' || r.outcome === 'skipped' ? r.outcome : 'executed',
    reasonCode: r.reason_code,
    signalIds,
    turnId: r.turn_id,
    delivered: r.delivered === null ? null : r.delivered === 1,
    ownerVerdict:
      r.owner_verdict === 'accepted' ||
      r.owner_verdict === 'false_alarm' ||
      r.owner_verdict === 'should_have_told'
        ? r.owner_verdict
        : null,
    decidedAt: r.decided_at,
  };
}

export type RoutineMetrics = {
  windowDays: number;
  /** Policy-routine occurrences that reached the gate, per day. */
  wakesPerDay: number;
  wakes: number;
  executed: number;
  adapted: number;
  skipped: number;
  anchors: Record<'wake' | 'evening' | 'sleep', number>;
  verdicts: number;
  accepted: number;
  /** accepted / verdicts, null when no verdicts — never inferred. */
  acceptedPct: number | null;
  falseAlarms: number;
  shouldHaveTold: number;
  /** Model spend on policy/brief jobs in the window, per day (USD). */
  costPerDayUsd: number;
};

/** The persisted gate decision for one occurrence (see schema note). */
export type OccurrenceGate = {
  jobId: string;
  scheduledFor: string;
  family: RoutineFamily;
  policy: DeviationPolicy;
  ownerPrivate: boolean;
  candidate: Candidate | null;
  turnId: string | null;
};

/** How the occurrence's turn finally ended, for settling the ledger. */
export type FinalOutcome = 'answered' | 'non_answer' | 'budget';

export type FeedbackHistoryRow = {
  jobId: string | null;
  scheduledFor: string | null;
  verdict: OwnerVerdict;
  applied: boolean;
  refusal: string | null;
  recordedAt: string;
};

/** Feedback must judge a recent occurrence, never reach back indefinitely. */
export const FEEDBACK_WINDOW_MS = 48 * 60 * 60 * 1000;

function hydrateGate(r: Record<string, unknown>): OccurrenceGate {
  let signalIds: string[] = [];
  try {
    const parsed = JSON.parse(String(r['signal_ids'] ?? '[]')) as unknown;
    if (Array.isArray(parsed)) signalIds = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    signalIds = [];
  }
  const strength = r['candidate_strength'];
  const reason = r['candidate_reason'];
  return {
    jobId: String(r['job_id']),
    scheduledFor: String(r['scheduled_for']),
    family: r['family'] === 'morning_brief' ? 'morning_brief' : 'standard',
    policy: r['policy'] === 'adapt' || r['policy'] === 'adapt_or_skip' ? r['policy'] : 'never',
    ownerPrivate: r['owner_private'] === 1,
    candidate:
      (strength === 'skip' || strength === 'adapt') &&
      typeof reason === 'string' &&
      (DEVIATION_REASONS as readonly string[]).includes(reason)
        ? { strength, reason: reason as DeviationReason, signalIds }
        : null,
    turnId: typeof r['turn_id'] === 'string' ? r['turn_id'] : null,
  };
}

export class RoutineJudgmentStore {
  constructor(
    private readonly db: Database.Database,
    private readonly clock: () => Date = () => new Date(),
  ) {
    db.exec(SCHEMA);
  }

  /** Idempotent per occurrence: a replay never writes a second decision. */
  record(input: {
    jobId: string;
    scheduledFor: string;
    family: RoutineFamily;
    policy: DeviationPolicy;
    outcome: DeviationOutcome;
    reasonCode: DeviationReason;
    signalIds: readonly string[];
    turnId: string | null;
  }): DeviationRow {
    this.db
      .prepare(
        `INSERT INTO routine_deviations
           (job_id, scheduled_for, family, policy, outcome, reason_code, signal_ids, turn_id, decided_at)
         VALUES (@jobId, @scheduledFor, @family, @policy, @outcome, @reasonCode, @signalIds, @turnId, @decidedAt)
         ON CONFLICT(job_id, scheduled_for) DO NOTHING`,
      )
      .run({
        jobId: input.jobId,
        scheduledFor: input.scheduledFor,
        family: input.family,
        policy: input.policy,
        outcome: input.outcome,
        reasonCode: input.reasonCode,
        signalIds: JSON.stringify([...input.signalIds]),
        turnId: input.turnId,
        decidedAt: this.clock().toISOString(),
      });
    const row = this.get(input.jobId, input.scheduledFor);
    if (row === null) throw new Error('routine deviation ledger write did not land');
    return row;
  }

  get(jobId: string, scheduledFor: string): DeviationRow | null {
    const row = this.db
      .prepare(`SELECT * FROM routine_deviations WHERE job_id = ? AND scheduled_for = ?`)
      .get(jobId, scheduledFor) as RawDeviation | undefined;
    return row === undefined ? null : hydrateDeviation(row);
  }

  markDelivered(jobId: string, scheduledFor: string, delivered: boolean): void {
    this.db
      .prepare(`UPDATE routine_deviations SET delivered = ? WHERE job_id = ? AND scheduled_for = ?`)
      .run(delivered ? 1 : 0, jobId, scheduledFor);
  }

  /**
   * The delivery fact, written only after a real delivery attempt
   * resolved — never at settle time, when the text has merely been
   * handed to a surface that may still fail, defer or stay silent.
   * Keyed by turn because that is what delivery callbacks know.
   */
  markDeliveredForTurn(turnId: string, delivered: boolean): void {
    this.db
      .prepare(`UPDATE routine_deviations SET delivered = ? WHERE turn_id = ?`)
      .run(delivered ? 1 : 0, turnId);
  }

  /** Bind a gate claimed before its turn id was known to that turn. */
  bindGateTurn(jobId: string, scheduledFor: string, turnId: string): void {
    this.db
      .prepare(
        `UPDATE routine_occurrence_gates SET turn_id = ?
          WHERE job_id = ? AND scheduled_for = ? AND turn_id IS NULL`,
      )
      .run(turnId, jobId, scheduledFor);
  }

  /**
   * Persist the gate decision for an occurrence before the model runs.
   * First writer wins: a replay, a deferred retry or crash recovery reads
   * back the same candidate instead of re-detecting against moved state.
   */
  claimGate(input: OccurrenceGate): OccurrenceGate {
    this.db
      .prepare(
        `INSERT INTO routine_occurrence_gates
           (job_id, scheduled_for, family, policy, owner_private,
            candidate_strength, candidate_reason, signal_ids, turn_id, created_at)
         VALUES (@jobId, @scheduledFor, @family, @policy, @ownerPrivate,
                 @strength, @reason, @signalIds, @turnId, @createdAt)
         ON CONFLICT(job_id, scheduled_for) DO NOTHING`,
      )
      .run({
        jobId: input.jobId,
        scheduledFor: input.scheduledFor,
        family: input.family,
        policy: input.policy,
        ownerPrivate: input.ownerPrivate ? 1 : 0,
        strength: input.candidate?.strength ?? null,
        reason: input.candidate?.reason ?? null,
        signalIds: JSON.stringify(input.candidate?.signalIds ?? []),
        turnId: input.turnId,
        createdAt: this.clock().toISOString(),
      });
    const gate = this.getGate(input.jobId, input.scheduledFor);
    if (gate === null) throw new Error('routine occurrence gate write did not land');
    return gate;
  }

  getGate(jobId: string, scheduledFor: string): OccurrenceGate | null {
    const row = this.db
      .prepare(`SELECT * FROM routine_occurrence_gates WHERE job_id = ? AND scheduled_for = ?`)
      .get(jobId, scheduledFor) as Record<string, unknown> | undefined;
    return row === undefined ? null : hydrateGate(row);
  }

  getGateByTurn(jobId: string, turnId: string): OccurrenceGate | null {
    const row = this.db
      .prepare(
        `SELECT * FROM routine_occurrence_gates WHERE job_id = ? AND turn_id = ?
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(jobId, turnId) as Record<string, unknown> | undefined;
    return row === undefined ? null : hydrateGate(row);
  }

  /**
   * Settle one occurrence at its FINAL outcome — the single ledger writer
   * for the live scheduler path, crash recovery and lane completion.
   * Callers must not call this for suspended/continuable/ask endings:
   * those occurrences are still open and settle when they truly finish,
   * against the persisted gate. Returns the text that may be delivered
   * ('' only for a honoured skip). Idempotent: an existing ledger row
   * re-derives the same deliverable text from the same gate.
   */
  settleOccurrence(input: {
    gate: OccurrenceGate;
    turnId: string;
    text: string;
    final: FinalOutcome;
    /** False when the job's delivery policy suppresses the message. */
    deliverable?: boolean;
    /** Current room verdict; can only narrow the persisted gate, never widen it. */
    ownerPrivate?: boolean;
  }): string {
    const { gate } = input;
    const ownerPrivate = gate.ownerPrivate && input.ownerPrivate !== false;
    const applied =
      input.final === 'answered' && ownerPrivate
        ? applyDeclaration({ policy: gate.policy, candidate: gate.candidate, text: input.text })
        : {
            outcome: 'executed' as const,
            reason:
              input.final === 'budget'
                ? ('budget' as const)
                : !ownerPrivate && input.final === 'answered'
                  ? ('not_owner_private' as const)
                  : gate.candidate !== null
                    ? ('invalid_declaration' as const)
                    : ('no_candidate' as const),
            deliverText:
              stripRoutineDecision(input.text) === ''
                ? EMPTY_BODY_FALLBACK
                : stripRoutineDecision(input.text),
          };
    const existing = this.get(gate.jobId, gate.scheduledFor);
    if (existing !== null) {
      const text = existing.outcome === 'skipped' ? '' : applied.deliverText;
      // A replay settles nothing new and proves no delivery: only the
      // definitive non-deliveries (honoured skip, silent policy) are
      // marked here. Anything else keeps whatever the real delivery
      // attempt recorded — null until one resolves.
      if (
        (existing.outcome === 'skipped' || input.deliverable === false) &&
        existing.delivered !== true
      ) {
        this.markDelivered(gate.jobId, gate.scheduledFor, false);
      }
      return text;
    }
    this.record({
      jobId: gate.jobId,
      scheduledFor: gate.scheduledFor,
      family: gate.family,
      policy: gate.policy,
      outcome: applied.outcome,
      reasonCode: applied.reason,
      signalIds: gate.candidate?.signalIds ?? [],
      turnId: input.turnId,
    });
    // `delivered` stays null for a text merely handed to a surface;
    // the delivery path marks it after the attempt resolves. A skip
    // and a silent-policy success are definitive non-deliveries.
    if (applied.outcome === 'skipped' || input.deliverable === false) {
      this.markDelivered(gate.jobId, gate.scheduledFor, false);
    }
    return applied.deliverText;
  }

  /**
   * Lane-side settle: the lane knows job + turn, not the occurrence.
   *
   * No gate persisted before the model ran (a legacy occurrence, or a
   * gate claim that never landed) settles with candidate null: the
   * declaration in the text was never armed, so a `skip` in it is not
   * honoured retroactively — the occurrence executes, speaks the
   * fallback if the body is empty, and still gets its ledger row.
   * Policy/family/occurrence are read from the job + fire rows on the
   * same database; null only when this is not a policy routine at all
   * (or its occurrence cannot be identified), so the caller falls
   * back to plain stripping.
   */
  settleByTurn(input: {
    jobId: string;
    turnId: string;
    text: string;
    final: FinalOutcome;
    deliverable?: boolean;
    ownerPrivate?: boolean;
  }): string | null {
    const gate = this.getGateByTurn(input.jobId, input.turnId) ?? this.ungatedGate(input);
    if (gate === null) return null;
    return this.settleOccurrence({ gate, ...input });
  }

  /** The candidate-null gate for an occurrence no gate was claimed for. */
  private ungatedGate(input: { jobId: string; turnId: string }): OccurrenceGate | null {
    try {
      const row = this.db
        .prepare(
          `SELECT j.deviation_policy AS policy, j.routine_family AS family,
                  f.scheduled_for AS scheduled_for
             FROM jobs j
             JOIN job_fires f ON f.job_id = j.id AND f.turn_id = ?
            WHERE j.id = ? AND j.kind = 'goal'
              AND j.deviation_policy IN ('adapt', 'adapt_or_skip')
            ORDER BY f.created_at DESC LIMIT 1`,
        )
        .get(input.turnId, input.jobId) as
        | { policy: string; family: string; scheduled_for: string }
        | undefined;
      if (row === undefined) return null;
      return {
        jobId: input.jobId,
        scheduledFor: row.scheduled_for,
        family: row.family === 'morning_brief' ? 'morning_brief' : 'standard',
        policy: row.policy === 'adapt' ? 'adapt' : 'adapt_or_skip',
        ownerPrivate: true,
        candidate: null,
        turnId: input.turnId,
      };
    } catch {
      // No jobs/fire tables on this connection: occurrence unidentifiable.
      return null;
    }
  }

  listRecent(limit = 20): DeviationRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM routine_deviations ORDER BY decided_at DESC, rowid DESC LIMIT ?`)
      .all(limit) as RawDeviation[];
    return rows.map(hydrateDeviation);
  }

  /**
   * Record the owner's verdict on a recent occurrence. Attribution is
   * deliberately narrow, because a misattributed verdict corrupts the
   * very metrics judgment is measured by:
   *
   * - **Window**: only occurrences decided within `FEEDBACK_WINDOW_MS`
   *   can be judged; a verdict today never lands on last month's row.
   * - **No skipping over**: without a named job, the verdict judges the
   *   single most recent occurrence in the window and must be compatible
   *   with it (accepted/false_alarm judge a delivered execution/adapt,
   *   should_have_told judges a skip). It never reaches past a newer
   *   incompatible occurrence to an older compatible one. With a named
   *   job (exact id, or a prefix matching exactly one job in window),
   *   that job's most recent occurrence is judged the same way.
   * - **Immutable**: the first verdict on an occurrence stands. Later
   *   attempts are refused, and every attempt — applied or refused — is
   *   written to the feedback history.
   */
  recordFeedback(
    verdict: OwnerVerdict,
    opts: { jobId?: string | undefined; now?: Date } = {},
  ): DeviationRow | null {
    const now = opts.now ?? this.clock();
    const at = now.toISOString();
    const refuse = (row: DeviationRow | null, refusal: string): null => {
      this.db
        .prepare(
          `INSERT INTO routine_feedback_history
             (job_id, scheduled_for, verdict, applied, refusal, recorded_at)
           VALUES (?, ?, ?, 0, ?, ?)`,
        )
        .run(row?.jobId ?? opts.jobId ?? null, row?.scheduledFor ?? null, verdict, refusal, at);
      return null;
    };
    // Direct window query, no recent-N prefetch: a busy 48h must not
    // push the judged occurrence out of an arbitrary cap before the
    // window filter ever sees it. Unnamed judges only the newest row;
    // named reads that job's (or prefix's) rows in window.
    const since = new Date(now.getTime() - FEEDBACK_WINDOW_MS).toISOString();
    const until = now.toISOString();
    const inWindow = (
      opts.jobId === undefined
        ? (this.db
            .prepare(
              `SELECT * FROM routine_deviations
                WHERE decided_at >= ? AND decided_at <= ?
                ORDER BY decided_at DESC, rowid DESC LIMIT 1`,
            )
            .all(since, until) as RawDeviation[])
        : (this.db
            .prepare(
              `SELECT * FROM routine_deviations
                WHERE decided_at >= ? AND decided_at <= ?
                  AND substr(job_id, 1, ?) = ?
                ORDER BY decided_at DESC, rowid DESC`,
            )
            .all(since, until, opts.jobId.length, opts.jobId) as RawDeviation[])
    ).map(hydrateDeviation);
    let target: DeviationRow | undefined;
    if (opts.jobId === undefined) {
      target = inWindow[0];
    } else {
      const exact = inWindow.filter((r) => r.jobId === opts.jobId);
      const prefixed = inWindow.filter((r) => r.jobId.startsWith(opts.jobId as string));
      const pool = exact.length > 0 ? exact : prefixed;
      if (new Set(pool.map((r) => r.jobId)).size > 1) return refuse(null, 'ambiguous_job');
      target = pool[0];
    }
    if (target === undefined) return refuse(null, 'no_occurrence_in_window');
    if (target.ownerVerdict !== null) return refuse(target, 'verdict_immutable');
    // An executed/adapted occurrence is only judgeable once its text
    // really reached the owner: delivered null (attempt unresolved)
    // refuses exactly like delivered false.
    const compatible =
      verdict === 'should_have_told'
        ? target.outcome === 'skipped'
        : target.outcome !== 'skipped' && target.delivered === true;
    if (!compatible) return refuse(target, 'incompatible_verdict');
    const info = this.db
      .prepare(
        `UPDATE routine_deviations SET owner_verdict = ?, verdict_at = ?
          WHERE job_id = ? AND scheduled_for = ? AND owner_verdict IS NULL`,
      )
      .run(verdict, at, target.jobId, target.scheduledFor);
    if (info.changes === 0) return refuse(target, 'verdict_immutable');
    this.db
      .prepare(
        `INSERT INTO routine_feedback_history
           (job_id, scheduled_for, verdict, applied, refusal, recorded_at)
         VALUES (?, ?, ?, 1, NULL, ?)`,
      )
      .run(target.jobId, target.scheduledFor, verdict, at);
    return this.get(target.jobId, target.scheduledFor);
  }

  listFeedbackHistory(limit = 20): FeedbackHistoryRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM routine_feedback_history ORDER BY id DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      jobId: typeof r['job_id'] === 'string' ? r['job_id'] : null,
      scheduledFor: typeof r['scheduled_for'] === 'string' ? r['scheduled_for'] : null,
      verdict: r['verdict'] as OwnerVerdict,
      applied: r['applied'] === 1,
      refusal: typeof r['refusal'] === 'string' ? r['refusal'] : null,
      recordedAt: String(r['recorded_at']),
    }));
  }

  /** Counters from the ledgers only — every number reproducible by query. */
  metrics(windowDays = 7, now: Date = this.clock()): RoutineMetrics {
    const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.db
      .prepare(`SELECT * FROM routine_deviations WHERE decided_at >= ?`)
      .all(since) as RawDeviation[];
    const deviations = rows.map(hydrateDeviation);
    const anchors = { wake: 0, evening: 0, sleep: 0 };
    const anchorRows = this.db
      .prepare(
        `SELECT kind, COUNT(*) AS n FROM routine_anchors
          WHERE emitted_at >= ? AND status = 'emitted' GROUP BY kind`,
      )
      .all(since) as Array<{ kind: string; n: number }>;
    for (const r of anchorRows) {
      if (r.kind === 'wake' || r.kind === 'evening' || r.kind === 'sleep') anchors[r.kind] = r.n;
    }
    let cost = 0;
    const hasSpend = this.db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='spend'`)
      .get();
    if (hasSpend !== undefined) {
      const row = this.db
        .prepare(
          `SELECT COALESCE(SUM(s.usd), 0) AS total FROM spend s
            WHERE s.created_at >= ? AND s.job_id IN (SELECT job_id FROM routine_deviations)`,
        )
        .get(since) as { total: number };
      cost = row.total;
    }
    const verdicts = deviations.filter((d) => d.ownerVerdict !== null);
    const accepted = verdicts.filter((d) => d.ownerVerdict === 'accepted').length;
    return {
      windowDays,
      wakes: deviations.length,
      wakesPerDay: deviations.length / windowDays,
      executed: deviations.filter((d) => d.outcome === 'executed').length,
      adapted: deviations.filter((d) => d.outcome === 'adapted').length,
      skipped: deviations.filter((d) => d.outcome === 'skipped').length,
      anchors,
      verdicts: verdicts.length,
      accepted,
      acceptedPct: verdicts.length === 0 ? null : accepted / verdicts.length,
      falseAlarms: verdicts.filter((d) => d.ownerVerdict === 'false_alarm').length,
      shouldHaveTold: verdicts.filter((d) => d.ownerVerdict === 'should_have_told').length,
      costPerDayUsd: cost / windowDays,
    };
  }
}
