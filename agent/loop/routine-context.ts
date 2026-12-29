import { recentSignificantEvents, renderRecentEvents } from '../../core/memory/recent-events.js';
import { fence } from '../../core/memory/spotlight.js';
import type { StateAudience } from '../../core/state/project.js';
import { redactText } from '../../core/tracing/redact.js';
import type { TurnRecord } from '../../core/turns/store.js';
import { tenantClass } from '../context/assemble.js';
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

type Destination = 'owner' | 'others' | 'unknown';

/**
 * A chi parla la routine? `cli` è il terminale dell'owner; `telegram` nudo è la
 * chat privata a cui è legato; `telegram:<id>` è l'owner solo se `<id>` è la sua
 * chat privata (id positivo e uguale a quello legato), altrimenti è **altri**
 * (un gruppo, la chat di un altro, un topic). Ogni altro connector è
 * `unknown`: non si sa, e ciò che non si sa non riceve il blocco (ma non perde
 * il recall che ha sempre avuto — il cambio di comportamento è limitato a ciò
 * che è provabilmente altrui).
 */
function routineDestination(
  channel: string,
  owner: { userId?: number | undefined; chatId?: number | undefined } | null,
): Destination {
  if (channel === 'cli' || channel === 'telegram') return 'owner';
  const match = /^telegram:(-?\d+)$/.exec(channel);
  if (match === null) return channel.startsWith('telegram:') ? 'others' : 'unknown';
  const chatId = Number(match[1]);
  const ownerChat = owner?.chatId ?? owner?.userId;
  // Senza un owner leggibile non si può dire né sì né no: non si sa.
  if (ownerChat === undefined) return 'unknown';
  return Number.isSafeInteger(chatId) && chatId > 0 && chatId === ownerChat ? 'owner' : 'others';
}

function readOwner(deps: LoopDeps): { userId?: number; chatId?: number } | null {
  try {
    return deps.workMessageOwner === undefined ? null : deps.workMessageOwner();
  } catch {
    return null;
  }
}

/**
 * Il blocco per questo turno, o `null` se non spetta o non c'è niente da dire.
 * Mai lancia: il contesto è un miglioramento, non una precondizione.
 */
/** Sia la superficie sia l'indirizzo di consegna: il più restrittivo vince. */
function destinationOf(deps: LoopDeps, input: Pick<TurnInput, 'surface' | 'replyTo'>): Destination {
  const owner = readOwner(deps);
  const kinds: Destination[] = [routineDestination(input.surface, owner)];
  const delivery = input.replyTo?.['channel'];
  if (typeof delivery === 'string') kinds.push(routineDestination(delivery, owner));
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
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo'>,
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
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo'>,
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
    if (routineDestination(job.channel, owner) !== 'owner') return null;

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
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo'>,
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
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo'>,
): boolean {
  if (!isOwnerRoutine(input)) return true;
  if (tenantClass(input.principal, input.tenant) !== 'owner') return true;
  return destinationOf(deps, input) !== 'others';
}

/**
 * Il blocco per questo turno, o `null` se non spetta o non c'è niente da dire.
 * Mai lancia: il contesto è un miglioramento, non una precondizione.
 */
export async function recentEventsBlock(
  deps: LoopDeps,
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo'>,
  now: Date,
  timeZone = deps.timeZone,
): Promise<ContentBlock | null> {
  if (deps.memory === undefined) return null;
  // Solo una routine pianificata; il turno interattivo ha il suo recall.
  if (!isOwnerRoutine(input)) return null;
  // Host, mai un gruppo; e il destinatario è provabilmente l'owner e nessun altro.
  if (tenantClass(input.principal, input.tenant) !== 'owner') return null;
  if (destinationOf(deps, input) !== 'owner') return null;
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
 * Who may see compiled owner state in this turn (#1304), fail-closed.
 *
 * Interactive owner in the host tenant: private. A scheduler routine only
 * when its destination is provably the owner (same gate as recent events);
 * a routine to others or to an unproven destination gets `unknown`, which
 * projects nothing. Everyone else is a group audience scoped to their own
 * tenant, where only explicitly group-visible assertions of that tenant can
 * appear — private host state cannot cross by construction.
 */
export function stateAudience(
  deps: LoopDeps,
  input: Pick<TurnInput, 'principal' | 'tenant' | 'surface' | 'jobId' | 'replyTo'>,
): StateAudience {
  if (isOwnerRoutine(input)) {
    if (input.tenant !== 'host') return { kind: 'group', tenantId: input.tenant };
    return destinationOf(deps, input) === 'owner'
      ? { kind: 'owner-private', tenantId: 'host' }
      : { kind: 'unknown' };
  }
  if (input.principal.kind === 'owner' && input.tenant === 'host') {
    return { kind: 'owner-private', tenantId: 'host' };
  }
  return { kind: 'group', tenantId: input.tenant };
}
