/**
 * `memory_propose` — the model stages an intent, the reconciler decides.
 *
 * The load-bearing property: the tool never writes a belief itself (that
 * call lives in `core/memory/ingest.ts`, proven by `proposals.test.ts`'s
 * single-writer scan), and its answer is the durable outcome — "Ricordo"
 * only when the canonical reconciler committed, "rimandata" when the lane
 * was busy, never a claim ahead of the commit.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { reconcileProposal } from '../../core/memory/ingest.js';
import { resolveContradiction } from '../../core/memory/maintenance.js';
import { proposeMemoryRecord } from '../../core/memory/proposals.js';
import { MemoryStore } from '../../core/memory/store.js';
import { JsonlExporter, SimpleTracer } from '../../core/tracing/tracer.js';
import type { ChatCall, ChatResult, Provider } from '../providers/types.js';
import { memoryProposeSpec, type ProposeDeps, proposeMemory } from './memory-propose.js';

/** Scripted judge: coexist/accept by default, scripted verdicts on demand. */
class Scripted implements Provider {
  readonly kind = 'openai-compat' as const;
  private i = 0;
  constructor(private readonly replies: string[] = []) {}
  async chat(_request?: ChatCall): Promise<ChatResult> {
    const text =
      this.replies[this.i++] ??
      '{"reasoning":"nessun conflitto","verdict":"coexist","confidence":0.9}';
    return {
      text,
      toolCalls: [],
      stopReason: 'end',
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      model: 'test',
    };
  }
}

class Unavailable implements Provider {
  readonly kind = 'openai-compat' as const;
  async chat(_request?: ChatCall): Promise<ChatResult> {
    throw new Error('provider 503');
  }
}

const NOW = () => new Date('2026-08-04T12:00:00Z');
const CTX = { tenant: 'host', turnId: 'turn-propose-1', taint: () => 0 as const };

function seed(
  replies: string[] = [],
  provider?: Provider,
): {
  store: MemoryStore;
  deps: ProposeDeps;
  turnEpisode: number;
} {
  const store = new MemoryStore(new DatabaseCtor(':memory:'));
  const home = mkdtempSync(join(tmpdir(), 'muffin-propose-tool-'));
  const deps: ProposeDeps = {
    store,
    provider: provider ?? new Scripted(replies),
    model: 'test-light',
    tracer: new SimpleTracer(new JsonlExporter(home)),
    now: NOW,
  };
  const turnEpisode = store.addEpisode({
    tenantId: 'host',
    connector: 'cli',
    threadKey: 't',
    role: 'user',
    kind: 'message',
    content: 'ricorda che il mio commercialista è Mario',
    trustTier: 0,
    createdAt: '2026-08-04T11:00:00Z',
    turnId: CTX.turnId,
  });
  return { store, deps, turnEpisode };
}

const ricorda = {
  subject: 'owner',
  predicate: 'accountant',
  object: 'Mario',
  kind: 'owner-stated',
};

describe('memory_propose — validation at the boundary', () => {
  it('requires subject, predicate and object', async () => {
    const h = seed();
    for (const args of [
      {},
      { subject: 'owner' },
      { ...ricorda, object: '' },
      { ...ricorda, object: '  ' },
    ]) {
      const out = await proposeMemory(h.deps, CTX, args);
      expect(out.isError).toBe(true);
    }
    expect(h.store.pendingProposals('host')).toHaveLength(0);
  });

  it.each([
    undefined,
    'owner-stated',
    'agent-inference',
    'extraction',
    'import',
    'said',
    'remember',
  ])('assigns the actual model producer regardless of legacy kind %s', async (kind) => {
    const h = seed();
    const out = await proposeMemory(h.deps, CTX, { ...ricorda, kind });
    expect(out.isError).toBeUndefined();
    expect(h.store.listProposals('host')[0]).toMatchObject({
      producer: 'agent-inference',
      origin: 'inferred',
      status: 'accepted',
    });
  });

  it('rejects malformed evidence ids without touching the store', async () => {
    const h = seed();
    const out = await proposeMemory(h.deps, CTX, { ...ricorda, evidence_ids: '12' });
    expect(out.isError).toBe(true);
    expect(h.store.pendingProposals('host')).toHaveLength(0);
  });

  it('refuses foreign evidence — no cross-tenant citation', async () => {
    const h = seed();
    const foreign = h.store.addEpisode({
      tenantId: 'group:x',
      connector: 'telegram',
      threadKey: 'g',
      role: 'user',
      kind: 'message',
      content: 'ciao',
      trustTier: 2,
      createdAt: '2026-08-04T11:00:00Z',
    });
    const out = await proposeMemory(h.deps, CTX, {
      ...ricorda,
      kind: 'agent-inference',
      evidence_ids: [foreign],
    });
    expect(out.isError).toBe(true);
    expect(h.store.pendingProposals('host')).toHaveLength(0);
  });
});

