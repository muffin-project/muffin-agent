import { type GroupAddressKind, stripGroupDecision } from '../core/surface/group-intervention.js';
import type { TurnRecord } from '../core/turns/store.js';
import type { LoopDeps } from './loop/types.js';
import type { ContentBlock, Message } from './providers/types.js';

/**
 * The group intervention judge's application seam (#1315): settle an
 * addressed group turn's final text into the only text anyone may
 * persist or receive, and attempt the journaled owner DM when the
 * verdict is move-private.
 *
 * The verdict settles BEFORE the answer is appended anywhere durable
 * — `agent/loop/round.ts` calls `settleAddressedGroupAnswer` on the
 * final text and persists only the replacement ('' for silence, the
 * deflection for move-private, the stripped body for speak), so a
 * silence/move body never lands in the session transcript or the
 * memory episode. The delivery paths (Telegram ingress fresh and
 * recovered, turn lane) re-enter through `settleGroupText`; the store
 * settle is idempotent per turn, so they replay to the same room
 * text and attempt the same pending move under the same key.
 *
 * Only an `answered` ending is judged. Ask/aborted/error/budget texts
 * are diagnostics the room is owed; they get the unconditional
 * declaration strip and no verdict row — a machinery line must never
 * reach the room, and a failure must never be recorded as a chosen
 * silence. Job turns are not addressed turns (a routine delivered to
 * a group is the owner's schedule speaking, not an intervention):
 * no verdict, no contract — but the declaration strip still applies,
 * wherever the job's text lands.
 */

/**
 * The durable projection of an addressed group turn's transcript
 * (#1315 round 2): before the verdict exists, nothing the model
 * generated may become durable — a tool-round preamble, a thinking
 * block, a tool_use's arguments or a truncated partial prefix could
 * each carry exactly the private detail a silence/move-private
 * verdict then withholds, and a checkpoint written first would keep
 * it in the database through crash, yield and non-answered endings
 * alike. So every durable write (`agent/loop/durability.ts`:
 * checkpoint, suspend, finish, release, close) persists this
 * projection instead of `run.messages`; the live transcript keeps
 * the full bytes for the current lease.
 *
 * Assistant messages keep only their `tool_use` identity (id + name,
 * `input` withheld and marked `groupRedacted` so reconcile never
 * executes {} as if it were the call); text/thinking/provider
 * reasoning are dropped, and a message left with no tool_use is
 * dropped whole (an empty content array is uncompilable on resume).
 * Harness/work assistant lines are code-written, not model detail,
 * and stay. User/tool evidence stays: it is what a resume reasons
 * from, and the room's own words are already the room's.
 *
 * Cost, declared: a resumed addressed turn loses its prior
 * assistant wording (history included — it survives in the session
 * transcript the next turn replays) and an interrupted tool call
 * must be re-issued by the model instead of replayed from args
 * nobody kept. Privacy before verdict wins over that continuity.
 */
export function durableGroupMessages(record: TurnRecord, messages: readonly Message[]): Message[] {
  if (!isAddressedGroupTurn(record)) return [...messages];
  const out: Message[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || message.origin === 'harness' || message.origin === 'work') {
      out.push(message);
      continue;
    }
    const uses = message.content.filter(
      (block): block is Extract<ContentBlock, { type: 'tool_use' }> => block.type === 'tool_use',
    );
    if (uses.length === 0) continue;
    const { providerMetadata: _dropped, ...rest } = message;
    out.push({
      ...rest,
      content: uses.map((block) => ({
        type: 'tool_use' as const,
        id: block.id,
        name: block.name,
        input: {},
        groupRedacted: true as const,
      })),
    });
  }
  return out;
}

export function isAddressedGroupTurn(record: TurnRecord): boolean {
  return (
    record.jobId === null &&
    record.surface === 'telegram' &&
    record.tenant.startsWith('group:telegram:') &&
    record.counters.room?.audience.kind === 'group' &&
    (record.principal.kind === 'member' || record.principal.kind === 'owner')
  );
}

/** Address kind from the durable reply address the ingress wrote;
 * legacy rows without it derive conservatively from the input text. */
