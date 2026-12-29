import type { TrustTier } from '../policy/types.js';
import {
  DIMENSION_REGISTRY,
  isStateDimension,
  type SourceKind,
  type StateDimension,
  type StateValue,
  validateStateValue,
} from '../state/dimensions.js';
import type { FactOrigin } from './schema.js';
import type { MemoryStore } from './store.js';

/**
 * The durable MemoryProposal primitive (ADR-0051: many producers, one
 * semantic writer).
 *
 * This module owns the *staging* half: what a proposal is, what makes two
 * proposals the same, and the one durable write that records an intent. It
 * never writes a belief — `store.addFact` is not called here, by construction.
 * The *commit* half lives in exactly one place, `ingest.ts#reconcileProposal`,
 * which is what keeps the single-writer falsifier (`proposals.test.ts`'s
 * "the writer stays single") green.
 */

/** Who staged the candidate. Never the committer: see ADR-0051. */
export const PROPOSAL_PRODUCERS = [
  'owner-stated',
  'agent-inference',
  'extraction',
  'import',
] as const;
export type ProposalProducer = (typeof PROPOSAL_PRODUCERS)[number];

/**
 * Where a proposal stands. `pending` is the only state that can still become
 * a belief; every other state carries `resultingFactIds` (possibly empty, for
 * `rejected`) and `decidedAt`, so the answer to "what became of intent X" is a
 * row, not a reconstruction.
 */
