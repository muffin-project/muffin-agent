import type Database from 'better-sqlite3';
import { redactText } from '../tracing/redact.js';
import {
  authorityOf,
  DIMENSION_REGISTRY,
  isSourceKind,
  isStateDimension,
  type SourceKind,
  type StateDimension,
  type StateValue,
  sameStateValue,
  VOLATILITY_TTL_MS,
  type Volatility,
  validateStateValue,
} from './dimensions.js';

/**
 * `state_assertions` — current owner/self state, bi-temporal like `facts`
 * but volatile, and single-valued except the set-valued dimensions
 * (`commitments`, `projects`, `self`) whose values coexist (slice 1, #1304).
 *
 * Why a separate narrow table instead of columns on `facts`: facts are
 * set-valued by design, carry one provenance episode, and are fished by
 * recall; state is value-unique per single-valued dimension, may rest on many episodes
 * (the circadian estimate), decays, and enters every owner turn by
 * compilation, not by similarity. Putting volatile rows in `facts` would
 * pollute recall, the graph hop and the duplicate sweep with "sleeping".
 *
 * There is no `confidence` column: confidence is computed in projection
 * from source kind, corroboration and age against volatility, and is never
 * rendered as a number. A verbalised model confidence stored here would be
 * exactly the number the research says not to trust.
 *
 * Writers: only the canonical semantic writer (`core/memory/ingest.ts`,
 * including its proposal reconciler), the owner's review resolution
 * (`core/memory/maintenance.ts#resolveContradiction`, applying state a
 * review verdict held), and the deterministic circadian producer — all
 * through `assertState` below so the authority gate cannot be bypassed
 * by a new producer forgetting it. The one deliberate override is the
 * owner's own resolution retiring a stronger dropped value after
 * `assertState` has recorded the kept one beside it: that is the owner
 * deciding, not a producer outranking evidence.
 */

export const STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS state_assertions (
  id                 INTEGER PRIMARY KEY,
  tenant_id          TEXT NOT NULL,
  subject            TEXT NOT NULL CHECK (subject IN ('owner','self')),
  dimension          TEXT NOT NULL,
  value_json         TEXT NOT NULL,
  source_kind        TEXT NOT NULL
                     CHECK (source_kind IN ('said','read','observed','intuited','derived')),
  -- JSON array of episode ids. Never empty: provenance is mandatory, and a
  -- state value without evidence is an invention with a timestamp.
  source_episode_ids TEXT NOT NULL,
  asserted_by        TEXT NOT NULL,
  trust_tier         INTEGER NOT NULL CHECK (trust_tier BETWEEN 0 AND 3),
  valid_from         TEXT,
  valid_to           TEXT,
  recorded_at        TEXT NOT NULL,
  superseded_at      TEXT,
  superseded_by      INTEGER REFERENCES state_assertions(id),
  supersede_reason   TEXT CHECK (supersede_reason IN
                       ('correction','contradiction','expiry','revocation')),
  volatility         TEXT NOT NULL,
  sensitivity        TEXT NOT NULL DEFAULT 'personal',
  visibility         TEXT NOT NULL DEFAULT 'private'
                     CHECK (visibility IN ('private','group'))
);
CREATE INDEX IF NOT EXISTS idx_state_active
  ON state_assertions(tenant_id, subject, dimension, superseded_at);
CREATE INDEX IF NOT EXISTS idx_state_valid_to
  ON state_assertions(tenant_id, valid_to);
