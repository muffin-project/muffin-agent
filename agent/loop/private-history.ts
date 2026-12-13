import type { SessionMessage } from '../../core/session/store.js';
import { OWNER_SESSION_KEY } from '../../core/surface/types.js';
import type { Message } from '../providers/types.js';
import { projectContinuationDescription } from './continuation-descriptions.js';
import type { LoopDeps, TurnInput } from './types.js';

type HistoryInput = Pick<
  TurnInput,
  'principal' | 'tenant' | 'surface' | 'jobId' | 'promptMode' | 'inputOrigin' | 'replyTo'
> & { session: Pick<TurnInput['session'], 'id'> };
type HistoryDependencies = Pick<LoopDeps, 'workMessageOwner'>;

/** The canonical owner session name is shared, including across pairing changes. */
function privateHistoryScope(deps: HistoryDependencies, input: HistoryInput): string | undefined {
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

/** Only owner-session ingress needs this stamp. Capture failure as an explicit null. */
export function privateHistoryAdmission(
  deps: HistoryDependencies,
  input: HistoryInput,
): string | null | undefined {
  if (input.session.id !== OWNER_SESSION_KEY) return undefined;
  return privateHistoryScope(deps, input) ?? null;
}

function readPrivateHistoryAdmission(message: Message | undefined): string | null | undefined {
  // Checkpoints from the first scope writer used the history field for the opening request.
  return message?.privateHistoryAdmission === undefined
    ? message?.privateHistoryScope
    : message.privateHistoryAdmission;
}

export function openingPrivateHistoryAdmission(
  messages: readonly Message[],
): string | null | undefined {
  const opening = messages.find(
    (message) =>
      message.role === 'user' && (message.origin === 'owner' || message.origin === 'external'),
  );
  return readPrivateHistoryAdmission(
    opening ??
      messages.find(
        (message) => message.role === 'user' && message.privateHistoryAdmission !== undefined,
      ),
  );
}

/**
 * Tenant memory has no association field. Preserve the conversation and its
 * Work, but withhold its publication when the input or inherited history is
 * bound to an association. 'local' is the unpaired Home's ordinary memory.
 */
export function allowsSharedConversationMemory(
  deps: HistoryDependencies,
  input: HistoryInput,
  messages: readonly Message[],
  source: string | null | undefined,
): boolean {
  const bound = (scope: string | null | undefined) => scope !== undefined && scope !== 'local';
  return (
    !bound(source) &&
    !bound(privateHistoryAdmission(deps, input)) &&
    !messages.some((message) => bound(message.privateHistoryScope))
  );
}

export function visiblePrivateHistoryScope(
  deps: LoopDeps,
  input: TurnInput,
  source?: string | null,
): string | undefined {
  if (source === null) return undefined;
  const current = privateHistoryScope(deps, input);
  return source === undefined || source === current ? current : undefined;
}

export function sessionHistoryForOwner(history: SessionMessage[], current?: string) {
  const scopes = new Map<string, string>();
  const excluded = new Set<string>();
  let hasForeignBinding = false;
  for (const message of history) {
    if (
      message.role === 'user' &&
      message.traceId !== undefined &&
      message.privateHistoryScope !== undefined
    ) {
      const scope = message.privateHistoryScope;
      if (scope === null || scope !== current) {
        excluded.add(message.traceId);
        if (scope !== null) hasForeignBinding = true;
      } else scopes.set(message.traceId, scope);
    }
  }
  const visible: SessionMessage[] = [];
  for (const message of history) {
    const traceId = message.traceId;
    if (message.privateHistoryScope === null || (traceId !== undefined && excluded.has(traceId))) {
      continue;
    }
    if (message.providerReceipt === undefined || (traceId !== undefined && scopes.has(traceId))) {
      visible.push(message);
    } else {
      // Without its admitted ingress a reply cannot attest its own association.
      const { providerReceipt: _unattested, ...unscoped } = message;
      visible.push(unscoped);
    }
  }
  return { visible, scopes, hasForeignBinding };
}

/** Apply the same provider-only history projection to fresh and restored messages. */
export function projectHistoryForModel(
  messages: Message[],
  deps: LoopDeps,
  input: TurnInput,
  source?: string | null,
): Message[] {
  const scopedHistory = (message: Message) =>
    message.origin !== 'owner' && message.privateHistoryScope !== undefined;
  const current = messages.some(scopedHistory)
    ? visiblePrivateHistoryScope(deps, input, source)
    : undefined;
  const visible: Message[] = [];
  for (const message of messages) {
    const verified = current !== undefined && message.privateHistoryScope === current;
    const projected = projectContinuationDescription(message, verified);
    if (projected !== null && (!scopedHistory(projected) || verified)) visible.push(projected);
  }
  return visible;
}