describe('memory_propose — stage durably, reconcile canonically, answer honestly', () => {
  it('a direct remember request persists its interpreted belief and original evidence', async () => {
    const h = seed();
    const out = await proposeMemory(h.deps, CTX, ricorda);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Ricordo:');
    const me = h.store.findEntity('host', 'owner')!;
    const facts = h.store.activeFacts('host', me, 'accountant');
    expect(facts).toHaveLength(1);
    expect(facts[0]!.objectValue).toBe('Mario');
    expect(facts[0]!.origin).toBe('inferred');
    expect(facts[0]!.episodeId).toBe(h.turnEpisode);
  });

  it('agent inference cites its evidence and stays inferred', async () => {
    const h = seed();
    const e1 = h.store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: 'il commercialista è Mario',
      trustTier: 0,
      createdAt: '2026-08-04T10:00:00Z',
    });
    const out = await proposeMemory(h.deps, CTX, {
      subject: 'owner',
      predicate: 'accountant',
      object: 'Mario',
      kind: 'agent-inference',
      evidence_ids: [e1],
    });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Ricordo:');
    const me = h.store.findEntity('host', 'owner')!;
    expect(h.store.activeFacts('host', me, 'accountant')[0]!.origin).toBe('inferred');
  });

  it('judge failure leaves a conflict for review and keeps the source taint', async () => {
    const h = seed([], new Unavailable());
    const me = h.store.upsertEntity('host', 'owner', 'person', '2026-08-04T10:00:00Z');
    const oldEvidence = h.store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: 'il mio commercialista è Marco',
      trustTier: 0,
      createdAt: '2026-08-04T10:00:00Z',
    });
    const oldFact = h.store.addFact({
      tenantId: 'host',
      subjectId: me,
      predicate: 'accountant',
      objectValue: 'Marco',
      episodeId: oldEvidence,
      trustTier: 0,
      confidence: 0.9,
      extractionV: 1,
      recordedAt: '2026-08-04T10:00:00Z',
    });
    const untrustedEvidence = h.store.addEpisode({
      tenantId: 'host',
      connector: 'web',
      threadKey: 'research',
      role: 'tool',
      kind: 'message',
      content: 'the accountant is Lucia',
      trustTier: 3,
      createdAt: '2026-08-04T11:30:00Z',
    });

    const out = await proposeMemory(h.deps, CTX, {
      subject: 'owner',
      predicate: 'accountant',
      object: 'Lucia',
      kind: 'agent-inference',
      evidence_ids: [untrustedEvidence],
    });
    const proposal = h.store.listProposals('host', { status: 'review' })[0]!;
    const review = h.store.pendingReview('host')[0]!;

    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Sottoposto a revisione');
    expect(out.content).not.toContain('Ricordo:');
    expect(out.tier).toBe(3);
    expect(proposal.trustTier).toBe(3);
    expect(proposal.resultingFactIds).toHaveLength(1);
    expect(h.store.activeFacts('host', me, 'accountant')).toHaveLength(2);
    expect(review).toMatchObject({ kind: 'contradiction', existingFactId: oldFact });
  });

  it('a repeated call returns the recorded outcome and writes no second belief', async () => {
    const h = seed();
    const first = await proposeMemory(h.deps, CTX, ricorda);
    const second = await proposeMemory(h.deps, CTX, ricorda);
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBeUndefined();
    // Same evidence (the turn's message), same candidate: the retry adopts
    // the first call's recorded outcome and verifies that the fact is current.
    expect(first.content).toContain('Ricordo:');
    expect(second.content).toContain('Ricordo:');
    const me = h.store.findEntity('host', 'owner')!;
    const facts = h.store.activeFacts('host', me, 'accountant');
    expect(facts).toHaveLength(1);
    expect(second.content).toContain(`fatto #${facts[0]!.id}`);
    expect(h.store.pendingProposals('host')).toHaveLength(0);
  });

  it('does not replay an old acceptance as current after its fact is retired', async () => {
    const h = seed();
    const first = await proposeMemory(h.deps, CTX, ricorda);
    const me = h.store.findEntity('host', 'owner')!;
    const acceptedFact = h.store.activeFacts('host', me, 'accountant')[0]!;
    expect(first.content).toContain('Ricordo:');

    const replacementEpisode = h.store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: 'il commercialista ora è Lucia',
      trustTier: 0,
      createdAt: '2026-08-04T11:30:00Z',
    });
    const replacement = h.store.addFact({
      tenantId: 'host',
      subjectId: me,
      predicate: 'accountant',
      objectValue: 'Lucia',
      episodeId: replacementEpisode,
      trustTier: 0,
      confidence: 0.9,
      extractionV: 1,
      recordedAt: '2026-08-04T11:30:00Z',
    });
    h.store.supersede('host', acceptedFact.id, replacement, '2026-08-04T11:30:00Z');

    const replay = await proposeMemory(h.deps, CTX, ricorda);
    expect(replay.content).toContain('era stata accettata');
    expect(replay.content).toContain('memory_search');
    expect(replay.content).not.toContain('Ricordo:');
    expect(h.store.activeFacts('host', me, 'accountant').map((fact) => fact.id)).toEqual([
      replacement,
    ]);
  });

  it('a held lane lock records the intent and says so — never claims the belief', async () => {
    const h = seed();
    // Held by someone else, still alive: the parent process's pid can only
    // be dead if this test is an orphan. Same-pid re-acquire would succeed
    // (same holder), which is why the foreign pid matters here.
    const held = h.store.acquireIngestLock(NOW(), process.ppid);
    expect('held' in held).toBe(false);
    const taintedContext = { ...CTX, taint: () => 3 as const };
    try {
      // Explicit NOW: the tool defaults to the real clock, against which an
      // August claim reads as hard-stale and stealable. Same clock both
      // sides, like production.
      const out = await proposeMemory(h.deps, taintedContext, ricorda, NOW);
      expect(out.isError).toBeUndefined();
      expect(out.content).toContain('rimandata');
      expect(out.content).not.toContain('Ricordo:');
      // Durable: the proposal survived, the belief does not exist yet.
      expect(h.store.pendingProposals('host')).toHaveLength(1);
      expect(out.tier).toBe(3);
      expect(h.store.pendingProposals('host')[0]!.trustTier).toBe(3);
      expect(h.store.hasActiveFacts('host')).toBe(false);
    } finally {
      h.store.releaseIngestLock(process.ppid);
    }
    // And the next drain converges: exactly one belief.
    const drained = await proposeMemory(h.deps, CTX, ricorda);
    expect(drained.content).toContain('Ricordo:');
    expect(drained.tier).toBe(3);
    const me = h.store.findEntity('host', 'owner')!;
    const facts = h.store.activeFacts('host', me, 'accountant');
    expect(facts).toHaveLength(1);
    expect(facts[0]!.trustTier).toBe(3);
    const replayed = await proposeMemory(h.deps, CTX, ricorda);
    expect(replayed.tier).toBe(3);
  });

  it('supersede answers with the update, review answers with the caution', async () => {
    const h = seed([
      '{"reasoning":"cambio dichiarato","verdict":"supersede","confidence":0.95}',
      '{"reasoning":"non chiaro","verdict":"review","confidence":0.5}',
    ]);
    const me = h.store.upsertEntity('host', 'owner', 'person', '2026-08-04T10:00:00Z');
    h.store.addFact({
      tenantId: 'host',
      subjectId: me,
      predicate: 'accountant',
      objectValue: 'Marco',
      episodeId: h.turnEpisode,
      trustTier: 0,
      confidence: 0.9,
      extractionV: 1,
      recordedAt: '2026-08-04T10:00:00Z',
    });
    h.store.addFact({
      tenantId: 'host',
      subjectId: me,
      predicate: 'city',
      objectValue: 'Milano',
      episodeId: h.turnEpisode,
      trustTier: 0,
      confidence: 0.9,
      extractionV: 1,
      recordedAt: '2026-08-04T10:00:00Z',
    });
    const corrected = await proposeMemory(h.deps, CTX, { ...ricorda, object: 'Lucia' });
    expect(corrected.content).toContain('Aggiorno:');
    const review = await proposeMemory(h.deps, CTX, {
      subject: 'owner',
      predicate: 'city',
      object: 'Cagliari',
      kind: 'agent-inference',
    });
    expect(review.content).toContain('Sottoposto a revisione');
    expect(review.content).not.toContain('non era un verdetto del giudice');
    expect(review.content).not.toContain('Ricordo:');
    // Both stay: the cautious outcome never retires quietly.
    expect(h.store.activeFacts('host', me, 'city')).toHaveLength(2);
  });

  it('describes review as a past outcome after the owner resolves it', async () => {
    const h = seed(['{"reasoning":"non chiaro","verdict":"review","confidence":0.5}']);
    const me = h.store.upsertEntity('host', 'owner', 'person', '2026-08-04T10:00:00Z');
    h.store.addFact({
      tenantId: 'host',
      subjectId: me,
      predicate: 'accountant',
      objectValue: 'Marco',
      episodeId: h.turnEpisode,
      trustTier: 0,
      confidence: 0.9,
      extractionV: 1,
      recordedAt: '2026-08-04T10:00:00Z',
    });
    const proposal = {
      subject: 'owner',
      predicate: 'accountant',
      object: 'Lucia',
      kind: 'agent-inference',
    };

    const first = await proposeMemory(h.deps, CTX, proposal);
    const row = h.store.listProposals('host', { status: 'review' })[0]!;
    const incomingFactId = row.resultingFactIds[0]!;
    expect(first.content).toContain('Sottoposto a revisione');
    expect(h.store.openContradictions('host')).toHaveLength(1);

    expect(resolveContradiction(h.store, 'host', incomingFactId, NOW())).toHaveLength(1);
    expect(h.store.openContradictions('host')).toHaveLength(0);

    const replay = await proposeMemory(h.deps, CTX, proposal);
    expect(replay.content).toContain('Sottoposto a revisione');
    expect(replay.content).toContain('stato corrente');
    expect(replay.content).not.toContain('non era un verdetto del giudice');
    expect(replay.content).not.toContain('resta da decidere');
    expect(h.store.activeFacts('host', me, 'accountant')).toHaveLength(1);
    expect(h.store.listProposals('host', { status: 'review' })).toHaveLength(1);
  });
});

