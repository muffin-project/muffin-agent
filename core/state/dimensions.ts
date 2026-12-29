/**
 * The closed registry of current-state dimensions (slice 1, #1304).
 *
 * State is deliberately narrower than belief: `facts` keeps durable,
 * set-valued claims, while a state assertion is a current value of one
 * dimension of the owner (`owner`) or of Muffin itself (`self`) — one value
 * for single-valued dimensions, several coexisting for the set-valued ones
 * (`commitments`, `projects`, `self`) — with a
 * volatility that says how fast it stops being current. A dimension that is
 * not in this registry cannot be written — the registry is code, so adding a
 * dimension is a reviewed change with a volatility and a sensitivity, never a
 * string a model invented at extraction time.
 *
 * `availability` is derived in projection from activity/company and is never
 * written: a stored availability would be a second source of truth beside
 * the activity it was derived from.
 */

export const STATE_DIMENSIONS = [
  'activity',
  'place',
  'company',
  'availability',
  'inner_state',
  'commitments',
  'projects',
  'self',
] as const;
export type StateDimension = (typeof STATE_DIMENSIONS)[number];

export const SOURCE_KINDS = ['said', 'read', 'observed', 'intuited', 'derived'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export type Volatility = 'minutes' | 'hours' | 'days' | 'months' | 'stable';

/** How long an assertion stays current without corroboration, by volatility. */
export const VOLATILITY_TTL_MS: Record<Volatility, number> = {
  minutes: 2 * 60 * 60 * 1000,
  hours: 18 * 60 * 60 * 1000,
  days: 7 * 24 * 60 * 60 * 1000,
  months: 90 * 24 * 60 * 60 * 1000,
  stable: Number.POSITIVE_INFINITY,
};

export type StateValue = {
  /** Short typed label: an enum member for closed dimensions, free text otherwise. */
  label: string;
  /** Optional owner-words detail ("esame di analisi domani alle 9"). */
  detail?: string;
};

type DimensionSpec = {
  volatility: Volatility;
  sensitivity: 'personal' | 'sensitive';
  /** Closed label vocabulary, when the dimension has one. */
  labels?: readonly string[];
  /** Derived in projection, never stored. */
  derivedOnly?: boolean;
  /**
   * Set-valued: several distinct values are current at once (two
   * commitments, two projects, two self-promises). A new value never
   * retires a different one; only the same value can be refreshed,
   * upgraded or revoked. Absent = single-valued (one place, one activity).
   */
  setValued?: boolean;
  /** Render priority under the compiler budget: lower enters first. */
  priority: number;
};

export const DIMENSION_REGISTRY: Record<StateDimension, DimensionSpec> = {
  activity: {
    volatility: 'hours',
    sensitivity: 'personal',
    labels: [
      'sleeping',
      'awake',
      'working',
      'in_call',
      'travelling',
      'exercising',
      'resting',
      'socialising',
      'other',
    ],
    priority: 0,
  },
  availability: {
    volatility: 'hours',
    sensitivity: 'personal',
    labels: ['available', 'busy', 'unavailable', 'unknown'],
    derivedOnly: true,
    priority: 1,
  },
  inner_state: {
    volatility: 'days',
    sensitivity: 'sensitive',
    labels: ['well', 'tired', 'stressed', 'low', 'focused', 'unwell', 'other'],
    priority: 2,
  },
  commitments: { volatility: 'days', sensitivity: 'personal', setValued: true, priority: 3 },
  place: { volatility: 'months', sensitivity: 'sensitive', priority: 4 },
  company: { volatility: 'hours', sensitivity: 'sensitive', priority: 5 },
  projects: { volatility: 'months', sensitivity: 'personal', setValued: true, priority: 6 },
  self: { volatility: 'months', sensitivity: 'personal', setValued: true, priority: 7 },
};

export function isStateDimension(value: unknown): value is StateDimension {
  return typeof value === 'string' && (STATE_DIMENSIONS as readonly string[]).includes(value);
}

export function isSourceKind(value: unknown): value is SourceKind {
  return typeof value === 'string' && (SOURCE_KINDS as readonly string[]).includes(value);
}

/**
 * Validates a candidate value for a dimension. Returns the normalised value,
 * or null when the candidate is not a value of that dimension (unknown label
 * for a closed dimension, blank/oversized text). Callers drop the state
 * routing on null and keep whatever durable fact they already had: a bad
 * classification must not lose the belief beside it.
 */
export function validateStateValue(dimension: StateDimension, raw: unknown): StateValue | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { label, detail } = raw as { label?: unknown; detail?: unknown };
  if (typeof label !== 'string') return null;
  const cleanLabel = label.trim().replace(/\s+/g, ' ');
  if (cleanLabel === '' || cleanLabel.length > 120) return null;
  const spec = DIMENSION_REGISTRY[dimension];
  if (spec.labels !== undefined && !spec.labels.includes(cleanLabel)) return null;
  if (detail !== undefined && typeof detail !== 'string') return null;
  const cleanDetail = typeof detail === 'string' ? detail.trim().replace(/\s+/g, ' ') : '';
  if (cleanDetail.length > 300) return null;
  return cleanDetail === '' ? { label: cleanLabel } : { label: cleanLabel, detail: cleanDetail };
}

/**
 * Whether two values of a dimension are the same assertion value. Closed
 * dimensions: the label is the value, detail is annotation ("sleeping" said
 * and "sleeping (estimated)" intuited agree). Open dimensions: label and
 * detail both count, so two commitments sharing a label but not a detail
 * are two values.
 */
export function sameStateValue(dimension: StateDimension, a: StateValue, b: StateValue): boolean {
  if (a.label.toLowerCase() !== b.label.toLowerCase()) return false;
  if (DIMENSION_REGISTRY[dimension].labels !== undefined) return true;
  return (a.detail ?? '').toLowerCase() === (b.detail ?? '').toLowerCase();
}

/**
 * Authority of an assertion: how strongly its source may retire another.
 * Owner-said beats read/observed, which beat derived, which beats intuited;
 * inside a kind, a worse trust tier is weaker. This is code, not a prompt:
 * the judge decides semantics (same claim or contradiction), authority
 * decides whether a contradiction may retire the stronger side.
 */
const SOURCE_AUTHORITY: Record<SourceKind, number> = {
  said: 50,
  read: 40,
  observed: 40,
  derived: 20,
  intuited: 10,
};

export function authorityOf(sourceKind: SourceKind, trustTier: number): number {
  // Tier penalty is steep enough that a third party's "said" (tier 2) ranks
  // below a read/observed source at tier 0, per the authority order.
  return SOURCE_AUTHORITY[sourceKind] - trustTier * 8;
}
