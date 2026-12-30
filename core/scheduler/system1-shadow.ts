import type Database from 'better-sqlite3';

/**
 * System 1 shadow ledger (calibration freeze, owner costs 2026-12-29).
 *
 * Preparation only: this records candidates and what the frozen gate
 * WOULD have done, beside the incumbent and the fixed-threshold
 * baseline. Nothing in the live decision path reads it — a score that
 * consumes a decision outside shadow is an immediate falsifier of the
 * calibration goal, so the absence of a reader is the guarantee, and
 * the 14-day clock starts only when a producer records real candidates
 * on real use. It does not duplicate the #1330 initiative diary: that
 * records anchor verdicts that acted; this records scored candidates,
 * including suppressed ones — the denominator every historical ledger
 * was missing.
 *
 * No texts, no channel ids, by construction: the schema has no column
 * that could hold them, and channel is a class enum, never an address.
 * Ask-suppression and agreement are deliberately not contexts here
 * (goal §3: ask is ranking-only in this window, agreement is an alarm,
 * never a gate).
 */

export const SHADOW_CONTEXTS = [
  'proactive',
  'group-public',
  'prepare',
  'group-hint',
  'wake',
] as const;
export type ShadowContext = (typeof SHADOW_CONTEXTS)[number];

export type ShadowChannelClass = 'owner-private' | 'group' | 'direct' | 'unknown';
export type ShadowAction = 'act' | 'silence';

/**
 * Frozen costs (owner-ratified): a useless interruption costs 5, a
 * missed help 2; in a public group 10 against 2. Thresholds are
 * derived, never tuned: p* = C_FP / (C_FP + C_FN). Changing a cost
 * after the freeze is a new test window, not an edit.
 */
export const SHADOW_FREEZE = {
  version: 'system1-shadow-freeze-2026-12-29',
  baselineThreshold: 0.5,
  costs: {
    proactive: { falsePositive: 5, falseNegative: 2 },
    'group-public': { falsePositive: 10, falseNegative: 2 },
    prepare: { falsePositive: 0.2, falseNegative: 2 },
    'group-hint': { falsePositive: 3, falseNegative: 2 },
    wake: { falsePositive: 1, falseNegative: 5 },
  } satisfies Record<ShadowContext, { falsePositive: number; falseNegative: number }>,
  /** Promotion floors, pre-registered (goal §6). */
  floors: {
    minLabelled: 200,
    minPositive: 30,
    minNegative: 30,
    minAuroc: 0.7,
    maxEce: 0.1,
    /** Gate must beat the fixed threshold by at least this, relatively. */
    minRelativeSaving: 0.1,
    maxMissingLabelShare: 0.2,
    maxUselessInterruptionsPerDay: 1,
    maxUselessGroupInterventionsPerWeek: 1,
  },
  /** 14 true-use days; one pre-declared extension to 28 for coverage only. */
  windowDays: 14,
  maxWindowDays: 28,
} as const;

export function shadowThreshold(context: ShadowContext): number {
  const { falsePositive, falseNegative } = SHADOW_FREEZE.costs[context];
  return falsePositive / (falsePositive + falseNegative);
}

/**
 * The frozen gate decision for one candidate. Guardrail vetoes
 * (authority, privacy, quiet hours, dedup, rate, budget) are
 * deterministic and fail-closed: they silence the gate whatever the
 * score says, and the reason code is recorded, never the content.
 */
export function shadowGateAction(args: {
  context: ShadowContext;
  score: number;
  guardrailVeto?: string | null;
}): ShadowAction {
  if (args.guardrailVeto) return 'silence';
  return args.score >= shadowThreshold(args.context) ? 'act' : 'silence';
}

export function shadowBaselineAction(score: number): ShadowAction {
  return score >= SHADOW_FREEZE.baselineThreshold ? 'act' : 'silence';
}

export type ShadowCandidate = {
  /** Local day, YYYY-MM-DD. */
  day: string;
  context: ShadowContext;
  channelClass: ShadowChannelClass;
  /** P(intervention wanted/useful | context), from the frozen scorer. */
  score: number;
  pNeed?: number;
  pAccept?: number;
  incumbentAction: ShadowAction;
  guardrailVeto?: string | null;
  ood?: boolean;
  /** Adjudication sampling stratum + inverse-probability weight. */
  stratum?: string;
  sampleWeight?: number;
  modelVersion: string;
  featureVersion: string;
  createdAt: string;
};

