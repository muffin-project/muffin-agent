import type Database from 'better-sqlite3';
import { DIMENSION_REGISTRY, sameStateValue, VOLATILITY_TTL_MS } from '../state/dimensions.js';
import { proposalStateRouting } from './proposals.js';
import type { Fact, MemoryStore } from './store.js';
import { OPEN_CONTRADICTION_FROM } from './store.js';

/**
 * Periodic maintenance — the second of the two mechanisms M5-bis row 1 asks for.
 *
 * ADR-0038 built the first: a trailing-edge debounce that consolidates a
 * conversation twenty seconds after it stops. That handles the **flow**. This
 * file and the drain in `consolidator.ts` handle the **stock**: what accumulates
 * behind the flow, and what the flow leaves for a human.
 *
 * ## The cost rule this is built under, and it is the load-bearing one
 *
 * In the old system the dream ran on top of the work queue and was the *small*
 * half: **100 dream reports against 2 438 work-queue rows** over the same four
 * months (⬤ measured on `~/dev/Muffin/muffin.dev.db`) — 4%. A maintenance pass
 * that costs more than the lane it maintains is a worse thing than no
 * maintenance pass.
 *
 * So everything in **this file spends nothing**: no model call, no embedding,
 * no network. It is SQL over rows the lane has already produced. The one part
 * of maintenance that does call a model — the backlog drain — pays for
 * extractions the live lane would have paid for anyway, one per episode, just
 * earlier. Its total is unchanged; only its schedule moves.
 *
 * ## Why there is no time-driven pass here
 *
 * The roadmap line says "manutenzione **periodica**", and building it made the
 * word wrong. Every job named under it turns out to be driven by data, not by
 * the clock: a backlog exists or it does not, a duplicate pair exists or it does
 * not, a review row is open or it is settled. Nothing in this schema changes
 * because a day passed. A nightly cron would therefore be a timer with nothing
 * that depends on time — and the twelve systems surveyed in
 * `docs/evidence/consolidamento-due-meccanismi.md` include **zero** that run a pure
 * nightly cron. The trigger stays where ADR-0038 put it: the same trailing edge,
 * in the runtime, so every process that runs turns has one.
 *
 * What a clock-driven pass *would* be for is confidence decay, and that is
 * deliberately not built — see `docs/decisions/0040-la-manutenzione-e-guidata-dai-dati.md`.
 */

/**
 * The normalisation used to decide that two beliefs are the same belief.
 *
 * Case, surrounding and internal whitespace, and trailing sentence punctuation.
 * **Nothing else**, and the omissions are the design:
 *
 *  - No diacritic folding. The FTS tokenizer strips accents because a *search*
 *    that misses a hit costs a retry; a *merge* that is wrong retires a belief,
 *    and this repo's rule is that accumulating wrongly is visible and repairable
 *    while retiring wrongly is neither.
 *  - No stemming, no stopword removal, no article stripping. "Cagliari" and "a
 *    Cagliari" stay two beliefs here. That pair is exactly the drift
 *    `docs/evidence/consolidamento-due-meccanismi.md` names, and folding it away is a
 *    similarity threshold wearing a normalisation costume — the same decision,
 *    with the calibration hidden instead of stated.
 *  - No embedding, no cosine, and therefore **no threshold**. The old system's
 *    0.85 cannot be ported: per-model optima measured across five embedders span
 *    0.7 to 0.93, and at a naive 0.7 two common models produced **99.00% false
 *    positives**. Miscalibration there is catastrophic rather than gradual, and
 *    a bad merge corrupts a cluster rather than a row (arXiv:2607.26298 on
 *    transitive merge chaining). The cheapest step of Graphiti's cascade —
 *    exact normalised key — is the step that needs no calibration, so it is the
 *    only step taken.
 *
 * ⬤ **And it is the step the corpus asked for.** Over the old system's four
 * months, the graph held **2** (subject, predicate) groups with more than one
 * active value, holding 5 rows — and **both** were exact duplicates under this
 * normalisation (in fact byte-identical). Every multi-valued group that really
 * occurred was a duplicate; not one needed a similarity judgement. The
 * normalisation above is margin, not a measured need.
 */
export function normaliseObject(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/[.,;:!?\s]+$/, '');
}

/** One merge the sweep performed: the survivor, and what it retired. */
type Merge = {
  subject: string;
  predicate: string;
  object: string;
  keptFactId: number;
  retiredFactIds: number[];
};

