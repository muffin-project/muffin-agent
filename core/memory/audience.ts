import type { RoomAudience } from '../surface/room.js';

/**
 * Record audience (import S1): who may see one memory record, resolved
 * before context compilation and before retrieval ranking.
 *
 * Tenant alone is not an audience. It partitions storage, but an import
 * lands records of several origins in one tenant (a group turn beside
 * owner-private history), and a system turn on the host tenant can be
 * addressed to a group. The room (#1308) says who reads the answer;
 * this says who may read the record. Privacy stays compilation: a
 * record the room cannot see never enters ranking, rerank or prompt.
 *
 * Encoding is one TEXT column, deliberately boring:
 *   'owner-private' | 'public' | '<tenantId>'  (group:… / direct:…)
 * NULL is legacy: the audience is derived from the tenant the row was
 * written under, which is exactly the visibility it had before this
 * column existed. A non-NULL value that does not parse fails closed to
 * owner-private — never to the tenant derivation, which could widen.
 *
 * Owner-private does NOT see group records in this slice. Whether
 * group material is visible to the owner in private is an open owner
 * decision (import goal, decision 1); fail-closed is the reversible
 * direction, widening later is a decision, un-leaking is not.
 */
export type RecordAudience =
  | { kind: 'owner-private' }
  | { kind: 'public' }
  | { kind: 'group'; tenantId: string }
  | { kind: 'direct'; tenantId: string };

export const OWNER_PRIVATE: RecordAudience = { kind: 'owner-private' };
export const PUBLIC: RecordAudience = { kind: 'public' };

export function encodeAudience(audience: RecordAudience): string {
  switch (audience.kind) {
    case 'owner-private':
      return 'owner-private';
    case 'public':
      return 'public';
    case 'group':
    case 'direct':
      return audience.tenantId;
  }
}

/** Parse a stored value; null on anything unrecognised (caller fails closed). */
export function parseAudience(raw: string | null | undefined): RecordAudience | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw === 'owner-private') return OWNER_PRIVATE;
  if (raw === 'public') return PUBLIC;
  if (raw.startsWith('group:')) return { kind: 'group', tenantId: raw };
  if (raw.startsWith('direct:')) return { kind: 'direct', tenantId: raw };
  return null;
}

/** The audience a legacy row (NULL column) had by construction of its tenant. */
export function legacyAudience(tenantId: string): RecordAudience {
  if (tenantId.startsWith('group:')) return { kind: 'group', tenantId };
  if (tenantId.startsWith('direct:')) return { kind: 'direct', tenantId };
  // host and anything unrecognised: private. An unknown tenant shape
  // must never derive a wider audience than the owner's own room.
  return OWNER_PRIVATE;
}

/**
 * Effective audience of a stored row: explicit value wins, NULL derives
 * from tenant, garbage fails closed to owner-private.
 */
export function effectiveAudience(
  stored: string | null | undefined,
  tenantId: string,
): RecordAudience {
  if (stored === null || stored === undefined) return legacyAudience(tenantId);
  return parseAudience(stored) ?? OWNER_PRIVATE;
}

/**
 * Ambiguous origin imports as owner-private (import goal: "ambiguo =
 * privato-owner"). This is the one place that rule is spelled, so an
 * importer cannot invent its own default.
 */
export function importAudience(origin: RecordAudience | null | undefined): RecordAudience {
  return origin ?? OWNER_PRIVATE;
}

/** Encoded record audiences a room may see. Unknown rooms see public only. */
export function visibleAudiences(room: RoomAudience): string[] {
  switch (room.kind) {
    case 'owner-private':
      return ['owner-private', 'public'];
    case 'group':
    case 'direct-unverified':
      return [room.tenantId, 'public'];
    case 'unknown':
      return ['public'];
  }
}

/** The pre-context gate: may this record enter this room at all? */
export function canRoomSee(audience: RecordAudience, room: RoomAudience): boolean {
  return visibleAudiences(room).includes(encodeAudience(audience));
}

/**
 * Derived records inherit the most restrictive audience of their
 * sources; summaries must not launder private material into a group.
 * Incomparable audiences (private + group, group A + group B) collapse
 * to owner-private, the sink: the owner is the data subject, and no
 * other room saw all the sources.
 */
export function restrictAudience(a: RecordAudience, b: RecordAudience): RecordAudience {
  const ea = encodeAudience(a);
  const eb = encodeAudience(b);
  if (ea === eb) return a;
  if (ea === 'public') return b;
  if (eb === 'public') return a;
  return OWNER_PRIVATE;
}

export function restrictAll(audiences: readonly RecordAudience[]): RecordAudience {
  // No sources is not public: a derived record with no provenance is
  // private until proven otherwise.
  if (audiences.length === 0) return OWNER_PRIVATE;
  return audiences.reduce(restrictAudience, PUBLIC as RecordAudience);
}

/**
 * An import may only narrow the original audience, never widen it.
 * Owner-private is the sink (see restrictAudience); public may narrow
 * to anything; anything else may only stay itself or sink.
 */
export function isNarrowing(original: RecordAudience, effective: RecordAudience): boolean {
  const eo = encodeAudience(original);
  const ee = encodeAudience(effective);
  if (eo === ee) return true;
  if (ee === 'owner-private') return true;
  return eo === 'public';
}

/** Sensitivity derived from audience; never wider than the audience allows. */
export function sensitivityOf(audience: RecordAudience): 'private' | 'personal' | 'public' {
  switch (audience.kind) {
    case 'owner-private':
      return 'private';
    case 'group':
    case 'direct':
      return 'personal';
    case 'public':
      return 'public';
  }
}

/**
 * SQL predicate for pre-ranking filters (FTS, pinned, graph): rows
 * whose effective audience is visible. `column`/`tenantColumn` are
 * trusted identifiers from our own queries, never bound values; the
 * visible keys stay parameters. Legacy NULL derives from tenant in
 * SQL exactly as legacyAudience does in TS: host/unknown tenant rows
 * count as owner-private, group/direct tenant rows as their tenant.
 */
export function audienceSql(
  column: string,
  tenantColumn: string,
  visible: readonly string[],
): { clause: string; params: string[] } {
  const holes = visible.map(() => '?').join(',');
  const clause = `COALESCE(${column}, CASE WHEN ${tenantColumn} LIKE 'group:%' OR ${tenantColumn} LIKE 'direct:%' THEN ${tenantColumn} ELSE 'owner-private' END) IN (${holes})`;
  return { clause, params: [...visible] };
}
