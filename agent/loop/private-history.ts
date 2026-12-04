import type { SessionMessage } from '../../core/session/store.js';
import { OWNER_SESSION_KEY } from '../../core/surface/types.js';
import type { Message } from '../providers/types.js';
import type { LoopDeps, TurnInput } from './types.js';

/** The canonical owner session name is shared, including across pairing changes. */
export function privateHistoryScope(deps: LoopDeps, input: TurnInput): string | undefined {
  const { principal, replyTo } = input;
  if (
    principal.kind !== 'owner' ||
    input.tenant !== 'host' ||
    input.session.id !== OWNER_SESSION_KEY ||
    input.jobId !== undefined ||
    input.promptMode === 'minimal' ||
    input.inputOrigin === 'external'
  )
    return undefined;

  try {
    const binding = deps.workMessageOwner?.();
    const userId = binding?.userId;
    const chatId = binding?.chatId ?? userId;
    const paired =
      userId !== undefined && Number.isSafeInteger(userId) && userId > 0 && chatId === userId;
    if (
      input.surface === 'cli' &&
      principal.connector === 'cli' &&
      principal.externalId === 'local'
    ) {
      if (paired) return `telegram:${userId}`;
      return userId === undefined && chatId === undefined ? 'local' : undefined;
    }
    if (
      paired &&
      input.surface === 'telegram' &&
      principal.connector === 'telegram' &&
      principal.externalId === String(userId) &&
      replyTo?.chatId === chatId &&
      replyTo?.channel === `telegram:${chatId}` &&
      replyTo.threadId === undefined &&
      replyTo.scheduledDeliveryVersion === undefined &&
      typeof replyTo.messageId === 'number' &&
      Number.isSafeInteger(replyTo.messageId) &&
      replyTo.messageId > 0
    )
      return `telegram:${userId}`;
  } catch {
    // A binding read can fail while configuration is changing.
  }
  return undefined;
}

export function visiblePrivateHistoryScope(
  deps: LoopDeps,
  input: TurnInput,
  source?: string,
): string | undefined {
  const current = privateHistoryScope(deps, input);
  return source === undefined || source === current ? current : undefined;
}

export function sessionHistoryForOwner(history: SessionMessage[], current?: string) {
  const scopes = new Map<string, string>();
  for (const message of history) {
    if (
      message.role === 'user' &&
      message.traceId !== undefined &&
      message.privateHistoryScope !== undefined
    ) {
      scopes.set(message.traceId, message.privateHistoryScope);
    }
  }
  const excluded = new Set([...scopes].filter(([, scope]) => scope !== current).map(([id]) => id));
  const visible = history.filter(
    (message) => message.traceId === undefined || !excluded.has(message.traceId),
  );
  return { visible, scopes, excluded };
}

/** Check the live identity before each model call, including after a checkpoint resumes. */
export function visibleCheckpointHistory(
  messages: Message[],
  deps: LoopDeps,
  input: TurnInput,
  source?: string,
): Message[] {
  const scopedHistory = (message: Message) =>
    message.origin !== 'owner' && message.privateHistoryScope !== undefined;
  if (!messages.some(scopedHistory)) return messages;
  const current = visiblePrivateHistoryScope(deps, input, source);
  return messages.filter(
    (message) => !scopedHistory(message) || message.privateHistoryScope === current,
  );
}
