import { recentSignificantEvents, renderRecentEvents } from '../../core/memory/recent-events.js';
import { fence } from '../../core/memory/spotlight.js';
import type { StateAudience } from '../../core/state/project.js';
import { type Room, resolveTurnRoom, roomStateAudience } from '../../core/surface/room.js';
import { redactText } from '../../core/tracing/redact.js';
import type { TurnRecord } from '../../core/turns/store.js';
import type { ContentBlock } from '../providers/types.js';
import { providerMessages } from './provider-checkpoint.js';
import type { LoopDeps, TurnInput } from './types.js';

/**
 * Il contesto personale di una routine (D1 e D3 del design di proattività).
 *
 * Una routine gira con `promptMode: 'minimal'` e col recall che usa **il suo
 * obiettivo** come query: ciò che l'owner ha vissuto ieri non c'entra col testo
 * del compito, quindi non arriva mai («buongiorno comico» il giorno dopo un
 * lutto). Qui si aggiunge, solo per le routine il cui output va **all'owner e a
 * nessun altro**, il blocco degli eventi recenti importanti, indipendente dal
 * testo.
 *
 * **La privacy è un invariante e sta in codice** (D3): il blocco non entra mai
 * in un turno di gruppo o di terzi, né in una routine il cui destinatario non è
 * provabilmente il DM dell'owner. Ciò che non si sa, si esclude: un canale che
 * non si riconosce è un canale senza il blocco. Cosa farne, invece, lo decide il
 * modello (`renderRecentEvents`).
 */

/**
 * The room of a routine turn is its proven destination (#1308): the
 * room resolved at ingress when present, otherwise resolved here from
 * surface + delivery channel + paired owner (the more restrictive of
 * the two channels wins inside `resolveTurnRoom`). A routine to
 * `telegram:<ownerChat>#<thread>` is the owner's side room; the same
 * shape on another chat is unknown and projects nothing private.
 */
export function roomOf(
  deps: LoopDeps,
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo' | 'room'> & {
    session?: Pick<TurnInput['session'], 'id'>;
  },
): Room {
  if (input.room !== undefined) return input.room;
  return resolveTurnRoom({
    principal: input.principal,
    tenant: input.tenant,
    surface: input.surface,
    sessionKey: input.session?.id ?? '',
    replyTo: input.replyTo,
    jobId: input.jobId,
    owner: readOwner(deps),
  });
}

function readOwner(deps: LoopDeps): { userId?: number; chatId?: number } | null {
  try {
    return deps.workMessageOwner === undefined ? null : deps.workMessageOwner();
  } catch {
    return null;
  }
}

/**
 * Destination trichotomy for the two section gates that predate the
 * room and keep their own contract (D3): recall and the job clock.
 * `others` is provably someone else — a Telegram group chat, a chat
 * that is not the paired owner chat, a malformed Telegram address.
 * `unknown` is a destination this code cannot classify (an explicit
 * Discord channel, an unpaired positive Telegram chat): it receives
 * no events/state/creation context (room gate, owner-private only),
 * but it does not lose the recall and owner clock a host routine
 * always had — the tightening is limited to what is provably others.
 * The most restrictive named channel wins.
 */
type DestinationKind = 'owner' | 'others' | 'unknown';

