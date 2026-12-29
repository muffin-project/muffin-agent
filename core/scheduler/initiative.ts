import type Database from 'better-sqlite3';
import { parseDecision, stripDecision } from '../decision-declaration.js';
import { ensureColumn } from '../lock/durable.js';
import type { TrustTier } from '../policy/types.js';
import { type AnchorSource, WAKE_CATCHUP_MS } from './anchors.js';
import { FireLog } from './firelog.js';
import {
  decideProactive,
  type ProactiveKind,
  type ProactiveTrigger,
  type QuietHours,
} from './proactivity.js';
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
 * - **Rails are `decideProactive`'s, not a copy**: tier, content
 *   lineage, budget and quiet hours (an observed wake beats quiet —
 *   the owner is demonstrably awake) are decided by the one
 *   proactivity gate every speak-first lane uses. Initiative adds
 *   only what that gate does not own: the destination must be
 *   owner-private, and one unsolicited share per local day
 *   (dedup/cooldown across wake, evening and the pulled brief).
 * - **Prepare/cancel**: a sensor event prepares one private turn;
 *   before it fires, and again at its final outcome (a resume is a
 *   new moment), the prepared evidence is revalidated by the one
 *   gate in `agent/initiative-gate.ts` — staleness, quiet, budget,
 *   tier/lineage, privacy, expiry. Anything that moved cancels in
 *   recorded silence. Speculation on the work, never on the
 *   interruption.
 * - **Enforcement**: the model's `INITIATIVE_DECISION share|silence`
 *   declaration is parsed/applied by the shared declaration
 *   machinery; no structured share verdict = no unsolicited message.
 *   Every non-share final — silence, ask, error, budget, thrown —
 *   delivers nothing and is recorded with its reason.
 * - **Diary**: one row per anchor kind per local date, claim-first.
 *   A `defer` is retryable (it never burns the day: the anchor tick
 *   re-evaluates it until it resolves or its local date expires);
 *   every other verdict is terminal for the day. Claim, preparation
 *   job and attach commit in one transaction, as do claim and the
 *   brief pull — a crash cannot leave an orphan job that speaks
 *   ungated or a diary row claiming a pull that never happened.
 *   Settling is winner-only: the CAS winner may deliver a share,
 *   every replay/loser delivers silence.
 *
 * The wake brief is not re-judged here: an owner-armed morning routine
 * already carries model judgment (the #1311 deviation contract), so
 * initiative only pulls its real occurrence forward to the wake anchor
 * and acks immediately — only when the pull actually landed and the
 * brief will actually speak (not a silent-delivery routine, not a
 * skip-strength deviation candidate). A second gate over it would be
 * duplicate logic.
 *
 * Asymmetric costs live in the contract the model reads, not in code:
 * at wake with a routine armed, missing is expensive; in the evening
 * or unarmed, speaking without something concrete is expensive, and a
 * charged state makes piling on the expensive error.
 */

export type InitiativeKind = 'wake' | 'evening';
export type InitiativeVerdict = 'share' | 'silence' | 'defer' | 'prepare';
/** What the diary row's job is: a preparation turn, or the pulled brief. */
export type InitiativeRole = 'prepare' | 'brief';

/** Reasons the model may declare, paired with their action below. */
export const INITIATIVE_DECLARATION_REASONS = [
  'concrete_signal',
  'state_deviation',
  'model_silence',
  'cancelled',
  'no_sensor_event',
] as const;

/** Every reason a diary row may carry, declared or deterministic. */
export const INITIATIVE_REASONS = [
  'armed_routine',
  ...INITIATIVE_DECLARATION_REASONS,
  'quiet_hours',
  'budget',
  'tainted_signal',
  'not_owner_private',
  'invalid_declaration',
  'ask',
  'error',
  'thrown',
  'stale',
  'cooldown',
  'already_shared',
  'pull_failed',
] as const;
export type InitiativeReason = (typeof INITIATIVE_REASONS)[number];

/** A concrete dated commitment inside the anchor's window, from the sensor. */
export type InitiativeSignal = {
  /** The commitment lane's own anchor id (`commitment:<session>:<seq>:<dueAt>`). */
  id: string;
  tier: TrustTier;
  dueAt: Date;
  /** Content lineage (#859), resolved by the caller like the commitment lane. */
  lineage?: ProactiveTrigger['lineage'];
};

/**
 * An observed wake proves the owner awake only inside the anchor
 * window: a morning observation does not beat quiet hours that
 * night, on a defer retry or on a resumed preparation.
 */
export function observedWakeAwake(input: {
  kind: InitiativeKind;
  source: AnchorSource | null;
  anchorAt: Date | null;
  now: Date;
}): boolean {
  if (input.kind !== 'wake' || input.source !== 'observed' || input.anchorAt === null) {
    return false;
  }
  const age = input.now.getTime() - input.anchorAt.getTime();
  return age >= 0 && age <= WAKE_CATCHUP_MS;
}

/**
 * The deterministic boundaries, delegated to the one proactivity gate.
 * Returns the blocking verdict, or null when the model may judge.
 * `defer` is retryable; `silence` is terminal for the day. Privacy is
 * a defer, not a silence: a pairing fixed later the same day is a
 * different fact, and the anchor tick re-evaluates it.
 */
export function initiativeRails(input: {
  kind: InitiativeKind;
  source: AnchorSource;
  /** The anchor's scheduled moment; `ownerAwake` expires with its window. */
  anchorAt?: Date | null;
  now: Date;
  quietHours: QuietHours;
  budgetExhausted: boolean;
  ownerPrivate: boolean;
  channel: string;
  /** The arming evidence: a commitment signal, or the brief/candidate tier. */
  trigger: {
    tier: TrustTier;
    kind: ProactiveKind;
    anchor: string;
    lineage?: ProactiveTrigger['lineage'];
  };
}): { verdict: 'defer' | 'silence'; reason: InitiativeReason; retryAt: Date | null } | null {
  if (!input.ownerPrivate) {
    return { verdict: 'defer', reason: 'not_owner_private', retryAt: input.now };
  }
  const decision = decideProactive(
    {
      tier: input.trigger.tier,
      channel: input.channel,
      kind: input.trigger.kind,
      anchor: input.trigger.anchor,
      ...(input.trigger.lineage === undefined ? {} : { lineage: input.trigger.lineage }),
    },
    {
      now: input.now,
      quietHours: input.quietHours,
      budgetExhausted: input.budgetExhausted,
      // An observed wake is the owner demonstrably awake, inside the
      // anchor window only; every other source keeps the quiet rail.
      ownerAwake: observedWakeAwake({
        kind: input.kind,
        source: input.source,
        anchorAt: input.anchorAt ?? input.now,
        now: input.now,
      }),
    },
  );
  if (decision.effect === 'allow') return null;
  if (decision.effect === 'deny') {
    return { verdict: 'silence', reason: 'tainted_signal', retryAt: null };
  }
  return {
    verdict: 'defer',
    reason: decision.reason,
    // Quiet defers to its end. Budget may free at any moment (a cap
    // raised from another process), so it retries on the next anchor
    // tick — a deterministic sensor read, never a model poll.
    retryAt: decision.reason === 'quiet_hours' ? decision.until : input.now,
  };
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
    'share reason_code is concrete_signal or state_deviation; silence reason_code is model_silence.',
    'share = write one short message after the line: the concrete thing, when it is due, one clear point. No analysis, no list, no "ho notato".',
    'silence = write nothing after the line. Silence is a real verdict and is recorded.',
  ].join('\n');
}

