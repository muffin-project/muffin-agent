import type Database from 'better-sqlite3';
import { parseDecision, stripDecision } from '../decision-declaration.js';
import type { TrustTier } from '../policy/types.js';
import type { AnchorSource } from './anchors.js';
import { inQuietHours, type QuietHours } from './proactivity.js';
import type { Candidate } from './routine-judgment.js';

/**
 * Anchor initiative (#1329): Muffin speaks first at the wake/evening
 * anchors (#1311), with judgment — and the judgment is the model's,
 * inside one preparation turn, never a rule table in code and never
 * LLM polling. Deterministic code owns only the boundaries:
 *
 * - **Sensors** (anchors on the existing scheduler tick, dated
 *   commitments, the #1311 state candidate) decide whether an event
 *   exists at all. No event → no model call, a recorded silence.
 * - **Rails** (`initiativeRails`): budget, quiet hours (an observed
 *   wake beats them — the owner is demonstrably awake), tier > 1
 *   evidence never arms or enters the context, owner-private only.
 * - **Prepare/cancel**: a sensor event prepares one private turn;
 *   if the concrete signal resolves before it fires, it cancels in
 *   silence. Speculation on the work, never on the interruption.
 * - **Enforcement**: the model's `INITIATIVE_DECISION share|silence`
 *   declaration is parsed/applied by the shared declaration machinery;
 *   no structured verdict = no unsolicited message.
 * - **Diary**: one row per anchor kind per local date, claim-first, so
 *   replays cannot ack or arm twice and every silence is a query.
 *
 * The wake brief is not re-judged here: an owner-armed morning routine
 * already carries model judgment (the #1311 deviation contract), so
 * initiative only pulls its real occurrence forward to the wake anchor
 * and acks immediately. A second gate over it would be duplicate logic.
 *
 * Asymmetric costs live in the contract the model reads, not in code:
 * at wake with a routine armed, missing is expensive; in the evening
 * or unarmed, speaking without something concrete is expensive, and a
 * charged state makes piling on the expensive error.
 */

export type InitiativeKind = 'wake' | 'evening';
export type InitiativeVerdict = 'share' | 'silence' | 'defer' | 'prepare';

export const INITIATIVE_REASONS = [
  'armed_routine',
  'concrete_signal',
  'state_deviation',
  'no_sensor_event',
  'quiet_hours',
  'budget',
  'tainted_signal',
  'not_owner_private',
  'invalid_declaration',
  'model_silence',
  'cancelled',
] as const;
export type InitiativeReason = (typeof INITIATIVE_REASONS)[number];

/** A concrete dated commitment inside the anchor's window, from the sensor. */
export type InitiativeSignal = {
  /** Stable id (`commitment:<session>:<seq>`), never the text. */
  id: string;
  tier: TrustTier;
  dueAt: Date;
};

/**
 * The deterministic boundaries. Returns the blocking verdict, or null
 * when the model may judge. This function contains no opinion about
 * whether speaking is a good idea — only authority/privacy/cost rails.
 */
export function initiativeRails(input: {
  kind: InitiativeKind;
  source: AnchorSource;
  now: Date;
  quietHours: QuietHours;
  budgetExhausted: boolean;
  ownerPrivate: boolean;
  signal: InitiativeSignal | null;
  /** True when an owner-armed routine is being pulled forward: the
   *  signal is not what arms it, so a tainted signal cannot block it
   *  (it simply never enters any context). */
  armedRoutine: boolean;
}): { verdict: 'defer' | 'silence'; reason: InitiativeReason } | null {
  if (input.budgetExhausted) return { verdict: 'defer', reason: 'budget' };
  if (inQuietHours(input.now, input.quietHours) && input.source !== 'observed') {
    return { verdict: 'defer', reason: 'quiet_hours' };
  }
  if (!input.ownerPrivate) return { verdict: 'silence', reason: 'not_owner_private' };
  if (!input.armedRoutine && input.signal !== null && input.signal.tier > 1) {
    return { verdict: 'silence', reason: 'tainted_signal' };
  }
  return null;
}

/**
 * The preparation contract: sensor facts (fenced by the caller) plus
 * the asymmetric costs, stated for the model to judge with. Same shape
 * as the routine/group contracts — first-line declaration, stripped by
 * code, silence delivers nothing.
 */
