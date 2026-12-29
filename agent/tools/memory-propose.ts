/**
 * `memory_propose` — the intentional-memory door (ADR-0051: many producers,
 * one semantic writer).
 *
 * The model can decide something is worth remembering — the owner said
 * "ricorda X", or the reasoning noticed a detail worth keeping — but it
 * cannot promote its own proposal to a canonical belief. This tool stages a
 * durable `MemoryProposal` (`core/memory/proposals.ts`) and reconciles it
 * through the one canonical reconciler (`core/memory/ingest.ts`
 * `reconcileProposal`): accept / merge / supersede / review / reject, with
 * provenance intact and exactly one belief per accepted proposal.
 *
 * Two different capabilities on purpose: `memory.propose` stages, and nothing
 * here commits except through the reconciler the extraction pipeline uses.
 * A future `memory.commit` would not be this — the canonical commit belongs
 * to the Home/reconciliation boundary, not to the model's menu.
 *
 * The confirmation is the durable result, so a "lo ricordo" cannot precede
 * the commit (ADR-0051 Caso 1). When the lane lock is held, the tool says
 * exactly that — proposal recorded, reconciliation deferred — instead of
 * claiming a belief that does not exist yet.
 */

import { type IngestDeps, reconcileProposal } from '../../core/memory/ingest.js';
import { proposeMemoryRecord } from '../../core/memory/proposals.js';
import type { MemoryStore } from '../../core/memory/store.js';
import type { CapabilityDecl, TrustTier } from '../../core/policy/types.js';
import { isStateDimension, STATE_DIMENSIONS } from '../../core/state/dimensions.js';
import type { Tracer } from '../../core/tracing/types.js';
import type { ToolOutcome } from '../loop.js';
import type { Provider, ToolSpec } from '../providers/types.js';
import { type OwnerIngress, verifyQuotedInstruction } from './owner-ingress.js';

/**
 * Staging, not committing: a second identical call is the same proposal, and
 * nothing this door does retires or rewrites a belief on its own. Owner turns
 * and agent inference both reach it — proposing is available wherever the
 * model reasons, committing stays with the reconciler.
 */
export const memoryProposeCapability: CapabilityDecl = {
  id: 'memory.propose',
  effect: 'memory',
  risk: 'low',
  reversible: 'no',
  rerunnable: true,
  progress: 'idempotent_read',
  resourceKind: 'tenant',
  policyArgs: ['subject', 'predicate', 'object'],
  // Owner-only like `memory.forget`: an intentional "ricorda" is the owner's
  // word about the owner's memory (VISION), and the consolidation lane it
  // drains into is host-only too — a group proposal would stage beliefs no
  // lane mines and the group persona claims are never built. Agent inference
  // in an owner turn still reaches it; producing there is not committing.
  hostOnly: true,
};