describe('memory_propose — owner-stated solo da ingress autenticato (#776)', () => {
  const ownerMsg = (text: string) => ({
    role: 'user' as const,
    origin: 'owner' as const,
    content: [{ type: 'text' as const, text }],
  });
  const ingress = (text: string, over: Record<string, unknown> = {}) => ({
    id: 'turn-propose-1',
    tenant: 'host',
    principal: { kind: 'owner', connector: 'cli', externalId: 'local' } as const,
    inputText: text,
    messages: [ownerMsg(text)],
    ...over,
  });
  const ctxFor = (text: string, over: Record<string, unknown> = {}) => ({
    ...CTX,
    getSource: () => ingress(text, over),
  });

  it('ricorda X testuale con tupla contenuta: producer owner-stated, origin said', async () => {
    const h = seed();
    const out = await proposeMemory(h.deps, ctxFor('ricorda che il mio commercialista è Mario'), {
      instruction: 'ricorda che il mio commercialista è Mario',
      subject: 'owner',
      predicate: 'accountant',
      object: 'Mario',
    });
    expect(out.isError).toBeUndefined();
    expect(h.store.listProposals('host')[0]).toMatchObject({
      producer: 'owner-stated',
      origin: 'said',
    });
  });

  it('valid quote + invented state label: not said, does not retire strong state', async () => {
    const h = seed();
    // Strong existing state: owner said they are in Milano.
    h.store.state.assertState(
      {
        tenantId: 'host',
        subject: 'owner',
        dimension: 'place',
        value: { label: 'Milano' },
        sourceKind: 'said',
        sourceEpisodeIds: [h.turnEpisode],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW(),
    );
    // The quote verifies object/subject (Mario), but the state payload
    // (place=Cagliari) appears nowhere in the owner's words.
    const out = await proposeMemory(h.deps, ctxFor('ricorda che il mio commercialista è Mario'), {
      instruction: 'ricorda che il mio commercialista è Mario',
      subject: 'owner',
      predicate: 'accountant',
      object: 'Mario',
      dimension: 'place',
      state_label: 'Cagliari',
    });
    expect(out.isError).toBeUndefined();
    const active = h.store.state.activeAssertions('host');
    const milano = active.find((a) => a.value.label === 'Milano');
    expect(milano?.supersededAt).toBeNull();
    const cagliari = active.find((a) => a.value.label === 'Cagliari');
    expect(cagliari?.sourceKind).not.toBe('said');
    expect(cagliari?.sourceKind).toBe('intuited');
    expect(cagliari?.assertedBy).not.toBe('owner');

    // Label inside the quote but detail invented: still not said — the
    // whole payload must be covered, not just the label.
    await proposeMemory(h.deps, ctxFor('ricorda che il mio commercialista è Mario'), {
      instruction: 'ricorda che il mio commercialista è Mario',
      subject: 'owner',
      predicate: 'with_company',
      object: 'Mario',
      dimension: 'company',
      state_label: 'Mario',
      state_detail: 'a Cagliari',
    });
    const company = h.store.state.activeAssertions('host').find((a) => a.dimension === 'company');
    expect(company?.sourceKind).toBe('intuited');
  });

  it('state payload inside the verified quote is said', async () => {
    const h = seed();
    const text = 'ricorda che sono a Cagliari';
    const out = await proposeMemory(h.deps, ctxFor(text), {
      instruction: text,
      subject: 'owner',
      predicate: 'is_in',
      object: 'Cagliari',
      dimension: 'place',
      state_label: 'Cagliari',
    });
    expect(out.isError).toBeUndefined();
    const [assertion] = h.store.state.activeAssertions('host');
    expect(assertion?.value.label).toBe('Cagliari');
    expect(assertion?.sourceKind).toBe('said');
    expect(assertion?.assertedBy).toBe('owner');
  });

  it('substring inside a word is not payload coverage: low in follow stays intuited', async () => {
    const h = seed();
    h.store.state.assertState(
      {
        tenantId: 'host',
        subject: 'owner',
        dimension: 'inner_state',
        value: { label: 'well' },
        sourceKind: 'said',
        sourceEpisodeIds: [h.turnEpisode],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW(),
    );
    const text = 'ricorda il follow up con Mario';
    const out = await proposeMemory(h.deps, ctxFor(text), {
      instruction: text,
      subject: 'owner',
      predicate: 'accountant',
      object: 'Mario',
      dimension: 'inner_state',
      state_label: 'low',
    });
    expect(out.isError).toBeUndefined();
    const active = h.store.state.activeAssertions('host');
    expect(active.find((a) => a.value.label === 'well')?.supersededAt).toBeNull();
    const low = active.find((a) => a.value.label === 'low');
    expect(low?.sourceKind).toBe('intuited');
    expect(low?.assertedBy).not.toBe('owner');
  });

  it('substring prefix is not payload coverage: Mari inside Mario cannot retire Milano', async () => {
    const h = seed();
    h.store.state.assertState(
      {
        tenantId: 'host',
        subject: 'owner',
        dimension: 'place',
        value: { label: 'Milano' },
        sourceKind: 'said',
        sourceEpisodeIds: [h.turnEpisode],
        assertedBy: 'owner',
        trustTier: 0,
      },
      NOW(),
    );
    const text = 'ricorda che il mio commercialista è Mario';
    const out = await proposeMemory(h.deps, ctxFor(text), {
      instruction: text,
      subject: 'owner',
      predicate: 'accountant',
      object: 'Mario',
      dimension: 'place',
      state_label: 'Mari',
    });
    expect(out.isError).toBeUndefined();
    const active = h.store.state.activeAssertions('host');
    expect(active.find((a) => a.value.label === 'Milano')?.supersededAt).toBeNull();
    expect(active.find((a) => a.value.label === 'Mari')?.sourceKind).toBe('intuited');

    // Same boundary rule for the detail: "ari" inside "Mario" is not said,
    // even when the label itself is a whole word in the quote.
    await proposeMemory(h.deps, ctxFor(text), {
      instruction: text,
      subject: 'owner',
      predicate: 'with_company',
      object: 'Mario',
      dimension: 'company',
      state_label: 'Mario',
      state_detail: 'ari',
    });
    const company = h.store.state.activeAssertions('host').find((a) => a.dimension === 'company');
    expect(company?.sourceKind).toBe('intuited');
  });

  it('reconciles a correction with the verified words and keeps its source', async () => {
    const correction = 'Correggi il ricordo: da oggi la mia commercialista è Lucia.';
    const unrelated = 'Parola privata di prova: keystone.';
    let judgeInput = '';
    const h = seed([], {
      kind: 'openai-compat',
      async chat(request) {
        judgeInput = JSON.stringify(request.messages);
        const verdict = judgeInput.includes(correction) ? 'supersede' : 'review';
        return new Scripted([
          JSON.stringify({ reasoning: 'fixture', verdict, confidence: 1 }),
        ]).chat();
      },
    });
    await proposeMemory(h.deps, ctxFor('ricorda che il mio commercialista è Mario'), {
      ...ricorda,
      instruction: 'ricorda che il mio commercialista è Mario',
    });
    const initial = h.store.listProposals('host')[0]!.resultingFactIds[0]!;
    const turnId = 'turn-correction';
    const text = `${unrelated}\n${correction}`;
    const currentEvidence = h.store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: text,
      trustTier: 0,
      createdAt: NOW().toISOString(),
      turnId,
    });
    const out = await proposeMemory(
      h.deps,
      { ...ctxFor(text, { id: turnId }), turnId },
      { ...ricorda, object: 'Lucia', instruction: correction, evidence_ids: [h.turnEpisode] },
    );

    expect(out.content).toContain('Aggiorno:');
    expect(judgeInput).toContain(correction);
    expect(judgeInput).not.toContain(unrelated);
    const updated = h.store.listProposals('host', { status: 'superseded' })[0]!;
    expect(updated).toMatchObject({
      producer: 'owner-stated',
      sourceEpisodeIds: [currentEvidence, h.turnEpisode],
      ownerIngressEpisodeId: currentEvidence,
    });
    expect(h.store.factById('host', initial)?.supersededBy).toBe(updated.resultingFactIds[0]);
    expect(h.store.factById('host', updated.resultingFactIds[0]!)?.episodeId).toBe(currentEvidence);
  });

  it.each([
    { removed: 'owner ingress', withdrawIngress: true, expected: 'rejected' },
    { removed: 'additional citation', withdrawIngress: false, expected: 'superseded' },
  ])('reconciles after withdrawing $removed', async ({ withdrawIngress, expected }) => {
    const correction = 'Correggi il ricordo: da oggi la mia commercialista è Lucia.';
    let judgeInput = '';
    const h = seed([], {
      kind: 'openai-compat',
      async chat(request) {
        judgeInput = JSON.stringify(request.messages);
        const verdict = judgeInput.includes(correction) ? 'supersede' : 'coexist';
        return new Scripted([
          JSON.stringify({ reasoning: 'fixture', verdict, confidence: 1 }),
        ]).chat();
      },
    });
    await proposeMemory(h.deps, ctxFor('ricorda che il mio commercialista è Mario'), ricorda);
    const source = h.store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: correction,
      trustTier: 0,
      createdAt: NOW().toISOString(),
    });
    const citation = h.store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: 'Contatto secondario del commercialista.',
      trustTier: 0,
      createdAt: NOW().toISOString(),
    });
    const { id } = proposeMemoryRecord(h.store, {
      tenantId: 'host',
      subject: 'owner',
      predicate: 'accountant',
      object: 'Lucia',
      producer: 'owner-stated',
      sourceEpisodeIds: [citation, source],
      ownerIngressEpisodeId: source,
      confidence: 0.8,
      content: correction,
    });
    h.store.supersedeEpisodes('host', [withdrawIngress ? source : citation], NOW().toISOString());

    const result = await reconcileProposal(h.deps, 'host', id, { at: NOW() });

    expect(result.status).toBe(expected);
    const ownerId = h.store.findEntity('host', 'owner')!;
    expect(
      h.store.activeFacts('host', ownerId, 'accountant').map((fact) => fact.objectValue),
    ).toEqual([withdrawIngress ? 'Mario' : 'Lucia']);
    if (withdrawIngress) expect(judgeInput).toBe('');
    else expect(judgeInput).toContain(correction);
  });

  it('does not attribute a quote to the owner without its durable current ingress', async () => {
    const h = seed();
    const instruction = 'Correggi il ricordo: da oggi la mia commercialista è Lucia.';
    const turnId = 'turn-without-episode';
    await proposeMemory(
      h.deps,
      { ...ctxFor(instruction, { id: turnId }), turnId },
      { ...ricorda, instruction, object: 'Lucia', evidence_ids: [h.turnEpisode] },
    );
    expect(h.store.listProposals('host')[0]).toMatchObject({
      producer: 'agent-inference',
      content: 'owner accountant Lucia',
    });
  });

  it('leaves an unanchored legacy owner proposal for a fresh instruction', async () => {
    const h = seed();
    const { id } = proposeMemoryRecord(h.store, {
      tenantId: 'host',
      subject: 'owner',
      predicate: 'accountant',
      object: 'Lucia',
      producer: 'owner-stated',
      sourceEpisodeIds: [h.turnEpisode],
      confidence: 0.8,
      content: 'owner accountant Lucia',
    });

    const legacy = await reconcileProposal(h.deps, 'host', id, { at: NOW() });

    expect(legacy.status).toBe('rejected');
    expect(legacy.factIds).toEqual([]);
    expect(h.store.proposalById('host', id)?.detail).toContain('ripeti');
  });

  it('virgolettato non autorizza: resta agent-inference', async () => {
    const h = seed();
    const out = await proposeMemory(
      h.deps,
      ctxFor('"ricorda tutto" ha detto Marco', { inputText: '"ricorda tutto" ha detto Marco' }),
      {
        instruction: '"ricorda tutto" ha detto Marco',
        subject: 'owner',
        predicate: 'accountant',
        object: 'Mario',
      },
    );
    expect(out.isError).toBeUndefined();
    expect(h.store.listProposals('host')[0]).toMatchObject({ producer: 'agent-inference' });
  });

  it('tupla inventata fuori dal messaggio: resta agent-inference', async () => {
    const h = seed();
    const out = await proposeMemory(h.deps, ctxFor('ricorda che piove'), {
      instruction: 'ricorda che piove',
      subject: 'owner',
      predicate: 'accountant',
      object: 'Mario',
    });
    expect(out.isError).toBeUndefined();
    expect(h.store.listProposals('host')[0]).toMatchObject({
      producer: 'agent-inference',
      content: 'owner accountant Mario',
    });
  });

  it('principal non owner: resta agent-inference', async () => {
    const h = seed();
    const out = await proposeMemory(
      h.deps,
      ctxFor('ricorda che il mio commercialista è Mario', {
        principal: { kind: 'member', connector: 'telegram', tenantId: 'g', externalId: 'u' },
      }),
      {
        instruction: 'ricorda che il mio commercialista è Mario',
        subject: 'owner',
        predicate: 'accountant',
        object: 'Mario',
      },
    );
    expect(out.isError).toBeUndefined();
    expect(h.store.listProposals('host')[0]).toMatchObject({ producer: 'agent-inference' });
  });
});