export const PROPOSAL_STATUSES = [
  'pending',
  'accepted',
  'merged',
  'superseded',
  'review',
  'rejected',
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/** A reconciled proposal — the terminal states of `ProposalStatus`. */
export type ProposalOutcome = Exclude<ProposalStatus, 'pending'>;

export type ProposeInput = {
  tenantId: string;
  subject: string;
  subjectKind?: string;
  predicate: string;
  object: string;
  validFrom?: string | null;
  producer: ProposalProducer;
  /** At least one episode id, owned by this tenant. Never empty. */
  sourceEpisodeIds: number[];
  /** Set by the authenticated ingress verifier for an owner-stated proposal. */
  ownerIngressEpisodeId?: number | undefined;
  /** Runtime-derived floor from the current prompt, never from model arguments. */
  contextTier?: TrustTier;
  /** The candidate sentence, shown to the judge as the incoming evidence. */
  content: string;
  confidence: number;
  importance?: number;
  /** Requested pin. Honoured only through `addFact`'s own gate at reconcile. */
  pinned?: boolean;
  /** Optional current-state routing (#1304), validated against the registry. */
  dimension?: StateDimension | undefined;
  stateValue?: StateValue | undefined;
  proposedAt?: string;
};

export type MemoryProposal = {
  id: number;
  tenantId: string;
  identityKey: string;
  subject: string;
  subjectKind: string;
  predicate: string;
  objectValue: string;
  validFrom: string | null;
  producer: ProposalProducer;
  sourceEpisodeIds: number[];
  ownerIngressEpisodeId: number | null;
  content: string;
  trustTier: TrustTier;
  confidence: number;
  origin: FactOrigin;
  importance: number;
  pinnedRequest: boolean;
  stateDimension: string | null;
  stateValueJson: string | null;
  status: ProposalStatus;
  resultingFactIds: number[];
  detail: string | null;
  proposedAt: string;
  decidedAt: string | null;
};

/**
 * What makes "the same proposal" the same: normalised candidate plus
 * producer plus sorted source identity — provenance before probability, per
 * ADR-0051's reconciliation rule. Two producers staging the same content get
 * different keys (their provenance differs) and still converge to one belief
 * at reconcile; the same producer staging the same content twice gets the
 * same key, and the second propose is a no-op.
 */
export function proposalIdentityKey(input: {
  subject: string;
  predicate: string;
  object: string;
  validFrom?: string | null;
  producer: ProposalProducer;
  sourceEpisodeIds: number[];
  ownerIngressEpisodeId?: number | undefined;
  dimension?: string | undefined;
  stateValue?: StateValue | undefined;
}): string {
  const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const episodes = [...new Set(input.sourceEpisodeIds)].sort((a, b) => a - b);
  // Encode the semantic tuple as JSON rather than joining fields with a
  // delimiter that candidate text itself may contain.
  return JSON.stringify([
    input.ownerIngressEpisodeId === undefined ? 'v1' : 'v2',
    norm(input.subject),
    norm(input.predicate),
    norm(input.object),
    input.validFrom?.trim() || null,
    input.producer,
    episodes,
    ...(input.ownerIngressEpisodeId === undefined ? [] : [input.ownerIngressEpisodeId]),
    // A dimensioned proposal is a different intent from the same tuple
    // without state routing; without this the second propose would merge
    // into the first and the state write would silently never happen.
    ...(input.dimension === undefined
      ? []
      : [input.dimension, input.stateValue?.label ?? null, input.stateValue?.detail ?? null]),
  ]);
}

/**
 * The origin a producer's candidate carries. Derived from the producer,
 * never accepted from a caller: a caller that could name its own origin could
 * launder an inference into a `said`.
 */
export function originForProducer(producer: ProposalProducer): FactOrigin {
  switch (producer) {
    case 'owner-stated':
      return 'said';
    case 'agent-inference':
    case 'extraction':
      return 'inferred';
    case 'import':
      return 'imported';
  }
}

/**
 * Current-state routing derived for a candidate (#1304): the dimension
 * value it also asserts, with the source kind its provenance earns. Pure
 * derivation, no write — the canonical writer (`ingest.ts`) applies it at
 * reconcile, and review resolution (`maintenance.ts`) applies the held
 * routing of a proposal the judge left undecided, so both paths must
 * derive it identically from the persisted row.
 */
export type StateRouting = {
  subject: 'owner' | 'self';
  dimension: StateDimension;
  value: StateValue;
  sourceKind: SourceKind;
  assertedBy: string;
  sourceEpisodeIds: number[];
  /**
   * When the evidence was asserted (episode time for extraction, staging
   * time for a proposal), as opposed to when the writer happens to run.
   * Decay anchors on assertion, so a delayed extraction of an old episode
   * must not resurrect its state as current — the writer checks this
   * against the dimension TTL before writing.
   */
  evidenceAt: string;
};

const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether `phrase` occurs in `content` at a word/token boundary: the
 * whole phrase, not a substring of a longer word. Byte containment was
 * the round-2 bug — "low" sits inside "follow" and "Mari" inside
 * "Mario", so an invented payload could borrow the owner's verified
 * words and land as `said`, strong enough to retire a real value.
 * Whitespace between tokens is flexible (the validated payload collapses
 * it, the quote may not); case is not — coverage is of the words as
 * written, and a differently-cased label is the model's classification.
 */
export function containsWholePhrase(content: string, phrase: string): boolean {
  const tokens = phrase.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const first = [...tokens[0]!][0]!;
  const last = [...tokens[tokens.length - 1]!].at(-1)!;
  const before = WORD_CHAR.test(first) ? String.raw`(?<![\p{L}\p{M}\p{N}_])` : '';
  const after = WORD_CHAR.test(last) ? String.raw`(?![\p{L}\p{M}\p{N}_])` : '';
  const pattern = new RegExp(
    `${before}${tokens.map(escapeRegExp).join(String.raw`\s+`)}${after}`,
    'u',
  );
  return pattern.test(content);
}

/**
 * State routing for a staged proposal: producer decides source kind, never
 * the caller — with one coverage check the producer cannot waive.
 *
 * An owner-stated proposal earned that producer from a verified quote
 * covering subject+object (`memory-propose.ts`); the state payload
 * (label/detail) was not part of that verification. Mapping the producer
 * straight to `said` would let a valid quote about Mario launder an
 * invented `place=Cagliari` into owner-said state strong enough to retire
 * a real one. So `said` requires the whole state payload to sit inside
 * the verified wording the proposal carries as `content`: label, and
 * detail when present, at a word boundary (`containsWholePhrase`).
 * Anything else is the model's classification — `intuited`, asserted by
 * muffin, unable to retire a strong value. The dimension itself is
 * routing, like the fact predicate: interpretation the kernel does not
 * verify, over a payload it does.
 *
 * Extraction proposals follow the extraction rule: `said` only at tier 0,
 * otherwise `read` — forwarded words are not the owner's.
 */
export function proposalStateRouting(
  proposal: {
    subject: string;
    producer: string;
    content: string;
    trustTier: 0 | 1 | 2 | 3;
    stateDimension: string | null;
    stateValueJson: string | null;
    proposedAt: string;
  },
  usableEpisodeIds: number[],
): StateRouting | undefined {
  if (
    proposal.stateDimension === null ||
    proposal.stateValueJson === null ||
    !isStateDimension(proposal.stateDimension) ||
    DIMENSION_REGISTRY[proposal.stateDimension].derivedOnly === true
  ) {
    return undefined;
  }
  const subjectName = proposal.subject.trim().toLowerCase();
  const subject =
    subjectName === 'owner'
      ? 'owner'
      : subjectName === 'self' || subjectName === 'muffin'
        ? 'self'
        : null;
  if (subject === null) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(proposal.stateValueJson) as unknown;
  } catch {
    return undefined;
  }
  const value = validateStateValue(proposal.stateDimension, raw);
  if (value === null) return undefined;
  const payloadCovered =
    containsWholePhrase(proposal.content, value.label) &&
    (value.detail === undefined || containsWholePhrase(proposal.content, value.detail));
  const ownerSaid = proposal.producer === 'owner-stated' && payloadCovered;
  const sourceKind: SourceKind = ownerSaid
    ? 'said'
    : proposal.producer === 'owner-stated'
      ? 'intuited'
      : proposal.producer === 'import'
        ? 'read'
        : proposal.producer === 'extraction'
          ? proposal.trustTier === 0
            ? 'said'
            : 'read'
          : 'intuited';
  return {
    subject,
    dimension: proposal.stateDimension,
    value,
    sourceKind,
    assertedBy: ownerSaid ? 'owner' : 'muffin',
    sourceEpisodeIds: usableEpisodeIds,
    evidenceAt: proposal.proposedAt,
  };
}

