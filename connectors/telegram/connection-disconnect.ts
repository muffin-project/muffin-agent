import { randomBytes } from 'node:crypto';
import { services } from '../../core/connections/catalog.js';
import { disconnectReceipt, type PreparedDisconnect } from '../../core/connections/disconnect.js';
import { type CallbackButton, matchesPrivateMessageReceipt } from './api.js';

export const DISCONNECT_CALLBACK = 'disc:';
const LIFETIME_MS = 5 * 60_000;

type Ticket = {
  chatId: number;
  messageId: number;
  disconnect: PreparedDisconnect;
  expires: number;
  phase: 'ask' | 'confirm';
};

/**
 * Volatile one-time tickets, mirroring ConnectionChecks: bound to the
 * confirmed private message, one outstanding disconnect per service, and a
 * restart cannot replay a removal. Two taps: ask, then explicit confirm.
 */
export class ConnectionDisconnects {
  private readonly tickets = new Map<string, Ticket>();

  constructor(private readonly now: () => number = Date.now) {}

  forget(chatId: number, messageId: number): void {
    for (const [key, ticket] of this.tickets) {
      if (ticket.chatId === chatId && ticket.messageId === messageId) this.tickets.delete(key);
    }
  }

  prepare(
    chatId: number,
    disconnect: PreparedDisconnect,
    editMessageId?: number,
  ): { button: CallbackButton; confirm(receipt: unknown): void } {
    const data = DISCONNECT_CALLBACK + randomBytes(16).toString('hex');
    return {
      button: { text: 'Scollega da Muffin', callback_data: data, style: 'danger' },
      confirm: (receipt) => {
        if (!matchesPrivateMessageReceipt(receipt, chatId) || !disconnect.current()) return;
        const messageId = receipt.message_id;
        if (editMessageId !== undefined && messageId !== editMessageId) return;
        this.bind(data, chatId, messageId, disconnect, 'ask');
      },
    };
  }

  private bind(
    data: string,
    chatId: number,
    messageId: number,
    disconnect: PreparedDisconnect,
    phase: Ticket['phase'],
  ): void {
    for (const [key, ticket] of this.tickets) {
      if (ticket.disconnect.provider === disconnect.provider) this.tickets.delete(key);
    }
    this.tickets.set(data, {
      chatId,
      messageId,
      disconnect,
      expires: this.now() + LIFETIME_MS,
      phase,
    });
  }

  /**
   * Handle one tap. `send` delivers text (with an optional button whose
   * receipt must be confirmed back) only while `canAttempt` holds.
   * Returns the callback answer text.
   */
  tap(
    data: string,
    chatId: number,
    messageId: number,
    canAttempt: () => boolean,
    send: (
      text: string,
      button?: CallbackButton,
      confirmReceipt?: (receipt: unknown) => void,
    ) => Promise<void>,
  ): string {
    const ticket = this.tickets.get(data);
    const expired = 'Scheda scaduta. Riapri /connetti.';
    if (!ticket || ticket.chatId !== chatId || ticket.messageId !== messageId) return expired;
    this.tickets.delete(data);
    const { disconnect } = ticket;
    if (this.now() >= ticket.expires || !canAttempt() || !disconnect.current()) return expired;
    const name = services[disconnect.provider].name;
    if (ticket.phase === 'ask') {
      const confirmData = DISCONNECT_CALLBACK + randomBytes(16).toString('hex');
      const button: CallbackButton = {
        text: 'Conferma scollegamento',
        callback_data: confirmData,
        style: 'danger',
      };
      const text =
        `Scollegare ${name} da questa Home?\n` +
        'Muffin smetterà di leggerlo. La credenziale presso il servizio resterà valida finché non la revochi tu; ' +
        'potrai ricollegarlo da /connetti.';
      void send(text, button, (receipt) => {
        if (!matchesPrivateMessageReceipt(receipt, chatId) || !disconnect.current()) return;
        this.bind(confirmData, chatId, receipt.message_id, disconnect, 'confirm');
      }).catch(() => {});
      return 'Conferma lo scollegamento.';
    }
    if (!disconnect.run()) {
      void send(
        `${name} non è stato scollegato: la selezione è cambiata o la rimozione non è riuscita. Riapri /connetti.`,
      ).catch(() => {});
      return 'Scollegamento non riuscito.';
    }
    void send(disconnectReceipt(disconnect.provider, new Date(this.now()))).catch(() => {});
    return `${name} scollegato.`;
  }

  drain(): void {
    this.tickets.clear();
  }
}
