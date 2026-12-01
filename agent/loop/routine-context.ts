import { recentSignificantEvents, renderRecentEvents } from '../../core/memory/recent-events.js';
import { tenantClass } from '../context/assemble.js';
import type { ContentBlock } from '../providers/types.js';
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
        : await deps.eventSignals.annotate(input.tenant, events, now, deps.timeZone);
    const text = renderRecentEvents(annotated, now, deps.timeZone);
    return text === '' ? null : { type: 'text', text };
  } catch {
    return null;
  }
}