export const memoryProposeSpec: ToolSpec = {
  name: 'memory_propose',
  description:
    'Remember something intentionally. Use it when the owner says "ricorda X" ("ricorda che il mio commercialista è Mario"), ' +
    'or when you noticed a detail worth keeping and want it to survive this turn. ' +
    "Pass the owner's exact instructing words as `instruction` when they exist, in any language or verb — " +
    'the kernel verifies those bytes and marks the candidate owner-stated only then. ' +
    'Not for finding anything (that is memory_search), explaining a belief (memory_why), or forgetting one (memory_forget) — ' +
    'and never use the shell, sqlite or files for this. ' +
    'Stages a durable proposal that the memory reconciler accepts, merges, supersedes, reviews or rejects. ' +
    'The runtime records your interpreted tuple as agent-inference and keeps its source evidence. ' +
    'The answer tells you whether it became a belief, merged with one, went to ' +
    'review, or was rejected — report that honestly, never claim "lo ricordo" for a mere proposal. ' +
    'Set `standing: true` only for a lasting preference about how to help the owner ("d\'ora in poi usa sempre liste puntate"): ' +
    'it is pinned, so it reaches every future owner turn, only when the owner said it in their own words and you pass them as `instruction`. ' +
    'When the owner states the preference explicitly, save it right away in that same turn: do not ask them to confirm first. ' +
    'A preference you inferred is never pinned: ask the owner whether to keep it; it pins only if they restate the preference itself in their own words (a bare "sì" or "ok" does not pin), and you pass that sentence as `instruction`. ' +
    'e.g. memory_propose({subject: "owner", predicate: "accountant", object: "Mario"}). ' +
    "When the candidate is the owner's CURRENT state (activity, place, company, inner_state, commitments, projects, self), " +
    'also pass `dimension` and `state_label` (plus `state_detail`): it is compiled into every following owner turn. ' +
    'The state is marked said only when `state_label` (and `state_detail`, if any) appear inside the verified `instruction` quote; ' +
    'a state payload outside the quote is your classification and is marked intuited, never presented as fact.',
  inputSchema: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'Who the candidate is about (usually "owner").' },
      predicate: {
        type: 'string',
        description: 'What kind of fact it is (e.g. "accountant", "lives_in").',
      },
      object: { type: 'string', description: 'The value to remember.' },
      evidence_ids: {
        type: 'array',
        items: { type: 'number' },
        description:
          'Episode ids this derives from (from memory_search). Defaults to this turn’s own message.',
      },
      confidence: { type: 'number', description: 'How sure you are (0-1, default 0.8).' },
      valid_from: {
        type: 'string',
        description:
          'When it became true out there, if stated (YYYY-MM-DD). Omit when nobody said.',
      },
      standing: {
        type: 'boolean',
        description:
          'True for a lasting preference about how to help the owner. Explicitly stated by the owner: save it now, no confirmation question, and it is pinned (see `instruction`). Inferred: never pinned; ask first.',
      },
      dimension: {
        type: 'string',
        enum: STATE_DIMENSIONS.filter((d) => d !== 'availability'),
        description:
          'Current-state dimension this also asserts (activity|place|company|inner_state|commitments|projects|self). Requires state_label.',
      },
      state_label: {
        type: 'string',
        description:
          'Typed state value label (activity: sleeping|awake|working|in_call|travelling|exercising|resting|socialising|other; inner_state: well|tired|stressed|low|focused|unwell|other; otherwise a short phrase).',
      },
      state_detail: {
        type: 'string',
        description: "State detail in the owner's words, when there is one.",
      },
      instruction: {
        type: 'string',
        description:
          'The owner\u2019s exact instructing words, when the owner asked to remember this (any language or verb). Verified byte-for-byte against the current message; only then is the candidate owner-stated.',
      },
    },
    required: ['subject', 'predicate', 'object'],
  },
};

/** Everything a propose needs: the store, and the light lane for the judge. */
export type ProposeDeps = {
  store: MemoryStore;
  provider: Provider;
  model: string;
  tracer: Tracer;
  now?: () => Date;
};

/** Who owns the memory being proposed into, and which turn asked. */
export type ProposeContext = {
  tenant: string;
  turnId: string;
  /** Live runtime taint, including bytes recalled earlier in this turn. */
  taint: () => TrustTier;
  /** Authenticated ingress for owner-authored proposals; absent in tests without turns. */
  getSource?: () => OwnerIngress | null;
};

type RawArgs = {
  subject?: unknown;
  predicate?: unknown;
  object?: unknown;
  evidence_ids?: unknown;
  confidence?: unknown;
  valid_from?: unknown;
  instruction?: unknown;
  standing?: unknown;
  dimension?: unknown;
  state_label?: unknown;
  state_detail?: unknown;
};

