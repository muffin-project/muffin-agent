import type { AuthenticatedUpdateOrigin } from '../../core/maintenance/update-requests.js';
import { DELIVERED, type DeliveryOutcome, notDelivered } from '../../core/surface/types.js';
import { redactText } from '../../core/tracing/redact.js';
import { type DiscordApi, DiscordError } from '../discord/api.js';
import { type TelegramApiLike, TelegramError } from '../telegram/api.js';
import { escapeHtml } from '../telegram/render.js';

type Authorization = (origin: AuthenticatedUpdateOrigin) => boolean;

const refused = (): DeliveryOutcome =>
  notDelivered('La destinazione privata della richiesta non è più autorizzata.');

function messageError(status: number): DeliveryOutcome {
  if (status === 0 || status >= 500) {
    return { delivered: false, status: 'possibly_sent', why: 'Esito del messaggio incerto.' };
  }
  return notDelivered('La superficie ha rifiutato il risultato dell’aggiornamento.');
}

export async function sendTelegramUpdateResult(
  api: Pick<TelegramApiLike, 'sendMessage'>,
  origin: AuthenticatedUpdateOrigin,
  text: string,
  authorize: Authorization,
): Promise<DeliveryOutcome> {
  const chat = Number(origin.directAddress);
  if (
    origin.surface !== 'telegram' ||
    origin.directAddress !== origin.ownerId ||
    !Number.isSafeInteger(chat) ||
    chat <= 0 ||
    !authorize(origin)
  )
    return refused();
  try {
    await api.sendMessage(chat, escapeHtml(redactText(text)), { singleAttempt: true });
    return DELIVERED;
  } catch (error) {
    return messageError(error instanceof TelegramError ? error.status : 0);
  }
}

export async function sendDiscordUpdateResult(
  api: Pick<DiscordApi, 'openDm' | 'sendMessage'>,
  origin: AuthenticatedUpdateOrigin,
  text: string,
  authorize: Authorization,
): Promise<DeliveryOutcome> {
  if (origin.surface !== 'discord' || origin.directAddress === null || !authorize(origin))
    return refused();
  let dmId: string;
  try {
    dmId = (await api.openDm(origin.ownerId)).id;
  } catch {
    // The address lookup could not have sent a message.
    return {
      delivered: false,
      status: 'deferred',
      why: 'Il DM di origine non è ancora verificabile.',
    };
  }
  if (dmId !== origin.directAddress || !authorize(origin)) return refused();
  try {
    await api.sendMessage(dmId, redactText(text), { singleAttempt: true });
    return DELIVERED;
  } catch (error) {
    return messageError(error instanceof DiscordError ? error.status : 0);
  }
}