export type SweepReport = {
  /** Groups examined — (subject, predicate) pairs holding more than one belief. */
  examined: number;
  merges: Merge[];
  /** Another memory writer owns the lane; no snapshot or retirement ran. */
  busy?: boolean;
};

/**
 * Retires exact duplicates among the beliefs that are current right now.
 *
 * **Never deletes.** A duplicate is retired with `supersede`, which sets
 * `expired_at` and `superseded_by` and leaves the row where it was — so `muffin
 * memory why` still answers on it, `factHistory` still shows it, and a merge
 * this got wrong is visible instead of gone. That is not caution about this
 * sweep in particular: a maintenance pass is the single most dangerous place in
 * this codebase for a DELETE, because it operates in bulk with nobody watching.
 *
 * ## Why the live path cannot do this on its own
 *
 * `reconcile` compares an incoming fact against **`candidate`** — the most
 * recently recorded active belief for that (subject, predicate) — and only
 * against it. That is correct there and is itself a fix: comparing against every
 * active row used to let a correction that happened to repeat an *older* value
 * return early, before the judge ever saw the belief it was actually replacing.
 * The cost of the narrower comparison is exactly this residue: with two active
 * values already standing, a third that duplicates the non-candidate one is
 * written as a new row. The judge's `coexist` verdict and the at-least-once
 * marker (a replayed episode whose wording drifted) are the two ways a second
 * active value gets there in the first place.
 *
 * ## The writer lane protects snapshots against reconciliation
 *
 * The survivor is the most recently recorded row, ties broken by the larger id
 * — a total order, computed from the rows alone. That makes two sweeps
 * deterministic, but does not protect a reconciler that has selected an active
 * candidate and is waiting for the judge. The shared lane must cover both the
 * sweep snapshot and retirements so a review cannot reference a fact this pass
 * expired.
 *
 * The newest wins rather than the oldest because `recorded_at` is when we
 * learned it: keeping the latest telling preserves the provenance chain the
 * conversation actually produced, and the older rows keep pointing at it.
 */
export function sweepDuplicates(store: MemoryStore, tenantId: string, now: Date): SweepReport {
  const claim = store.acquireIngestLock(now);
  if ('held' in claim) return { examined: 0, merges: [], busy: true };

  try {
    return sweepDuplicatesLocked(store, tenantId, now);
  } finally {
    claim.release();
  }
}

function sweepDuplicatesLocked(store: MemoryStore, tenantId: string, now: Date): SweepReport {
  const groups = store.multiValuedActiveFacts(tenantId);
  const merges: Merge[] = [];

  for (const group of groups) {
    const byObject = new Map<string, Fact[]>();
    for (const fact of group.facts) {
      // An entity-valued object is keyed on the entity id, not on its name:
      // two entities can share a name (`upsertEntity` resolves by name, so in
      // practice they do not, but the key must not depend on that holding), and
      // a rename must not merge two beliefs that were never the same one.
      const key =
        fact.objectId !== null ? `#${fact.objectId}` : normaliseObject(fact.objectValue ?? '');
      const bucket = byObject.get(key);
      if (bucket) bucket.push(fact);
      else byObject.set(key, [fact]);
    }

    for (const bucket of byObject.values()) {
      if (bucket.length < 2) continue;
      const ordered = [...bucket].sort(
        (a, b) => b.recordedAt.localeCompare(a.recordedAt) || b.id - a.id,
      );
      const keep = ordered[0]!;
      const retired = ordered.slice(1);
      for (const fact of retired) {
        // `null`, not omitted, and the difference is the whole point: omitting
        // it closes world time at today's date, which for a duplicate would be
        // a claim that something stopped being true out there. It did not — the
        // duplicate was never a separate truth. Only system time moves here.
        // `schema.ts` forbids guessing `valid_from` because *"a fabricated
        // timestamp is indistinguishable from a real one a month later"*, and
        // the closing end is no different.
        store.supersede(tenantId, fact.id, keep.id, now.toISOString(), null);
      }
      merges.push({
        subject: keep.subjectName,
        predicate: keep.predicate,
        object: keep.objectName ?? keep.objectValue ?? '',
        keptFactId: keep.id,
        retiredFactIds: retired.map((f) => f.id),
      });
    }
  }

  return { examined: groups.length, merges };
}

/**
 * A contradiction the judge handed to a human, still waiting for one.
 *
 * `existing` and `incoming` are the two beliefs, both still current. `why` is
 * the judge's own reasoning, recorded at the time — not regenerated now, which
 * would be a fluent story about a decision nobody made.
 */
