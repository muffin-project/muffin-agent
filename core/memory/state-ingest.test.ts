import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { ChatCall, ChatResult, Provider } from '../../agent/providers/types.js';
import { projectState } from '../state/project.js';
import { JsonlExporter, SimpleTracer } from '../tracing/tracer.js';
import { ingestPending, reconcileProposal, retireBeliefs } from './ingest.js';
import { resolveContradiction } from './maintenance.js';
import { proposeMemoryRecord } from './proposals.js';
import { MemoryStore } from './store.js';

/**
 * Slice 1 (#1304) writer wiring: extraction and proposals route dimensioned
 * candidates into `state_assertions` through the one semantic writer, and
 * the authority gate stops a weak source retiring a strong belief.
 *
 * Falsifiers: remove the dimension routing in `ingest.ts` and the first
 * test goes red (fact exists, state does not); remove the authority gate in
 * `commitCandidateDecision` and the third goes red (the forwarded claim
 * retires the owner-said fact on the judge's word alone).
 */

class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  private i = 0;
  constructor(private readonly replies: string[]) {}
  async chat(_request?: ChatCall): Promise<ChatResult> {
    const text = this.replies[this.i++] ?? '{"facts":[]}';
    return {
      text,
      toolCalls: [],
      stopReason: 'end',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'test',
    };
  }
}

const HOST = 'host';
const NOW = new Date('2026-12-29T10:00:00.000Z');

function harness(replies: string[]) {
  const store = new MemoryStore(new DatabaseCtor(':memory:'));
  const home = mkdtempSync(join(tmpdir(), 'muffin-state-ingest-'));
  return {
    store,
    deps: {
      store,
      provider: new Scripted(replies),
      model: 'test-light',
      tracer: new SimpleTracer(new JsonlExporter(home)),
      now: () => NOW,
    },
  };
}

const episode = (s: MemoryStore, content: string, tier: 0 | 1 | 2 | 3 = 0) =>
  s.addEpisode({
    tenantId: HOST,
    connector: 'cli',
    threadKey: 't',
    role: 'user',
    kind: 'message',
    content,
    trustTier: tier,
    createdAt: NOW.toISOString(),
  });

const extraction = (item: Record<string, unknown>) => JSON.stringify({ facts: [item] });
const baseFact = {
  subject: 'owner',
  subjectKind: 'person',
  validFrom: null,
  confidence: 0.9,
  matters: true,
  charged: false,
};