export function initiativeContract(kind: InitiativeKind, candidate: Candidate | null): string {
  const moment =
    kind === 'wake'
      ? 'The owner just woke up (wake anchor) and no morning routine is armed.'
      : 'It is evening (evening anchor). Nothing was asked of you.';
  return [
    '',
    '--- INITIATIVE-DECISION contract (code-enforced, stripped before delivery) ---',
    `${moment} Deterministic sensors found the concrete signal fenced below; you judge whether speaking first is worth it.`,
    candidate === null
      ? 'Compiled owner state shows no deviation candidate today.'
      : `Compiled owner state carries a ${candidate.strength}-strength deviation candidate (${candidate.reason}): today may not be an ordinary day. Do not name or re-expose private details.`,
    'Costs are asymmetric: speaking without something concrete and useful is the expensive error here — an unsolicited check-in cannot be unsent. Staying silent about a concrete commitment the owner would want prepared is the other error; weigh which is worse tonight/this morning, from the state above.',
    'Start your reply with exactly one line:',
    'INITIATIVE_DECISION: share|silence <reason_code>',
    `reason_code is one of: ${INITIATIVE_REASONS.join(', ')}.`,
    'share = write one short message after the line: the concrete thing, when it is due, one clear point. No analysis, no list, no "ho notato".',
    'silence = write nothing after the line. Silence is a real verdict and is recorded.',
  ].join('\n');
}

export function stripInitiativeDecision(text: string): string {
  return stripDecision(text, 'INITIATIVE_DECISION', ['share', 'silence']);
}

/**
 * Apply the model's verdict. Enforcement only: silence (or no valid
 * declaration, or a share with no body) delivers nothing — code never
 * invents the unsolicited message the model did not write.
 */
export function applyInitiativeDeclaration(text: string): {
  verdict: 'share' | 'silence';
  reason: InitiativeReason;
  deliverText: string;
} {
  const parsed = parseDecision(
    text,
    'INITIATIVE_DECISION',
    ['share', 'silence'],
    INITIATIVE_REASONS,
  );
  if (parsed === null) {
    return { verdict: 'silence', reason: 'invalid_declaration', deliverText: '' };
  }
  if (parsed.action === 'silence' || parsed.rest === '') {
    return {
      verdict: 'silence',
      reason: parsed.action === 'silence' ? parsed.reason : 'invalid_declaration',
      deliverText: '',
    };
  }
  return { verdict: 'share', reason: parsed.reason, deliverText: parsed.rest };
}

/**
 * The immediate ack for the armed wake brief: deterministic, sent
 * before the model composes, naming no private detail. Only where a
 * promise already exists — acking a preparation that may verdict
 * silence would itself be the false alarm. Ack failure never cancels
 * the routine; the diary records the ack outcome separately.
 */