function channelKind(
  channel: string,
  owner: { userId?: number; chatId?: number } | null,
): DestinationKind {
  if (channel === 'cli' || channel === 'telegram' || channel === 'discord') return 'owner';
  const match = /^telegram:(-?\d+)(?:#\d+)?$/.exec(channel);
  if (match === null) return channel.startsWith('telegram:') ? 'others' : 'unknown';
  const chatId = Number(match[1]);
  if (!Number.isSafeInteger(chatId) || chatId <= 0) return 'others';
  const ownerChat = owner?.chatId ?? owner?.userId;
  if (ownerChat === undefined) return 'unknown';
  return chatId === ownerChat ? 'owner' : 'others';
}

function destinationKind(
  deps: LoopDeps,
  input: Pick<TurnInput, 'surface' | 'replyTo' | 'replyChannel'>,
): DestinationKind {
  const owner = readOwner(deps);
  const channels = [input.surface];
  if (typeof input.replyTo?.channel === 'string') channels.push(input.replyTo.channel);
  if (typeof input.replyChannel === 'string') channels.push(input.replyChannel);
  const kinds = channels.map((channel) => channelKind(channel, owner));
  // A named reply chat that is provably a group/other chat narrows too,
  // whatever shape the channel strings take. A string chatId is parsed
  // and compared to the paired owner exactly like the numeric form: a
  // positive string naming someone else ("9999") is others, not a
  // detail to ignore beside a bare owner channel — ignoring it used to
  // re-widen recall and the owner clock to that chat. A present chatId
  // that cannot be proven either way is unknown.
  const chatId = input.replyTo?.chatId;
  if (chatId !== undefined) {
    if (typeof chatId === 'number' && Number.isSafeInteger(chatId)) {
      kinds.push(channelKind(`telegram:${chatId}`, owner));
    } else if (typeof chatId === 'string' && /^-?\d+$/.test(chatId)) {
      const parsed = BigInt(chatId);
      const ownerChat = owner?.chatId ?? owner?.userId;
      kinds.push(
        parsed <= 0n
          ? 'others'
          : ownerChat === undefined
            ? 'unknown'
            : Number.isSafeInteger(ownerChat) && parsed === BigInt(ownerChat)
              ? 'owner'
              : 'others',
      );
    } else {
      kinds.push('unknown');
    }
  }
  if (kinds.includes('others')) return 'others';
  if (kinds.includes('unknown')) return 'unknown';
  return 'owner';
}

const isOwnerRoutine = (input: Pick<TurnInput, 'principal' | 'jobId'>): boolean =>
  input.jobId !== undefined &&
  input.principal.kind === 'system' &&
  input.principal.source === 'scheduler';

/** "Today" for a date-bound goal is the date of its cron in the job's zone. */
export function routineTimeZone(
  deps: LoopDeps,
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo' | 'room'>,
): string | undefined {
  if (!isOwnerRoutine(input) || input.jobId === undefined) return deps.timeZone;
  try {
    const job = deps.jobs?.get(input.jobId);
    return job?.oncePerLocalDay &&
      job.origin.tenant === input.tenant &&
      job.channel === input.surface &&
      job.channel === input.replyTo?.channel
      ? job.timezone
      : deps.timeZone;
  } catch {
    // An optional context lookup must not stop an existing reminder.
    return deps.timeZone;
  }
}

type RoutineCreation = { createdAt: string; excerpt: string | null };
const MAX_CREATION_TEXT = 500;

function positiveId(id: number | undefined): id is number {
  return id !== undefined && Number.isSafeInteger(id) && id > 0;
}

function matchesPrivateOrigin(
  source: TurnRecord,
  channel: string,
  owner: ReturnType<typeof readOwner>,
): boolean {
  const { principal, replyTo, surface } = source;
  // The stored reply address witnesses the audience at creation. A default
  // surface resolved with today's pairing cannot witness that earlier audience.
  if (source.tenant !== 'host' || principal.kind !== 'owner' || replyTo?.channel !== channel)
    return false;
  if (surface === 'cli') {
    return channel === 'cli' && principal.connector === 'cli' && principal.externalId === 'local';
  }
  const userId = owner?.userId;
  // Creation context is bound to the main owner chat only: a side
  // thread is a separate room, and neither the excerpt nor the date
  // block is carried into it (the routine still gets its goal,
  // recall, events and state there as an owner-private room).
  return (
    surface === 'telegram' &&
    principal.connector === 'telegram' &&
    positiveId(userId) &&
    principal.externalId === String(userId) &&
    replyTo.chatId === userId &&
    channel === `telegram:${userId}` &&
    replyTo.threadId === undefined
  );
}

function creationExcerpt(
  deps: LoopDeps,
  turnId: string | null,
  createdAt: string,
  channel: string,
  owner: ReturnType<typeof readOwner>,
): string | null {
  if (turnId === null) return null;
  try {
    const source = deps.turns.get(turnId);
    if (
      source === null ||
      !matchesPrivateOrigin(source, channel, owner) ||
      source.createdAt > createdAt
    )
      return null;
    const ingress = providerMessages(source).find(
      (message) =>
        message.role === 'user' && (message.origin === 'owner' || message.origin === 'external'),
    );
    if (ingress?.origin !== 'owner' || ingress.hasVerifiedInputText !== true) return null;
    if (typeof ingress.authoredText !== 'string') return null;
    const text = redactText(ingress.authoredText).trim();
    if (text.length <= MAX_CREATION_TEXT) return text || null;
    return `${text.slice(0, MAX_CREATION_TEXT - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`;
  } catch {
    return null;
  }
}

function routineCreation(
  deps: LoopDeps,
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo' | 'room'>,
): RoutineCreation | null {
  if (!isOwnerRoutine(input) || input.tenant !== 'host' || input.jobId === undefined) return null;
  try {
    const job = deps.jobs?.get(input.jobId);
    if (
      job?.kind !== 'goal' ||
      job.once ||
      job.origin.tenant !== input.tenant ||
      job.origin.principal !== 'owner' ||
      job.channel !== input.surface ||
      job.channel !== input.replyTo?.channel
    )
      return null;
    const owner = readOwner(deps);
    if (job.channel !== 'cli' && !positiveId(owner?.chatId ?? owner?.userId)) return null;
    // Main destination only, side thread excluded (see
    // `matchesPrivateOrigin`): the date block does not ride into a
    // side room either.
    if (job.channel.includes('#')) return null;
    if (roomOf(deps, { ...input, surface: job.channel }).audience.kind !== 'owner-private')
      return null;

    const createdAt = job.createdAt.toISOString();
    return {
      createdAt,
      excerpt: creationExcerpt(deps, job.origin.turnId, createdAt, job.channel, owner),
    };
  } catch {
    // Context is optional. An unavailable job row must never stop the fire.
    return null;
  }
}

/** Historical context for D4. The job still owns the task, authority and delivery. */
export function routineCreationBlock(
  deps: LoopDeps,
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo' | 'room'>,
): ContentBlock | null {
  const creation = routineCreation(deps, input);
  if (creation === null) return null;
  const date = `Routine created: ${creation.createdAt}`;
  const body =
    creation.excerpt === null
      ? date
      : `${date}\nVerified opening text of the creation turn:\n${creation.excerpt}`;
  const note =
    creation.excerpt === null
      ? 'Historical context. Use the scheduled task as written.'
      : 'Use this historical evidence to interpret the scheduled task, within its existing permissions and delivery policy. ' +
        'Deliver explicit reminders even when recent events affect the tone. An optional ritual may adapt or stay silent. ' +
        'If the intent is unclear, carry out the scheduled task.';
  return { type: 'text', text: fence('ROUTINE-CREATION', body, note).block };
}

/**
 * Il recall automatico può portare la memoria dell'owner in questo turno? No se
 * è una routine del tenant host la cui consegna è provabilmente **altrui**: il
 * suo output va a un gruppo o a un'altra persona, e un fatto privato recuperato
 * dalla somiglianza col compito ci finirebbe dentro (D3). Per le routine nate in
 * un gruppo il recall è già del tenant di gruppo.
 */
export function routineMayRecallOwnerMemory(
  deps: LoopDeps,
  input: Pick<
    TurnInput,
    'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo' | 'replyChannel' | 'room'
  >,
): boolean {
  // A group/direct room recalls its own tenant (tenant isolation),
  // never host facts. On host, an owner-private room recalls; a host
  // routine to a destination that is not provably others keeps the
  // recall it always had (D3: an unrecognised connector loses the
  // events block, not recall). Every other host turn whose room is
  // not owner-private — an EI wake or agent turn bound for a group —
  // recalls nothing of the owner's.
  const room = roomOf(deps, input);
  if (room.audience.kind === 'owner-private') return true;
  if (input.tenant !== 'host') return true;
  return isOwnerRoutine(input) && destinationKind(deps, input) !== 'others';
}

/**
 * The job clock: a host scheduler turn is the owner's own work, and
 * its reminders/receipts read the owner's clock even when the room
 * cannot prove the destination owner-private (unpaired positive
 * chat, explicit Discord channel). A destination provably others
 * gets UTC, like every shared room. This widens nothing else: prompt
 * class, state, events and tools stay room-gated.
 */
export function ownerClockApplies(
  deps: LoopDeps,
  input: Pick<
    TurnInput,
    'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo' | 'replyChannel' | 'room'
  >,
): boolean {
  if (
    input.principal.kind !== 'system' ||
    input.principal.source !== 'scheduler' ||
    input.tenant !== 'host'
  )
    return false;
  // A once-per-local-day job carries its own proven timezone: that
  // clock is the job's, not the owner's private clock, and it applies
  // even when the recipient is someone else (their local date is the
  // whole point of the job).
  if (input.jobId !== undefined) {
    try {
      const job = deps.jobs?.get(input.jobId);
      if (
        job?.oncePerLocalDay &&
        job.origin.tenant === input.tenant &&
        job.channel === input.surface &&
        job.channel === input.replyTo?.channel
      )
        return true;
    } catch {
      // fall through to the destination gate
    }
  }
  return destinationKind(deps, input) !== 'others';
}

/**
 * Il blocco per questo turno, o `null` se non spetta o non c'è niente da dire.
 * Mai lancia: il contesto è un miglioramento, non una precondizione.
 */
export async function recentEventsBlock(
  deps: LoopDeps,
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo' | 'room'>,
  now: Date,
  timeZone = deps.timeZone,
): Promise<ContentBlock | null> {
  if (deps.memory === undefined) return null;
  // Solo una routine pianificata; il turno interattivo ha il suo recall.
  if (!isOwnerRoutine(input)) return null;
  // Host, mai un gruppo; e il destinatario è provabilmente l'owner e nessun altro.
  if (input.tenant !== 'host') return null;
  if (roomOf(deps, input).audience.kind !== 'owner-private') return null;
  try {
    const events = recentSignificantEvents(deps.memory.store, input.tenant, deps.recentEvents);
    if (events.length === 0) return null;
    const annotated =
      deps.eventSignals === undefined
        ? events
        : await deps.eventSignals.annotate(input.tenant, events, now, timeZone);
    const text = renderRecentEvents(annotated, now, timeZone);
    return text === '' ? null : { type: 'text', text };
  } catch {
    return null;
  }
}

/**
 * Who may see compiled owner state in this turn (#1304, #1308): the
 * room's audience, 1:1. Owner-private sees host state; a group sees
 * only its own group-visible rows plus dimensions the owner explicitly
 * shared to that tenant (projection enforces the ceiling);
 * direct-unverified and unknown project nothing.
 */
export function stateAudience(
  deps: LoopDeps,
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo' | 'room'>,
): StateAudience {
  return roomStateAudience(roomOf(deps, input));
}
