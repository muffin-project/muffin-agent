import { type Provider, ProviderError, ProviderStreamError } from '../../agent/providers/types.js';
import type { Principal } from '../policy/types.js';
import {
  DIMENSION_REGISTRY,
  isStateDimension,
  VOLATILITY_TTL_MS,
  validateStateValue,
} from '../state/dimensions.js';
import type { SpanHandle, Tracer } from '../tracing/types.js';
import { ATTR } from '../tracing/types.js';
import { speakerAttributedContent } from './authorship.js';
import { extractFacts } from './extract.js';
import { describeFailureReason, type JudgeOutcome, judgeContradiction } from './judge.js';
import {
  originForProducer,
  type ProposalStatus,
  proposalStateRouting,
  type StateRouting,
} from './proposals.js';
import { EXTRACTION_VERSION, type FactOrigin } from './schema.js';
import type { Fact, MemoryStore } from './store.js';
import { VECTOR_INDEX_BATCH_SIZE, type VectorIndex } from './vectors.js';

/**
 * The ingestion job: episodes in, facts out.
 *
 * Runs one tenant at a time, always. Not for tidiness — a batch that queries
 * across tenants for efficiency is how a stranger's claim ends up in the
 * owner's profile, and nothing downstream would notice.
 *
 * Never on the response path: this is a background job. Since ADR-0038 it has a
 * trigger — `core/memory/consolidator.ts`, a trailing-edge debounce armed by the
 * end of every turn — and the property that made this sentence worth writing is
 * now the thing that trigger is built to hold: a turn never waits for
 * extraction, so the hook that arms the lane may only start a timer.
 */

/**
 * The lane's own principal, and the first producer a slot in
 * `core/policy/types.ts` has ever had.
 *
 * It lives here, next to the work it names, rather than in `consolidator.ts`
 * which is its main consumer — that direction keeps the import one-way
 * (consolidator → ingest) instead of building a cycle around a constant.
 *
 * The claim it carries is deliberately narrow, and `consolidator.ts` states it
 * in full: the kernel never inspects `source`, so this is not a policy branch.
 * It is what distinguishes the memory lane from a scheduled job in the two
 * places the owner can look — this span in `muffin trace`, and the `capability`
 * column behind `/spend`.
 */
export const CONSOLIDATION_PRINCIPAL = {
  kind: 'system',
  source: 'consolidation',
} as const satisfies Principal;

export type IngestDeps = {
  store: MemoryStore;
  provider: Provider;
  /** The light lane: extraction is the archetypal small-model job. */
  model: string;
  tracer: Tracer;
  /**
   * Absent when no embedder is configured. Present, it means this job is also
   * what keeps the semantic half of recall alive — nothing else feeds it, and
   * an index nobody fills degrades recall to keyword search without ever
   * raising an error.
   */
  vectors?: VectorIndex | undefined;
  now?: () => Date;
};

export type IngestReport = {
  tenantId: string;
  /**
   * Rows `pendingEpisodes` handed back this run — the page size actually read,
   * not the page size asked for.
   *
   * With `marked` below, this is what makes draining a backlog decidable
   * without a second query. `fetched < limit` means the queue is shorter than
   * one page, i.e. there is nothing left behind this batch. Counting instead of
   * re-asking matters because the obvious re-ask — "is `stats.pending` still
   * above zero" — is the alternative ADR-0038 rejected by name: an episode that
   * fails extraction permanently keeps that count above zero forever.
   */
  fetched: number;
  /**
   * Episodes whose `extraction_v` this run advanced — mined, or skipped for a
   * declared reason and marked done.
   *
   * The progress signal, and the whole anti-livelock argument for the drain:
   * `marked === 0` on a **full** page means the head of the queue cannot be
   * consumed, so continuing would re-read the same rows and pay the same model
   * calls forever. Derived from the marker rather than from `episodes`, which
   * counts episodes the extractor *attempted* — a failed extraction is
   * deliberately left unmarked (retry next run), so it raises `episodes` while
   * making no progress at all.
   */
  marked: number;
  episodes: number;
  factsAdded: number;
  /**
   * Candidates `extractFacts` parsed but discarded before they ever reached
   * `reconcile` — confidence below the floor, or shaped like an obeyed
   * instruction rather than a description of one (P25, `looksInjected` in
   * `extract.ts`). Summed across the round's `ExtractionResult`s rather than
   * split by reason, the same one-count shape `ExtractionResult.rejected`
   * itself uses.
   */
  rejected: number;
  superseded: number;
  /** Stored and searchable, deliberately not mined. */
  skippedAgentOutput: number;
  /** Same, for vault documents: recall yes, beliefs no. */
  skippedDocuments: number;
  /**
   * Episodes with no content at all — marked done, nothing to mine. Tracked
   * separately from the other two skip counts so a caller can tell "nothing
   * pending" from "a batch of empty rows just got marked": both make
   * `episodes` read 0, and only this field says whether more work might still
   * be waiting past the current `limit`.
   */
  skippedEmpty: number;
  /** Chunks embedded this run. Zero with an embedder present is worth noticing. */
  indexed: number;
  /**
   * Standalone request-fact vectors (`asked_to`, `asks_to`, …) retracted this
   * run — `VectorIndex.forgetRequestFacts`, docs/decisions/0067. Zero on every
   * ordinary run once a tenant has converged; nonzero only the first few times
   * this runs against a corpus that consolidated before this existed.
   */
  forgottenRequestChunks: number;
  /**
   * The lane lock refused: another extraction already held it.
   *
   * Structural rather than left for a caller to recognise in `errors[0]`. The
   * automatic lane has to tell this apart from a failure because they mean
   * opposite things — this one is the guarantee working — and matching on the
   * Italian text of a refusal message would make the run log depend on wording.
   */
  busy: boolean;
  needsReview: {
    subject: string;
    predicate: string;
    existing: string;
    incoming: string;
    why: string;
  }[];
  /**
   * Everything that went wrong this round **except** a judge whose answer
   * could not be read — that one entry per candidate lives in
   * `judgeUnavailable` below instead, kept apart rather than folded in here.
   * A caller that wants "how many problems this round" adds both lengths,
   * the same way `fetched`/`marked` already coexist as two related-but-
   * distinct counts in this file: one flat list a caller can sum, one that
   * carries the structure (subject, predicate) a reader needs to fold by.
   */
  errors: string[];
  /**
   * One entry per judge call whose answer could not be turned into a
   * verdict — never folded here. Folding by (subject, predicate) is a
   * read-side concern: `formatConsolidationLines` below, for the boot line
   * printed once per round, and `errorGroups` in `maintenance.ts`, for
   * `muffin memory review` folding across every round on the durable
   * register. Both derive counts from these raw occurrences (or from the
   * `memory_review` rows they produced) rather than from a count kept here,
   * which could drift from what actually happened.
   */
  judgeUnavailable: JudgeUnavailable[];
  /**
   * Durable proposals resolved this run (ADR-0051) — every terminal outcome
   * (accepted/merged/superseded/review/rejected), not just the ones that
   * wrote a belief. Optional so older fakes stay valid: absent reads as zero.
   * The run-log row (`consolidator.ts#rowFrom`) does not map this field: it
   * counts rows, not proposals, and the beliefs proposals wrote are already
   * in `factsAdded`.
   */
  proposalsReconciled?: number;
  /** A complete proposal page may leave more staged intent for a drain pass. */
  proposalPageFull?: boolean;
};

