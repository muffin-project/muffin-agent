import { DateTime } from 'luxon';
import { commitmentAnchor, resolveLineage } from '../core/scheduler/commitments.js';
import {
  type InitiativeFinal,
  type InitiativeRow,
  observedWakeAwake,
  settleInitiativeText,
} from '../core/scheduler/initiative.js';
import { decideProactive } from '../core/scheduler/proactivity.js';
import { type Candidate, detectCandidate } from '../core/scheduler/routine-judgment.js';
import { resolveRoutineRoom } from '../core/surface/room.js';
import type { LoopDeps } from './loop/types.js';

/**
 * The one sensor read behind every state-deviation judgment (#1311
 * routine gate, #1329 initiative preparation): charged facts and
 * active state assertions through `detectCandidate`. A broken read is
 * no candidate, never a crash and never an invented signal.
 */
export function deviationCandidate(
  deps: LoopDeps,
  policy: 'never' | 'adapt' | 'adapt_or_skip',
  now: Date = deps.now?.() ?? new Date(),
): Candidate | null {
  try {
    // The detector's dedicated query, eligibility before any cap —
    // never the prompt section's charged five, which newer ineligible
    // rows can starve (see MemoryStore.routineDeviationFacts).
    const facts = (deps.memory?.store.routineDeviationFacts('host', now) ?? []).map((f) => ({
      id: f.id,
      importance: f.importance,
      trustTier: f.trustTier,
      origin: f.origin,
      recordedAt: f.recordedAt,
      validFrom: f.validFrom,
      validTo: f.validTo,
    }));
    const state = deps.state ?? deps.memory?.store.state;
    const assertions = (state?.activeAssertions('host') ?? []).map((a) => ({
      id: a.id,
      dimension: a.dimension,
      label: a.value.label,
      sourceKind: a.sourceKind,
      trustTier: a.trustTier,
      recordedAt: a.recordedAt,
      validFrom: a.validFrom,
      validTo: a.validTo,
      subject: a.subject,
    }));
    return detectCandidate({ policy, facts, assertions, now });
  } catch {
    return null;
  }
}

export type InitiativeRevalidation =
  | { state: 'not_prepare' }
  | { state: 'ok'; row: InitiativeRow }
  | { state: 'blocked'; row: InitiativeRow; reason: Exclude<InitiativeFinal, 'answered'> };

/**
 * The one revalidation of a prepared initiative, run before the
 * preparation fires and again at its final outcome — a resume after
 * ask/suspend/continuable is a new moment, and the evidence, the
 * rails and the room may all have moved since prepare. Fail-closed:
 * anything that no longer holds cancels in recorded silence.
 *
 * - expiry: the anchor's local date has passed, or the commitment's
 *   moment arrived (the commitment lane owns it now);
 * - staleness: the commitment was done/removed/rescheduled, or the
 *   state candidate no longer detects on the prepared signal ids;
 * - tier/lineage, budget, quiet: `decideProactive` again, on current
 *   values (an observed wake still beats quiet);
 * - privacy: the destination is no longer provably owner-private;
 * - dedup/cooldown: the signal, or another anchor today, already
 *   produced the day's one unsolicited share.
 */