describe('state routing through the semantic writer', () => {
  it('(a) a stated commitment becomes compiled state, source said, with provenance', async () => {
    const { store, deps } = harness([
      extraction({
        ...baseFact,
        predicate: 'has_exam',
        object: 'esame di analisi domani',
        dimension: 'commitments',
        stateLabel: 'esame di analisi',
        stateDetail: 'domani',
      }),
    ]);
    const ep = episode(store, 'domani ho l’esame di analisi');
    await ingestPending(deps, HOST);

    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    const commitments = projected.dimensions.find((d) => d.dimension === 'commitments');
    expect(commitments?.value.label).toBe('esame di analisi');
    expect(commitments?.sourceKind).toBe('said');
    expect(store.state.activeAssertions(HOST)[0]?.sourceEpisodeIds).toEqual([ep]);
  });

  it('(c) owner correction retires the state assertion, history interrogable', async () => {
    const { store, deps } = harness([
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Milano',
        dimension: 'place',
        stateLabel: 'Milano',
      }),
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Cagliari',
        dimension: 'place',
        stateLabel: 'Cagliari',
      }),
      // Judge for the durable fact pair; state revision is authority code.
      JSON.stringify({ reasoning: 'correzione', verdict: 'supersede', confidence: 0.95 }),
    ]);
    episode(store, 'sono a Milano');
    await ingestPending(deps, HOST);
    episode(store, 'no, sono a Cagliari');
    await ingestPending(deps, HOST);

    const history = store.state.history(HOST);
    expect(history).toHaveLength(2);
    expect(history[0]?.supersededAt).not.toBeNull();
    expect(history[0]?.supersededBy).toBe(history[1]?.id);
    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    expect(projected.dimensions.find((d) => d.dimension === 'place')?.value.label).toBe('Cagliari');
  });

  it('(e) a forwarded weak claim cannot retire an owner-said fact, even if the judge says supersede', async () => {
    const { store, deps } = harness([
      extraction({ ...baseFact, predicate: 'accountant', object: 'Lucia' }),
      JSON.stringify({ reasoning: 'cambio', verdict: 'supersede', confidence: 0.99 }),
    ]);
    const owner = store.upsertEntity(HOST, 'owner', 'person', NOW.toISOString());
    const saidEpisode = episode(store, 'il mio commercialista è Marco');
    const strong = store.addFact({
      tenantId: HOST,
      subjectId: owner,
      predicate: 'accountant',
      objectValue: 'Marco',
      episodeId: saidEpisode,
      trustTier: 0,
      confidence: 0.9,
      origin: 'said',
      extractionV: 1,
      recordedAt: NOW.toISOString(),
    });
    store.markExtracted(HOST, [saidEpisode], 99);
    // Forwarded third-party content enters at tier 2.
    episode(store, 'inoltro: il commercialista ora è Lucia', 2);
    const report = await ingestPending(deps, HOST);

    const active = store.activeFacts(HOST, owner, 'accountant');
    expect(active.map((f) => f.id)).toContain(strong);
    expect(active.find((f) => f.id === strong)?.expiredAt).toBeNull();
    expect(report.needsReview.length).toBeGreaterThan(0);
    expect(report.superseded).toBe(0);
  });

  it('(b) agent-inference dimensioned proposal lands as intuited, never said', async () => {
    const { store, deps } = harness([]);
    const ep = episode(store, 'che giornata lunga');
    const { id } = proposeMemoryRecord(store, {
      tenantId: HOST,
      subject: 'owner',
      predicate: 'inner_state',
      object: 'tired',
      producer: 'agent-inference',
      sourceEpisodeIds: [ep],
      content: 'owner inner_state tired',
      confidence: 0.8,
      dimension: 'inner_state',
      stateValue: { label: 'tired' },
    });
    await reconcileProposal(deps, HOST, id, { at: NOW });
    const [assertion] = store.state.activeAssertions(HOST);
    expect(assertion?.dimension).toBe('inner_state');
    expect(assertion?.sourceKind).toBe('intuited');
    expect(assertion?.assertedBy).toBe('muffin');
  });

  it('extraction from a tier-2 episode is read, never marked said by the owner', async () => {
    const { store, deps } = harness([
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Milano',
        dimension: 'place',
        stateLabel: 'Milano',
      }),
    ]);
    // Forwarded third-party words at tier 2: the owner did not say this.
    episode(store, 'inoltro: sono a Milano', 2);
    await ingestPending(deps, HOST);
    const [assertion] = store.state.activeAssertions(HOST);
    expect(assertion?.value.label).toBe('Milano');
    expect(assertion?.sourceKind).toBe('read');
    expect(assertion?.assertedBy).not.toBe('owner');
    expect(assertion?.trustTier).toBe(2);
  });

  it('judge review verdict does not retire the previous state', async () => {
    const { store, deps } = harness([
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Milano',
        dimension: 'place',
        stateLabel: 'Milano',
      }),
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Cagliari',
        dimension: 'place',
        stateLabel: 'Cagliari',
      }),
      JSON.stringify({ reasoning: 'incerto', verdict: 'review', confidence: 0.4 }),
    ]);
    episode(store, 'sono a Milano');
    await ingestPending(deps, HOST);
    episode(store, 'forse Cagliari');
    await ingestPending(deps, HOST);

    const active = store.state.activeAssertions(HOST);
    expect(active.map((a) => a.value.label)).toEqual(['Milano']);
    const projected = projectState(active, {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    expect(projected.dimensions.find((d) => d.dimension === 'place')?.value.label).toBe('Milano');
  });

  it('judge-throw on a proposal does not retire the previous state', async () => {
    const store = new MemoryStore(new DatabaseCtor(':memory:'));
    const home = mkdtempSync(join(tmpdir(), 'muffin-state-ingest-'));
    const deps = {
      store,
      provider: {
        kind: 'openai-compat' as const,
        async chat(): Promise<ChatResult> {
          throw new Error('provider 503');
        },
      },
      model: 'test-light',
      tracer: new SimpleTracer(new JsonlExporter(home)),
      now: () => NOW,
    };
    const owner = store.upsertEntity(HOST, 'owner', 'person', NOW.toISOString());
    const epMilano = episode(store, 'sono a Milano');
    store.addFact({
      tenantId: HOST,
      subjectId: owner,
      predicate: 'is_in',
      objectValue: 'Milano',
      episodeId: epMilano,
      trustTier: 0,
      confidence: 0.9,
      origin: 'said',
      extractionV: 1,
      recordedAt: NOW.toISOString(),
    });
    store.state.assertState(
      {
        tenantId: HOST,
        subject: 'owner',
        dimension: 'place',
        value: { label: 'Milano' },
        sourceKind: 'said',
        sourceEpisodeIds: [epMilano],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
    const epCagliari = episode(store, 'sono a Cagliari');
    const { id } = proposeMemoryRecord(store, {
      tenantId: HOST,
      subject: 'owner',
      predicate: 'is_in',
      object: 'Cagliari',
      producer: 'owner-stated',
      sourceEpisodeIds: [epCagliari],
      ownerIngressEpisodeId: epCagliari,
      content: 'sono a Cagliari',
      confidence: 0.9,
      dimension: 'place',
      stateValue: { label: 'Cagliari' },
    });
    const out = await reconcileProposal(deps, HOST, id, { at: NOW });
    expect(out.status).toBe('review');
    expect(store.state.activeAssertions(HOST).map((a) => a.value.label)).toEqual(['Milano']);
  });

  it('forget retires state assertions sourced from the retired fact/episode, history kept', async () => {
    const { store, deps } = harness([
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Milano',
        dimension: 'place',
        stateLabel: 'Milano',
      }),
    ]);
    const ep = episode(store, 'sono a Milano');
    await ingestPending(deps, HOST);
    const owner = store.findEntity(HOST, 'owner')!;
    const [fact] = store.activeFacts(HOST, owner, 'is_in');
    expect(store.state.activeAssertions(HOST)).toHaveLength(1);

    const out = retireBeliefs(store, HOST, {
      factIds: [fact!.id],
      episodeIds: [],
      at: NOW,
      reason: 'richiesta diretta dell’owner',
    });
    expect(out.facts).toEqual([fact!.id]);
    expect(store.state.activeAssertions(HOST)).toEqual([]);
    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    expect(projected.dimensions).toEqual([]);
    const history = store.state.history(HOST);
    expect(history).toHaveLength(1);
    expect(history[0]?.supersededAt).not.toBeNull();
    expect(history[0]?.supersedeReason).toBe('revocation');
    expect(history[0]?.sourceEpisodeIds).toEqual([ep]);
  });

  it('forget by episode alone also retires its state, unrelated state survives', () => {
    const { store } = harness([]);
    const epForgotten = episode(store, 'sono a Milano');
    const epKept = episode(store, 'domani ho l’esame');
    store.state.assertState(
      {
        tenantId: HOST,
        subject: 'owner',
        dimension: 'place',
        value: { label: 'Milano' },
        sourceKind: 'said',
        sourceEpisodeIds: [epForgotten],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
    store.state.assertState(
      {
        tenantId: HOST,
        subject: 'owner',
        dimension: 'commitments',
        value: { label: 'esame' },
        sourceKind: 'said',
        sourceEpisodeIds: [epKept],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
    retireBeliefs(store, HOST, {
      factIds: [],
      episodeIds: [epForgotten],
      at: NOW,
      reason: 'richiesta diretta dell’owner',
    });
    expect(store.state.activeAssertions(HOST).map((a) => a.dimension)).toEqual(['commitments']);
    expect(store.state.history(HOST)).toHaveLength(2);
  });

  it('resolving a review for the incoming proposal applies its held state', async () => {
    const { store, deps } = harness([
      JSON.stringify({ reasoning: 'incerto', verdict: 'review', confidence: 0.4 }),
    ]);
    const owner = store.upsertEntity(HOST, 'owner', 'person', NOW.toISOString());
    const epMilano = episode(store, 'sono a Milano');
    const milanoFact = store.addFact({
      tenantId: HOST,
      subjectId: owner,
      predicate: 'is_in',
      objectValue: 'Milano',
      episodeId: epMilano,
      trustTier: 0,
      confidence: 0.9,
      origin: 'said',
      extractionV: 1,
      recordedAt: NOW.toISOString(),
    });
    store.state.assertState(
      {
        tenantId: HOST,
        subject: 'owner',
        dimension: 'place',
        value: { label: 'Milano' },
        sourceKind: 'said',
        sourceEpisodeIds: [epMilano],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
    const epCagliari = episode(store, 'sono a Cagliari');
    const { id } = proposeMemoryRecord(store, {
      tenantId: HOST,
      subject: 'owner',
      predicate: 'is_in',
      object: 'Cagliari',
      producer: 'owner-stated',
      sourceEpisodeIds: [epCagliari],
      ownerIngressEpisodeId: epCagliari,
      content: 'sono a Cagliari',
      confidence: 0.9,
      dimension: 'place',
      stateValue: { label: 'Cagliari' },
    });
    const out = await reconcileProposal(deps, HOST, id, { at: NOW });
    expect(out.status).toBe('review');
    // Held while undecided: compiled state still says Milano.
    expect(store.state.activeAssertions(HOST).map((a) => a.value.label)).toEqual(['Milano']);

    const answered = resolveContradiction(store, HOST, out.factIds[0]!, NOW);
    expect(answered).toHaveLength(1);
    expect(store.factById(HOST, milanoFact)?.expiredAt).not.toBeNull();
    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    const place = projected.dimensions.find((d) => d.dimension === 'place');
    expect(place?.value.label).toBe('Cagliari');
    expect(place?.sourceKind).toBe('said');
    expect(place?.conflicts).toEqual([]);
    const history = store.state.history(HOST);
    expect(history.find((a) => a.value.label === 'Milano')?.supersededAt).not.toBeNull();
  });

  it('resolving for a weak held proposal still retires the strong dropped state', async () => {
    const { store, deps } = harness([
      JSON.stringify({ reasoning: 'incerto', verdict: 'review', confidence: 0.4 }),
    ]);
    const owner = store.upsertEntity(HOST, 'owner', 'person', NOW.toISOString());
    const epMilano = episode(store, 'sono a Milano');
    store.addFact({
      tenantId: HOST,
      subjectId: owner,
      predicate: 'is_in',
      objectValue: 'Milano',
      episodeId: epMilano,
      trustTier: 0,
      confidence: 0.9,
      origin: 'said',
      extractionV: 1,
      recordedAt: NOW.toISOString(),
    });
    store.state.assertState(
      {
        tenantId: HOST,
        subject: 'owner',
        dimension: 'place',
        value: { label: 'Milano' },
        sourceKind: 'said',
        sourceEpisodeIds: [epMilano],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
    const epCagliari = episode(store, 'sono altrove');
    const { id } = proposeMemoryRecord(store, {
      tenantId: HOST,
      subject: 'owner',
      predicate: 'is_in',
      object: 'Cagliari',
      producer: 'owner-stated',
      sourceEpisodeIds: [epCagliari],
      ownerIngressEpisodeId: epCagliari,
      // Label outside the verified wording: held state is intuited, weaker
      // than the said Milano it would have to retire on authority alone.
      content: 'sono altrove',
      confidence: 0.9,
      dimension: 'place',
      stateValue: { label: 'Cagliari' },
    });
    const out = await reconcileProposal(deps, HOST, id, { at: NOW });
    expect(out.status).toBe('review');
    resolveContradiction(store, HOST, out.factIds[0]!, NOW);
    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    const place = projected.dimensions.find((d) => d.dimension === 'place');
    // The owner's resolution is the decision: Cagliari projects (marked
    // intuited, honestly), Milano no longer does.
    expect(place?.value.label).toBe('Cagliari');
    expect(place?.sourceKind).toBe('intuited');
    expect(place?.conflicts).toEqual([]);
  });

  it('resolving a review for the incoming extraction retires the dropped state to unknown', async () => {
    const { store, deps } = harness([
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Milano',
        dimension: 'place',
        stateLabel: 'Milano',
      }),
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Cagliari',
        dimension: 'place',
        stateLabel: 'Cagliari',
      }),
      JSON.stringify({ reasoning: 'incerto', verdict: 'review', confidence: 0.4 }),
    ]);
    episode(store, 'sono a Milano');
    await ingestPending(deps, HOST);
    episode(store, 'forse Cagliari');
    await ingestPending(deps, HOST);
    const owner = store.findEntity(HOST, 'owner')!;
    const facts = store.activeFacts(HOST, owner, 'is_in');
    const cagliari = facts.find((f) => f.objectValue === 'Cagliari')!;
    expect(store.state.activeAssertions(HOST).map((a) => a.value.label)).toEqual(['Milano']);

    resolveContradiction(store, HOST, cagliari.id, NOW);
    // Extraction payload was never persisted, so Cagliari state cannot be
    // applied — but Milano must not keep projecting against the decision.
    // Unknown is honest; wrong is not.
    expect(store.state.activeAssertions(HOST)).toEqual([]);
    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    expect(projected.dimensions.find((d) => d.dimension === 'place')).toBeUndefined();
    const history = store.state.history(HOST);
    expect(history).toHaveLength(1);
    expect(history[0]?.supersededAt).not.toBeNull();
    expect(history[0]?.supersedeReason).toBe('contradiction');
  });

  it('resolving a review for the existing fact keeps its state', async () => {
    const { store, deps } = harness([
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Milano',
        dimension: 'place',
        stateLabel: 'Milano',
      }),
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Cagliari',
        dimension: 'place',
        stateLabel: 'Cagliari',
      }),
      JSON.stringify({ reasoning: 'incerto', verdict: 'review', confidence: 0.4 }),
    ]);
    episode(store, 'sono a Milano');
    await ingestPending(deps, HOST);
    episode(store, 'forse Cagliari');
    await ingestPending(deps, HOST);
    const owner = store.findEntity(HOST, 'owner')!;
    const milano = store.activeFacts(HOST, owner, 'is_in').find((f) => f.objectValue === 'Milano')!;
    resolveContradiction(store, HOST, milano.id, NOW);
    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    expect(projected.dimensions.find((d) => d.dimension === 'place')?.value.label).toBe('Milano');
  });

  it('resolving a held fact that answers two reviews also retires the other-dimension drop', async () => {
    const { store, deps } = harness([
      JSON.stringify({ reasoning: 'incerto', verdict: 'review', confidence: 0.4 }),
    ]);
    const owner = store.upsertEntity(HOST, 'owner', 'person', NOW.toISOString());
    const epMilano = episode(store, 'sono a Milano');
    store.addFact({
      tenantId: HOST,
      subjectId: owner,
      predicate: 'is_in',
      objectValue: 'Milano',
      episodeId: epMilano,
      trustTier: 0,
      confidence: 0.9,
      origin: 'said',
      extractionV: 1,
      recordedAt: NOW.toISOString(),
    });
    store.state.assertState(
      {
        tenantId: HOST,
        subject: 'owner',
        dimension: 'place',
        value: { label: 'Milano' },
        sourceKind: 'said',
        sourceEpisodeIds: [epMilano],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
    // A second dimension whose fact the same kept fact also contradicts:
    // applied activity state, routed by its own persisted proposal.
    const epWorking = episode(store, 'sto lavorando');
    const working = proposeMemoryRecord(store, {
      tenantId: HOST,
      subject: 'owner',
      predicate: 'activity',
      object: 'working',
      producer: 'owner-stated',
      sourceEpisodeIds: [epWorking],
      ownerIngressEpisodeId: epWorking,
      content: 'sto lavorando working',
      confidence: 0.9,
      dimension: 'activity',
      stateValue: { label: 'working' },
    });
    const workingOut = await reconcileProposal(deps, HOST, working.id, { at: NOW });
    // Undisputed commitments beside the dispute: they must survive.
    const epCommitments = episode(store, 'esame e dentista');
    for (const label of ['esame', 'dentista']) {
      store.state.assertState(
        {
          tenantId: HOST,
          subject: 'owner',
          dimension: 'commitments',
          value: { label },
          sourceKind: 'said',
          sourceEpisodeIds: [epCommitments],
          assertedBy: 'owner',
          trustTier: 0,
        },
        NOW,
      );
    }
    const epCagliari = episode(store, 'sono a Cagliari');
    const { id } = proposeMemoryRecord(store, {
      tenantId: HOST,
      subject: 'owner',
      predicate: 'is_in',
      object: 'Cagliari',
      producer: 'owner-stated',
      sourceEpisodeIds: [epCagliari],
      ownerIngressEpisodeId: epCagliari,
      content: 'sono a Cagliari',
      confidence: 0.9,
      dimension: 'place',
      stateValue: { label: 'Cagliari' },
    });
    const out = await reconcileProposal(deps, HOST, id, { at: NOW });
    expect(out.status).toBe('review');
    // The judge also paired the kept fact against the activity fact: one
    // resolution answers both open contradictions, so both drops' state
    // must follow the decision — not just the held dimension's.
    store.recordReview({
      tenantId: HOST,
      kind: 'contradiction',
      subject: 'owner',
      predicate: 'activity',
      existingFactId: workingOut.factIds[0]!,
      incomingFactId: out.factIds[0]!,
      detail: 'incerto',
      createdAt: NOW.toISOString(),
    });

    const answered = resolveContradiction(store, HOST, out.factIds[0]!, NOW);
    expect(answered).toHaveLength(2);
    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    expect(projected.dimensions.map((d) => `${d.dimension}:${d.value.label}`).sort()).toEqual([
      'commitments:dentista',
      'commitments:esame',
      'place:Cagliari',
    ]);
  });

  it('resolving against a set-valued commitment retires it by value, not only by episode', async () => {
    const { store, deps } = harness([
      JSON.stringify({ reasoning: 'incerto', verdict: 'review', confidence: 0.4 }),
    ]);
    // The commitment value already projects, sourced from an older
    // episode than the fact that will be dropped.
    const epOld = episode(store, 'impegno esame domani');
    store.state.assertState(
      {
        tenantId: HOST,
        subject: 'owner',
        dimension: 'commitments',
        value: { label: 'esame' },
        sourceKind: 'said',
        sourceEpisodeIds: [epOld],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
    const epDentista = episode(store, 'impegno dentista');
    store.state.assertState(
      {
        tenantId: HOST,
        subject: 'owner',
        dimension: 'commitments',
        value: { label: 'dentista' },
        sourceKind: 'said',
        sourceEpisodeIds: [epDentista],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW,
    );
    // The same commitment proposed again from a different episode: the
    // fact lands, the state assertion is a duplicate of the older row,
    // so its provenance stays epOld — not the dropped fact's episode.
    const epNew = episode(store, 'impegno esame domani, confermo');
    const esame = proposeMemoryRecord(store, {
      tenantId: HOST,
      subject: 'owner',
      predicate: 'commitment',
      object: 'esame',
      producer: 'owner-stated',
      sourceEpisodeIds: [epNew],
      ownerIngressEpisodeId: epNew,
      content: 'impegno esame domani',
      confidence: 0.9,
      dimension: 'commitments',
      stateValue: { label: 'esame' },
    });
    const esameOut = await reconcileProposal(deps, HOST, esame.id, { at: NOW });
    expect(store.factById(HOST, esameOut.factIds[0]!)?.episodeId).toBe(epNew);
    expect(
      store.state.activeAssertions(HOST).find((a) => a.value.label === 'esame')?.sourceEpisodeIds,
    ).toEqual([epOld]);

    const epPalestra = episode(store, 'impegno palestra domani');
    const palestra = proposeMemoryRecord(store, {
      tenantId: HOST,
      subject: 'owner',
      predicate: 'commitment',
      object: 'palestra',
      producer: 'owner-stated',
      sourceEpisodeIds: [epPalestra],
      ownerIngressEpisodeId: epPalestra,
      content: 'impegno palestra domani',
      confidence: 0.9,
      dimension: 'commitments',
      stateValue: { label: 'palestra' },
    });
    const out = await reconcileProposal(deps, HOST, palestra.id, { at: NOW });
    expect(out.status).toBe('review');

    resolveContradiction(store, HOST, out.factIds[0]!, NOW);
    // Only the kept commitment and the undisputed one project: the
    // dropped esame retires by value identity, provenance episode
    // notwithstanding.
    const projected = projectState(store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    expect(
      projected.dimensions
        .filter((d) => d.dimension === 'commitments')
        .map((d) => d.value.label)
        .sort(),
    ).toEqual(['dentista', 'palestra']);
  });

  it('re-asserted place with old validFrom projects from the assertion, delayed extraction does not resurrect', async () => {
    const fresh = harness([
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Milano',
        validFrom: '2026-03-01T00:00:00.000Z',
        dimension: 'place',
        stateLabel: 'Milano',
      }),
    ]);
    episode(fresh.store, 'da marzo sono a Milano');
    await ingestPending(fresh.deps, HOST);
    const projected = projectState(fresh.store.state.activeAssertions(HOST), {
      now: NOW,
      audience: { kind: 'owner-private', tenantId: HOST },
    });
    expect(projected.dimensions.find((d) => d.dimension === 'place')?.value.label).toBe('Milano');

    // Same words, but the episode itself is from March and extraction only
    // runs in December: the durable fact lands, current state does not —
    // a March assertion is not December evidence.
    const delayed = harness([
      extraction({
        ...baseFact,
        predicate: 'is_in',
        object: 'Milano',
        validFrom: '2026-03-01T00:00:00.000Z',
        dimension: 'place',
        stateLabel: 'Milano',
      }),
    ]);
    delayed.store.addEpisode({
      tenantId: HOST,
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: 'da marzo sono a Milano',
      trustTier: 0,
      createdAt: '2026-03-01T10:00:00.000Z',
    });
    await ingestPending(delayed.deps, HOST);
    const owner = delayed.store.findEntity(HOST, 'owner')!;
    expect(delayed.store.activeFacts(HOST, owner, 'is_in')).toHaveLength(1);
    expect(delayed.store.state.activeAssertions(HOST)).toEqual([]);
  });

  it('an invalid dimension label loses only the routing, not the fact', async () => {
    const { store, deps } = harness([
      extraction({
        ...baseFact,
        predicate: 'activity',
        object: 'volando',
        dimension: 'activity',
        stateLabel: 'flying',
      }),
    ]);
    episode(store, 'sto volando');
    await ingestPending(deps, HOST);
    expect(store.state.activeAssertions(HOST)).toEqual([]);
    const owner = store.findEntity(HOST, 'owner')!;
    expect(store.activeFacts(HOST, owner, 'activity')).toHaveLength(1);
  });
});
