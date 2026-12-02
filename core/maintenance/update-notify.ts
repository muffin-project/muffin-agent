import type { DeliveryOutcome } from '../surface/types.js';
import type { AuthenticatedUpdateOrigin, UpdateRequestStore } from './update-requests.js';

export type DeliverUpdateResult = (
  origin: AuthenticatedUpdateOrigin,
  text: string,
) => Promise<DeliveryOutcome>;

/** Delivers terminal requests to their recorded origin. Never redirects a stale route. */
export async function deliverUpdateResults(
  store: UpdateRequestStore,
  local: boolean,
  deliver: DeliverUpdateResult,
): Promise<void> {
  for (const receipt of store.awaitingNotices(local)) {
    if (!store.claimNotice(receipt.id)) continue;
    const text =
      receipt.state === 'succeeded'
        ? 'Aggiornamento completato. Muffin è ripartito con la nuova versione.'
        : receipt.state === 'unchanged'
          ? 'Muffin ha mantenuto la versione già in uso.'
          : receipt.state === 'pending_restart'
            ? 'La nuova versione è pronta. Il riavvio va verificato dal terminale con `muffin gateway status`.'
            : receipt.state === 'uncertain'
              ? 'Mi sono fermato perché l’attivazione va verificata. Controlla dal terminale con `muffin gateway status`.'
              : 'Non sono riuscito a completare l’aggiornamento.';
    let result: DeliveryOutcome;
    try {
      result = await deliver(receipt.origin, text);
    } catch {
      // The transport can have written just before throwing. Do not send twice.
      continue;
    }
    if (result.delivered) store.settleNotice(receipt.id, 'sent');
    else if (result.status === 'deferred') store.settleNotice(receipt.id, 'pending');
    else if (result.status !== 'possibly_sent') store.settleNotice(receipt.id, 'failed');
  }
}