export type OpenContradiction = {
  reviewId: number;
  createdAt: string;
  why: string;
  existing: Fact;
  incoming: Fact;
};

/**
 * The judge's `review` verdicts that are still open, derived rather than stored.
 *
 * **`memory_review` has no status column and is not getting one.** The schema
 * says why: a register that tracked whether a human had looked yet would be the
 * workflow engine this was explicitly asked not to become. So "open" is computed
 * from the facts themselves — a contradiction is open exactly while **both** of
 * its facts are still active. The moment either one is superseded, by the owner
 * answering it or by the conversation moving past it, the question stops being
 * a question and the row becomes history without anything writing to it.
 *
 * That derivation is also what makes the register survive being read. It has
 * been append-only and write-only since it was built: `pendingReview` had zero
 * production callers, and the only thing anywhere on the read side was a bare
 * count in `muffin memory stats` that included every row ever written. With the
 * lane now running unattended, that count grows and never falls, which is the
 * fastest way to make a number stop being read.
 */
export function openContradictions(
  store: MemoryStore,
  tenantId: string,
  limit = 50,
): OpenContradiction[] {
  const open: OpenContradiction[] = [];
  // The join has already discarded the settled ones, so the two lookups below
  // are paid per *open* item — a set that is small by definition, because every
  // member of it is a question waiting on a person.
  for (const row of store.openContradictions(tenantId, limit)) {
    const existing = store.factById(tenantId, row.existingFactId);
    const incoming = store.factById(tenantId, row.incomingFactId);
    // Unreachable while the join holds; kept because "open" must never mean a
    // row that cannot be shown and therefore cannot be answered.
    if (!existing || !incoming) continue;
    open.push({ reviewId: row.id, createdAt: row.createdAt, why: row.detail, existing, incoming });
  }
  return open;
}

/** One pipeline failure, with how often it has happened and when it last did. */
export type ErrorGroup = { detail: string; count: number; firstAt: string; lastAt: string };

/**
 * Pipeline errors, folded by (subject, predicate) when the row has one,
 * otherwise by message.
 *
 * Folded and not listed, because of a repeat this register makes possible: an
 * episode whose extraction fails **permanently** is deliberately left unmarked
 * so it is retried, and it writes one `error` row on every fire that reaches it.
 * At the observed fire rate that is roughly one row per turn-cluster, for ever,
 * from a single bad episode — which would bury the contradictions this register
 * exists for under a wall of the same sentence.
 *
 * Folding is done here, on the read side, and not by suppressing the write. The
 * write is the honest record of what happened and how often; a reader that
 * cannot see "this failed 400 times since June" is missing the finding.
 *
 * **Why the key is not always `detail`.** Legacy judge-unavailable error rows
 * carry the model's raw response (`ingest.ts`), which can differ on every
 * call for the same recurring failure. New judge-unavailable outcomes are
 * contradictions because they leave two active facts for the owner to resolve;
 * old rows with both fact ids are still read as open contradictions by the
 * shared query below. Do not also print those open rows as generic pipeline
 * errors. Other judge errors can still fold by `(subject, predicate)`; rows
 * with neither — a failed extraction, a dead vector index — keep folding on
 * the message, unchanged:
 * that text is deterministic per failure (the episode id and the error are
 * both fixed), which is what made folding on it correct in the first place.
 */
export function errorGroups(store: MemoryStore, tenantId: string, limit = 20): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  const openIds = new Set(store.openContradictions(tenantId, 500).map((item) => item.id));
  for (const item of store.pendingReview(tenantId, 500)) {
    if (item.kind !== 'error') continue;
    if (openIds.has(item.id)) continue;
    const key = item.subject && item.predicate ? `${item.subject}\t${item.predicate}` : item.detail;
    const seen = groups.get(key);
    if (seen) {
      seen.count += 1;
      // `pendingReview` returns newest first, so a later row is always older.
      seen.firstAt = item.createdAt;
    } else {
      groups.set(key, {
        // The newest occurrence's text — the freshest raw response, when
        // there is one — since this is the first (and therefore most recent,
        // per the newest-first order above) row seen for this key.
        detail: item.detail,
        count: 1,
        firstAt: item.createdAt,
        lastAt: item.createdAt,
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, limit);
}

/** Refusal is distinguishable at owner-facing call sites so they can explain that nothing changed. */
export class MemoryLaneBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryLaneBusyError';
  }
}