export type ShadowRow = ShadowCandidate & {
  id: number;
  gateAction: ShadowAction;
  baselineAction: ShadowAction;
  label: boolean | null;
  labelSource: string | null;
  labelDelayHours: number | null;
  outcomeClosedAt: string | null;
  realizedCost: number | null;
  freezeVersion: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS system1_shadow_ledger (
  id               INTEGER PRIMARY KEY,
  day              TEXT NOT NULL,
  context          TEXT NOT NULL CHECK (context IN ('proactive','group-public','prepare','group-hint','wake')),
  channel_class    TEXT NOT NULL CHECK (channel_class IN ('owner-private','group','direct','unknown')),
  score            REAL NOT NULL CHECK (score >= 0 AND score <= 1),
  p_need           REAL CHECK (p_need IS NULL OR (p_need >= 0 AND p_need <= 1)),
  p_accept         REAL CHECK (p_accept IS NULL OR (p_accept >= 0 AND p_accept <= 1)),
  incumbent_action TEXT NOT NULL CHECK (incumbent_action IN ('act','silence')),
  gate_action      TEXT NOT NULL CHECK (gate_action IN ('act','silence')),
  baseline_action  TEXT NOT NULL CHECK (baseline_action IN ('act','silence')),
  guardrail_veto   TEXT,
  ood              INTEGER NOT NULL DEFAULT 0,
  stratum          TEXT,
  sample_weight    REAL NOT NULL DEFAULT 1 CHECK (sample_weight > 0),
  label            INTEGER CHECK (label IS NULL OR label IN (0,1)),
  label_source     TEXT,
  label_delay_hours REAL,
  outcome_closed_at TEXT,
  realized_cost    REAL,
  model_version    TEXT NOT NULL,
  feature_version  TEXT NOT NULL,
  freeze_version   TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_system1_shadow_day_context
  ON system1_shadow_ledger(day, context);
`;

function assertProbability(name: string, value: number | undefined): void {
  if (value !== undefined && !(value >= 0 && value <= 1)) {
    throw new Error(`system1 shadow: ${name} outside [0,1]`);
  }
}

export class System1ShadowLedger {
  constructor(private readonly db: Database.Database) {
    db.exec(SCHEMA);
  }

  /**
   * Record one candidate — acted on or suppressed, both are the
   * denominator. Gate/baseline actions are derived here from the
   * frozen thresholds so a producer cannot record a kinder gate.
   */
  record(candidate: ShadowCandidate): number {
    assertProbability('score', candidate.score);
    assertProbability('pNeed', candidate.pNeed);
    assertProbability('pAccept', candidate.pAccept);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(candidate.day)) {
      throw new Error('system1 shadow: day must be YYYY-MM-DD');
    }
    // Reason codes and strata are enums in spirit: short, no spaces,
    // no digits that could smuggle a channel id into the ledger.
    for (const [name, value] of [
      ['guardrailVeto', candidate.guardrailVeto],
      ['stratum', candidate.stratum],
    ] as const) {
      if (value != null && !/^[a-z][a-z-]*$/.test(value)) {
        throw new Error(`system1 shadow: ${name} must be a reason code, not content`);
      }
    }
    const info = this.db
      .prepare(
        `INSERT INTO system1_shadow_ledger
           (day, context, channel_class, score, p_need, p_accept, incumbent_action,
            gate_action, baseline_action, guardrail_veto, ood, stratum, sample_weight,
            model_version, feature_version, freeze_version, created_at)
         VALUES (@day, @context, @channelClass, @score, @pNeed, @pAccept, @incumbentAction,
                 @gateAction, @baselineAction, @guardrailVeto, @ood, @stratum, @sampleWeight,
                 @modelVersion, @featureVersion, @freezeVersion, @createdAt)`,
      )
      .run({
        day: candidate.day,
        context: candidate.context,
        channelClass: candidate.channelClass,
        score: candidate.score,
        pNeed: candidate.pNeed ?? null,
        pAccept: candidate.pAccept ?? null,
        incumbentAction: candidate.incumbentAction,
        gateAction: shadowGateAction(candidate),
        baselineAction: shadowBaselineAction(candidate.score),
        guardrailVeto: candidate.guardrailVeto ?? null,
        ood: candidate.ood ? 1 : 0,
        stratum: candidate.stratum ?? null,
        sampleWeight: candidate.sampleWeight ?? 1,
        modelVersion: candidate.modelVersion,
        featureVersion: candidate.featureVersion,
        freezeVersion: SHADOW_FREEZE.version,
        createdAt: candidate.createdAt,
      });
    return Number(info.lastInsertRowid);
  }

  /**
   * Attach the observed/adjudicated label once. A second label is a
   * rewrite of history and is refused; realized cost is computed from
   * the frozen costs against the gate action, not supplied.
   */
  label(
    id: number,
    args: { positive: boolean; source: string; delayHours?: number; closedAt: string },
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT context, gate_action AS gateAction, label FROM system1_shadow_ledger WHERE id = ?`,
      )
      .get(id) as
      | { context: ShadowContext; gateAction: ShadowAction; label: number | null }
      | undefined;
    if (!row || row.label !== null) return false;
    const costs = SHADOW_FREEZE.costs[row.context];
    const realizedCost =
      row.gateAction === 'act' && !args.positive
        ? costs.falsePositive
        : row.gateAction === 'silence' && args.positive
          ? costs.falseNegative
          : 0;
    const info = this.db
      .prepare(
        `UPDATE system1_shadow_ledger
         SET label = ?, label_source = ?, label_delay_hours = ?,
             outcome_closed_at = ?, realized_cost = ?
         WHERE id = ? AND label IS NULL`,
      )
      .run(
        args.positive ? 1 : 0,
        args.source,
        args.delayHours ?? null,
        args.closedAt,
        realizedCost,
        id,
      );
    return info.changes > 0;
  }

  /** Coverage counts per context — the blind weekly check (goal §4/§5). */
  coverage(): Record<
    ShadowContext,
    { candidates: number; labelled: number; positive: number; negative: number; days: number }
  > {
    const rows = this.db
      .prepare(
        `SELECT context, count(*) AS candidates,
                sum(label IS NOT NULL) AS labelled,
                sum(label = 1) AS positive,
                sum(label = 0) AS negative,
                count(DISTINCT day) AS days
         FROM system1_shadow_ledger GROUP BY context`,
      )
      .all() as Array<{
      context: ShadowContext;
      candidates: number;
      labelled: number;
      positive: number;
      negative: number;
      days: number;
    }>;
    const out = Object.fromEntries(
      SHADOW_CONTEXTS.map((c) => [
        c,
        { candidates: 0, labelled: 0, positive: 0, negative: 0, days: 0 },
      ]),
    ) as ReturnType<System1ShadowLedger['coverage']>;
    for (const row of rows) {
      const { context, ...counts } = row;
      out[context] = counts;
    }
    return out;
  }
}