export const WAKE_BRIEF_ACK = 'Buongiorno. Preparo il brief di oggi.';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS initiative_decisions (
  kind       TEXT NOT NULL CHECK (kind IN ('wake','evening')),
  local_date TEXT NOT NULL,
  tenant_id  TEXT NOT NULL DEFAULT 'host',
  verdict    TEXT NOT NULL CHECK (verdict IN ('share','silence','defer','prepare')),
  reason     TEXT NOT NULL,
  signal_ids TEXT NOT NULL DEFAULT '[]',
  job_id     TEXT,
  ack_status TEXT CHECK (ack_status IN ('sent','deferred','failed','skipped')),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (kind, local_date, tenant_id)
);
`;

export type InitiativeRow = {
  kind: InitiativeKind;
  localDate: string;
  verdict: InitiativeVerdict;
  reason: string;
  signalIds: string[];
  jobId: string | null;
  ackStatus: 'sent' | 'deferred' | 'failed' | 'skipped' | null;
  decidedAt: string;
};

function hydrate(row: Record<string, unknown>): InitiativeRow {
  let signalIds: string[] = [];
  try {
    const parsed = JSON.parse(String(row['signal_ids'] ?? '[]')) as unknown;
    if (Array.isArray(parsed)) {
      signalIds = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    signalIds = [];
  }
  const verdict = row['verdict'];
  return {
    kind: row['kind'] === 'evening' ? 'evening' : 'wake',
    localDate: String(row['local_date']),
    verdict:
      verdict === 'share' || verdict === 'defer' || verdict === 'prepare' ? verdict : 'silence',
    reason: String(row['reason']),
    signalIds,
    jobId: typeof row['job_id'] === 'string' ? row['job_id'] : null,
    ackStatus:
      row['ack_status'] === 'sent' ||
      row['ack_status'] === 'deferred' ||
      row['ack_status'] === 'failed' ||
      row['ack_status'] === 'skipped'
        ? row['ack_status']
        : null,
    decidedAt: String(row['decided_at']),
  };
}

/**
 * The initiative diary. Claim-first by primary key — one verdict per
 * anchor kind per local date, across processes and restarts.
 * `prepare` is the open state while the model judges; settling writes
 * the final verdict the declaration carried.
 */
export class InitiativeStore {
  constructor(
    private readonly db: Database.Database,
    private readonly clock: () => Date = () => new Date(),
  ) {
    db.exec(SCHEMA);
  }

  claim(input: {
    kind: InitiativeKind;
    localDate: string;
    verdict: InitiativeVerdict;
    reason: InitiativeReason;
    signalIds: readonly string[];
    jobId?: string | null;
  }): boolean {
    const info = this.db
      .prepare(
        `INSERT INTO initiative_decisions
           (kind, local_date, tenant_id, verdict, reason, signal_ids, job_id, decided_at)
         VALUES (?, ?, 'host', ?, ?, ?, ?, ?)
         ON CONFLICT(kind, local_date, tenant_id) DO NOTHING`,
      )
      .run(
        input.kind,
        input.localDate,
        input.verdict,
        input.reason,
        JSON.stringify(input.signalIds),
        input.jobId ?? null,
        this.clock().toISOString(),
      );
    return info.changes > 0;
  }

  settleAck(
    kind: InitiativeKind,
    localDate: string,
    ackStatus: NonNullable<InitiativeRow['ackStatus']>,
  ): void {
    this.db
      .prepare(
        `UPDATE initiative_decisions SET ack_status = ?
         WHERE kind = ? AND local_date = ? AND tenant_id = 'host'`,
      )
      .run(ackStatus, kind, localDate);
  }

  attachJob(kind: InitiativeKind, localDate: string, jobId: string): void {
    this.db
      .prepare(
        `UPDATE initiative_decisions SET job_id = ?
         WHERE kind = ? AND local_date = ? AND tenant_id = 'host' AND verdict = 'prepare'`,
      )
      .run(jobId, kind, localDate);
  }

  closePrepare(kind: InitiativeKind, localDate: string, reason: InitiativeReason): void {
    this.db
      .prepare(
        `UPDATE initiative_decisions SET verdict = 'silence', reason = ?
         WHERE kind = ? AND local_date = ? AND tenant_id = 'host' AND verdict = 'prepare'`,
      )
      .run(reason, kind, localDate);
  }

  /** Close a `prepare` row with the model's verdict. First settle wins. */
  settleVerdict(jobId: string, verdict: 'share' | 'silence', reason: InitiativeReason): boolean {
    const info = this.db
      .prepare(
        `UPDATE initiative_decisions SET verdict = ?, reason = ?
         WHERE job_id = ? AND tenant_id = 'host' AND verdict = 'prepare'`,
      )
      .run(verdict, reason, jobId);
    return info.changes > 0;
  }

  get(kind: InitiativeKind, localDate: string): InitiativeRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM initiative_decisions WHERE kind = ? AND local_date = ? AND tenant_id = 'host'`,
      )
      .get(kind, localDate) as Record<string, unknown> | undefined;
    return row === undefined ? null : hydrate(row);
  }

  getByJobId(jobId: string): InitiativeRow | null {
    const row = this.db
      .prepare(`SELECT * FROM initiative_decisions WHERE job_id = ? AND tenant_id = 'host'`)
      .get(jobId) as Record<string, unknown> | undefined;
    return row === undefined ? null : hydrate(row);
  }
}

/**
 * Settle a preparation job's final text, whichever path finished it
 * (scheduler fire or turn lane). Returns the text to deliver — empty
 * for silence — or null when this job is not an open preparation.
 * Non-answered finals never silence: an error/budget text is delivered
 * stripped and the diary closes as silence, because the model never
 * got to verdict share.
 */
export function settleInitiativeText(
  store: InitiativeStore,
  jobId: string,
  text: string,
  final: 'answered' | 'non_answer' | 'budget',
): string | null {
  const row = store.getByJobId(jobId);
  if (row === null || row.verdict !== 'prepare') return null;
  if (final !== 'answered') {
    store.settleVerdict(jobId, 'silence', 'invalid_declaration');
    return stripInitiativeDecision(text);
  }
  const applied = applyInitiativeDeclaration(text);
  store.settleVerdict(jobId, applied.verdict, applied.reason);
  return applied.deliverText;
}
