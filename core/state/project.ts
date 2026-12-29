import {
  authorityOf,
  DIMENSION_REGISTRY,
  type SourceKind,
  type StateDimension,
  type StateValue,
  sameStateValue,
  VOLATILITY_TTL_MS,
} from './dimensions.js';
import type { StateAssertion } from './store.js';

/**
 * Pure projection: assertions + now + audience → current state.
 *
 * The projection is a view, never a stored table — a materialised copy
 * would diverge from the assertions in silence. Everything that decides
 * what the model may see lives here and is testable without a database:
 * audience filtering (fail-closed, before render), world-time validity,
 * volatility decay, authority choice per dimension, visible conflicts, and
 * computed confidence.
 *
 * Confidence is computed from source kind, corroboration (independent
 * source episodes) and age against volatility. It orders candidates and
 * yields a qualitative band; it is never rendered as a number, because a
 * number in context reads as measured when it is only modelled.
 */

export type StateAudience =
  | { kind: 'owner-private'; tenantId: string }
  | { kind: 'group'; tenantId: string }
  | { kind: 'unknown' };

/**
 * An explicit owner grant (#1308): one dimension of the host state may
 * enter one named group tenant's context until expiry/revocation.
 * Produced only by the owner-only share action; never inferred.
 */
export type StateShare = {
  subject: 'owner' | 'self';
  dimension: StateDimension;
  targetTenantId: string;
  expiresAt: string | null;
  revokedAt: string | null;
};

/** Dimensions that never enter a group context, even if marked/shared. */
const NEVER_GROUP: ReadonlySet<StateDimension> = new Set(['inner_state', 'company']);

export type ProjectedDimension = {
  subject: 'owner' | 'self';
  dimension: StateDimension;
  value: StateValue;
  sourceKind: SourceKind;
  trustTier: 0 | 1 | 2 | 3;
  recordedAt: string;
  /** Computed, internal ordering/band only — never rendered as a number. */
  confidence: number;
  band: 'high' | 'medium' | 'low';
  /** Differing active values that lost on authority (or tie-break). Named, not hidden. */
  conflicts: Array<{ value: StateValue; sourceKind: SourceKind; recordedAt: string }>;
};

export type StateProjection = {
  dimensions: ProjectedDimension[];
  /** Worst trust tier among projected rows, conflicts included — for the taint ceiling. */
  maxTier: 0 | 1 | 2 | 3;
};

const SOURCE_CONFIDENCE: Record<SourceKind, number> = {
  said: 0.9,
  read: 0.8,
  observed: 0.8,
  derived: 0.55,
  intuited: 0.4,
};

/**
 * When decay starts: the later of when the value became true in the
 * world (`validFrom`) and when it was asserted (`recordedAt`).
 *
 * Either alone breaks a real case. From `validFrom` alone, "da marzo
 * sono a Milano" re-asserted in December is already past the 90-day
 * place TTL on the day it is recorded and never projects — a refresh
 * that refreshes nothing. From `recordedAt` alone, a commitment whose
 * event is 10 days out decays on the 7-day TTL before the event
 * arrives. The max is the assertion's own horizon in both directions:
 * a past start re-asserted today is current from today, a future event
 * is current until a TTL after the event.
 *
 * The delayed-extraction mirror — old words recorded today — is the
 * writer's guard (`ingest.ts#writeCandidateState` refuses state whose
 * evidence is already past its TTL), because only the writer knows the
 * evidence time; by projection, `recordedAt` is assertion time.
 */
function decayAnchorMs(assertion: StateAssertion): number {
  const recordedMs = Date.parse(assertion.recordedAt);
  const validFromMs = assertion.validFrom === null ? Number.NaN : Date.parse(assertion.validFrom);
  return Number.isFinite(validFromMs) ? Math.max(recordedMs, validFromMs) : recordedMs;
}

export function computedConfidence(assertion: StateAssertion, now: Date): number {
  const base = SOURCE_CONFIDENCE[assertion.sourceKind] - assertion.trustTier * 0.1;
  const corroboration = Math.min(0.09, Math.max(0, assertion.sourceEpisodeIds.length - 1) * 0.03);
  const ttl = VOLATILITY_TTL_MS[assertion.volatility];
  const ageMs = Math.max(0, now.getTime() - decayAnchorMs(assertion));
  const freshness = Number.isFinite(ttl) ? Math.max(0, 1 - ageMs / ttl) : 1;
  return Math.max(0, Math.min(1, (base + corroboration) * (0.5 + 0.5 * freshness)));
}

