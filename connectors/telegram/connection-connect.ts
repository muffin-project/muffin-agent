import { randomBytes } from 'node:crypto';
import type {
  ConnectOutcome,
  ConnectProvider,
  PreparedConnect,
} from '../../core/connections/prepared-connect.js';
import { type CallbackButton, matchesPrivateMessageReceipt } from './api.js';
import { CONNECTIONS_CALLBACK } from './connection-views.js';

export const CONNECT_CALLBACK = 'conn:';
const LIFETIME_MS = 5 * 60_000;
/** Consent screen lifetime, same bound as the terminal recovery flow. */
const CONSENT_TIMEOUT_MS = 180_000;

type Ticket = {
  chatId: number;
  messageId: number;
  connect: PreparedConnect;
  expires: number;
};

export type ConnectSend = (
  text: string,
  button?: CallbackButton,
  confirmReceipt?: (receipt: unknown) => void,
) => Promise<void>;

/** Per-provider chat words. The provider itself lives only in the ticket. */
const words: Record<
  ConnectProvider,
  { label: string; opening: string; browser: string; failed: string; card: string }
> = {
  calendar: {
    label: 'Collega Google Calendar',
    opening: 'Apro la schermata Google…',
    browser: 'Ho aperto la schermata Google sul computer di Muffin: dì sì lì.',
    failed: 'Google Calendar non collegato: qualcosa è andato storto. Tocca Riprova.',
    card: `${CONNECTIONS_CALLBACK}calendar`,
  },
  chatgpt: {
    label: 'Ricollega ChatGPT',
    opening: 'Apro la schermata ChatGPT…',
    browser: 'Ho aperto la schermata ChatGPT sul computer di Muffin: dì sì lì.',
    failed: 'ChatGPT non ricollegato: qualcosa è andato storto. Tocca Riprova.',
    card: `${CONNECTIONS_CALLBACK}auth:chatgpt`,
  },
  xai: {
    label: 'Ricollega xAI',
    opening: 'Apro la schermata xAI…',
    browser: 'Ho aperto la schermata xAI sul computer di Muffin: dì sì lì.',
    failed: 'xAI non ricollegato: qualcosa è andato storto. Tocca Riprova.',
    card: `${CONNECTIONS_CALLBACK}auth:xai`,
  },
};

/**
 * Failure kinds where tapping the same consent again can help. The
 * rest (blocked client, changed state, saved-but-unverified) go back
 * to the card, which says honestly what holds now.
 */
const retryableKinds = new Set([
  'refused',
  'cancelled',
  'browser',
  'provider',
  'scope',
  'policy',
  // Calendar kinds that carried Riprova before the shared contract:
  // their texts say «Tocca Riprova», so the button must match. A
  // selection retry that can no longer be prepared falls back to
  // the card below, exactly as before.
  'debug',
  'selection',
  'selection-rollback',
  'egress-rollback',
  'egress-selection-rollback',
]);

/**
 * One consent per Home across providers: the screen already open may
 * belong to another provider, so the busy answer names none.
 */
const BUSY_TEXT = 'Collegamento già in corso: dì sì sulla schermata aperta sul computer di Muffin.';

/**
 * Volatile one-time tickets for the one-tap connects (Calendar C9,
 * ChatGPT/xAI reconnect #1342), mirroring
 * ConnectionChecks/ConnectionDisconnects: bound to the confirmed
 * private owner message, five-minute expiry, one outstanding ticket,
 * and a restart cannot replay a consent flow. The callback data is
 * opaque — the provider is in the ticket, never in the button — so a
 * forged or replayed callback names no provider and runs nothing. A
 * double tap consumes the ticket once; a second card's tap while a
 * flow runs is told so, and the core guard keeps it to one consent
 * flow per Home regardless.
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
    connect: PreparedConnect,
    editMessageId?: number,
    label = words[connect.provider].label,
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
   * Handle one tap. `prepareRetry` mints a fresh prepared connect for
   * the Riprova button after a failure — for the same provider the
   * ticket carried; `send` delivers only while `canAttempt` (the live
   * owner DM binding) holds. Returns the callback answer text; the
   * flow itself reports by message, never by terminal.
   */
  tap(
    data: string,
    chatId: number,
    messageId: number,
    stopped: AbortSignal,
    canAttempt: () => boolean,
    send: ConnectSend,
    prepareRetry: (provider: ConnectProvider) => PreparedConnect | null,
  ): string {
    const ticket = this.tickets.get(data);
    const expired = 'Scheda scaduta. Riapri /connetti.';
    if (!ticket || ticket.chatId !== chatId || ticket.messageId !== messageId) return expired;
    const { connect } = ticket;
    const providerWords = words[connect.provider];
    if (this.now() >= ticket.expires || !canAttempt() || !connect.current()) {
      this.tickets.delete(data);
      return expired;
    }
    // Busy does not consume the ticket: once the running consent
    // ends, the same button can be tapped again within its lifetime
    // (expiry, owner binding and current() are rechecked then).
    if (this.running) return BUSY_TEXT;
    this.tickets.delete(data);
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(CONSENT_TIMEOUT_MS)]);
    const task = (async () => {
      let outcome: ConnectOutcome;
      try {
        outcome = await connect.run(signal, () => {
          if (canAttempt()) {
            void send(providerWords.browser).catch(() => {});
          }
        });
      } catch {
        outcome = { state: 'failed', kind: 'provider', text: providerWords.failed };
      }
      if (!canAttempt()) return;
      if (outcome.state === 'connected' || outcome.kind === 'busy') {
        await send(outcome.text).catch(() => {});
        return;
      }
      // Remedy is always tappable: Riprova with a fresh ticket for the
      // same provider, or back to the card when retrying the same tap
      // cannot help. Rollback failures (egress, selection, or both)
      // take Riprova: completing the connect is what makes the hosts
      // that stayed allowed and the primary selection the intended ones.
      const openCard = () =>
        send(outcome.text, {
          text: 'Apri scheda',
          callback_data: providerWords.card,
        }).catch(() => {});
      if (!retryableKinds.has(outcome.kind)) {
        await openCard();
        return;
      }
      const retry = prepareRetry(connect.provider);
      if (!retry || retry.provider !== connect.provider) {
        await openCard();
        return;
      }
      const prepared = this.prepare(chatId, retry, undefined, 'Riprova');
      await send(outcome.text, prepared.button, prepared.confirm).catch(() => {});
    })().finally(() => {
      if (this.running === task) this.running = null;
    });
    this.running = task;
    return providerWords.opening;
  }

  async drain(): Promise<void> {
    this.tickets.clear();
    await this.running?.catch(() => {});
  }
}