function str(raw: unknown): string | null {
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

/** The model's quoted instruction, if it passed one at all. */
function quotedInstruction(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  return (raw as { instruction?: unknown }).instruction;
}

export async function proposeMemory(
  deps: ProposeDeps,
  ctx: ProposeContext,
  args: unknown,
  now: () => Date = () => new Date(),
): Promise<ToolOutcome> {
  const raw = (args ?? {}) as RawArgs;
  const subject = str(raw.subject);
  const predicate = str(raw.predicate);
  const object = str(raw.object);
  if (!subject || !predicate || !object) {
    return {
      content: 'memory_propose richiede "subject", "predicate" e "object" non vuoti.',
      isError: true,
      tier: 0,
    };
  }
  // The model authored this projection; its arguments cannot grant owner authority.
  // Exception with a narrow gate (#776): the model quotes the exact owner
  // instruction it executes, and the kernel verifies those bytes sit in the
  // authenticated current input. The object (the value — the actual payload)
  // must sit inside the quoted instruction, and the subject must be there
  // too unless it is the canonical 'owner' (the capability is already
  // owner-only on the host tenant, so that name claims nothing the door
  // hasn't enforced). Any language, any verb — "segnati", typos included —
  // because understanding is the model's job and provenance is the kernel's.
  // Then the owner authored the candidate and the model only typed it —
  // producer owner-stated, origin said. Anything else (no quote, quoted
  // third party, inferred, foreign turn, values from elsewhere) stays
  // agent-inference. The quote verifies the fact payload only: a dimensioned
  // state payload (state_label/state_detail) outside the quote does not
  // inherit `said` — the canonical writer re-checks coverage against the
  // verified wording carried as proposal content and downgrades the state
  // assertion to intuited (`proposalState` in core/memory/ingest.ts).
  const instruction = verifyQuotedInstruction(
    ctx.getSource?.() ?? null,
    ctx.tenant,
    ctx.turnId,
    quotedInstruction(raw),
  );
  const statedByOwner = (quote: string): boolean =>
    quote.includes(object) && (subject === 'owner' || quote.includes(subject));
  const ingress = deps.store.episodeIdByTurnId(ctx.tenant, ctx.turnId);
  const ownerStatement =
    ingress !== null && instruction !== null && statedByOwner(instruction)
      ? { wording: instruction, episodeId: ingress }
      : null;
  const producer =
    ownerStatement === null ? ('agent-inference' as const) : ('owner-stated' as const);

  let evidenceIds: number[] = [];
  if (raw.evidence_ids !== undefined) {
    if (!Array.isArray(raw.evidence_ids)) {
      return {
        content: 'memory_propose: "evidence_ids" deve essere una lista di id.',
        isError: true,
        tier: 0,
      };
    }
    for (const v of raw.evidence_ids) {
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isInteger(n) || n <= 0) {
        return {
          content: `memory_propose: "evidence_ids" contiene un id non valido: ${String(v)}.`,
          isError: true,
          tier: 0,
        };
      }
      evidenceIds.push(n);
    }
  }
  // Keep the verified wording with its own ingress, even when the model cites
  // additional episodes. The tuple alone loses signals such as "from now on".
  if (ingress !== null && (ownerStatement !== null || evidenceIds.length === 0)) {
    evidenceIds = [ingress, ...evidenceIds];
  }
  if (evidenceIds.length === 0) {
    return {
      content:
        'memory_propose: nessuna evidenza — passa "evidence_ids" (episodi da memory_search) oppure proponi dentro un turno con messaggio.',
      isError: true,
      tier: 0,
    };
  }

  const confidence = raw.confidence === undefined ? 0.8 : Number(raw.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return {
      content: 'memory_propose: "confidence" deve stare tra 0 e 1.',
      isError: true,
      tier: 0,
    };
  }
  const validFrom =
    typeof raw.valid_from === 'string' && raw.valid_from.trim() !== ''
      ? raw.valid_from.trim()
      : null;
  const contextTier = ctx.taint();
  const dimension = raw.dimension === undefined ? undefined : raw.dimension;
  if (dimension !== undefined && !isStateDimension(dimension)) {
    return {
      content: `memory_propose: "dimension" deve essere una di ${STATE_DIMENSIONS.join('|')}.`,
      isError: true,
      tier: 0,
    };
  }
  const stateLabel = str(raw.state_label);
  if (dimension !== undefined && stateLabel === null) {
    return {
      content: 'memory_propose: "dimension" richiede "state_label".',
      isError: true,
      tier: 0,
    };
  }
  const stateDetail = str(raw.state_detail);
  const standing = raw.standing === true;
  const pinRequested = standing && producer === 'owner-stated';

  // Provenance is read off the evidence, never trusted from the arguments:
  // `proposeMemoryRecord` throws on foreign episodes, and derives the tier
  // as the worst of the sources.
  let proposalId: number;
  let duplicate = false;
  try {
    ({ id: proposalId, duplicate } = proposeMemoryRecord(deps.store, {
      tenantId: ctx.tenant,
      subject,
      predicate,
      object,
      ...(validFrom === null ? {} : { validFrom }),
      producer,
      sourceEpisodeIds: evidenceIds,
      ownerIngressEpisodeId: ownerStatement?.episodeId,
      contextTier,
      content: ownerStatement?.wording ?? `${subject} ${predicate} ${object}`,
      confidence,
      // Layer 4 of ADR-0112: a standing preference is pinned only when the
      // owner said it (verified quote). An inference is staged, never pinned;
      // `addFact` re-checks tier and origin on its own regardless.
      ...(pinRequested ? { pinned: true } : {}),
      ...(dimension === undefined || stateLabel === null
        ? {}
        : {
            dimension,
            stateValue: {
              label: stateLabel,
              ...(stateDetail === null ? {} : { detail: stateDetail }),
            },
          }),
    }));
  } catch (error) {
    return {
      content: `memory_propose: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
      tier: 0,
    };
  }

  // A duplicate pending proposal can retain a higher tier from an earlier
  // context. The durable row is authoritative for every replay response;
  // current evidence and live taint may raise, but never lower, that tier.
  const responseTier = (): TrustTier =>
    Math.max(
      worstTier(deps.store, ctx.tenant, evidenceIds),
      ctx.taint(),
      deps.store.proposalById(ctx.tenant, proposalId)?.trustTier ?? 0,
    ) as TrustTier;

  const ingestDeps: IngestDeps = {
    store: deps.store,
    provider: deps.provider,
    model: deps.model,
    tracer: deps.tracer,
    ...(deps.now === undefined ? {} : { now: deps.now }),
  };
  try {
    const out = await reconcileProposal(ingestDeps, ctx.tenant, proposalId, { at: now() });
    // The response repeats the proposal even when reconciliation failed, so
    // operational failure cannot lower the provenance of the evidence it
    // carries back into the model's context.
    const tier = responseTier();
    // Terminal proposal outcomes are durable history. On an idempotent replay,
    // the referenced fact may since have been retired or superseded; don't
    // turn an old acceptance into a present-tense claim.
    const resultFactsStillActive =
      out.factIds.length > 0 &&
      out.factIds.every((id) => deps.store.factById(ctx.tenant, id)?.expiredAt === null);
    if (duplicate && !resultFactsStillActive) {
      switch (out.status) {
        case 'accepted':
          return {
            content:
              `La proposta #${proposalId} era stata accettata (fatto #${out.factIds[0]}). ` +
              'Verifica con memory_search se il fatto è ancora attivo.',
            tier,
          };
        case 'merged':
          return {
            content:
              `La proposta #${proposalId} era stata unita al fatto #${out.factIds[0]}. ` +
              'Verifica con memory_search lo stato corrente.',
            tier,
          };
        case 'superseded':
          return {
            content:
              `La proposta #${proposalId} aveva aggiornato il fatto #${out.factIds[0]}. ` +
              'Verifica con memory_search lo stato corrente.',
            tier,
          };
      }
    }
    const note = standing
      ? standingNote(deps.store, ctx.tenant, out.status, out.factIds, pinRequested, tier)
      : '';
    switch (out.status) {
      case 'accepted':
        return {
          content: `Ricordo: ${subject} ${predicate} ${object} (fatto #${out.factIds[0]}, proposta #${proposalId}).${note}`,
          tier,
        };
      case 'merged':
        return {
          content: `Lo sapevo già: ${subject} ${predicate} ${object} (fatto #${out.factIds[0]}, proposta #${proposalId} unita).${note}`,
          tier,
        };
      case 'superseded':
        return {
          content: `Aggiorno: ${subject} ${predicate} ${object} (nuovo fatto #${out.factIds[0]}, proposta #${proposalId}).${note}`,
          tier,
        };
      case 'review':
        return {
          content:
            `Sottoposto a revisione: ${subject} ${predicate} ${object} (fatto #${out.factIds[0]}, proposta #${proposalId}). ` +
            `Controlla \`muffin memory review\` per lo stato corrente.`,
          tier,
        };
      case 'rejected':
        return {
          content: `Non registrato (${proposalDetail(deps, ctx.tenant, proposalId)}).`,
          tier,
        };
      case 'pending':
        return { content: `Proposta #${proposalId} ancora in attesa — riprova più tardi.`, tier };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('memoria occupata')) {
      // The honest half of ADR-0051 Caso 1: the intent is durable (proposal
      // #N is on disk and the next consolidation drain will reconcile it),
      // but no canonical belief exists yet — so the model must not say
      // otherwise.
      return {
        content:
          `Proposta #${proposalId} registrata durevolmente, ma la riconciliazione è rimandata (${message}): ` +
          `il consolidamento la prenderà al prossimo giro. Non dire che lo ricordi finché non è una credenza.`,
        tier: responseTier(),
      };
    }
    return { content: `memory_propose: ${message}`, isError: true, tier: responseTier() };
  }
}

