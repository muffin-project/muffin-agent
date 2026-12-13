import { looksLikeSecretValue } from '../../core/tracing/redact.js';
import type { Message } from '../providers/types.js';
import type { TurnInput } from './types.js';

const OMITTED = '[Project text omitted because it matches a recognized credential shape.]';

export function safeProjectText(text: string): string {
  return looksLikeSecretValue(text) ? OMITTED : text;
}

export function safeProjectInput(input: TurnInput): TurnInput {
  if (input.projectSelection === undefined) return input;
  if (!looksLikeSecretValue(input.text) && !looksLikeSecretValue(input.authoredText ?? ''))
    return input;
  return {
    ...input,
    text: OMITTED,
    ...(input.authoredText === undefined ? {} : { authoredText: OMITTED }),
  };
}

/** Inspect typed input before JSON escaping can obscure a recognized shape. */
export function safeProjectMessage(message: Message): Message {
  const text = message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n');
  if (!looksLikeSecretValue(text) && !looksLikeSecretValue(message.authoredText ?? ''))
    return message;
  return {
    ...message,
    content: message.content.map((block) =>
      block.type === 'text' ? { ...block, text: OMITTED } : block,
    ),
    ...(message.authoredText === undefined ? {} : { authoredText: OMITTED }),
  };
}