function bandOf(confidence: number): ProjectedDimension['band'] {
  return confidence >= 0.7 ? 'high' : confidence >= 0.45 ? 'medium' : 'low';
}

/**
 * Audience gate, fail-closed (#1308): an unproven audience sees nothing;
 * a group sees only (a) assertions of its own tenant explicitly marked
 * group-visible, or (b) host assertions whose dimension the owner
 * explicitly shared to exactly this tenant — and in both cases only
 * within the sensitivity ceiling: `inner_state`/`company` never enter a
 * group even when marked or shared, intuited activity never does, and
 * `place` enters only label-deep (detail stripped in projection).
 * Private owner state cannot enter a group context by construction of
 * the filter, not by the model being told not to repeat it. Removing
 * this gate is what the leakage canary matrix catches.
 */
function visibleTo(
  assertion: StateAssertion,
  audience: StateAudience,
  shares: readonly StateShare[],
  now: Date,
): boolean {
  switch (audience.kind) {
    case 'unknown':
      return false;
    case 'owner-private':
      return assertion.tenantId === audience.tenantId;
    case 'group': {
      if (NEVER_GROUP.has(assertion.dimension)) return false;
      if (assertion.dimension === 'activity' && assertion.sourceKind === 'intuited') return false;
      const ownGroupRow =
        assertion.tenantId === audience.tenantId && assertion.visibility === 'group';
      const shared =
        assertion.tenantId === 'host' &&
        shares.some(
          (s) =>
            s.targetTenantId === audience.tenantId &&
            s.subject === assertion.subject &&
            s.dimension === assertion.dimension &&
            s.revokedAt === null &&
            (s.expiresAt === null || Date.parse(s.expiresAt) > now.getTime()),
        );
      return ownGroupRow || shared;
    }
  }
}

function shareActive(
  shares: readonly StateShare[],
  dimension: StateDimension,
  tenantId: string,
  now: Date,
): boolean {
  return shares.some(
    (s) =>
      s.targetTenantId === tenantId &&
      s.subject === 'owner' &&
      s.dimension === dimension &&
      s.revokedAt === null &&
      (s.expiresAt === null || Date.parse(s.expiresAt) > now.getTime()),
  );
}

function currentAt(assertion: StateAssertion, now: Date): boolean {
  if (assertion.supersededAt !== null) return false;
  const t = now.getTime();
  // Commitments/projects are about a future horizon ("exam tomorrow"): the
  // commitment itself is current now, so a future valid_from is its event
  // date, not a start gate. Every other dimension is a present value and a
  // future valid_from (tonight's estimated sleep) is not current yet.
  const futureHorizon = assertion.dimension === 'commitments' || assertion.dimension === 'projects';
  if (!futureHorizon && assertion.validFrom !== null && Date.parse(assertion.validFrom) > t) {
    return false;
  }
  if (assertion.validTo !== null && Date.parse(assertion.validTo) <= t) return false;
  const ttl = VOLATILITY_TTL_MS[assertion.volatility];
  if (Number.isFinite(ttl) && t - decayAnchorMs(assertion) > ttl) return false;
  return true;
}