function worstTier(store: MemoryStore, tenant: string, ids: number[]): 0 | 1 | 2 | 3 {
  let tier: 0 | 1 | 2 | 3 = 0;
  for (const id of ids) {
    const ep = store.episodeById(tenant, id);
    if (ep && ep.trustTier > tier) tier = ep.trustTier;
  }
  return tier;
}

function proposalDetail(deps: ProposeDeps, tenant: string, proposalId: number): string {
  const detail = deps.store.proposalById(tenant, proposalId)?.detail;
  return detail ?? 'nessun dettaglio';
}

/**
 * What became of a standing preference, said in the same reply so the model
 * cannot announce a pin that did not happen. Read off the fact row, not off
 * the request: `addFact`'s gate may have declined it.
 *
 * A merge into an existing belief pins it through `store.pinIfEligible`,
 * the same gate `addFact` applies to a new one — owner tier on both this turn
 * and the row, and `origin = 'said'` — so an older inferred row, or a tainted
 * turn, cannot promote a belief to the pinned core.
 */
function standingNote(
  store: MemoryStore,
  tenant: string,
  status: string,
  factIds: number[],
  pinRequested: boolean,
  tier: TrustTier,
): string {
  if (!pinRequested) {
    return (
      " Non appuntato come preferenza: è una tua deduzione, non parole dell'owner. " +
      "Chiedigli se vuole che diventi una preferenza fissa: si appunta solo se la ridice con parole sue (un «sì» da solo non basta). Non dire che l'hai appuntata."
    );
  }
  const id = factIds[0];
  if (id !== undefined && status === 'merged') store.pinIfEligible(tenant, id, tier);
  const pinned = id !== undefined && store.factById(tenant, id)?.pinned === 1;
  return pinned
    ? ' Appuntato come preferenza dell’owner: entra in ogni suo turno. Diglielo in una frase; si toglie con memory_forget o `muffin memory unpin`.'
    : ' Non appuntato: la memoria non lo ha accettato come preferenza fissa (provenienza non sufficiente).';
}
