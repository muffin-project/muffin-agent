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
 * Audience gate, fail-closed: an unproven audience sees nothing; a group
 * sees only assertions of its own tenant explicitly marked group-visible,
 * so private owner state cannot enter a group context by construction of
 * the filter, not by the model being told not to repeat it.
 */
function visibleTo(assertion: StateAssertion, audience: StateAudience): boolean {
  switch (audience.kind) {
    case 'unknown':
      return false;
    case 'owner-private':
      return assertion.tenantId === audience.tenantId;
    case 'group':
      return assertion.tenantId === audience.tenantId && assertion.visibility === 'group';
  }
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
  opts: { now: Date; audience: StateAudience },
): StateProjection {
  const { now, audience } = opts;
  const live = assertions.filter((a) => visibleTo(a, audience) && currentAt(a, now));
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
        value: assertion.value,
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
            value: a.value,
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
  if (activity !== undefined && audience.kind === 'owner-private') {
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