export function stripInitiativeDecision(text: string): string {
  return stripDecision(text, 'INITIATIVE_DECISION', ['share', 'silence']);
}

/**
 * Apply the model's verdict. Enforcement only: silence (or no valid
 * declaration, a share with no body, or a reason that does not pair
 * with its action) delivers nothing — code never invents the
 * unsolicited message the model did not write.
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
    INITIATIVE_DECLARATION_REASONS,
  );
  if (parsed === null) {
    return { verdict: 'silence', reason: 'invalid_declaration', deliverText: '' };
  }
  if (parsed.action === 'share') {
    if (
      parsed.rest === '' ||
      (parsed.reason !== 'concrete_signal' && parsed.reason !== 'state_deviation')
    ) {
      return { verdict: 'silence', reason: 'invalid_declaration', deliverText: '' };
    }
    return { verdict: 'share', reason: parsed.reason, deliverText: parsed.rest };
  }
  if (parsed.reason === 'concrete_signal' || parsed.reason === 'state_deviation') {
    return { verdict: 'silence', reason: 'invalid_declaration', deliverText: '' };
  }
  return { verdict: 'silence', reason: parsed.reason, deliverText: '' };
}

/**
 * The immediate ack for the armed wake brief: deterministic, sent
 * before the model composes, naming no private detail. Only where a
 * promise already exists and will speak — acking a preparation that
 * may verdict silence, a silent-delivery routine, or a brief the
 * deviation gate may skip would itself be the false alarm. Ack
 * failure never cancels the routine; the diary records the ack
 * outcome separately.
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
  role       TEXT NOT NULL DEFAULT 'prepare' CHECK (role IN ('prepare','brief')),
  source     TEXT,
  retry_at   TEXT,
  anchor_at  TEXT,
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
  role: InitiativeRole;
  source: AnchorSource | null;
  retryAt: string | null;
  /** The anchor's scheduled moment, preserved across defer retries. */
  anchorAt: string | null;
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
  const source = row['source'];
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
    role: row['role'] === 'brief' ? 'brief' : 'prepare',
    source:
      source === 'observed' ||
      source === 'circadian' ||
      source === 'quiet_hours' ||
      source === 'owner_time'
        ? source
        : null,
    retryAt: typeof row['retry_at'] === 'string' ? row['retry_at'] : null,
    anchorAt: typeof row['anchor_at'] === 'string' ? row['anchor_at'] : null,
  };
}

