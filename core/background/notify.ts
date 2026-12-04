import type { DeliveryOutcome } from '../surface/types.js';
import { type BackgroundTask, type BackgroundTaskStore, noticeFor } from './tasks.js';

/**
 * L'avviso di fine lavoro, una volta sola, alla chat di origine (ADR-0118, U3).
 *
 * Legge dal registro i lavori terminali con l'avviso `pending`, lo reclama in
 * modo atomico (`pending → attempting`) e lo spedisce attraverso la porta che
 * già serve il canale di origine. Tre scelte, tutte da fatti:
 *
 * - **Una volta sola.** Il reclamo è un `UPDATE … WHERE notice = 'pending'`: due
 *   passate (due processi, due tick) non possono spedire lo stesso avviso.
 * - **Il dubbio non si rispedisce.** Un avviso rimasto `attempting` dopo un
 *   crash può essere già arrivato; ritentarlo sarebbe il doppione che il journal
 *   di consegna esiste per evitare. Resta `attempting`, visibile a chi guarda.
 * - **La consegna non cambia l'esito del lavoro.** Se il canale non c'è o
 *   rifiuta, l'avviso diventa `failed:<motivo>` e il lavoro resta `succeeded`.
 *   Un avviso rimandato a un canale non ancora connesso (`deferred`) torna
 *   `pending` e riparte alla passata dopo: al boot il canale arriva dopo.
 */

export type NoticeDeliver = (channel: string, text: string) => Promise<DeliveryOutcome>;

/** Quanto spesso si cercano avvisi da mandare. Un avviso di fine lavoro non è un allarme: pochi secondi bastano. */
const NOTICE_EVERY_MS = 5_000;

export async function deliverPendingNotices(
  store: BackgroundTaskStore,
  deliver: NoticeDeliver,
  log: (line: string) => void = () => {},
): Promise<{ sent: number; failed: number; skipped: number }> {
  const out = { sent: 0, failed: 0, skipped: 0 };
  for (const task of store.awaitingNotice()) {
    const text = noticeFor(task);
    if (text === null) {
      store.noNotice(task.id);
      out.skipped += 1;
      continue;
    }
    if (!store.claimNotice(task.id)) continue;
    let outcome: DeliveryOutcome;
    try {
      outcome = await deliver(task.originChannel, text);
    } catch (error) {
      outcome = { delivered: false, why: error instanceof Error ? error.message : String(error) };
    }
    if (outcome.delivered) {
      store.settleNotice(task.id, 'sent');
      out.sent += 1;
    } else if (outcome.status === 'deferred') {
      // Il canale non c'è ancora in questo processo: non è un fallimento, è «non ancora».
      store.releaseNotice(task.id);
    } else if (outcome.status === 'possibly_sent') {
      // Potrebbe essere arrivato: resta `attempting`, mai rispedito.
      log(`background: avviso di ${describe(task)} forse inviato — non lo rimando`);
    } else {
      store.settleNotice(task.id, `failed:${outcome.why}`);
      log(`background: avviso di ${describe(task)} non consegnato — ${outcome.why}`);
      out.failed += 1;
    }
  }
  return out;
}

const describe = (t: BackgroundTask): string => `${t.kind} ${t.id.slice(0, 8)}`;

/**
 * La passata periodica del gateway. **Mai sovrapposta** (una passata lenta
 * non ne lancia una seconda) e mai capace di far cadere il processo: un errore
 * è una riga di log e la passata dopo riprova.
 */
export function startBackgroundNotices(
  store: BackgroundTaskStore,
  deliver: NoticeDeliver,
  log: (line: string) => void = () => {},
  everyMs: number = NOTICE_EVERY_MS,
): { stop: () => void; pass: () => Promise<void> } {
  let running = false;
  const pass = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await deliverPendingNotices(store, deliver, log);
    } catch (error) {
      log(
        `background: passata degli avvisi fallita — ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void pass(), everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer), pass };
}