export function groupAddressKindOf(record: TurnRecord): GroupAddressKind {
  const raw = record.replyTo?.['groupAddress'];
  if (raw === 'command' || raw === 'reply' || raw === 'mention') return raw;
  return /^\/[a-z]+(?:@\w+)?(?:\s|$)/i.test((record.inputText ?? '').trim())
    ? 'command'
    : 'mention';
}

/** The paired owner DM chat right now, for the journal snapshot.
 * Read through the same binding the connector re-verifies at send;
 * anything unprovable snapshots as absent and refuses at send. */
function ownerChatSnapshot(deps: LoopDeps): number | undefined {
  try {
    const binding = deps.workMessageOwner?.();
    const chatId = binding?.chatId ?? binding?.userId;
    return chatId !== undefined && Number.isSafeInteger(chatId) && chatId > 0 ? chatId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Settle an addressed group turn's final answer into its replacement
 * text, journaling verdict + move (with the owner snapshot) — no DM
 * attempt here: delivery owns the attempt, the drain owns recovery.
 * Returns null when this is not an addressed group turn, so the
 * caller keeps its own text (job/group strip is the caller's).
 * Without a wired ledger the declaration is stripped and the turn
 * speaks: no unrecorded silence, no unjournaled DM.
 */
export function settleAddressedGroupAnswer(
  deps: LoopDeps,
  record: TurnRecord,
  text: string,
  quote?: string,
): { text: string; verdict: 'speak' | 'silence' | 'move_private' } | null {
  if (!isAddressedGroupTurn(record)) return null;
  const store = deps.groupIntervention;
  const room = record.counters.room;
  if (store === undefined || room === undefined)
    return { text: stripGroupDecision(text), verdict: 'speak' };
  const ownerRaised = room.audience.kind === 'group' && room.audience.ownerPresent === true;
  const settled = store.settle({
    turnId: record.id,
    roomId: room.id,
    tenantId: record.tenant,
    addressKind: groupAddressKindOf(record),
    text,
    quote: quote ?? record.inputText ?? '',
    senderId:
      record.principal.kind === 'member' || record.principal.kind === 'owner'
        ? record.principal.externalId
        : undefined,
    ownerRaised,
    ownerChatId: ownerChatSnapshot(deps),
  });
  return { text: settled.groupText, verdict: settled.row.verdict };
}

export async function settleGroupText(
  deps: LoopDeps,
  record: TurnRecord,
  text: string,
  stopped: string,
  quote?: string,
): Promise<string> {
  if (!isAddressedGroupTurn(record)) {
    // Not judged — but a job turn, or any turn landing in a group
    // room, never carries the declaration machinery to its audience.
    return record.jobId !== null ||
      record.tenant.startsWith('group:') ||
      record.counters.room?.audience.kind === 'group'
      ? stripGroupDecision(text)
      : text;
  }
  if (stopped !== 'answered') return stripGroupDecision(text);
  const settled = settleAddressedGroupAnswer(deps, record, text, quote);
  if (settled === null) return stripGroupDecision(text);
  const move = deps.groupIntervention?.pendingMove(record.id) ?? null;
  if (move !== null) await attemptMove(deps, move.turnId);
  return settled.text;
}

/**
 * Attempt one journaled private move through the fixed-destination
 * port. The journal row already exists (written with the verdict,
 * before any send); this only records the outcome. `deferred` (429,
 * stopping — provably nothing sent) stays pending for the drain,
 * with the next-attempt instant persisted: Telegram's retry-after
 * when the port names it (+1s guard, the window's edge is not its
 * opening), else a bounded exponential backoff by attempt count.
 * A move whose persisted instant is still future is not attempted
 * at all — settle replays and drain passes alike — so no caller can
 * flood a 429 window by re-entering. `refused` (destination
 * unprovable, pairing changed since the snapshot), `failed`
 * (deterministic Telegram refusal — provably nothing sent, retrying
 * would refuse again) and `possibly_sent` (ambiguous) are terminal
 * and distinct in the ledger. Without a wired port the move stays
 * pending and the ledger says so, rather than pretending delivery.
 */
export async function attemptMove(deps: LoopDeps, turnId: string): Promise<void> {
  const store = deps.groupIntervention;
  const send = deps.sendOwnerPrivateMove;
  if (store === undefined || send === undefined) return;
  const move = store.pendingMove(turnId);
  if (move === null) return;
  const startedAt = deps.now?.() ?? new Date();
  if (move.nextAttemptAt !== null && Date.parse(move.nextAttemptAt) > startedAt.getTime()) return;
  let outcome: 'sent' | 'possibly_sent' | 'deferred' | 'refused' | 'failed';
  let retryAfterSeconds: number | undefined;
  try {
    const raw = await send(move.turnId, move.messageId, move.dmText, move.ownerChatId);
    if (typeof raw === 'string') {
      outcome = raw;
    } else {
      outcome = raw.status;
      retryAfterSeconds = raw.retryAfterSeconds;
    }
  } catch {
    outcome = 'possibly_sent';
  }
  // The retry window runs from the instant the send FINISHED — when
  // Telegram's 429 (or the guard's deferral) was actually received —
  // not from the attempt's start: a slow send must not eat the
  // window and leave next_attempt already past, which the next drain
  // pass would retry inside the rate limit.
  const finishedAt = deps.now?.() ?? new Date();
  const deferredNextAttemptAt =
    outcome !== 'deferred'
      ? undefined
      : new Date(
          finishedAt.getTime() +
            (retryAfterSeconds !== undefined &&
            Number.isFinite(retryAfterSeconds) &&
            retryAfterSeconds >= 0
              ? Math.min(retryAfterSeconds, 30 * 24 * 3600) * 1000 + 1000
              : Math.min(300, 5 * 2 ** move.attempts) * 1000),
        ).toISOString();
  try {
    store.markMove(turnId, outcome === 'deferred' ? 'pending' : outcome, {
      refusal:
        outcome === 'refused'
          ? 'destination_unproven'
          : outcome === 'failed'
            ? 'deterministic_refusal'
            : undefined,
      nextAttemptAt: deferredNextAttemptAt,
    });
  } catch {
    /* bookkeeping may not undo a DM that already landed; the journal
       row stays pending and the drain re-offers it under the same
       idempotency key, which the delivery journal dedups. */
  }
}

/** Moves attempted per drain pass. Declared, not silent: the drain
 * recounts what is still pending after the pass and returns it, so
 * a backlog past the cap is a number the caller logs, not a loss. */
export const MOVE_DRAIN_LIMIT = 20;

/**
 * Drain due pending private moves (crash recovery / connector poll).
 * Moves still inside their persisted retry-after window are counted
 * in `remaining` but never attempted; `nextAttemptAt` is the
 * earliest future instant the caller arms its wake timer for, so a
 * deferred DM lands at its deadline even if no update arrives.
 *
 * Every move is picked with a FRESH now, not the pass's start
 * instant: a slow send advances the clock, and a move whose window
 * opened meanwhile is due in this same pass, while a deferral's
 * next attempt is anchored to its own send's finish (attemptMove).
 * The cap still bounds attempts per pass — a backlog past it stays
 * due in `remaining`, and the caller's wake schedules the next pass
 * immediately instead of waiting for an update. A move attempted
 * here is never re-picked in the same pass, even if its bookkeeping
 * write failed and it still reads due: one attempt per pass is the
 * flood guard when the journal cannot record the deferral.
 */
export async function drainPendingMoves(
  deps: LoopDeps,
  limit = MOVE_DRAIN_LIMIT,
): Promise<{ attempted: number; remaining: number; nextAttemptAt: string | null }> {
  const store = deps.groupIntervention;
  if (store === undefined || deps.sendOwnerPrivateMove === undefined)
    return {
      attempted: 0,
      remaining: store?.pendingCount() ?? 0,
      nextAttemptAt: store?.nextPendingAttemptAt(deps.now?.() ?? new Date()) ?? null,
    };
  const attempted = new Set<string>();
  while (attempted.size < limit) {
    const now = deps.now?.() ?? new Date();
    // Fetch past the already-attempted rows: at most `attempted.size`
    // due rows can be ones this pass already tried.
    const due = store.pendingMoves(attempted.size + 1, now);
    const move = due.find((candidate) => !attempted.has(candidate.turnId));
    if (move === undefined) break;
    attempted.add(move.turnId);
    await attemptMove(deps, move.turnId);
  }
  return {
    attempted: attempted.size,
    remaining: store.pendingCount(),
    nextAttemptAt: store.nextPendingAttemptAt(deps.now?.() ?? new Date()),
  };
}