export type InitiativeClaim = {
  kind: InitiativeKind;
  localDate: string;
  verdict: InitiativeVerdict;
  reason: InitiativeReason;
  signalIds: readonly string[];
  jobId?: string | null;
  role?: InitiativeRole;
  source?: AnchorSource | null;
  retryAt?: Date | null;
  ackStatus?: InitiativeRow['ackStatus'];
  anchorAt?: Date | null;
};

/**
 * The initiative diary. Claim-first by primary key — one verdict per
 * anchor kind per local date, across processes and restarts. A
 * `defer` row is the one claim that may be superseded (retryable);
 * `prepare` is the open state while the model judges; settling
 * writes the final verdict, winner-only.
 */
export class InitiativeStore {
  private readonly fires: FireLog;

  constructor(
    private readonly db: Database.Database,
    private readonly clock: () => Date = () => new Date(),
  ) {
    db.exec(SCHEMA);
    ensureColumn(
      db,
      'initiative_decisions',
      'role',
      `role TEXT NOT NULL DEFAULT 'prepare' CHECK (role IN ('prepare','brief'))`,
    );
    ensureColumn(db, 'initiative_decisions', 'source', 'source TEXT');
    ensureColumn(db, 'initiative_decisions', 'retry_at', 'retry_at TEXT');
    ensureColumn(db, 'initiative_decisions', 'anchor_at', 'anchor_at TEXT');
    // Rows written before `anchor_at`: the claim instant is the best
    // surviving approximation of the anchor moment.
    db.exec(`UPDATE initiative_decisions SET anchor_at = decided_at WHERE anchor_at IS NULL`);
    // Rows written before `role` existed: the brief claim is the one
    // whose reason says so.
    db.exec(
      `UPDATE initiative_decisions SET role = 'brief'
       WHERE reason = 'armed_routine' AND role = 'prepare'`,
    );
    this.fires = new FireLog(db);
  }

  /** True when this store shares the connection `other` writes on. */
  usesDb(other: Database.Database): boolean {
    return this.db === other;
  }

  /**
   * Run `fn` in one immediate transaction on the diary connection.
   * Claim + job creation + attach (or claim + brief pull) commit or
   * roll back together — provided the job store shares this
   * connection, which production wiring guarantees and the caller
   * verifies with `usesDb` before arming anything.
   */
  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  /**
   * Claim the day's verdict. Wins over no row or over a retryable
   * `defer` row; loses to any terminal/open verdict. A defer claim
   * over a defer row refreshes reason/retry — still a win, so the
   * caller knows its reading is the recorded one.
   */
  claim(input: InitiativeClaim): boolean {
    const row = this.db
      .prepare(
        `INSERT INTO initiative_decisions
           (kind, local_date, tenant_id, verdict, reason, signal_ids, job_id,
            ack_status, decided_at, role, source, retry_at, anchor_at)
         VALUES (?, ?, 'host', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(kind, local_date, tenant_id) DO UPDATE SET
           verdict = excluded.verdict,
           reason = excluded.reason,
           signal_ids = excluded.signal_ids,
           job_id = excluded.job_id,
           ack_status = excluded.ack_status,
           decided_at = excluded.decided_at,
           role = excluded.role,
           source = excluded.source,
           retry_at = excluded.retry_at,
           anchor_at = COALESCE(initiative_decisions.anchor_at, excluded.anchor_at)
         WHERE initiative_decisions.verdict = 'defer'
         RETURNING kind`,
      )
      .get(
        input.kind,
        input.localDate,
        input.verdict,
        input.reason,
        JSON.stringify(input.signalIds),
        input.jobId ?? null,
        input.ackStatus ?? null,
        this.clock().toISOString(),
        input.role ?? 'prepare',
        input.source ?? null,
        input.retryAt?.toISOString() ?? null,
        input.anchorAt?.toISOString() ?? null,
      ) as { kind: string } | undefined;
    return row !== undefined;
  }