export function projectState(
  assertions: readonly StateAssertion[],
  opts: { now: Date; audience: StateAudience; shares?: readonly StateShare[] },
): StateProjection {
  const { now, audience } = opts;
  const shares = opts.shares ?? [];
  const live = assertions.filter((a) => visibleTo(a, audience, shares, now) && currentAt(a, now));
  // In a group, place is label-deep only: the free-text detail never
  // crosses, winner and conflicts alike.
  const projectValue = (a: StateAssertion): StateValue =>
    audience.kind === 'group' && a.dimension === 'place' ? { label: a.value.label } : a.value;
  const byKey = new Map<string, StateAssertion[]>();
  for (const a of live) {
    const key = `${a.subject}:${a.dimension}`;
    byKey.set(key, [...(byKey.get(key) ?? []), a]);
  }

  const dimensions: ProjectedDimension[] = [];
  let maxTier: 0 | 1 | 2 | 3 = 0;
  for (const group of byKey.values()) {
    const ranked = [...group].sort((x, y) => {
      const byAuthority =
        authorityOf(y.sourceKind, y.trustTier) - authorityOf(x.sourceKind, x.trustTier);
      if (byAuthority !== 0) return byAuthority;
      const byConfidence = computedConfidence(y, now) - computedConfidence(x, now);
      if (byConfidence !== 0) return byConfidence;
      return y.recordedAt.localeCompare(x.recordedAt) || y.id - x.id;
    });
    const winner = ranked[0];
    if (winner === undefined) continue;
    for (const a of ranked) if (a.trustTier > maxTier) maxTier = a.trustTier;
    const entry = (
      assertion: StateAssertion,
      conflicts: ProjectedDimension['conflicts'],
    ): ProjectedDimension => {
      const confidence = computedConfidence(assertion, now);
      return {
        subject: assertion.subject,
        dimension: assertion.dimension,
        value: projectValue(assertion),
        sourceKind: assertion.sourceKind,
        trustTier: assertion.trustTier,
        recordedAt: assertion.recordedAt,
        confidence,
        band: bandOf(confidence),
        conflicts,
      };
    };
    if (DIMENSION_REGISTRY[winner.dimension].setValued === true) {
      // Every distinct value is current: two commitments project as two
      // entries, not as a winner plus a "conflict". Agreeing rows (same
      // value, weaker or older) dedupe into the strongest entry.
      const seen: StateAssertion[] = [];
      for (const assertion of ranked) {
        if (seen.some((s) => sameStateValue(assertion.dimension, s.value, assertion.value))) {
          continue;
        }
        seen.push(assertion);
        dimensions.push(entry(assertion, []));
      }
      continue;
    }
    dimensions.push(
      entry(
        winner,
        ranked
          .slice(1)
          // An agreeing row is corroboration, not a conflict.
          .filter((a) => !sameStateValue(a.dimension, a.value, winner.value))
          .map((a) => ({
            value: projectValue(a),
            sourceKind: a.sourceKind,
            recordedAt: a.recordedAt,
          })),
      ),
    );
  }

  // Derived availability: from activity (and company), never stored. Only
  // when an activity is actually projected — absent activity means unknown,
  // and unknown is not rendered as a claim.
  const activity = dimensions.find((d) => d.subject === 'owner' && d.dimension === 'activity');
  // Group availability (#1308): coarse busy/available/unavailable only,
  // and only when the owner shared activity or availability itself to
  // this tenant. The reason (the activity label) stays out unless
  // activity was the thing shared.
  const groupAvailability =
    audience.kind === 'group' &&
    activity === undefined &&
    shareActive(shares, 'availability', audience.tenantId, now)
      ? assertions
          .filter(
            (a) =>
              a.tenantId === 'host' &&
              a.subject === 'owner' &&
              a.dimension === 'activity' &&
              a.sourceKind !== 'intuited' &&
              currentAt(a, now),
          )
          .sort(
            (x, y) =>
              authorityOf(y.sourceKind, y.trustTier) - authorityOf(x.sourceKind, x.trustTier) ||
              y.recordedAt.localeCompare(x.recordedAt),
          )[0]
      : undefined;
  const groupAvailabilityShared =
    audience.kind === 'group' &&
    (shareActive(shares, 'activity', audience.tenantId, now) ||
      shareActive(shares, 'availability', audience.tenantId, now));
  const availabilitySource =
    audience.kind === 'owner-private' || groupAvailabilityShared
      ? (activity ??
        (groupAvailability === undefined
          ? undefined
          : {
              value: groupAvailability.value,
              trustTier: groupAvailability.trustTier,
              recordedAt: groupAvailability.recordedAt,
              confidence: computedConfidence(groupAvailability, now),
            }))
      : undefined;
  if (availabilitySource !== undefined && audience.kind !== 'unknown') {
    const activity = availabilitySource;
    // The coarse label is still derived from that source row: when
    // availability is the only thing shared, the source activity never
    // entered `live`, so without this the projection reported
    // maxTier 0 for tier>0 content and the turn ceiling never rose.
    if (activity.trustTier > maxTier) maxTier = activity.trustTier;
    const label =
      activity.value.label === 'sleeping'
        ? 'unavailable'
        : activity.value.label === 'in_call' || activity.value.label === 'working'
          ? 'busy'
          : 'available';
    dimensions.push({
      subject: 'owner',
      dimension: 'availability',
      value: { label },
      sourceKind: 'derived',
      trustTier: activity.trustTier,
      recordedAt: activity.recordedAt,
      confidence: activity.confidence * 0.8,
      band: bandOf(activity.confidence * 0.8),
      conflicts: [],
    });
  }

  dimensions.sort(
    (x, y) =>
      DIMENSION_REGISTRY[x.dimension].priority - DIMENSION_REGISTRY[y.dimension].priority ||
      x.subject.localeCompare(y.subject) ||
      x.value.label.localeCompare(y.value.label),
  );
  return { dimensions, maxTier };
}