export function revalidateInitiative(
  deps: LoopDeps,
  jobId: string,
  channel: string,
  now: Date = deps.now?.() ?? new Date(),
): InitiativeRevalidation {
  const store = deps.initiative;
  if (store === undefined) return { state: 'not_prepare' };
  const row = store.getByJobId(jobId);
  if (row === null || row.role !== 'prepare') return { state: 'not_prepare' };
  if (row.verdict !== 'prepare') return { state: 'blocked', row, reason: 'stale' };
  const blocked = (reason: Exclude<InitiativeFinal, 'answered'>): InitiativeRevalidation => ({
    state: 'blocked',
    row,
    reason,
  });

  const quietHours = deps.quietHours;
  if (quietHours === undefined) return blocked('stale');
  const localDate = DateTime.fromJSDate(now, { zone: quietHours.timezone }).toFormat('yyyy-MM-dd');
  if (localDate !== row.localDate) return blocked('stale');

  const job = deps.jobs?.get(jobId) ?? null;
  if (job !== null && (job.channel !== channel || job.origin.tenant !== 'host')) {
    return blocked('stale');
  }
  const ownerPrivate =
    resolveRoutineRoom({
      channel,
      tenant: 'host',
      sessionKey: '',
      owner: deps.workMessageOwner?.() ?? null,
    }).audience.kind === 'owner-private';
  if (!ownerPrivate) return blocked('not_owner_private');
  if (store.sharedToday(row.localDate, row.kind)) return blocked('cooldown');

  const commitmentIds = row.signalIds.filter((id) => id.startsWith('commitment:'));
  const candidateIds = row.signalIds.filter(
    (id) => id.startsWith('fact:') || id.startsWith('state:'),
  );
  if (commitmentIds.length === 0 && candidateIds.length === 0) return blocked('stale');

  let triggerTier: 0 | 1 | 2 | 3 = 0;
  let lineage: { ownerBytes: boolean; untrusted: boolean } | undefined;
  for (const id of commitmentIds) {
    if (store.hasSharedSignal(id)) return blocked('already_shared');
    const dueMatch = /(\d{4}-\d{2}-\d{2}T[\d:.]+Z)$/.exec(id);
    const dueAt = new Date(dueMatch?.[1] ?? '');
    if (!Number.isFinite(dueAt.getTime()) || dueAt.getTime() <= now.getTime()) {
      return blocked('cancelled');
    }
    const current = deps.todos
      .dueCommitments('host', dueAt)
      .find((c) => commitmentAnchor(c) === id);
    if (current === undefined) return blocked('cancelled');
    triggerTier = current.tier;
    lineage = resolveLineage(
      deps.turns,
      deps.memory?.store,
      'host',
      current.armedTurnId ?? null,
      current.text,
    );
  }
  if (candidateIds.length > 0) {
    const candidate = deviationCandidate(deps, 'adapt_or_skip', now);
    const stillThere =
      candidate !== null && candidate.signalIds.some((id) => candidateIds.includes(id));
    if (!stillThere) return blocked('cancelled');
    for (const id of candidateIds) {
      if (store.hasSharedSignal(id)) return blocked('already_shared');
    }
  }

  const decision = decideProactive(
    {
      tier: triggerTier,
      channel,
      kind: commitmentIds.length > 0 ? 'commitment_due' : 'fact_actionable',
      anchor: row.signalIds[0] ?? jobId,
      ...(lineage === undefined ? {} : { lineage }),
    },
    {
      now,
      quietHours,
      budgetExhausted: deps.budgetExhausted('host'),
      // Observed wake beats quiet only inside the anchor window: a
      // preparation resumed that night is back under the quiet rail.
      ownerAwake: observedWakeAwake({
        kind: row.kind,
        source: row.source,
        anchorAt: new Date(row.anchorAt ?? row.decidedAt),
        now,
      }),
    },
  );
  if (decision.effect === 'deny') return blocked('tainted_signal');
  if (decision.effect === 'defer') return blocked(decision.reason);
  return { state: 'ok', row };
}

/**
 * Settle a preparation final through the revalidation gate: an
 * answered share that no longer revalidates at delivery time is
 * recorded silence, exactly like every non-share final. Returns the
 * deliverable text, '' for silence, or null when the job is not an
 * initiative preparation.
 */
export function settleInitiativeFinal(
  deps: LoopDeps,
  jobId: string,
  channel: string,
  text: string,
  final: InitiativeFinal,
  now: Date = deps.now?.() ?? new Date(),
): string | null {
  const store = deps.initiative;
  if (store === undefined) return null;
  if (final === 'answered') {
    const check = revalidateInitiative(deps, jobId, channel, now);
    if (check.state === 'not_prepare') return null;
    if (check.state === 'blocked') {
      return settleInitiativeText(store, jobId, '', check.reason);
    }
  }
  return settleInitiativeText(store, jobId, text, final);
}

/**
 * Pre-fire cancel: revalidate, and on any block close the diary as
 * recorded silence. True when the preparation must not run.
 */
export function cancelInitiativeIfBlocked(
  deps: LoopDeps,
  jobId: string,
  channel: string,
  now: Date = deps.now?.() ?? new Date(),
): boolean {
  const store = deps.initiative;
  if (store === undefined) return false;
  const check = revalidateInitiative(deps, jobId, channel, now);
  if (check.state !== 'blocked') return false;
  settleInitiativeText(store, jobId, '', check.reason);
  return true;
}