  /**
   * Claim a preparation and create+attach its job atomically.
   * `createJob` runs inside the transaction and returns the job id;
   * any throw rolls the claim and the job back together, so no
   * orphan job can fire ungated and no diary row can claim a job
   * that does not exist. Returns the job id, or null when the day
   * was already claimed.
   */
  claimPrepareWithJob(
    input: Omit<InitiativeClaim, 'verdict' | 'jobId' | 'role'>,
    createJob: () => string,
  ): string | null {
    return this.atomic(() => {
      const claimed = this.claim({ ...input, verdict: 'prepare', role: 'prepare' });
      if (!claimed) return null;
      const jobId = createJob();
      if (!this.attachJob(input.kind, input.localDate, jobId)) {
        throw new Error('initiative prepare attach lost its claim');
      }
      return jobId;
    });
  }

  /**
   * Claim the brief pull and pull atomically. `pull` returns whether
   * the occurrence actually moved (or was already due); a false pull
   * rolls the claim back, so the diary never records a share/ack for
   * a brief that is not coming, and the caller records a retryable
   * defer instead.
   */
  claimBriefWithPull(
    input: Omit<InitiativeClaim, 'verdict' | 'role'> & { jobId: string },
    pull: () => boolean,
  ): boolean {
    try {
      return this.atomic(() => {
        const claimed = this.claim({ ...input, verdict: 'share', role: 'brief' });
        if (!claimed) return false;
        if (!pull()) throw new Error('initiative brief pull did not land');
        return true;
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'initiative brief pull did not land') {
        return false;
      }
      throw error;
    }
  }

  settleAck(
    kind: InitiativeKind,
    localDate: string,
    ackStatus: NonNullable<InitiativeRow['ackStatus']>,
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE initiative_decisions SET ack_status = ?
         WHERE kind = ? AND local_date = ? AND tenant_id = 'host'
           AND role = 'brief' AND ack_status IS NULL`,
      )
      .run(ackStatus, kind, localDate);
    return info.changes > 0;
  }

  attachJob(kind: InitiativeKind, localDate: string, jobId: string): boolean {
    const info = this.db
      .prepare(
        `UPDATE initiative_decisions SET job_id = ?
         WHERE kind = ? AND local_date = ? AND tenant_id = 'host'
           AND verdict = 'prepare' AND role = 'prepare' AND job_id IS NULL`,
      )
      .run(jobId, kind, localDate);
    return info.changes > 0;
  }

  /** Close an open preparation as recorded silence. First close wins. */
  closePrepare(kind: InitiativeKind, localDate: string, reason: InitiativeReason): boolean {
    const info = this.db
      .prepare(
        `UPDATE initiative_decisions SET verdict = 'silence', reason = ?, retry_at = NULL
         WHERE kind = ? AND local_date = ? AND tenant_id = 'host'
           AND verdict = 'prepare' AND role = 'prepare'`,
      )
      .run(reason, kind, localDate);
    return info.changes > 0;
  }

  /**
   * Close a preparation job with its final verdict. Winner-only CAS:
   * exactly one caller transitions `prepare` → final; a share winner
   * also burns the signal anchors in the shared fire log (dedup
   * across days and lanes) in the same transaction.
   */
  settleVerdict(jobId: string, verdict: 'share' | 'silence', reason: InitiativeReason): boolean {
    return this.atomic(() => {
      const row = this.getByJobId(jobId);
      if (row === null || row.role !== 'prepare' || row.verdict !== 'prepare') return false;
      const info = this.db
        .prepare(
          `UPDATE initiative_decisions SET verdict = ?, reason = ?, retry_at = NULL
           WHERE job_id = ? AND tenant_id = 'host'
             AND verdict = 'prepare' AND role = 'prepare'`,
        )
        .run(verdict, reason, jobId);
      if (info.changes === 0) return false;
      if (verdict === 'share') {
        for (const signalId of row.signalIds) {
          this.fires.record({
            anchor: `initiative:${signalId}`,
            kind: 'commitment_due',
            decidedAt: this.clock(),
            effect: 'allow',
            reason: `initiative share ${row.kind} ${row.localDate}`,
          });
        }
      }
      return true;
    });
  }

  /** Expire a defer whose local date has passed: recorded silence, never a late speak. */
  expireDefer(kind: InitiativeKind, localDate: string): boolean {
    const info = this.db
      .prepare(
        `UPDATE initiative_decisions SET verdict = 'silence', reason = 'stale', retry_at = NULL
         WHERE kind = ? AND local_date = ? AND tenant_id = 'host' AND verdict = 'defer'`,
      )
      .run(kind, localDate);
    return info.changes > 0;
  }

  /** Defer rows due for re-evaluation on the anchor tick. */
  dueDefers(now: Date): InitiativeRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM initiative_decisions
         WHERE tenant_id = 'host' AND verdict = 'defer'
           AND (retry_at IS NULL OR retry_at <= ?)
         ORDER BY local_date, kind`,
      )
      .all(now.toISOString()) as Array<Record<string, unknown>>;
    return rows.map(hydrate);
  }