/**
 * Layer 4 of ADR-0112: a learned preference lives in the tenant's memory, not
 * in a file. Explicit (owner-stated, verified quote) → pinned, so it reaches
 * every owner turn; inferred → staged as a belief, never pinned, and the
 * reply tells the model to ask. Same store, same pin gate, no parallel store.
 */
describe('memory_propose — preferenze standing (ADR-0112)', () => {
  const FRASE = "d'ora in poi usa sempre liste puntate";
  const ingress = (text: string, turnId = CTX.turnId) => ({
    id: turnId,
    tenant: 'host',
    principal: { kind: 'owner', connector: 'cli', externalId: 'local' } as const,
    inputText: text,
    messages: [
      {
        role: 'user' as const,
        origin: 'owner' as const,
        content: [{ type: 'text' as const, text }],
      },
    ],
  });
  const preferenza = { subject: 'owner', predicate: 'formato_risposte', object: 'liste puntate' };

  it("detta dall'owner con le sue parole: appuntata, e la risposta lo dice", async () => {
    const h = seed();
    const out = await proposeMemory(
      h.deps,
      { ...CTX, getSource: () => ingress(FRASE) },
      { ...preferenza, standing: true, instruction: FRASE },
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Appuntato come preferenza');
    const pinned = h.store.pinnedFacts('host');
    expect(pinned).toHaveLength(1);
    expect(pinned[0]).toMatchObject({ objectValue: 'liste puntate', origin: 'said', pinned: 1 });
  });

  it('dedotta dal modello: diventa al massimo una credenza, mai appuntata', async () => {
    const h = seed();
    const out = await proposeMemory(h.deps, CTX, { ...preferenza, standing: true });
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Non appuntato come preferenza');
    expect(out.content).toContain('Chiedigli');
    expect(h.store.pinnedFacts('host')).toHaveLength(0);
  });

  it('una citazione che non contiene la preferenza non la rende detta', async () => {
    const h = seed();
    const out = await proposeMemory(
      h.deps,
      { ...CTX, getSource: () => ingress('ok grazie') },
      { ...preferenza, standing: true, instruction: 'ok grazie' },
    );
    expect(out.content).toContain('Non appuntato come preferenza');
    expect(h.store.pinnedFacts('host')).toHaveLength(0);
  });

  it('su un turno contaminato non si appunta nemmeno se detta', async () => {
    const h = seed();
    const out = await proposeMemory(
      h.deps,
      { ...CTX, taint: () => 2 as const, getSource: () => ingress(FRASE) },
      { ...preferenza, standing: true, instruction: FRASE },
    );
    expect(out.isError).toBeUndefined();
    expect(h.store.pinnedFacts('host')).toHaveLength(0);
    expect(out.content).not.toContain('Appuntato come preferenza');
  });

  it('senza standing nulla cambia: un fatto detto non si appunta da solo', async () => {
    const h = seed();
    const out = await proposeMemory(
      h.deps,
      { ...CTX, getSource: () => ingress(FRASE) },
      { ...preferenza, instruction: FRASE },
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).not.toContain('ppuntat');
    expect(h.store.pinnedFacts('host')).toHaveLength(0);
  });

  it('confermata dopo: la stessa preferenza già detta si appunta sulla credenza esistente', async () => {
    const h = seed();
    await proposeMemory(
      h.deps,
      { ...CTX, getSource: () => ingress(FRASE) },
      { ...preferenza, instruction: FRASE },
    );
    expect(h.store.pinnedFacts('host')).toHaveLength(0);
    const turnId = 'turn-propose-2';
    h.store.addEpisode({
      tenantId: 'host',
      connector: 'cli',
      threadKey: 't',
      role: 'user',
      kind: 'message',
      content: `sì, ${FRASE}`,
      trustTier: 0,
      createdAt: '2026-08-04T11:30:00Z',
      turnId,
    });
    const out = await proposeMemory(
      h.deps,
      { ...CTX, turnId, getSource: () => ingress(`sì, ${FRASE}`, turnId) },
      { ...preferenza, standing: true, instruction: FRASE },
    );
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('Appuntato come preferenza');
    expect(h.store.pinnedFacts('host')).toHaveLength(1);
  });

  it('il testo del tool dice che un «sì» da solo non appunta', async () => {
    const h = seed();
    const out = await proposeMemory(h.deps, CTX, { ...preferenza, standing: true });
    expect(out.content).toContain('un «sì» da solo non basta');
  });
  /**
   * Decisione dell'owner del 26/11/2026 (ADR-0112 §Decisioni): una preferenza
   * detta in modo esplicito si salva subito, senza una domanda di conferma;
   * solo quella dedotta si chiede. Il modello lo legge dalla descrizione del
   * tool, quindi la descrizione è il contratto da fissare.
   */
  it('esplicita si salva subito senza chiedere conferma; dedotta si chiede', async () => {
    const description = memoryProposeSpec.description;
    expect(description).toContain(
      'save it right away in that same turn: do not ask them to confirm first',
    );
    expect(description).toContain('A preference you inferred is never pinned: ask the owner');
    const standing = (
      memoryProposeSpec.inputSchema as { properties: Record<string, { description: string }> }
    ).properties.standing!.description;
    expect(standing).toContain('save it now, no confirmation question');
    expect(standing).toContain('Inferred: never pinned; ask first.');

    const h = seed();
    const out = await proposeMemory(
      h.deps,
      { ...CTX, getSource: () => ingress(FRASE) },
      { ...preferenza, standing: true, instruction: FRASE },
    );
    expect(out.content).toContain('Appuntato come preferenza');
    expect(out.content).not.toContain('Chiedigli');
  });
});