-- Explicit owner sharing grants (#1308): one dimension, one named group
-- tenant, revocable, optionally expiring. A grant is an authority
-- widening over data, so it is a row with provenance (who/when/quote
-- episode), never a flag a producer flips by inference. Revocation
-- closes the row; history stays.
CREATE TABLE IF NOT EXISTS state_shares (
  id               INTEGER PRIMARY KEY,
  subject          TEXT NOT NULL CHECK (subject IN ('owner','self')),
  dimension        TEXT NOT NULL,
  target_tenant_id TEXT NOT NULL,
  granted_by       TEXT NOT NULL,
  granted_at       TEXT NOT NULL,
  expires_at       TEXT,
  revoked_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_state_shares_target
  ON state_shares(target_tenant_id, revoked_at);
`;

export type StateShareRow = {
  id: number;
  subject: 'owner' | 'self';
  dimension: StateDimension;
  targetTenantId: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
};

export type StateAssertion = {
  id: number;
  tenantId: string;
  subject: 'owner' | 'self';
  dimension: StateDimension;
  value: StateValue;
  sourceKind: SourceKind;
  sourceEpisodeIds: number[];
  assertedBy: string;
  trustTier: 0 | 1 | 2 | 3;
  validFrom: string | null;
  validTo: string | null;
  recordedAt: string;
  supersededAt: string | null;
  supersededBy: number | null;
  supersedeReason: string | null;
  volatility: Volatility;
  sensitivity: string;
  visibility: 'private' | 'group';
};

export type AssertStateInput = {
  tenantId: string;
  subject: 'owner' | 'self';
  dimension: StateDimension;
  value: StateValue;
  sourceKind: SourceKind;
  sourceEpisodeIds: number[];
  assertedBy: string;
  trustTier: 0 | 1 | 2 | 3;
  validFrom?: string | null;
  validTo?: string | null;
  visibility?: 'private' | 'group';
  /** Why weaker rows this assertion retires are being retired. */
  reason?: 'correction' | 'contradiction';
};

export type AssertStateOutcome =
  | { kind: 'inserted'; id: number; superseded: number[] }
  | { kind: 'duplicate'; id: number }
  | { kind: 'conflict'; id: number; heldBy: number[] };

type Row = {
  id: number;
  tenant_id: string;
  subject: string;
  dimension: string;
  value_json: string;
  source_kind: string;
  source_episode_ids: string;
  asserted_by: string;
  trust_tier: number;
  valid_from: string | null;
  valid_to: string | null;
  recorded_at: string;
  superseded_at: string | null;
  superseded_by: number | null;
  supersede_reason: string | null;
  volatility: string;
  sensitivity: string;
  visibility: string;
};

function hydrate(row: Row): StateAssertion | null {
  if (!isStateDimension(row.dimension) || !isSourceKind(row.source_kind)) return null;
  let value: StateValue | null;
  let episodes: unknown;
  try {
    value = validateStateValue(row.dimension, JSON.parse(row.value_json) as unknown);
    episodes = JSON.parse(row.source_episode_ids) as unknown;
  } catch {
    return null;
  }
  if (value === null || !Array.isArray(episodes) || episodes.length === 0) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    subject: row.subject === 'self' ? 'self' : 'owner',
    dimension: row.dimension,
    value,
    sourceKind: row.source_kind,
    sourceEpisodeIds: episodes.filter((n): n is number => Number.isInteger(n)),
    assertedBy: row.asserted_by,
    trustTier: Math.min(3, Math.max(0, row.trust_tier)) as 0 | 1 | 2 | 3,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    recordedAt: row.recorded_at,
    supersededAt: row.superseded_at,
    supersededBy: row.superseded_by,
    supersedeReason: row.supersede_reason,
    volatility: row.volatility as Volatility,
    sensitivity: row.sensitivity,
    visibility: row.visibility === 'group' ? 'group' : 'private',
  };
}

/**
 * Whether an active same-value row makes the incoming assertion a true
 * duplicate. Authority alone is not enough, and neither is the label: the
 * existing row must be at least as strong as the incoming one AND cover
 * its window. A stale row (past its volatility TTL) does not cover a
 * refresh — returning duplicate there would leave the value decayed and
 * unprojected despite being re-asserted. A weaker row does not cover an
 * upgrade — "said" after "intuited" with the same label must land as said.
 *
 * Window coverage: an explicit `valid_to` window (the circadian sleep
 * estimate) is covered when the existing window ends no earlier; that is
 * what keeps the circadian producer idempotent per window instead of
 * stacking a row per turn. Open-ended rows are covered while fresh; an
 * equal-or-stronger re-assertion in the second half of the TTL is a
 * refresh that extends currency, so it inserts and retires the old row
 * rather than being swallowed as a duplicate that decays on schedule.
 * A weaker re-assertion never extends a stronger row's freshness.
 */
function coversDuplicate(
  existing: StateAssertion,
  input: AssertStateInput,
  incomingAuthority: number,
  now: Date,
): boolean {
  if (authorityOf(existing.sourceKind, existing.trustTier) < incomingAuthority) return false;
  const incomingValidTo = input.validTo ?? null;
  if (existing.validTo !== null && incomingValidTo !== null) {
    return Date.parse(existing.validTo) >= Date.parse(incomingValidTo);
  }
  if (existing.validTo !== null) return false; // open-ended outlives a finite window
  // Existing open-ended (incoming windowed or not): freshness decides below,
  // so a stale open row cannot swallow a windowed refresh.
  const ttl = VOLATILITY_TTL_MS[existing.volatility];
  if (!Number.isFinite(ttl)) return true;
  // Same decay anchor as projection (`project.ts#decayAnchorMs`): the
  // later of world start and assertion time. From `validFrom` alone a
  // December re-assertion of a March place looks stale here and stacks
  // a fresh row on every repeat instead of reading as a duplicate.
  const validFromMs = existing.validFrom === null ? Number.NaN : Date.parse(existing.validFrom);
  const recordedMs = Date.parse(existing.recordedAt);
  const since = Number.isFinite(validFromMs) ? Math.max(recordedMs, validFromMs) : recordedMs;
  const age = now.getTime() - since;
  if (age > ttl) return false;
  const weakerRefresh = incomingAuthority < authorityOf(existing.sourceKind, existing.trustTier);
  return weakerRefresh || age <= ttl / 2;
}

export class StateStore {
  constructor(private readonly db: Database.Database) {
    db.exec(STATE_SCHEMA);
  }

  /**
   * The one state write. Authority-weighted revision:
   *
   * - same value already active, at least as strong, covering the incoming
   *   window → duplicate, no new row (`coversDuplicate`). A same-value row
   *   that is weaker or stale does not block the write: the incoming row
   *   inserts as an upgrade/refresh and retires the row it replaces;
   * - set-valued dimensions (`commitments`, `projects`, `self`): differing
   *   values coexist — a new commitment never retires another commitment,
   *   whatever the authority. Only same-value rows are replaced;
   * - single-valued: incoming authority >= every differing active row →
   *   insert and retire the differing rows (history kept, `superseded_by`
   *   points forward);
   * - single-valued: a stronger active row differs → insert beside it as a
   *   visible conflict; the strong row is never retired by the weak one.
   *   Projection shows the strong value and names the conflict.
   *
   * Equal authority retires: an owner correcting themselves is the ordinary
   * case, and "newer said wins over older said" is what correction means.
   */
  assertState(input: AssertStateInput, now: Date): AssertStateOutcome {
    const spec = DIMENSION_REGISTRY[input.dimension];
    if (spec.derivedOnly === true) {
      throw new Error(`state: dimension ${input.dimension} is derived and never written`);
    }
    const value = validateStateValue(input.dimension, input.value);
    if (value === null) {
      throw new Error(`state: invalid value for dimension ${input.dimension}`);
    }
    const episodeIds = [...new Set(input.sourceEpisodeIds)].filter(
      (n) => Number.isInteger(n) && n > 0,
    );
    if (episodeIds.length === 0) {
      throw new Error('state: provenance is mandatory — at least one source episode');
    }
    const at = now.toISOString();
    const write = this.db.transaction((): AssertStateOutcome => {
      const active = this.activeAssertions(input.tenantId).filter(
        (a) =>
          a.subject === input.subject &&
          a.dimension === input.dimension &&
          // A window that already ended (last night's estimated sleep) is
          // history, not a duplicate of tonight's and not a holder.
          (a.validTo === null || Date.parse(a.validTo) > now.getTime()),
      );
      const incoming = authorityOf(input.sourceKind, input.trustTier);
      const sameValueRows = active.filter((a) => sameStateValue(input.dimension, a.value, value));
      const duplicate = sameValueRows.find((a) => coversDuplicate(a, input, incoming, now));
      if (duplicate !== undefined) return { kind: 'duplicate', id: duplicate.id };

      const info = this.db
        .prepare(
          `INSERT INTO state_assertions
             (tenant_id, subject, dimension, value_json, source_kind, source_episode_ids,
              asserted_by, trust_tier, valid_from, valid_to, recorded_at, volatility,
              sensitivity, visibility)
           VALUES (@tenantId, @subject, @dimension, @valueJson, @sourceKind, @episodeIds,
                   @assertedBy, @trustTier, @validFrom, @validTo, @recordedAt, @volatility,
                   @sensitivity, @visibility)`,
        )
        .run({
          tenantId: input.tenantId,
          subject: input.subject,
          dimension: input.dimension,
          valueJson: JSON.stringify({
            label: redactText(value.label),
            ...(value.detail === undefined ? {} : { detail: redactText(value.detail) }),
          }),
          sourceKind: input.sourceKind,
          episodeIds: JSON.stringify(episodeIds),
          assertedBy: input.assertedBy,
          trustTier: input.trustTier,
          validFrom: input.validFrom ?? null,
          validTo: input.validTo ?? null,
          recordedAt: at,
          volatility: spec.volatility,
          sensitivity: spec.sensitivity,
          visibility: input.visibility ?? 'private',
        });
      const id = Number(info.lastInsertRowid);
      // Ended windows (last night's estimated sleep) close as expiry when a
      // successor arrives, so active rows do not accumulate one per night.
      for (const prior of this.activeAssertions(input.tenantId)) {
        if (
          prior.subject === input.subject &&
          prior.dimension === input.dimension &&
          prior.id !== id &&
          prior.validTo !== null &&
          Date.parse(prior.validTo) <= now.getTime()
        ) {
          this.db
            .prepare(
              `UPDATE state_assertions
                  SET superseded_at = ?, superseded_by = ?, supersede_reason = 'expiry'
                WHERE id = ? AND tenant_id = ? AND superseded_at IS NULL`,
            )
            .run(at, id, prior.id, input.tenantId);
        }
      }
      const retire = (prior: StateAssertion): void => {
        this.db
          .prepare(
            `UPDATE state_assertions
                SET superseded_at = ?, superseded_by = ?, supersede_reason = ?
              WHERE id = ? AND tenant_id = ? AND superseded_at IS NULL`,
          )
          .run(at, id, input.reason ?? 'contradiction', prior.id, input.tenantId);
      };
      if (spec.setValued === true) {
        // Differing values coexist. Same-value rows this assertion replaces
        // (upgrade/refresh, authority >= theirs) retire; a stronger
        // same-value row that did not cover the window stays beside it and
        // projection dedupes the agreeing pair.
        const superseded: number[] = [];
        for (const prior of sameValueRows) {
          if (authorityOf(prior.sourceKind, prior.trustTier) <= incoming) {
            retire(prior);
            superseded.push(prior.id);
          }
        }
        return { kind: 'inserted', id, superseded };
      }
      const stronger = active.filter((a) => authorityOf(a.sourceKind, a.trustTier) > incoming);
      if (stronger.length > 0) {
        return { kind: 'conflict', id, heldBy: stronger.map((a) => a.id) };
      }
      const superseded: number[] = [];
      for (const prior of active) {
        retire(prior);
        superseded.push(prior.id);
      }
      return { kind: 'inserted', id, superseded };
    });
    return write();
  }

  /**
   * «Dimentica X» for state: retire every active assertion whose provenance
   * intersects the forgotten episodes, reason `revocation`, no successor.
   * History rows stay — `superseded_at` closes them, nothing is deleted —
   * but projection stops showing state whose evidence the owner withdrew.
   * Called only by the canonical writer (`retireBeliefs`), under its lock.
   *
   * Review resolution reuses the same provenance intersection with
   * reason `contradiction`, scoped to the dimension in dispute when one
   * is known: the dropped fact's episode may also have sourced unrelated
   * state, and only the disputed dimension is the owner's decision.
   */
  retireBySourceEpisodes(
    tenantId: string,
    episodeIds: number[],
    at: Date,
    opts: {
      reason?: 'revocation' | 'contradiction';
      subject?: 'owner' | 'self';
      dimension?: StateDimension;
      /**
       * One (subject, dimension) the episode link must not touch: review
       * resolution retiring a dropped fact of unknown dimension while a
       * held value of this dimension is being applied — the dropped
       * episode may also have sourced that dimension, and the held
       * decision, not the episode, decides what happens to it.
       */
      except?: { subject: 'owner' | 'self'; dimension: StateDimension };
    } = {},
  ): number[] {
    const forgotten = new Set(episodeIds);
    if (forgotten.size === 0) return [];
    return this.retireAssertions(tenantId, at, opts.reason ?? 'revocation', null, (assertion) => {
      if (!assertion.sourceEpisodeIds.some((id) => forgotten.has(id))) return false;
      if (opts.subject !== undefined && assertion.subject !== opts.subject) return false;
      if (opts.dimension !== undefined && assertion.dimension !== opts.dimension) return false;
      if (
        opts.except !== undefined &&
        assertion.subject === opts.except.subject &&
        assertion.dimension === opts.except.dimension
      ) {
        return false;
      }
      return true;
    });
  }

  /**
   * Retire every active value of one single-valued dimension that differs
   * from `keepValue` (or every value, when `keepValue` is null and the
   * kept side's state is unknown). Review resolution only: the owner kept
   * one fact over its contradiction, so a differing compiled value —
   * however strong its source, and whichever episode sourced it — is the
   * value the owner just decided against, and leaving it projected would
   * make the resolution a lie at the surface the owner reads. Same-value
   * rows stay: they agree with the decision, and `assertState`'s
   * duplicate/upgrade rule already weighed their authority.
   */
  retireDimensionValues(
    tenantId: string,
    input: {
      subject: 'owner' | 'self';
      dimension: StateDimension;
      keepValue: StateValue | null;
      supersededBy?: number | null;
    },
    at: Date,
  ): number[] {
    return this.retireAssertions(
      tenantId,
      at,
      'contradiction',
      input.supersededBy ?? null,
      (assertion) =>
        assertion.subject === input.subject &&
        assertion.dimension === input.dimension &&
        (input.keepValue === null ||
          !sameStateValue(input.dimension, assertion.value, input.keepValue)),
    );
  }

  /**
   * Retire every active row carrying exactly this value of a set-valued
   * dimension, whichever episode sourced it. Review resolution only: the
   * dropped side's persisted routing names the commitment the owner
   * decided against, but the projecting row may rest on an older episode
   * than the dropped fact (a re-proposal of the same commitment reads as
   * a duplicate and keeps the first provenance), so the episode link
   * alone leaves the decided-against value compiled. Value identity is
   * the link the routing actually persisted; other values of the set are
   * not in dispute and stay.
   */
  retireDimensionValue(
    tenantId: string,
    input: { subject: 'owner' | 'self'; dimension: StateDimension; value: StateValue },
    at: Date,
  ): number[] {
    return this.retireAssertions(
      tenantId,
      at,
      'contradiction',
      null,
      (assertion) =>
        assertion.subject === input.subject &&
        assertion.dimension === input.dimension &&
        sameStateValue(input.dimension, assertion.value, input.value),
    );
  }

  private retireAssertions(
    tenantId: string,
    at: Date,
    reason: 'revocation' | 'contradiction',
    supersededBy: number | null,
    match: (assertion: StateAssertion) => boolean,
  ): number[] {
    const retired: number[] = [];
    const write = this.db.transaction(() => {
      for (const assertion of this.activeAssertions(tenantId)) {
        if (!match(assertion)) continue;
        const info = this.db
          .prepare(
            `UPDATE state_assertions
                SET superseded_at = ?, superseded_by = ?, supersede_reason = ?
              WHERE id = ? AND tenant_id = ? AND superseded_at IS NULL`,
          )
          .run(at.toISOString(), supersededBy, reason, assertion.id, tenantId);
        if (info.changes > 0) retired.push(assertion.id);
      }
    });
    write();
    return retired;
  }

  /** Active (not superseded) assertions for a tenant. Validity/decay is projection's job. */
  activeAssertions(tenantId: string): StateAssertion[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM state_assertions
          WHERE tenant_id = ? AND superseded_at IS NULL ORDER BY recorded_at, id`,
      )
      .all(tenantId) as Row[];
    return rows.flatMap((r) => {
      const a = hydrate(r);
      return a === null ? [] : [a];
    });
  }

  /** Full history for a tenant, superseded rows included — corrections stay answerable. */
  history(tenantId: string): StateAssertion[] {
    const rows = this.db
      .prepare(`SELECT * FROM state_assertions WHERE tenant_id = ? ORDER BY recorded_at, id`)
      .all(tenantId) as Row[];
    return rows.flatMap((r) => {
      const a = hydrate(r);
      return a === null ? [] : [a];
    });
  }

  /**
   * Grant (or refresh) an explicit share. Sensitive dimensions that
   * never enter a group (`inner_state`, `company`) are refused here as
   * well as in projection: two locks, because this row is the authority
   * widening and projection is the gate that must hold even if a row
   * was forced in by hand.
   */
  grantShare(
    input: {
      subject: 'owner' | 'self';
      dimension: StateDimension;
      targetTenantId: string;
      grantedBy: string;
      expiresAt?: string | null;
    },
    now: Date,
  ): StateShareRow {
    if (input.dimension === 'inner_state' || input.dimension === 'company') {
      throw new Error(`state: dimension ${input.dimension} is never shared to a group`);
    }
    if (!input.targetTenantId.startsWith('group:')) {
      throw new Error('state: share target must be a group tenant');
    }
    const at = now.toISOString();
    const write = this.db.transaction((): StateShareRow => {
      this.db
        .prepare(
          `UPDATE state_shares SET revoked_at = ?
            WHERE subject = ? AND dimension = ? AND target_tenant_id = ? AND revoked_at IS NULL`,
        )
        .run(at, input.subject, input.dimension, input.targetTenantId);
      const info = this.db
        .prepare(
          `INSERT INTO state_shares
             (subject, dimension, target_tenant_id, granted_by, granted_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.subject,
          input.dimension,
          input.targetTenantId,
          input.grantedBy,
          at,
          input.expiresAt ?? null,
        );
      return {
        id: Number(info.lastInsertRowid),
        subject: input.subject,
        dimension: input.dimension,
        targetTenantId: input.targetTenantId,
        grantedBy: input.grantedBy,
        grantedAt: at,
        expiresAt: input.expiresAt ?? null,
        revokedAt: null,
      };
    });
    return write();
  }

  /** Revoke a share: future contexts stop seeing it; history stays. */
  revokeShare(
    input: { subject: 'owner' | 'self'; dimension: StateDimension; targetTenantId: string },
    now: Date,
  ): number {
    return this.db
      .prepare(
        `UPDATE state_shares SET revoked_at = ?
          WHERE subject = ? AND dimension = ? AND target_tenant_id = ? AND revoked_at IS NULL`,
      )
      .run(now.toISOString(), input.subject, input.dimension, input.targetTenantId).changes;
  }

  /** Active (unrevoked) shares for one group tenant; expiry is projection's job. */
  sharesFor(targetTenantId: string): StateShareRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM state_shares WHERE target_tenant_id = ? AND revoked_at IS NULL
          ORDER BY granted_at, id`,
      )
      .all(targetTenantId) as Array<Record<string, unknown>>;
    return rows.flatMap((r) =>
      isStateDimension(r['dimension'])
        ? [
            {
              id: Number(r['id']),
              subject: r['subject'] === 'self' ? ('self' as const) : ('owner' as const),
              dimension: r['dimension'],
              targetTenantId: String(r['target_tenant_id']),
              grantedBy: String(r['granted_by']),
              grantedAt: String(r['granted_at']),
              expiresAt: typeof r['expires_at'] === 'string' ? r['expires_at'] : null,
              revokedAt: null,
            },
          ]
        : [],
    );
  }

  /**
   * Owner user-message episode timestamps for the circadian producer.
   * Tenant-scoped and tier-0 only: a forwarded message at 3am is not the
   * owner being awake.
   */
  recentUserEpisodes(tenantId: string, sinceIso: string): Array<{ id: number; createdAt: string }> {
    return this.db
      .prepare(
        `SELECT id, created_at AS createdAt FROM episodes
          WHERE tenant_id = ? AND role = 'user' AND kind = 'message'
            AND trust_tier = 0 AND superseded_at IS NULL AND created_at >= ?
          ORDER BY created_at`,
      )
      .all(tenantId, sinceIso) as Array<{ id: number; createdAt: string }>;
  }
}
