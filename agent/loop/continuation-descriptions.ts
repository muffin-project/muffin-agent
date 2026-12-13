import type { Message } from '../providers/types.js';
import { harnessMessage } from './message-origin.js';

const QUESTION_HEADING = ' lavori continuabili in questa conversazione — dimmi quale continuo:';
const QUESTION_FOOTER =
  "Rispondi con il numero o con l'inizio dell'id. Oppure scrivi altro per cambiare argomento.";
const RESUME_PREFIX = 'Ripresa del turno ';
const REQUEST_PREFIX = '. La richiesta iniziale di questo lavoro è: ';
const RESUME_INSTRUCTION =
  'Continua il lavoro di questo turno con le correzioni successive dell’owner, ' +
  'usando gli effetti già registrati. Il piano e la storia della conversazione sono contesto, non un altro lavoro da avviare.';

export function renderContinuationQuestion(lines: readonly string[]): string {
  if (lines.length === 0) return 'Non ho trovato lavori continuabili in questa conversazione.';
  return [`Ho trovato ${lines.length}${QUESTION_HEADING}`, ...lines, QUESTION_FOOTER].join('\n');
}

/** Older rebuilt history has only the rendered text, possibly with a surface/undo label. */
export function hasLegacyContinuationDescriptions(text: string): boolean {
  const rendered = text.startsWith('[') ? text.replace(/^\[[^\]\r\n]+\] /, '') : text;
  if (!rendered.startsWith('Ho trovato ')) return false;
  const [heading, ...lines] = rendered.split('\n');
  const footer = lines.indexOf(QUESTION_FOOTER);
  const undo = lines[footer + 1];
  if (
    footer < 1 ||
    heading !== `Ho trovato ${footer}${QUESTION_HEADING}` ||
    (undo !== undefined &&
      (footer + 2 !== lines.length ||
        !undo.startsWith('[quel turno è stato disfatto con `muffin undo`:')))
  )
    return false;
  // The old formatter attached a description to every choice. Current archived
  // questions have exactly the same heading, with only the ordered IDs.
  return lines.slice(0, footer).every((line, i) => {
    const prefix = `${i + 1}. turno `;
    return line.startsWith(prefix) && /^\S{1,12} — \S/.test(line.slice(prefix.length));
  });
}

export function continuationTargetMessage(
  id: string,
  request: { text: string; scope: string } | null = null,
): Message {
  const text =
    request === null
      ? `${RESUME_PREFIX}${id}. ${RESUME_INSTRUCTION}`
      : `${RESUME_PREFIX}${id}${REQUEST_PREFIX}${JSON.stringify(request.text)}. ${RESUME_INSTRUCTION}`;
  const message = harnessMessage('user', [{ type: 'text', text }]);
  if (request !== null) message.privateHistoryScope = request.scope;
  return message;
}

/** Read the old harness envelope without treating arbitrary text as a derived request. */
function describedResumeTurnId(text: string): string | undefined {
  const tail = `. ${RESUME_INSTRUCTION}`;
  const requestAt = text.indexOf(REQUEST_PREFIX, RESUME_PREFIX.length);
  if (!text.startsWith(RESUME_PREFIX) || !text.endsWith(tail) || requestAt < 0) return undefined;
  const id = text.slice(RESUME_PREFIX.length, requestAt);
  if (id.length === 0 || /\s/.test(id)) return undefined;
  try {
    const request: unknown = JSON.parse(
      text.slice(requestAt + REQUEST_PREFIX.length, -tail.length),
    );
    return typeof request === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The saved question's own scope cannot attest the provenance of its separately sourced choices. */
export function projectContinuationDescription(
  message: Message,
  verified: boolean,
): Message | null {
  const [block] = message.content;
  if (message.content.length !== 1 || block?.type !== 'text') return message;
  if (
    message.role === 'assistant' &&
    message.origin === undefined &&
    hasLegacyContinuationDescriptions(block.text)
  )
    return null;
  if (message.role === 'user' && message.origin === 'harness' && !verified) {
    const id = describedResumeTurnId(block.text);
    if (id !== undefined) return continuationTargetMessage(id);
  }
  return message;
}