/**
 * Answering a contradiction: keep one belief, retire the other.
 *
 * The whole action, and it is a `supersede` — the operation that already exists
 * and already never deletes. The retired row keeps `superseded_by` pointing at
 * the survivor, so `muffin memory why` reads the owner's decision back as a
 * chain rather than as an absence.
 *
 * Two things it deliberately is not. It is **not a new store table**: the answer
 * lives in the facts, where the question lived. And it is **not the model
 * writing memory** — this is the owner deciding, by hand, on a row the pipeline
 * put in front of them, so it leaves ADR-0032 (*"il contributo del modello al
 * contenuto della memoria è zero, non indiretto"*) exactly where it was. The
 * open question about a `ricorda` tool that writes is a different question and
 * this does not touch it. The same ingest lane serializes this write with
 * extraction and proposal reconciliation, including the judge's async wait.
 *
 * Returns the review rows it answered. Zero means the id was not one of the two
 * facts in any open contradiction — which is a caller error worth reporting, not
 * a silent no-op.
 *
 * Compiled state follows the decision in the same transaction. A `review`
 * verdict held the incoming candidate's state routing — undecided state
 * must not retire a value — so resolving for that fact is what applies
 * it: from the persisted proposal payload when there is one (apply, then
 * retire differing values of the dimension, however strong: the owner
 * just decided against them), and by retiring the dropped fact's
 * episode-sourced state when there is not (extraction payloads are not
 * persisted, so the kept value cannot be reconstructed). Either way the
 * dropped value stops projecting; where the kept value is unknowable,
 * the dimension reads unknown — honest, where leaving the dropped
 * value compiled into every owner turn would be wrong. One resolution
 * can answer several contradictions at once, across dimensions: every
 * dropped fact's state follows the decision, not only the held
 * dimension's, and a set-valued dropped value whose routing persisted
 * retires by value identity, since its projecting row may rest on a
 * different episode than the dropped fact.
 */