  /**
   * Dedup/cooldown: this signal already produced an initiative share
   * (any day, either anchor), or the commitment lane already spoke
   * for it. Signal ids carry the due instant, so a rescheduled
   * commitment is a new signal and may speak again.
   */
  hasSharedSignal(signalId: string): boolean {
    if (this.fires.has(`initiative:${signalId}`)) return true;
    if (signalId.startsWith('commitment:') && this.fires.has(signalId)) return true;
    const rows = this.db
      .prepare(
        `SELECT signal_ids FROM initiative_decisions
         WHERE tenant_id = 'host' AND verdict = 'share' AND role = 'prepare'`,
      )
      .all() as Array<{ signal_ids: string }>;
    return rows.some((r) => {
      try {
        const parsed = JSON.parse(r.signal_ids) as unknown;
        return Array.isArray(parsed) && parsed.includes(signalId);
      } catch {
        return false;
      }
    });
  }

  /**
   * Cooldown: an unsolicited share already landed today — a
   * preparation share at the other anchor, or the pulled brief with
   * its ack. One speak-first moment per local day.
   */
  sharedToday(localDate: string, exceptKind: InitiativeKind): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM initiative_decisions
         WHERE tenant_id = 'host' AND local_date = ? AND kind != ?
           AND (verdict = 'share' OR ack_status = 'sent')
         LIMIT 1`,
      )
      .get(localDate, exceptKind) as { 1: number } | undefined;
    return row !== undefined;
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

/** How a preparation turn ended, for the diary's reason. */
export type InitiativeFinal =
  | 'answered'
  | 'ask'
  | 'error'
  | 'budget'
  | 'thrown'
  | 'cancelled'
  | 'stale'
  | 'quiet_hours'
  | 'not_owner_private'
  | 'tainted_signal'
  | 'cooldown'
  | 'already_shared';

const FINAL_REASON: Record<Exclude<InitiativeFinal, 'answered'>, InitiativeReason> = {
  ask: 'ask',
  error: 'error',
  budget: 'budget',
  thrown: 'thrown',
  cancelled: 'cancelled',
  stale: 'stale',
  quiet_hours: 'quiet_hours',
  not_owner_private: 'not_owner_private',
  tainted_signal: 'tainted_signal',
  cooldown: 'cooldown',
  already_shared: 'already_shared',
};

/**
 * Settle a preparation job's final text, whichever path finished it
 * (scheduler fire, turn lane, recovery). Returns the text to deliver
 * — empty for every non-share final — or null when this job is not
 * an initiative preparation at all (the pulled brief settles through
 * its own routine ledger). Winner-only: a replay or a racing loser
 * returns empty, never the share text a second time, and never null
 * (null would fall through to a plain delivery of the raw text).
 */
export function settleInitiativeText(
  store: InitiativeStore,
  jobId: string,
  text: string,
  final: InitiativeFinal,
): string | null {
  const row = store.getByJobId(jobId);
  if (row === null || row.role !== 'prepare') return null;
  if (row.verdict !== 'prepare') return '';
  if (final !== 'answered') {
    store.settleVerdict(jobId, 'silence', FINAL_REASON[final]);
    return '';
  }
  const applied = applyInitiativeDeclaration(text);
  const won = store.settleVerdict(jobId, applied.verdict, applied.reason);
  return won ? applied.deliverText : '';
}
