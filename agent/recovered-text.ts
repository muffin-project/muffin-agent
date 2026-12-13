import type { SessionStore } from '../core/session/store.js';
import type { TurnRecord } from '../core/turns/store.js';
import { providerMessages } from './loop/provider-checkpoint.js';
import { providerErrorReplyFromMessages } from './loop/provider-error-reply.js';

/**
 * Recover the text a completed Work would have delivered after a crash.
 *
 * Ordinary final text lives in the append-only session file. Isolated project
 * Work commits its final text with the existing Work checkpoint. Session history may contain answers from many
 * Works, so recovery is deliberately bound to the Work identity written by
 * the production `drive()` path (`SessionMessage.traceId === TurnRecord.id`).
 * Falling back to the latest assistant message would let Work A redeliver
 * Work B's answer from the same session.
 *
 * Non-provider errors and other outcomes (`ask`, `cap`, `budget`) do not
 * persist enough of their original wording to reconstruct it honestly, so
 * callers receive an explicit recovery failure instead of invented text.
 * Typed provider failures are the exception: their fixed, sanitized terminal
 * reply is marked in the durable turn messages and can be recovered exactly.
 */
export function recoveredText(
  sessions: SessionStore,
  record: TurnRecord,
  options?: { preserveEmptyAnswer: true },
): string {
  if (record.continuationQuestion === 'legacy') {
    return 'Scrivi «riprendi» per rivedere i lavori continuabili in questa conversazione.';
  }
  if (record.outcome === 'answered') {
    if (record.projectSelection !== undefined) {
      const answer = providerMessages(record).findLast(
        (message) => message.role === 'assistant' && message.origin === 'work',
      )?.content[0];
      if (answer?.type === 'text' && (options?.preserveEmptyAnswer || answer.text.trim() !== ''))
        return answer.text;
    }
    const answer = sessions
      .read(sessions.open(record.sessionId))
      .findLast(
        (message) =>
          message.role === 'assistant' &&
          message.traceId === record.id &&
          (options?.preserveEmptyAnswer || message.content.trim() !== ''),
      )?.content;
    if (answer !== undefined) return answer;
  }
  if (record.outcome === 'error') {
    const providerFailure = providerErrorReplyFromMessages(providerMessages(record));
    if (providerFailure !== null) return providerFailure;
  }
  return (
    `Il turno ha concluso con esito "${record.outcome ?? 'sconosciuto'}" prima che la consegna fosse ` +
    `registrata; il testo originale non è stato recuperato dopo un riavvio.`
  );
}