export function resolveContradiction(
  store: MemoryStore,
  tenantId: string,
  keepFactId: number,
  now: Date,
): OpenContradiction[] {
  const claim = store.acquireIngestLock(now);
  if ('held' in claim) {
    throw new MemoryLaneBusyError(`memoria occupata (${claim.held}): ${claim.remedy}`);
  }
  try {
    return store.transact(() => {
      const answered: OpenContradiction[] = [];
      const drops: Array<{ fact: Fact; keptIncoming: boolean }> = [];
      for (const open of openContradictions(store, tenantId, 500)) {
        const drop =
          open.existing.id === keepFactId
            ? open.incoming
            : open.incoming.id === keepFactId
              ? open.existing
              : null;
        if (!drop) continue;
        store.supersede(tenantId, drop.id, keepFactId, now.toISOString());
        answered.push(open);
        drops.push({ fact: drop, keptIncoming: open.incoming.id === keepFactId });
      }
      if (answered.length === 0) return answered;

      // The held routing of the kept fact, when a review proposal
      // persisted one. Derived exactly as reconcile derived it, from the
      // row — including the word-boundary coverage that decides `said`.
      const heldProposal = store.reviewProposalByResultingFactId(tenantId, keepFactId);
      const heldRouting =
        heldProposal === null
          ? undefined
          : proposalStateRouting(heldProposal, heldProposal.sourceEpisodeIds);
      const withdrawnHeld =
        heldProposal === null
          ? []
          : store.withdrawnEpisodes(tenantId, heldProposal.sourceEpisodeIds);
      const usableHeldEpisodes =
        heldProposal === null
          ? []
          : heldProposal.sourceEpisodeIds.filter((id) => !withdrawnHeld.includes(id));
      // Same staleness rule as the writer: evidence already past its
      // dimension TTL does not become current because a review sat open.
      // The fact decision stands; its state reads unknown instead.
      const heldTtl =
        heldRouting === undefined
          ? Number.NaN
          : VOLATILITY_TTL_MS[DIMENSION_REGISTRY[heldRouting.dimension].volatility];
      const heldAnchor =
        heldProposal === null || heldRouting === undefined
          ? Number.NaN
          : Math.max(
              heldProposal.validFrom === null
                ? Number.NEGATIVE_INFINITY
                : Date.parse(heldProposal.validFrom),
              Date.parse(heldRouting.evidenceAt),
            );
      const heldStale =
        Number.isFinite(heldTtl) &&
        Number.isFinite(heldAnchor) &&
        now.getTime() - heldAnchor > heldTtl;

      // Every drop follows the decision before the held dimension is
      // settled below. Returning after the held dimension alone left a
      // second drop — same kept fact, another dimension — still
      // projecting against the owner's answer. The held dimension
      // itself is decided by the branches below (apply + retire
      // differing, or retire to unknown), except a set-valued dropped
      // value, which retires here by identity.
      const routedDrops = drops.map(({ fact, keptIncoming }) => {
        const droppedProposal = store.proposalByResultingFactId(tenantId, fact.id);
        return {
          fact,
          keptIncoming,
          droppedRouting:
            droppedProposal === null
              ? undefined
              : proposalStateRouting(droppedProposal, droppedProposal.sourceEpisodeIds),
        };
      });
      for (const { fact, keptIncoming, droppedRouting } of routedDrops) {
        const heldDimension =
          heldRouting !== undefined &&
          droppedRouting !== undefined &&
          droppedRouting.subject === heldRouting.subject &&
          droppedRouting.dimension === heldRouting.dimension;
        if (
          droppedRouting !== undefined &&
          DIMENSION_REGISTRY[droppedRouting.dimension].setValued === true
        ) {
          // Set-valued: retire the dropped value by identity when its
          // routing persisted. The projecting row may rest on an older
          // episode than the dropped fact (a re-proposal reads as a
          // duplicate and keeps the first provenance), so the episode
          // link alone misses it. Other values of the set are not in
          // dispute — and neither is the held value itself, when the
          // dropped side somehow routed the same one.
          const isHeldValue =
            heldDimension &&
            heldRouting !== undefined &&
            sameStateValue(droppedRouting.dimension, droppedRouting.value, heldRouting.value);
          if (!isHeldValue) {
            store.state.retireDimensionValue(
              tenantId,
              {
                subject: droppedRouting.subject,
                dimension: droppedRouting.dimension,
                value: droppedRouting.value,
              },
              now,
            );
          }
          continue;
        }
        if (heldDimension) continue;
        if (droppedRouting !== undefined) {
          if (keptIncoming) {
            // Kept side is the incoming fact with no held payload for
            // this dimension: its active value contradicts the kept
            // fact whichever episode sourced it, so the dimension
            // reads unknown rather than keep projecting the drop.
            store.state.retireDimensionValues(
              tenantId,
              {
                subject: droppedRouting.subject,
                dimension: droppedRouting.dimension,
                keepValue: null,
              },
              now,
            );
          } else {
            store.state.retireBySourceEpisodes(tenantId, [fact.episodeId], now, {
              reason: 'contradiction',
              subject: droppedRouting.subject,
              dimension: droppedRouting.dimension,
            });
          }
          continue;
        }
        // No persisted routing (extraction): provenance is the only
        // link, so retire the dropped episode's state — except the
        // held dimension, which the branches below decide; the dropped
        // episode may also have sourced it.
        store.state.retireBySourceEpisodes(tenantId, [fact.episodeId], now, {
          reason: 'contradiction',
          ...(heldRouting === undefined
            ? {}
            : { except: { subject: heldRouting.subject, dimension: heldRouting.dimension } }),
        });
      }

      if (
        heldProposal !== null &&
        heldRouting !== undefined &&
        usableHeldEpisodes.length > 0 &&
        !heldStale
      ) {
        const outcome = store.state.assertState(
          {
            tenantId,
            subject: heldRouting.subject,
            dimension: heldRouting.dimension,
            value: heldRouting.value,
            sourceKind: heldRouting.sourceKind,
            sourceEpisodeIds: usableHeldEpisodes,
            assertedBy: heldRouting.assertedBy,
            trustTier: heldProposal.trustTier,
            validFrom: heldProposal.validFrom,
            reason: 'contradiction',
          },
          now,
        );
        if (DIMENSION_REGISTRY[heldRouting.dimension].setValued === true) {
          // Set-valued values coexist: other commitments are not in
          // dispute. Drops with a persisted routing already retired by
          // value identity above; only a drop with no routing left
          // needs the episode link, scoped to this dimension — and
          // never when that episode also sourced the held value just
          // applied, which the link cannot tell apart from the drop.
          for (const { fact, droppedRouting } of routedDrops) {
            if (droppedRouting !== undefined) continue;
            if (usableHeldEpisodes.includes(fact.episodeId)) continue;
            store.state.retireBySourceEpisodes(tenantId, [fact.episodeId], now, {
              reason: 'contradiction',
              subject: heldRouting.subject,
              dimension: heldRouting.dimension,
            });
          }
        } else {
          // Single-valued: a differing active value is the value the
          // owner just decided against, even when `assertState`'s
          // authority gate kept it beside a weaker held value, and even
          // when an older episode than the dropped fact sourced it.
          store.state.retireDimensionValues(
            tenantId,
            {
              subject: heldRouting.subject,
              dimension: heldRouting.dimension,
              keepValue: heldRouting.value,
              supersededBy: outcome.id,
            },
            now,
          );
        }
        return answered;
      }

      if (
        heldRouting !== undefined &&
        DIMENSION_REGISTRY[heldRouting.dimension].setValued !== true
      ) {
        // Held payload exists but cannot be applied (stale evidence or
        // withdrawn provenance): the dimension is known, the kept value
        // is not current — retire the dimension to unknown rather than
        // leave a decided-against value projecting.
        store.state.retireDimensionValues(
          tenantId,
          { subject: heldRouting.subject, dimension: heldRouting.dimension, keepValue: null },
          now,
        );
        return answered;
      }

      if (heldRouting !== undefined) {
        // Set-valued held value that cannot be applied (stale/withdrawn):
        // drops with a persisted routing already retired by value
        // identity above; a drop with no routing retires by episode,
        // scoped to this dimension — other values of the set are not
        // in dispute.
        for (const { fact, droppedRouting } of routedDrops) {
          if (droppedRouting !== undefined) continue;
          store.state.retireBySourceEpisodes(tenantId, [fact.episodeId], now, {
            reason: 'contradiction',
            subject: heldRouting.subject,
            dimension: heldRouting.dimension,
          });
        }
        return answered;
      }

      // No held payload (extraction): every drop already retired above.
      return answered;
    });
  } finally {
    claim.release();
  }
}