/** One judge call this round that could not be turned into a verdict. */
type JudgeUnavailable = {
  subject: string;
  predicate: string;
  /** `describeFailureReason` output: "vuota" · "non-json" · "schema: <campo> — <messaggio>". */
  reason: string;
};

/**
 * What a human reads at the end of a consolidation round — grouped, not one
 * line per candidate.
 *
 * `judgeUnavailable` carries one entry per candidate because the write is
 * the honest count of what happened, the same argument `errorGroups`
 * (`maintenance.ts`) makes for the durable register it feeds. Printing it
 * verbatim is what put "giudice non disponibile su owner/interest" on the
 * owner's screen three times in a row for three candidates in the same
 * round (2026-08-16) — the same failure, not three of them. This folds it
 * by (subject, predicate) before anything reaches a terminal, once per
 * round, and points at `muffin memory review` for the raw response instead
 * of repeating it inline — which is exactly what the durable row is for.
 *
 * Every other error passes through unchanged: an extraction failure, a lock
 * refusal, a dead vector index. None of those is observed to repeat within a
 * single round the way a judge failure can (`reconcile` calls the judge once
 * per candidate fact, and one episode can carry several) — folding them here
 * too would hide a count instead of showing one. `errorGroups` already folds
 * the ones that *do* repeat, across rounds, on the durable register.
 */
export function formatConsolidationLines(report: IngestReport): string[] {
  const groups = new Map<string, { subject: string; predicate: string; count: number }>();
  for (const j of report.judgeUnavailable) {
    const key = JSON.stringify([j.subject, j.predicate]);
    const existing = groups.get(key);
    if (existing) existing.count += 1;
    else groups.set(key, { subject: j.subject, predicate: j.predicate, count: 1 });
  }
  const judgeLines = [...groups.values()].map(
    (g) =>
      `giudice non disponibile su ${g.subject}/${g.predicate}` +
      `${g.count > 1 ? ` ×${g.count}` : ''} — vedi muffin memory review`,
  );
  return [...judgeLines, ...report.errors];
}

/**
 * Un lotto che è morto a metà, con quello che aveva già fatto.
 *
 * L'errore vero resta `cause`: chi non ha bisogno del parziale continua a
 * vedere un `Error` col suo messaggio, e nessun chiamante esistente cambia
 * comportamento.
 */
export class IngestFailed extends Error {
  readonly partial: IngestReport;
  constructor(cause: unknown, partial: IngestReport) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'IngestFailed';
    this.partial = partial;
  }
}

