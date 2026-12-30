import { randomBytes } from 'node:crypto';
import type {
  CalendarConnectOutcome,
  PreparedCalendarConnect,
} from '../../core/connections/calendar-connect.js';
import { type CallbackButton, matchesPrivateMessageReceipt } from './api.js';
import { CONNECTIONS_CALLBACK } from './connection-views.js';

export const CONNECT_CALLBACK = 'conn:';
const LIFETIME_MS = 5 * 60_000;
/** Consent screen lifetime, same bound as the terminal recovery flow. */
const CONSENT_TIMEOUT_MS = 180_000;

type Ticket = {
  chatId: number;
  messageId: number;
  connect: PreparedCalendarConnect;
  expires: number;
};

export type ConnectSend = (
  text: string,
  button?: CallbackButton,
  confirmReceipt?: (receipt: unknown) => void,
) => Promise<void>;

/**
 * Volatile one-time tickets for the Calendar one-tap connect, mirroring
 * ConnectionChecks/ConnectionDisconnects: bound to the confirmed private
 * owner message, five-minute expiry, one outstanding ticket, and a
 * restart cannot replay a consent flow. A double tap consumes the ticket
 * once; a second card's tap while a flow runs is told so, and the core
 * guard keeps it to one consent flow regardless.
 */
export class ConnectionConnects {
  private readonly tickets = new Map<string, Ticket>();
  private running: Promise<void> | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  forget(chatId: number, messageId: number): void {
    for (const [key, ticket] of this.tickets) {
      if (ticket.chatId === chatId && ticket.messageId === messageId) this.tickets.delete(key);
    }
  }

  prepare(
    chatId: number,
    connect: PreparedCalendarConnect,
    editMessageId?: number,
    label = 'Collega Google Calendar',
  ): { button: CallbackButton; confirm(receipt: unknown): void } {
    const data = CONNECT_CALLBACK + randomBytes(16).toString('hex');
    return {
      button: { text: label, callback_data: data },
      confirm: (receipt) => {
        if (!matchesPrivateMessageReceipt(receipt, chatId) || !connect.current()) return;
        const messageId = receipt.message_id;
        if (editMessageId !== undefined && messageId !== editMessageId) return;
        this.tickets.clear();
        this.tickets.set(data, {
          chatId,
          messageId,
          connect,
          expires: this.now() + LIFETIME_MS,
        });
      },
    };
  }

  /**
   * Handle one tap. `prepareRetry` mints a fresh prepared connect for the
   * Riprova button after a failure; `send` delivers only while
   * `canAttempt` (the live owner DM binding) holds. Returns the callback
   * answer text; the flow itself reports by message, never by terminal.
   */
  tap(
    data: string,
    chatId: number,
    messageId: number,
    stopped: AbortSignal,
    canAttempt: () => boolean,
    send: ConnectSend,
    prepareRetry: () => PreparedCalendarConnect | null,
  ): string {
    const ticket = this.tickets.get(data);
    const expired = 'Scheda scaduta. Riapri /connetti.';
    if (!ticket || ticket.chatId !== chatId || ticket.messageId !== messageId) return expired;
    this.tickets.delete(data);
    const { connect } = ticket;
    if (this.now() >= ticket.expires || !canAttempt() || !connect.current()) return expired;
    if (this.running) return 'Collegamento già in corso: dì sì sulla schermata Google.';
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(CONSENT_TIMEOUT_MS)]);
    const task = (async () => {
      let outcome: CalendarConnectOutcome;
      try {
        outcome = await connect.run(signal, () => {
          if (canAttempt()) {
            void send('Ho aperto la schermata Google sul computer di Muffin: dì sì lì.').catch(
              () => {},
            );
          }
        });
      } catch {
        outcome = {
          state: 'failed',
          kind: 'provider',
          text: 'Google Calendar non collegato: qualcosa è andato storto. Tocca Riprova.',
        };
      }
      if (!canAttempt()) return;
      if (outcome.state === 'connected' || outcome.kind === 'busy') {
        await send(outcome.text).catch(() => {});
        return;
      }
      // Remedy is always tappable: Riprova with a fresh ticket, or back
      // to the card when retrying the same tap cannot help. Rollback
      // failures (egress, selection, or both) take Riprova: completing
      // the connect is what makes the hosts that stayed allowed and
      // the primary selection the intended ones.
      if (outcome.kind === 'client' || outcome.kind === 'changed' || outcome.kind === 'verify') {
        await send(outcome.text, {
          text: 'Apri scheda',
          callback_data: `${CONNECTIONS_CALLBACK}calendar`,
        }).catch(() => {});
        return;
      }
      const retry = prepareRetry();
      if (!retry) {
        await send(outcome.text, {
          text: 'Apri scheda',
          callback_data: `${CONNECTIONS_CALLBACK}calendar`,
        }).catch(() => {});
        return;
      }
      const prepared = this.prepare(chatId, retry, undefined, 'Riprova');
      await send(outcome.text, prepared.button, prepared.confirm).catch(() => {});
    })().finally(() => {
      if (this.running === task) this.running = null;
    });
    this.running = task;
    return 'Apro la schermata Google…';
  }

  async drain(): Promise<void> {
    this.tickets.clear();
    await this.running?.catch(() => {});
  }
}
