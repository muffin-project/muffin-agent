import { randomBytes } from 'node:crypto';
import { services } from '../../core/connections/catalog.js';
import type { AccessState, CheckableService, PreparedCheck } from '../../core/connections/check.js';
import { type InlineButton, matchesPrivateMessageReceipt } from './api.js';

export const CHECK_CALLBACK = 'check:';
const LIFETIME_MS = 5 * 60_000;
const details: Record<CheckableService, string> = {
  github:
    'Repository selezionato raggiungibile. I permessi sulle issue e sulle pull request verranno controllati alla lettura.',
  gmail: 'Il profilo corrisponde alla casella selezionata. Non ho letto i messaggi.',
  calendar: 'Ruolo e fuso orario confermati. Non ho richiesto i dati degli eventi.',
};

function resultText({ provider, host }: PreparedCheck, state: AccessState): string {
  const service = services[provider];
  if (host)
    return (
      service.name +
      (state === 'usable' ? ' · Accesso verificato adesso' : ' · Verifica non riuscita')
    );
  switch (state) {
    case 'usable':
      return service.name + ' · Accesso verificato adesso\n' + details[provider];
    case 'needs-consent':
      return (
        service.name +
        ' · Autorizzazione richiesta\nControlla la credenziale sul computer di Muffin. Tieni i codici fuori dalla chat.\n' +
        (provider === 'calendar' ? 'muffin calendar connect' : service.inspect)
      );
    case 'failed':
      return (
        service.name +
        ' · Verifica non riuscita\nControlla le autorizzazioni e la connessione. Puoi riprovare dalla scheda o dal terminale.\n' +
        service.check
      );
  }
}

type Ticket = {
  chatId: number;
  messageId: number;
  check: PreparedCheck;
  expires: number;
};

/** Volatile receipts only. Keep at most one button and one outstanding
 * verification per service. A restart cannot replay a provider call. */
export class ConnectionChecks {
  private readonly tickets = new Map<string, Ticket>();
  private readonly running = new Map<CheckableService, Promise<void>>();

  constructor(private readonly now: () => number = Date.now) {}

  forget(chatId: number, messageId: number): void {
    for (const [key, ticket] of this.tickets) {
      if (ticket.chatId === chatId && ticket.messageId === messageId) this.tickets.delete(key);
    }
  }

  prepare(
    chatId: number,
    check: PreparedCheck,
    editMessageId?: number,
  ): { button: InlineButton; confirm(receipt: unknown): void } {
    const data = CHECK_CALLBACK + randomBytes(16).toString('hex');
    return {
      button: { text: 'Verifica accesso', callback_data: data },
      confirm: (receipt) => {
        if (!matchesPrivateMessageReceipt(receipt, chatId) || !check.current()) return;
        const messageId = receipt.message_id;
        if (editMessageId !== undefined && messageId !== editMessageId) return;
        for (const [key, ticket] of this.tickets) {
          if (ticket.check.provider === check.provider) this.tickets.delete(key);
        }
        this.tickets.set(data, { chatId, messageId, check, expires: this.now() + LIFETIME_MS });
      },
    };
  }

  start(
    data: string,
    chatId: number,
    messageId: number,
    stopped: AbortSignal,
    notify: (text: string, canAttempt: () => boolean) => Promise<void>,
  ): string {
    const ticket = this.tickets.get(data);
    const expired = 'Verifica scaduta. Aggiorna la scheda.';
    if (!ticket || ticket.chatId !== chatId || ticket.messageId !== messageId) return expired;
    this.tickets.delete(data);
    const { check } = ticket;
    const canAttempt = () => !stopped.aborted && check.current();
    if (this.now() >= ticket.expires || !canAttempt()) return expired;
    if (this.running.has(check.provider)) return 'Verifica già in corso.';
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(35_000)]);
    // A DNS lookup or a provider may ignore cancellation. Stop waiting even
    // then. The same signal also reaches the adapter before network dispatch.
    const observation = new Promise<AccessState>((resolve) => {
      const finish = (state: AccessState) => {
        signal.removeEventListener('abort', cancel);
        resolve(state);
      };
      const cancel = () => finish('failed');
      signal.addEventListener('abort', cancel, { once: true });
      void check.run(signal).then(finish, cancel);
    });
    const task = observation
      .then(async (state) => {
        if (canAttempt())
          await notify(resultText(check, signal.aborted ? 'failed' : state), canAttempt);
      })
      // A failure to deliver this result is never a reason to repeat the check.
      .catch(() => {})
      .finally(() => this.running.delete(check.provider));
    this.running.set(check.provider, task);
    return 'Verifica in corso…';
  }

  async drain(): Promise<void> {
    this.tickets.clear();
    await Promise.allSettled(this.running.values());
  }
}