/**
 * Stages an intent durably. Synchronous and idempotent: the INSERT is
 * `OR IGNORE` on `(tenant_id, identity_key)`, so a repeated propose —
 * including a retry after a crash that killed the first caller right after
 * its commit — returns the same row instead of a second one.
 *
 * Validates the provenance it will need at reconcile (non-blank candidate,
 * at least one tenant-owned episode) rather than staging a proposal the
 * reconciler could never commit. The trust tier is the maximum of source
 * evidence and the runtime-derived current-prompt floor, never model input.
 *
 * Throws on invalid input. Never writes a belief.
 */
export function proposeMemoryRecord(
  store: MemoryStore,
  input: ProposeInput,
): { id: number; duplicate: boolean } {
  const subject = input.subject.trim();
  const predicate = input.predicate.trim();
  // The object may be blank: that is a reconciliation verdict (`rejected`),
  // not a staging error — what became of the intent stays answerable as a
  // row. Subject and predicate name what the candidate is about and cannot
  // be empty.
  if (subject === '' || predicate === '') {
    throw new Error('memory_propose: subject and predicate must both be non-blank.');
  }
  const object = input.object.trim();
  const validFrom = input.validFrom?.trim() || null;
  if (!PROPOSAL_PRODUCERS.includes(input.producer)) {
    throw new Error(`memory_propose: unknown producer "${input.producer}".`);
  }
  const episodeIds = [...new Set(input.sourceEpisodeIds)];
  if (episodeIds.length === 0) {
    throw new Error(
      'memory_propose: at least one source evidence episode is required — a belief without provenance is not staged.',
    );
  }
  if (
    input.ownerIngressEpisodeId !== undefined &&
    (input.producer !== 'owner-stated' || !episodeIds.includes(input.ownerIngressEpisodeId))
  ) {
    throw new Error('memory_propose: the authenticated ingress must be an owner-stated source.');
  }
  // Tenant-owned, or it is not evidence this tenant may build on. Read before
  // writing: a proposal citing a foreign episode must fail here, not at
  // reconcile, where the failure would look like a judgment.
  let tier: TrustTier = 0;
  for (const id of episodeIds) {
    const ep = store.episodeById(input.tenantId, id);
    if (!ep) {
      throw new Error(`memory_propose: episode #${id} is not evidence for this tenant.`);
    }
    if (ep.trustTier > tier) tier = ep.trustTier;
  }
  if (input.contextTier !== undefined && input.contextTier > tier) tier = input.contextTier;
  let stateValue: StateValue | null = null;
  if (input.dimension !== undefined) {
    if (
      !isStateDimension(input.dimension) ||
      DIMENSION_REGISTRY[input.dimension].derivedOnly === true ||
      input.stateValue === undefined
    ) {
      throw new Error('memory_propose: dimension requires a valid state value.');
    }
    stateValue = validateStateValue(input.dimension, input.stateValue);
    if (stateValue === null) {
      throw new Error(`memory_propose: invalid value for dimension ${input.dimension}.`);
    }
  }
  return store.insertProposal({
    tenantId: input.tenantId,
    identityKey: proposalIdentityKey({
      subject,
      predicate,
      object,
      validFrom,
      producer: input.producer,
      sourceEpisodeIds: episodeIds,
      ownerIngressEpisodeId: input.ownerIngressEpisodeId,
      dimension: input.dimension,
      stateValue: stateValue ?? undefined,
    }),
    subject,
    subjectKind: input.subjectKind?.trim() || 'person',
    predicate,
    objectValue: object,
    validFrom,
    producer: input.producer,
    sourceEpisodeIds: episodeIds,
    ownerIngressEpisodeId: input.ownerIngressEpisodeId,
    content: input.content,
    trustTier: tier,
    confidence: input.confidence,
    origin: originForProducer(input.producer),
    importance: input.importance ?? 0,
    pinnedRequest: input.pinned === true,
    stateDimension: input.dimension ?? null,
    stateValueJson: stateValue === null ? null : JSON.stringify(stateValue),
    proposedAt: input.proposedAt ?? new Date().toISOString(),
  });
}