/**
 * What the surfaces say about the register, in one place.
 *
 * Same argument as `consolidationBootLine`: two vocabularies for one state is
 * how "is it working" stops having an answer.
 */
export function reviewLine(open: number, errors: number, total: number): string {
  if (total === 0) return 'niente in sospeso';
  const parts: string[] = [];
  if (open > 0) parts.push(`${open} da decidere`);
  if (errors > 0) parts.push(`${errors} problemi ricorrenti`);
  if (parts.length === 0) return `niente da decidere (${total} righe in archivio)`;
  return `${parts.join(' · ')} — \`muffin memory review\``;
}

/**
 * What a surface says at boot when the judge is waiting on the owner — and
 * `null` when it is not.
 *
 * Null rather than a cheerful "0 da decidere" for the reason ADR-0038 gives for
 * the consolidation line being the opposite way round: that one is always
 * printed because a *silent* lane cannot be told from a dead one, whereas this
 * one is a request for the owner's attention, and a request printed at every
 * boot when there is nothing to attend to is how a line stops being read. The
 * old system's proactivity was a firehose of *"ho notato X, ho notato Y"* and
 * ADR-0028 exists because of it; a banner that fires on the empty case is the
 * same mistake in a smaller costume.
 */
export function reviewBootLine(db: Database.Database, tenantId: string): string | null {
  const open = readOpenContradictions(db, tenantId);
  if (open === null || open === 0) return null;
  return `memoria: ${open} contraddizion${open === 1 ? 'e' : 'i'} aspetta${open === 1 ? '' : 'no'} te — \`muffin memory review\``;
}

/** Everything the read side of the register needs, in one pass. */
export type ReviewSummary = {
  open: OpenContradiction[];
  errors: ErrorGroup[];
  /** Every row ever recorded. Never falls: the register is append-only. */
  total: number;
};

/**
 * How many contradictions are open, read without being able to write.
 *
 * The `readConsolidation` shape, for the same reason: `muffin doctor` opens the
 * database **readonly** so that looking at Muffin can never create or migrate
 * anything, and `new MemoryStore(db)` runs DDL in its constructor. Null means
 * the register is not there yet — an install from before it existed — which is
 * silence, not "nothing to decide".
 */
export function readOpenContradictions(db: Database.Database, tenantId: string): number | null {
  try {
    const row = db.prepare(`SELECT count(*) AS n ${OPEN_CONTRADICTION_FROM}`).get(tenantId) as {
      n: number;
    };
    return row.n;
  } catch {
    return null;
  }
}

export function reviewSummary(store: MemoryStore, tenantId: string): ReviewSummary {
  return {
    open: openContradictions(store, tenantId),
    errors: errorGroups(store, tenantId),
    total: store.stats(tenantId).needsReview,
  };
}