export async function ingestPending(
  deps: IngestDeps,
  tenantId: string,
  limit = 20,
): Promise<IngestReport> {
  const now = deps.now ?? (() => new Date());
  const report: IngestReport = {
    tenantId,
    fetched: 0,
    marked: 0,
    episodes: 0,
    factsAdded: 0,
    rejected: 0,
    superseded: 0,
    skippedAgentOutput: 0,
    skippedDocuments: 0,
    skippedEmpty: 0,
    indexed: 0,
    forgottenRequestChunks: 0,
    busy: false,
    needsReview: [],
    errors: [],
    judgeUnavailable: [],
    proposalsReconciled: 0,
    proposalPageFull: false,
  };

  // One extractor at a time. A hand-typed `muffin memory extract` overlapping
  // a scheduled tick used to read the same pending set and both extract it —
  // every episode processed twice, every judge call paid for twice. Refused,
  // not queued: `ingestPending` always returns a report rather than blocking
  // on a batch it did not start, and a scheduler's next tick is the retry.
  // See ingest-lock.ts for why a single lane lock — not a per-episode claim
  // like the old system's `memory_work_queue` — is the whole mechanism.
  const claim = deps.store.acquireIngestLock(now());
  if ('held' in claim) {
    report.busy = true;
    report.errors.push(`${claim.held} — ${claim.remedy}`);
    return report;
  }

  const span = deps.tracer.start('muffin.turn', {
    [ATTR.operationName]: 'memory.ingest',
    [ATTR.tenant]: tenantId,
    // The lane's own principal, so a trace can tell the memory lane's model
    // calls from a scheduled job's. Before the automatic trigger existed this
    // value had no producer anywhere in the repo.
    [ATTR.principalKind]: `${CONSOLIDATION_PRINCIPAL.kind}:${CONSOLIDATION_PRINCIPAL.source}`,
  });

  try {
    const pending = deps.store.pendingEpisodes(tenantId, EXTRACTION_VERSION, limit);
    report.fetched = pending.length;

    // Every marker goes through here, so `marked` cannot drift from the column
    // it claims to count. The drain decides whether to take another page from
    // this number, and a counter incremented at three of the four call sites
    // would read as "stuck" on exactly the page that was working.
    const mark = (id: number): void => {
      deps.store.markExtracted(tenantId, [id], EXTRACTION_VERSION);
      report.marked += 1;
    };

    for (const episode of pending) {
      if (!episode.content) {
        // Marked immediately, unlike the bare `continue` this replaced. An
        // empty-content episode still satisfies `content IS NOT NULL` in
        // `pendingEpisodes`, so leaving it unmarked meant it came back on
        // every future run: if `limit` such rows sat at the head of
        // `ORDER BY created_at`, the batch made zero progress forever while
        // still reporting success. Under a scheduler that is an infinite
        // no-op that looks healthy.
        report.skippedEmpty += 1;
        mark(episode.id);
        continue;
      }

      // The agent's own words are evidence of what was said, never a source of
      // facts about the world. Mining them means the system manufactures its own
      // proof: Muffin infers "sembri sotto pressione", the inference becomes a
      // fact about the owner, and next week it recalls it as something it knows.
      // In the corpus being migrated, agent output is 68% of the text — this is
      // not a corner case, it is most of it.
      if (episode.role === 'agent') {
        report.skippedAgentOutput += 1;
        mark(episode.id);
        continue;
      }

      // Documents are indexed for recall and never mined. A downloaded paper is
      // full of confident claims, and none of them is a belief about the owner's
      // life; the cheapest way to guarantee that is for a document to never
      // reach extraction at all. Something in a note that should become a belief
      // arrives the normal way — the owner says it, with a speaker attached.
      if (episode.kind === 'document') {
        report.skippedDocuments += 1;
        mark(episode.id);
        continue;
      }

      const attributedContent =
        episode.role === 'user' ? speakerAttributedContent(episode.content) : episode.content;

      if (episode.role === 'user' && attributedContent === '') {
        mark(episode.id);
        continue;
      }

      report.episodes += 1;

      // The step that costs the most and was the only one nobody could see.
      //
      // Measured on the owner's install on 27/08: one idle round spent 129
      // seconds against the model across fourteen episodes and produced zero
      // facts — and the trace file for that day held `memory.recall` and
      // `memory.ingest` spans and not one for the calls that burned the time.
      // The judge got this same span in #141 for the same reason; extraction is
      // the larger half and was still missing.
      const extractSpan = deps.tracer.start(
        'muffin.chat_call',
        { [ATTR.operationName]: 'memory.extract', [ATTR.requestModel]: deps.model },
        span,
      );
      let extraction: Awaited<ReturnType<typeof extractFacts>>;
      try {
        extraction = await extractFacts(deps.provider, deps.model, {
          content: attributedContent,
          speakerName: episode.role === 'user' ? 'owner' : episode.role,
          trustTier: episode.trustTier,
        });
      } catch (error) {
        extractSpan.end({ error });
        throw error;
      }
      extractSpan.setAttributes({
        [ATTR.usageInputTokens]: extraction.usage.inputTokens,
        [ATTR.usageOutputTokens]: extraction.usage.outputTokens,
        [ATTR.cacheReadTokens]: extraction.usage.cacheReadTokens,
        'muffin.memory.facts': extraction.facts.length,
      });
      // A model that answers something unusable is not an exception — the
      // function returns normally with `error` set — so without this the span
      // would close green on the exact rounds that produced nothing.
      extractSpan.end(
        extraction.error === undefined ? undefined : { error: new Error(extraction.error) },
      );

      if (extraction.error) {
        const detail = `episodio ${episode.id}: ${extraction.error}`;
        report.errors.push(detail);
        deps.store.recordReview({
          tenantId,
          kind: 'error',
          detail: `estrazione fallita su ${detail}`,
          createdAt: now().toISOString(),
        });
        // Not marked as processed: a failed extraction is retried next run
        // rather than silently losing the evidence.
        continue;
      }

      report.rejected += extraction.rejected;

      // Una perdita parziale che nessuno vede è una perdita silenziosa. Da
      // quando i candidati si validano uno per uno, un episodio può essere
      // marcato come fatto **avendo scartato** qualche fatto per strada: senza
      // questa riga il rapporto direbbe «3 fatti» e non «3 fatti su 5».
      if (extraction.malformed !== undefined && extraction.malformed > 0) {
        const detail =
          `episodio ${episode.id}: ${extraction.malformed} candidati fuori schema, tenuti gli altri` +
          (extraction.malformedWhy === undefined
            ? ''
            : ` — ${extraction.malformedWhy.join(' · ')}`);
        report.errors.push(detail);
        deps.store.recordReview({
          tenantId,
          kind: 'error',
          detail,
          createdAt: now().toISOString(),
        });
      }

      for (const fact of extraction.facts) {
        const subjectId = deps.store.upsertEntity(
          tenantId,
          fact.subject,
          fact.subjectKind,
          now().toISOString(),
        );

        const outcome = await reconcile(
          deps,
          tenantId,
          subjectId,
          fact,
          episode,
          now(),
          span,
          report,
        );
        if (outcome !== 'skipped') report.factsAdded += 1;
      }

      // Marked immediately after this episode's facts — and any judge calls
      // they triggered — are fully written. That is the smallest window the
      // constraint below allows, and far smaller than "the rest of the batch":
      // better-sqlite3 12.11.1 rejects an async transaction function
      // ("Transaction function cannot return a promise"), and this loop awaits
      // `extractFacts` and `judgeContradiction`, so no `db.transaction()` can
      // span an episode's extraction and its marker. Marking here, right after
      // the awaits return, is as close to atomic as that constraint allows.
      //
      // What remains: a crash between the last write inside this episode's
      // `reconcile()` calls and this line replays this ONE episode next run —
      // never the ones before it, which is what the old end-of-batch marker
      // risked (up to `limit` episodes, replayed together). Replaying means
      // re-running extraction and reconcile on it: an exact-repeat fact is
      // absorbed for free by reconcile's own duplicate check, and a fact whose
      // wording drifted is a second row plus, if its predicate already has an
      // active fact, a second judge call — a real cost, never a lost belief.
      // That asymmetry is decision #2 of the 2026-08-13 research doc:
      // at-least-once, because losing an extraction is silently invisible and
      // a spurious duplicate row is not.
      mark(episode.id);
    }

    // ADR-0051 producers drain through the same canonical reconciler the
    // episode loop above uses — no second writer, no second semantics. The
    // lane lock is already held by this batch, so the locked variant runs
    // directly; a proposal whose evidence arrived in this same batch meets a
    // graph that already contains it.
    const staged = deps.store.pendingProposals(tenantId, PROPOSAL_DRAIN_LIMIT);
    report.proposalPageFull = staged.length === PROPOSAL_DRAIN_LIMIT;
    for (const proposal of staged) {
      const outcome = await reconcileProposalLocked(
        deps,
        tenantId,
        proposal.id,
        now(),
        span,
        report,
      );
      report.proposalsReconciled = (report.proposalsReconciled ?? 0) + 1;
      if (
        outcome.status === 'accepted' ||
        outcome.status === 'superseded' ||
        outcome.status === 'review'
      ) {
        report.factsAdded += 1;
      }
    }

    // After the loop, and separately: the backlog is idempotent, so an embedder
    // that is down costs a retry next run instead of losing the extraction that
    // already succeeded.
    if (deps.vectors) {
      try {
        const backlog = deps.vectors.indexBacklog(tenantId);
        if (backlog.length > 0) {
          report.indexed = await deps.vectors.index(tenantId, backlog, now().toISOString());
        }
        // Same idempotent-and-cheap shape, the other direction: `indexBacklog`
        // stops offering a request fact a vector going forward
        // (docs/decisions/0067), but says nothing about one embedded before
        // that existed. This retracts it — a plain SQL delete on the derived
        // planes, never touching `facts` — and converges to a no-op the moment
        // a tenant has none left.
        report.forgottenRequestChunks = deps.vectors.forgetRequestFacts(tenantId);

        // `doctor` counts every tenant and the same repair command must make
        // that backlog reachable. Keep the vector-only group pass under this
        // lane's durable lock: two gateways must not embed and commit the same
        // page concurrently. Host remains owned by the tenant-scoped pass
        // above, and non-host evidence never reaches fact extraction. Run it
        // after forgetting request vectors, so a group embedding failure does
        // not defer that existing cleanup on the host partition.
        if (tenantId === 'host') {
          report.indexed += await deps.vectors.indexBacklogAcrossTenants(
            now().toISOString(),
            Math.max(0, VECTOR_INDEX_BATCH_SIZE - report.indexed),
            tenantId,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const detail = `indice vettoriale: ${message} — il recall resta testuale`;
        report.errors.push(detail);
        deps.store.recordReview({
          tenantId,
          kind: 'error',
          detail,
          createdAt: now().toISOString(),
        });
      }
    }

    span.setAttributes({
      'muffin.memory.episodes': report.episodes,
      'muffin.memory.facts_added': report.factsAdded,
      'muffin.memory.superseded': report.superseded,
      'muffin.memory.needs_review': report.needsReview.length,
      'muffin.memory.skipped_agent': report.skippedAgentOutput,
      'muffin.memory.indexed': report.indexed,
    });
    span.end();
    return report;
  } catch (error) {
    span.end({ error });
    // Con quello che era già stato fatto, non solo con il messaggio.
    //
    // `ingestPending` marca ogni episodio subito dopo i suoi fatti, quindi
    // quando lancia a metà lotto il lavoro fatto fino a lì **è già su disco**:
    // fatti scritti, episodi marcati. Il chiamante che scrive il rapporto del
    // giro non aveva modo di saperlo e scriveva una riga di zeri — misurato il
    // 27/08, un `terminated` da undici dopo tre minuti: 25 → 29 fatti veri, e
    // `consolidation_runs` che diceva zero episodi e zero fatti.
    //
    // `consolidator.ts` scrive già la regola giusta, due righe sotto il punto
    // che la violava: «a sweep that threw must not turn a run that wrote facts
    // into an `error` row, because the facts are there and the row is what the
    // owner reads to know it». Valeva per lo sweep e non per il lotto.
    throw new IngestFailed(error, report);
  } finally {
    claim.release();
  }
}

/**
 * How many staged proposals one consolidation batch resolves. Bounded for
 * the same reason `CONSOLIDATION_BATCH` is: each resolution can cost a judge
 * call, and one trailing edge must not turn into a twenty-minute run.
 */
const PROPOSAL_DRAIN_LIMIT = 20;

/**
 * A candidate belief on its way through the one semantic writer — whether it
 * arrived as an extracted fact or as a staged proposal. Both producers fill
 * this shape; `decideCandidate` + `commitCandidateDecision` below own what
 * happens next, so no producer carries its own contradiction semantics.
 */
type IncomingCandidate = {
  subject: string;
  predicate: string;
  object: string;
  validFrom: string | null;
  confidence: number;
  importance: number;
  /**
   * Requested pin. Still only a request: `addFact`'s own gate decides, from
   * `trustTier`/`origin` here, not from anything the producer claims.
   */
  pinnedRequest: boolean;
  /** Provenance travels: a fact can never be more trusted than where it came from. */
  trustTier: 0 | 1 | 2 | 3;
  origin: FactOrigin;
  /** Which producer staged this candidate — authority gate input, never model-supplied. */
  producer: 'extraction' | 'owner-stated' | 'agent-inference' | 'import';
  /** The single episode the belief row points at. */
  episodeId: number;
  /**
   * Optional current-state routing (#1304): the same candidate also asserts
   * a dimension value, written through the state store's authority gate in
   * the same commit as the belief. Absent for ordinary durable facts.
   */
  state?: StateRouting | undefined;
};

/**
 * Writes the candidate's state assertion, if it carries one. Idempotent
 * through the store's duplicate rule, so replaying an episode or a proposal
 * converges instead of stacking rows. A conflict outcome is not an error:
 * the weak value stands beside the strong one and projection names it.
 *
 * Callers on a judged path invoke this only for accepted/superseded
 * categories — a `review` verdict writes no state.
 */
function writeCandidateState(
  store: MemoryStore,
  tenantId: string,
  incoming: IncomingCandidate,
  now: Date,
): void {
  if (incoming.state === undefined) return;
  // Decay anchors on assertion, not on when this writer happens to run
  // (projection: max(validFrom, recordedAt)). That anchor is only honest
  // if the assertion is fresh evidence: an episode from March extracted
  // in December, or a proposal staged months before the lane drained it,
  // would otherwise be recorded today and project as current state.
  // Stale evidence still lands its durable fact; its state is unknown,
  // not resurrected. A future validFrom (a commitment's event) anchors
  // in the future and is never stale by this check.
  const ttl = VOLATILITY_TTL_MS[DIMENSION_REGISTRY[incoming.state.dimension].volatility];
  if (Number.isFinite(ttl)) {
    const validFromMs = incoming.validFrom === null ? Number.NaN : Date.parse(incoming.validFrom);
    const evidenceMs = Date.parse(incoming.state.evidenceAt);
    const anchor = Math.max(
      Number.isFinite(validFromMs) ? validFromMs : Number.NEGATIVE_INFINITY,
      Number.isFinite(evidenceMs) ? evidenceMs : Number.NEGATIVE_INFINITY,
    );
    if (Number.isFinite(anchor) && now.getTime() - anchor > ttl) return;
  }
  store.state.assertState(
    {
      tenantId,
      subject: incoming.state.subject,
      dimension: incoming.state.dimension,
      value: incoming.state.value,
      sourceKind: incoming.state.sourceKind,
      sourceEpisodeIds: incoming.state.sourceEpisodeIds,
      assertedBy: incoming.state.assertedBy,
      trustTier: incoming.trustTier,
      validFrom: incoming.validFrom,
      reason: 'correction',
    },
    now,
  );
}

/**
 * Authority of a durable fact, for the weak-vs-strong gate. `origin` is
 * coarser than state `source_kind` (extraction and agent inference both
 * arrive `inferred`), so the gate below is deliberately narrower than the
 * raw score: it fires only on a worse trust tier than the incumbent — a
 * forwarded/imported/tainted claim against a stronger belief. Tier-0
 * extraction or agent inference correcting an owner-said fact stays
 * ordinary: that is the owner correcting themselves, interpreted, inside
 * a clean owner turn (taint would have raised the tier). Equal tier
 * supersedes on the judge's verdict.
 */
function factAuthority(origin: FactOrigin, trustTier: number): number {
  const base = origin === 'said' ? 50 : origin === 'imported' ? 40 : 30;
  return base - trustTier * 8;
}

/** The one belief-writer call, shared by every producer path. */
function insertCandidateFact(
  store: MemoryStore,
  tenantId: string,
  subjectId: number,
  incoming: IncomingCandidate,
  now: Date,
): number {
  return store.addFact({
    tenantId,
    subjectId,
    predicate: incoming.predicate,
    objectValue: incoming.object,
    validFrom: incoming.validFrom,
    episodeId: incoming.episodeId,
    trustTier: incoming.trustTier,
    confidence: incoming.confidence,
    origin: incoming.origin,
    importance: incoming.importance,
    pinned: incoming.pinnedRequest,
    extractionV: EXTRACTION_VERSION,
    recordedAt: now.toISOString(),
  });
}

/** State routing for an extracted candidate: owner/self subjects only, host tenant only. */
function extractionState(
  fact: {
    subject: string;
    dimension?: string | null;
    stateLabel?: string | null;
    stateDetail?: string | null;
  },
  episode: { id: number; trustTier: 0 | 1 | 2 | 3; role?: string; createdAt?: string },
): IncomingCandidate['state'] {
  if (
    fact.dimension == null ||
    fact.stateLabel == null ||
    !isStateDimension(fact.dimension) ||
    DIMENSION_REGISTRY[fact.dimension].derivedOnly === true
  ) {
    return undefined;
  }
  const subjectName = fact.subject.trim().toLowerCase();
  const subject =
    subjectName === 'owner'
      ? 'owner'
      : subjectName === 'self' || subjectName === 'muffin'
        ? 'self'
        : null;
  if (subject === null) return undefined;
  const value = validateStateValue(fact.dimension, {
    label: fact.stateLabel,
    ...(fact.stateDetail == null ? {} : { detail: fact.stateDetail }),
  });
  if (value === null) return undefined;
  // `said` is the owner's own words: a tier-0 user episode only. A user-role
  // episode at a worse tier is forwarded/third-party content the owner did
  // not author — marking it "detto dall'owner" would launder its provenance
  // even though the tier penalty keeps its authority low. It is `read`,
  // asserted by extraction, with its tier intact. A tool/system episode is
  // likewise something read.
  const ownerSaid =
    episode.trustTier === 0 && (episode.role === undefined || episode.role === 'user');
  return {
    subject,
    dimension: fact.dimension,
    value,
    sourceKind: ownerSaid ? 'said' : 'read',
    assertedBy: ownerSaid ? 'owner' : 'extraction',
    sourceEpisodeIds: [episode.id],
    // The episode's own time: when the words were asserted, which a
    // delayed extraction must not freshen into today.
    evidenceAt: episode.createdAt ?? '',
  };
}

async function reconcile(
  deps: IngestDeps,
  tenantId: string,
  subjectId: number,
  fact: {
    subject: string;
    predicate: string;
    object: string;
    validFrom: string | null;
    confidence: number;
    importance: number;
    pinned: boolean;
    dimension?: string | null;
    stateLabel?: string | null;
    stateDetail?: string | null;
  },
  episode: {
    id: number;
    trustTier: 0 | 1 | 2 | 3;
    content: string | null;
    role?: string;
    createdAt?: string;
  },
  now: Date,
  parent: SpanHandle,
  report: IngestReport,
): Promise<'added' | 'skipped'> {
  const existing = deps.store.activeFacts(tenantId, subjectId, fact.predicate);

  // The episode records what was said; the tuple is the model's interpretation.
  // A prompt asking for literal extraction cannot establish owner assertion or
  // justify unconditional profile promotion. Preserve source trust separately.
  const incoming: IncomingCandidate = {
    subject: fact.subject,
    predicate: fact.predicate,
    object: fact.object,
    validFrom: fact.validFrom,
    confidence: fact.confidence,
    importance: fact.importance,
    pinnedRequest: false,
    // Provenance travels: a fact can never be more trusted than where it came from.
    trustTier: episode.trustTier,
    origin: originForProducer('extraction'),
    producer: 'extraction',
    episodeId: episode.id,
    state: extractionState(fact, episode),
  };

  // Nothing to contradict: no judge, no cost.
  if (existing.length === 0) {
    insertCandidateFact(deps.store, tenantId, subjectId, incoming, now);
    writeCandidateState(deps.store, tenantId, incoming, now);
    return 'added';
  }

  // Everything else is judged, functional or not. Restricting the judge to the
  // four functional predicates was the same mistake as a closed vocabulary by
  // another name: "il mio commercialista ora è Lucia" would have accumulated
  // beside Marco forever, because `accountant` is not on a list somebody wrote
  // in advance. The list of predicates a person changes their mind about is the
  // list of predicates, and no enum is going to contain it.
  //
  // What protects beliefs is not the gate, it is the judge's own bias: its
  // default is `coexist`, and SUPERSEDE_THRESHOLD turns an unsure supersede into
  // a review. `isFunctional` now means what it says — predicates where two
  // current values are an error by definition, enforced by the invariant, not
  // the only predicates allowed to change.

  // The most recently recorded belief, chosen here rather than inherited from
  // the store's sort order. `activeFacts` now orders by importance first (so
  // that recall's six-fact cut keeps the charged ones), and the judge wants a
  // different thing entirely: the belief this one might be replacing, which is
  // the latest. Leaving it as `existing[0]` would have silently made "the most
  // important fact" the supersede candidate the day that ORDER BY changed.
  const candidate = [...existing].sort(
    (a, b) => b.recordedAt.localeCompare(a.recordedAt) || b.id - a.id,
  )[0]!;

  // Same thing said twice is not news — but "the same thing" means the
  // CURRENT belief, i.e. `candidate`, and only that. This used to check every
  // member of `existing`: with two active facts for one (subject, predicate)
  // — a legitimately set-valued predicate, or an earlier judge `coexist` call
  // that should not have let both stand — a new value matching the OLDER,
  // non-current one returned 'skipped' right here, before the judge ever ran.
  // That is the failure the research doc names: a correction whose new value
  // happens to duplicate an existing-but-not-current fact never retired the
  // fact that actually was current, because the code never reached the
  // comparison that would have noticed. Matching only `candidate` keeps the
  // free case free — repeating what is already believed still costs
  // nothing — while letting a reversion-shaped correction reach the judge
  // like any other change. Proven in ingest.test.ts: "lets a correction that
  // repeats an older active value still reach the judge".
  if (
    (candidate.objectValue ?? candidate.objectName ?? '').toLowerCase() ===
    incoming.object.toLowerCase()
  ) {
    // The belief is a duplicate; the state assertion may still be missing
    // (replay after a crash between the two writes). Idempotent either way.
    writeCandidateState(deps.store, tenantId, incoming, now);
    return 'skipped';
  }

  const decision = await decideCandidate(
    deps,
    incoming,
    candidate,
    {
      existing: deps.store.episodeById(tenantId, candidate.episodeId)?.content ?? undefined,
      incoming: episode.content ?? undefined,
    },
    parent,
  );
  const committed = commitCandidateDecision(
    deps.store,
    tenantId,
    subjectId,
    incoming,
    candidate,
    decision,
    {
      now,
      report,
    },
  );
  // State follows the judge's verdict, never precedes it: a `review`
  // outcome (uncertain verdict, unreadable answer, judge-throw, weak-vs-
  // strong gate) is precisely "not decided", and writing state there would
  // let an undecided candidate retire the previous value at equal
  // authority. Accepted/superseded write; review leaves state untouched
  // until the owner resolves the conflict.
  if (committed.category !== 'review') {
    writeCandidateState(deps.store, tenantId, incoming, now);
  }
  return 'added';
}

/**
 * What the judge thinks, without writing anything. Async (it calls the
 * model) and side-effect-free except for its own span, so both producers —
 * the episode loop and the proposal reconciler — can share it while keeping
 * their own commit boundaries: the episode path commits bare, the proposal
 * path commits belief and outcome atomically.
 */
type CandidateDecision =
  | { kind: 'judge-throw'; failure: string }
  | { kind: 'judged'; verdict: JudgeOutcome };

/**
 * Provider exception messages are untrusted wire text and may echo credentials
 * or private response bodies. Keep only a closed failure class and a validated
 * HTTP status in durable memory, proposal output, and traces.
 */
function describeJudgeTransportFailure(error: unknown): string {
  if (error instanceof ProviderError) {
    const status = error.status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
      return `errore provider HTTP ${status}`;
    }
    return 'errore provider';
  }
  if (error instanceof ProviderStreamError) return 'errore stream provider';
  if (error instanceof Error && error.name === 'AbortError') return 'timeout provider';
  return 'errore di trasporto provider';
}

async function decideCandidate(
  deps: IngestDeps,
  incoming: IncomingCandidate,
  candidate: Fact,
  evidence: { existing?: string | undefined; incoming?: string | undefined },
  parent: SpanHandle | undefined,
): Promise<CandidateDecision> {
  let verdict: JudgeOutcome;
  const judgeSpan = deps.tracer.start(
    'muffin.chat_call',
    { [ATTR.operationName]: 'memory.judge', [ATTR.requestModel]: deps.model },
    parent,
  );
  try {
    verdict = await judgeContradiction(deps.provider, deps.model, {
      subject: incoming.subject,
      predicate: incoming.predicate,
      existing: candidate,
      incoming: { object: incoming.object, validFrom: incoming.validFrom },
      evidence,
    });
    judgeSpan.setAttributes({
      'muffin.memory.verdict': verdict.verdict,
      'muffin.memory.judge_confidence': verdict.confidence,
      // The same three attribute names the loop's own `muffin.chat_call` sets,
      // because this span carries that same name and a reader cannot be
      // expected to know which of the two produced it. Without them a judged
      // step showed a duration and a model and no tokens, which on a per-step
      // view reads as *free* rather than as *unrecorded* — the spend was
      // always billed (`agent/providers/light-lane.ts`), only invisible.
      [ATTR.usageInputTokens]: verdict.usage.inputTokens,
      [ATTR.usageOutputTokens]: verdict.usage.outputTokens,
      [ATTR.cacheReadTokens]: verdict.usage.cacheReadTokens,
    });
    judgeSpan.end();
  } catch (error) {
    const failure = describeJudgeTransportFailure(error);
    judgeSpan.end({ error: failure });
    return { kind: 'judge-throw', failure };
  }
  return { kind: 'judged', verdict };
}

/**
 * Applies a judged decision: the belief write plus its contradiction
 * handling, synchronously, so a caller can wrap it in a transaction. Returns
 * the committed fact and the ADR-0051 outcome category — the episode path
 * folds every category into 'added', the proposal path records it.
 */
function commitCandidateDecision(
  store: MemoryStore,
  tenantId: string,
  subjectId: number,
  incoming: IncomingCandidate,
  candidate: Fact,
  decision: CandidateDecision,
  opts: { now: Date; report: IngestReport },
): { factId: number; category: 'accepted' | 'superseded' | 'review'; detail: string | null } {
  const { now, report } = opts;

  if (decision.kind === 'judge-throw') {
    // A broken judge must not be able to retire a belief — same rule as the
    // low-confidence branch below. The candidate may still be kept beside the
    // existing fact, but that is an unresolved conflict, never an accepted
    // belief: a transport/auth/5xx failure did not make a semantic decision.
    const detail =
      `giudice non raggiungibile su ${incoming.subject}/${incoming.predicate}: ` +
      `${decision.failure} (dettagli omessi) — tengo entrambi i valori; serve una revisione.`;
    report.errors.push(detail);
    const factId = insertCandidateFact(store, tenantId, subjectId, incoming, now);
    report.needsReview.push({
      subject: incoming.subject,
      predicate: incoming.predicate,
      existing: candidate.objectValue ?? candidate.objectName ?? '',
      incoming: incoming.object,
      why: detail,
    });
    store.recordReview({
      tenantId,
      // The owner can resolve this unanswered conflict through the existing
      // `memory review keep` path; the transport failure remains in its safe
      // detail instead of making the question un-actionable as a pipeline error.
      kind: 'contradiction',
      subject: incoming.subject,
      predicate: incoming.predicate,
      existingFactId: candidate.id,
      incomingFactId: factId,
      detail,
      createdAt: now.toISOString(),
    });
    return { factId, category: 'review', detail };
  }

  const verdict = decision.verdict;
  const newId = insertCandidateFact(store, tenantId, subjectId, incoming, now);

  let detail: string | null = verdict.reasoning;
  // A judge whose answer could not be turned into a verdict at all reads as
  // `coexist` with zero confidence. The outcome is the safe one, but it is
  // not a decision, and letting it look like one — a durable row that says
  // only "tengo entrambi i valori" — is how "the memory just accumulates"
  // becomes something nobody can explain months later. This is what an
  // owner running a real install saw three times in a row on 2026-08-16,
  // for a light model that had answered but not in a shape the schema could
  // read, with the row itself unable to say which of three problems it was.
  //
  // Keyed on `verdict.failure`, not on `confidence === 0`: a legitimately
  // parsed `supersede` can itself carry confidence 0 (the model is allowed
  // to say so), and that case is the threshold downgrade inside
  // `judgeContradiction` — a considered `review`, not a failure to read the
  // answer. The old condition could not tell the two apart and would run
  // both this block and the `case 'review'` branch below for the same
  // candidate, writing two review rows for one judge call.
  if (verdict.failure) {
    const reason = describeFailureReason(verdict.failure.reason);
    report.judgeUnavailable.push({
      subject: incoming.subject,
      predicate: incoming.predicate,
      reason,
    });
    const reviewDetail =
      `giudice non disponibile su ${incoming.subject}/${incoming.predicate}: tengo entrambi i valori [${reason}]\n` +
      `risposta grezza: ${verdict.failure.rawResponse || '(vuota)'}`;
    // The terminal prints both the actionable conflict (`needsReview`) and
    // one grouped judge-failure summary. Keep the per-candidate line useful
    // without repeating that summary's stable phrase; the durable review row
    // above still preserves the full typed detail.
    const headline = `risposta del giudice non interpretabile [${reason}]: tengo entrambi i valori`;
    detail = headline;
    report.needsReview.push({
      subject: incoming.subject,
      predicate: incoming.predicate,
      existing: candidate.objectValue ?? candidate.objectName ?? '',
      incoming: incoming.object,
      // `muffin memory extract` prints this per-candidate report beside the
      // grouped judge summary. Keep the raw model response in the durable row
      // for explicit `review --verbose`, not in the round report.
      why: headline,
    });
    store.recordReview({
      tenantId,
      // A response the judge could not read is not a pipeline-only error:
      // both facts remain active and the owner must be able to resolve them
      // through the same `memory review keep` path as every other conflict.
      kind: 'contradiction',
      subject: incoming.subject,
      predicate: incoming.predicate,
      existingFactId: candidate.id,
      incomingFactId: newId,
      // `muffin memory review` shows the typed reason by default and reveals
      // the sanitized raw response only with `--verbose`.
      detail: reviewDetail,
      createdAt: now.toISOString(),
    });
  }

  // An owner-authored successor may retain the old pin. The old row's pin
  // does not establish the new tuple's assertion or trust: apply the same
  // incoming provenance conditions as addFact, including on judge supersedes.
  const carryPin = (): void => {
    if (candidate.pinned === 1 && incoming.trustTier === 0 && incoming.origin === 'said') {
      store.setPinned(tenantId, newId, true);
    }
  };

  // Authority gate (#1304): the judge decides semantics, code decides
  // whether a weaker source may retire a stronger belief. A weak incoming
  // (forwarded or imported at a worse trust tier) against a strong active
  // fact never supersedes: both stay, the conflict is durable and visible,
  // and the owner resolves it. Removing this block is the falsifier for
  // done (e) — a tier-2 forward would retire an owner-said fact on a
  // confident judge verdict alone. Tier is the discriminator, not the
  // producer: agent inference inside a clean tier-0 owner turn correcting
  // a said fact is the ordinary correction path, and taint raises its tier
  // when the turn was not clean.
  const weakAgainstStrong = incoming.trustTier > candidate.trustTier;
  if (
    (verdict.verdict === 'supersede' || verdict.verdict === 'temporal_scope') &&
    weakAgainstStrong &&
    factAuthority(incoming.origin, incoming.trustTier) <
      factAuthority(candidate.origin, candidate.trustTier)
  ) {
    const gateDetail =
      `fonte più debole (${incoming.origin}, tier ${incoming.trustTier}) contro credenza ` +
      `più forte (${candidate.origin}, tier ${candidate.trustTier}) su ` +
      `${incoming.subject}/${incoming.predicate}: tengo entrambi i valori, serve revisione.`;
    report.needsReview.push({
      subject: incoming.subject,
      predicate: incoming.predicate,
      existing: candidate.objectValue ?? candidate.objectName ?? '',
      incoming: incoming.object,
      why: gateDetail,
    });
    store.recordReview({
      tenantId,
      kind: 'contradiction',
      subject: incoming.subject,
      predicate: incoming.predicate,
      existingFactId: candidate.id,
      incomingFactId: newId,
      detail: gateDetail,
      createdAt: now.toISOString(),
    });
    return { factId: newId, category: 'review', detail: gateDetail };
  }

  switch (verdict.verdict) {
    case 'supersede':
      store.supersede(tenantId, candidate.id, newId, now.toISOString());
      report.superseded += 1;
      carryPin();
      return { factId: newId, category: 'superseded', detail };
    case 'temporal_scope':
      store.supersede(
        tenantId,
        candidate.id,
        newId,
        now.toISOString(),
        verdict.oldValidTo ?? incoming.validFrom ?? now.toISOString(),
      );
      report.superseded += 1;
      carryPin();
      return { factId: newId, category: 'superseded', detail };
    case 'review':
      // Both stay. The owner is told, rather than the system choosing quietly
      // — and told durably: `recordReview` is what keeps this outcome from
      // disappearing into a stderr nobody reads once a scheduler, not a human
      // at a terminal, is what calls `ingestPending`.
      report.needsReview.push({
        subject: incoming.subject,
        predicate: incoming.predicate,
        existing: candidate.objectValue ?? candidate.objectName ?? '',
        incoming: incoming.object,
        why: verdict.reasoning,
      });
      store.recordReview({
        tenantId,
        kind: 'contradiction',
        subject: incoming.subject,
        predicate: incoming.predicate,
        existingFactId: candidate.id,
        incomingFactId: newId,
        detail: verdict.reasoning,
        createdAt: now.toISOString(),
      });
      return { factId: newId, category: 'review', detail };
    case 'coexist':
      // An unreadable judge (`verdict.failure`) is not a decision to coexist
      // with — it is a decision the system could not read, and the proposal
      // path records it as `review` rather than a quiet accept.
      return verdict.failure
        ? { factId: newId, category: 'review', detail }
        : { factId: newId, category: 'accepted', detail };
  }
}

/**
 * The canonical reconciliation entry point for staged proposals (ADR-0051:
 * many producers, one semantic writer).
 *
 * This is the only path that turns a `memory_proposals` row into a belief.
 * It runs the same decide/commit core as the episode loop above — same
 * duplicate check, same judge, same supersede/review handling — and commits
 * the belief writes together with the proposal's outcome in one transaction:
 * a crash between the two leaves a pending proposal and no belief (retried
 * cleanly), never a belief without an outcome or an outcome without its
 * belief.
 *
 * Idempotent twice over: an already-reconciled proposal returns its recorded
 * outcome without writing, and the in-transaction re-read means a retried
 * commit after a crash adopts the first commit's belief instead of writing a
 * second one. Exactly one belief per accepted proposal.
 */
export type ProposalReconcileResult = {
  proposalId: number;
  status: ProposalStatus;
  factIds: number[];
  report: IngestReport;
};

function blankIngestReport(tenantId: string): IngestReport {
  return {
    tenantId,
    fetched: 0,
    marked: 0,
    episodes: 0,
    factsAdded: 0,
    rejected: 0,
    superseded: 0,
    skippedAgentOutput: 0,
    skippedDocuments: 0,
    skippedEmpty: 0,
    indexed: 0,
    forgottenRequestChunks: 0,
    busy: false,
    needsReview: [],
    errors: [],
    judgeUnavailable: [],
    proposalsReconciled: 0,
    proposalPageFull: false,
  };
}

/**
 * Takes the lane lock, like `retireBeliefs` below: a consolidation batch and
 * an intentional reconcile must never interleave on the same rows.
 */
export async function reconcileProposal(
  deps: IngestDeps,
  tenantId: string,
  proposalId: number,
  opts: { at?: Date; report?: IngestReport } = {},
): Promise<ProposalReconcileResult> {
  const at = opts.at ?? deps.now?.() ?? new Date();
  const claim = deps.store.acquireIngestLock(at);
  if ('held' in claim) {
    throw new Error(`memoria occupata (${claim.held}): ${claim.remedy}`);
  }
  try {
    const out = await reconcileProposalLocked(
      deps,
      tenantId,
      proposalId,
      at,
      undefined,
      opts.report,
    );
    if (out.status === 'accepted' || out.status === 'superseded' || out.status === 'review') {
      out.report.factsAdded += 1;
    }
    return out;
  } finally {
    claim.release();
  }
}

/**
 * Drains the staged queue through the canonical reconciler — what a fresh
 * boot runs after a kill between propose and reconcile, and what the tool
 * falls back to when its inline attempt meets a held lock.
 */
export async function reconcilePendingProposals(
  deps: IngestDeps,
  tenantId: string,
  opts: { limit?: number; at?: Date; report?: IngestReport } = {},
): Promise<{ reconciled: number; results: ProposalReconcileResult[]; report: IngestReport }> {
  const at = opts.at ?? deps.now?.() ?? new Date();
  const claim = deps.store.acquireIngestLock(at);
  if ('held' in claim) {
    throw new Error(`memoria occupata (${claim.held}): ${claim.remedy}`);
  }
  try {
    const report = opts.report ?? blankIngestReport(tenantId);
    const staged = deps.store.pendingProposals(tenantId, opts.limit ?? PROPOSAL_DRAIN_LIMIT);
    const results: ProposalReconcileResult[] = [];
    for (const proposal of staged) {
      const out = await reconcileProposalLocked(deps, tenantId, proposal.id, at, undefined, report);
      report.proposalsReconciled = (report.proposalsReconciled ?? 0) + 1;
      if (out.status === 'accepted' || out.status === 'superseded' || out.status === 'review') {
        report.factsAdded += 1;
      }
      results.push(out);
    }
    return { reconciled: results.length, results, report };
  } finally {
    claim.release();
  }
}

/**
 * The lock-held half. `ingestPending`'s proposal drain calls this directly —
 * the batch already holds the lane — while `reconcileProposal` and
 * `reconcilePendingProposals` take the lock first. Never called without one
 * of the two holding it.
 */
export async function reconcileProposalLocked(
  deps: IngestDeps,
  tenantId: string,
  proposalId: number,
  now: Date,
  parent?: SpanHandle,
  report?: IngestReport,
): Promise<ProposalReconcileResult> {
  const rep = report ?? blankIngestReport(tenantId);
  const at = now.toISOString();
  const proposal = deps.store.proposalById(tenantId, proposalId);
  if (!proposal) {
    throw new Error(`nessuna proposta #${proposalId} in questa memoria.`);
  }
  // Already reconciled: return the recorded outcome, write nothing. This is
  // what makes a retried tool call and a post-crash drain converge instead
  // of doubling the belief.
  if (proposal.status !== 'pending') {
    return {
      proposalId,
      status: proposal.status as ProposalStatus,
      factIds: proposal.resultingFactIds,
      report: rep,
    };
  }

  // An empty candidate and withdrawn evidence never reach the judge: there is
  // nothing to reconcile, and staging that as a belief would invent one.
  if (proposal.objectValue.trim() === '') {
    deps.store.resolveProposal(tenantId, proposalId, {
      status: 'rejected',
      factIds: [],
      detail: 'candidato vuoto: niente da ricordare.',
      decidedAt: at,
    });
    return { proposalId, status: 'rejected', factIds: [], report: rep };
  }
  const withdrawn = deps.store.withdrawnEpisodes(tenantId, proposal.sourceEpisodeIds);
  const usable = proposal.sourceEpisodeIds.filter((id) => !withdrawn.includes(id));
  // Legacy owner proposals did not preserve which source carried the instruction.
  // Do not guess that an additional citation authorizes the change.
  const ownerIngress = proposal.ownerIngressEpisodeId;
  const missingOwnerIngress = proposal.producer === 'owner-stated' && ownerIngress === null;
  if (
    missingOwnerIngress ||
    usable.length === 0 ||
    (ownerIngress !== null && !usable.includes(ownerIngress))
  ) {
    const detail = missingOwnerIngress
      ? 'La proposta precedente non identifica la richiesta originale. Se è ancora valida, ripeti la richiesta.'
      : `evidenza ritirata prima della riconciliazione (episodi ${withdrawn.join(', ')}).`;
    deps.store.resolveProposal(tenantId, proposalId, {
      status: 'rejected',
      factIds: [],
      detail,
      decidedAt: at,
    });
    return { proposalId, status: 'rejected', factIds: [], report: rep };
  }
  const withdrawalNote =
    withdrawn.length > 0 ? ` [evidenza ritirata: episodi ${withdrawn.join(', ')}]` : '';

  const subjectId = deps.store.upsertEntity(tenantId, proposal.subject, proposal.subjectKind, at);
  const incoming: IncomingCandidate = {
    subject: proposal.subject,
    predicate: proposal.predicate,
    object: proposal.objectValue,
    validFrom: proposal.validFrom,
    confidence: proposal.confidence,
    importance: proposal.importance,
    pinnedRequest: proposal.pinnedRequest,
    // The tier the evidence had when staged — re-reading it here would let a
    // re-tiered episode wash the proposal's taint after the fact.
    trustTier: proposal.trustTier,
    origin: proposal.origin,
    producer: proposal.producer as IncomingCandidate['producer'],
    episodeId: ownerIngress ?? usable[0]!,
    state: proposalStateRouting(proposal, usable),
  };

  const existing = deps.store.activeFacts(tenantId, subjectId, proposal.predicate);
  // The belief and its outcome commit together, and the pending re-check
  // inside the transaction is what a post-crash retry meets: if the first
  // attempt's commit already landed, this one adopts it instead of writing
  // a second belief for the same intent.
  const committed = deps.store.transact(() => {
    const fresh = deps.store.proposalById(tenantId, proposalId);
    if (!fresh || fresh.status !== 'pending') {
      return {
        raced: true as const,
        status: fresh?.status as ProposalStatus | undefined,
        factIds: fresh?.resultingFactIds ?? [],
      };
    }
    if (existing.length === 0) {
      const factId = insertCandidateFact(deps.store, tenantId, subjectId, incoming, now);
      writeCandidateState(deps.store, tenantId, incoming, now);
      deps.store.resolveProposal(tenantId, proposalId, {
        status: 'accepted',
        factIds: [factId],
        detail: `nessuna credenza esistente: inserita.${withdrawalNote}`,
        decidedAt: at,
      });
      return { raced: false as const, status: 'accepted' as const, factIds: [factId] };
    }
    const candidate = [...existing].sort(
      (a, b) => b.recordedAt.localeCompare(a.recordedAt) || b.id - a.id,
    )[0]!;
    if (
      (candidate.objectValue ?? candidate.objectName ?? '').toLowerCase() ===
      incoming.object.toLowerCase()
    ) {
      writeCandidateState(deps.store, tenantId, incoming, now);
      deps.store.resolveProposal(tenantId, proposalId, {
        status: 'merged',
        factIds: [candidate.id],
        detail: `già creduto (#${candidate.id}): nessuna riga nuova.${withdrawalNote}`,
        decidedAt: at,
      });
      return { raced: false as const, status: 'merged' as const, factIds: [candidate.id] };
    }
    // The judge is awaited BEFORE the transaction — better-sqlite3 rejects an
    // async transaction function — so the commit below is purely synchronous.
    // A crash between the verdict and this commit leaves the proposal pending
    // with nothing written: the retry re-judges (one wasted call, never a
    // lost or doubled belief), which is decision #2 of the 2026-08-13
    // research doc, at-least-once, applied to the proposal lane.
    return { raced: false as const, status: null as null, factIds: [] as number[], candidate };
  });

  if (committed.raced) {
    return {
      proposalId,
      status: committed.status ?? 'rejected',
      factIds: committed.factIds,
      report: rep,
    };
  }
  if (committed.status !== null) {
    return { proposalId, status: committed.status, factIds: committed.factIds, report: rep };
  }

  // Judged path: the lane keeps the candidate graph stable while the judge
  // is awaited. Duplicate proposal retries may still raise the persisted
  // provenance tier outside that lane, so the final transaction adopts the
  // latest tier before it writes a fact.
  const decision = await decideCandidate(
    deps,
    incoming,
    committed.candidate,
    {
      existing:
        deps.store.episodeById(tenantId, committed.candidate.episodeId)?.content ?? undefined,
      incoming: proposal.content,
    },
    parent,
  );
  const judged = deps.store.transact(() => {
    const fresh = deps.store.proposalById(tenantId, proposalId);
    if (!fresh || fresh.status !== 'pending') {
      return {
        raced: true as const,
        status: fresh?.status as ProposalStatus | undefined,
        factIds: fresh?.resultingFactIds ?? [],
      };
    }
    const finalIncoming =
      fresh.trustTier > incoming.trustTier ? { ...incoming, trustTier: fresh.trustTier } : incoming;
    const out = commitCandidateDecision(
      deps.store,
      tenantId,
      subjectId,
      finalIncoming,
      committed.candidate,
      decision,
      {
        now,
        report: rep,
      },
    );
    // Same verdict gate as the extraction path: `review` (including
    // judge-throw) writes no state, so an undecided proposal cannot retire
    // the previous value at equal authority.
    if (out.category !== 'review') {
      writeCandidateState(deps.store, tenantId, finalIncoming, now);
    }
    const detail =
      out.detail === null ? withdrawalNote.trim() || null : `${out.detail}${withdrawalNote}`;
    deps.store.resolveProposal(tenantId, proposalId, {
      status: out.category,
      factIds: [out.factId],
      detail,
      decidedAt: at,
    });
    return { raced: false as const, status: out.category, factIds: [out.factId] };
  });
  if (judged.raced) {
    return {
      proposalId,
      status: judged.status ?? 'rejected',
      factIds: judged.factIds,
      report: rep,
    };
  }
  return { proposalId, status: judged.status, factIds: judged.factIds, report: rep };
}

/**
 * «Dimentica X» — the owner's retirement of a belief, through the one writer.
 *
 * ADR-0051: many producers, one semantic writer. This is that writer's door
 * for a retirement request: it takes the same `IngestLock` the extractor
 * takes, so a consolidation run and a forget cannot interleave on the same
 * rows, and it closes beliefs the way `supersede` closes them — `expired_at`,
 * `valid_to` — but with no successor and a `retired_reason` naming the request.
 * Episodes go through D11's `superseded_at`: excluded from FTS, vectors and the
 * vault listing, never deleted. Evidence stays; normal recall stops using it;
 * `--history` and `memory why` still show provenance and the retirement.
 *
 * The caller names ids, never a query (`docs/evidence/dimentica-2026-09-08.md`:
 * LangMem deletes by exact id for the same reason): retiring "whatever matched"
 * is how the wrong memory disappears. Only what actually changed is reported,
 * so the confirmation the owner receives is the durable result, not the
 * intention.
 *
 * State assertions sourced from the forgotten evidence retire with it
 * (reason `revocation`, history kept): forgetting the fact/episode that
 * said "sono a Milano" while compiled state keeps projecting Milano into
 * every owner turn would make the forget a lie at the exact surface the
 * owner reads. The intersection is over provenance — the named episodes
 * plus the source episode of each named fact this tenant owns.
 */
export function retireBeliefs(
  store: MemoryStore,
  tenantId: string,
  input: { factIds: number[]; episodeIds: number[]; at: Date; reason: string },
): { facts: number[]; episodes: number[]; stateAssertions: number[] } {
  const claim = store.acquireIngestLock(input.at);
  if ('held' in claim) {
    throw new Error(`memoria occupata (${claim.held}): ${claim.remedy}`);
  }
  try {
    const at = input.at.toISOString();
    // Provenance of the named facts, read before retiring them: a fact's
    // source episode is what its state assertions cite.
    const factEpisodeIds = input.factIds.flatMap((id) => {
      const fact = store.factById(tenantId, id);
      return fact === null ? [] : [fact.episodeId];
    });
    const facts = store.retireFacts(tenantId, input.factIds, at, input.reason);
    // Only episodes this tenant owns: `episodeWindow` answers null for a
    // foreign or unknown id, and `supersedeEpisodes` guards the tenant again.
    const episodes = input.episodeIds.filter((id) => store.episodeWindow(tenantId, id) !== null);
    if (episodes.length > 0) store.supersedeEpisodes(tenantId, episodes, at);
    const stateAssertions = store.state.retireBySourceEpisodes(
      tenantId,
      [...episodes, ...factEpisodeIds],
      input.at,
    );
    return { facts, episodes, stateAssertions };
  } finally {
    claim.release();
  }
}
