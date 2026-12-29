import type { SessionMessage } from '../../core/session/store.js';
import { isOwnerSideSession } from '../../core/surface/room.js';
import { OWNER_SESSION_KEY } from '../../core/surface/types.js';
import type { Message } from '../providers/types.js';
import { projectContinuationDescription } from './continuation-descriptions.js';
import type { LoopDeps, TurnInput } from './types.js';

type HistoryInput = Pick<
  TurnInput,
  'principal' | 'tenant' | 'surface' | 'jobId' | 'promptMode' | 'inputOrigin' | 'replyTo' | 'room'
> & { session: Pick<TurnInput['session'], 'id'> };

const isOwnerSession = (id: string): boolean => id === OWNER_SESSION_KEY || isOwnerSideSession(id);
type HistoryDependencies = Pick<LoopDeps, 'workMessageOwner'>;

/** The canonical owner session name is shared, including across pairing changes. */
function privateHistoryScope(deps: HistoryDependencies, input: HistoryInput): string | undefined {
  const { principal, replyTo } = input;
  if (
    principal.kind !== 'owner' ||
    input.tenant !== 'host' ||
    !isOwnerSession(input.session.id) ||
    (input.room !== undefined && input.room.audience.kind !== 'owner-private') ||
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
    // Main and side (#1308): the thread is admitted only when chat and
    // uid are the paired owner ones and the session is that side's own
    // (`owner:telegram:<chat>#<thread>`). A thread on any other chat, or
    // a side thread arriving on the main session, stays unproven (null).
    const threadId =
      typeof replyTo?.threadId === 'number' && Number.isSafeInteger(replyTo.threadId)
        ? replyTo.threadId
        : undefined;
    if (
      paired &&
      input.surface === 'telegram' &&
      principal.connector === 'telegram' &&
      principal.externalId === String(userId) &&
      replyTo?.chatId === chatId &&
      replyTo.scheduledDeliveryVersion === undefined &&
      typeof replyTo.messageId === 'number' &&
      Number.isSafeInteger(replyTo.messageId) &&
      replyTo.messageId > 0 &&
      (threadId === undefined
        ? replyTo.channel === `telegram:${chatId}` && input.session.id === OWNER_SESSION_KEY
        : replyTo.channel === `telegram:${chatId}#${threadId}` &&
          input.session.id === `owner:telegram:${chatId}#${threadId}`)
    )
      return threadId === undefined ? `telegram:${userId}` : `telegram:${userId}#${threadId}`;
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
  if (!isOwnerSession(input.session.id)) return undefined;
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
    !messages.some(
      (message) =>
        bound(message.privateHistoryScope) ||
        message.voiceTranscriptDestination !== undefined ||
        message.content.some((block) => block.type === 'audio'),
    )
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

/** A reply can be appended after /new has archived its matching ingress. */
export function voiceSessionBinding(
  input: Pick<TurnInput, 'voiceTranscriptDestination' | 'audios'>,
): Pick<SessionMessage, 'voiceTranscriptDestination'> {
  const route = input.voiceTranscriptDestination ?? input.audios?.[0]?.destination;
  return route === undefined ? {} : { voiceTranscriptDestination: route };
}

export function sessionHistoryForOwner(
  history: SessionMessage[],
  current?: string,
  voiceDestination?: string,
) {
  const scopes = new Map<string, string>();
  const voiceRoutes = new Map<string, string>();
  const excluded = new Set<string>();
  let hasForeignBinding = false;
  for (const message of history) {
    // A reply may quote the recording. Apply the ingress binding to the whole
    // trace, including replies, before choosing the retained history window.
    if (message.voiceTranscriptDestination !== undefined && message.traceId !== undefined) {
      if (message.voiceTranscriptDestination !== voiceDestination) excluded.add(message.traceId);
      else if (
        message.role === 'user' &&
        current !== undefined &&
        message.privateHistoryScope === current
      )
        voiceRoutes.set(message.traceId, voiceDestination);
    }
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
  for (const row of history) {
    const traceId = row.traceId;
    const route = traceId === undefined ? undefined : voiceRoutes.get(traceId);
    if (
      row.privateHistoryScope === null ||
      (traceId !== undefined && excluded.has(traceId)) ||
      // An orphaned voice reply cannot establish the opening owner's scope.
      (row.voiceTranscriptDestination !== undefined && route === undefined)
    ) {
      continue;
    }
    const message = route === undefined ? row : { ...row, voiceTranscriptDestination: route };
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
    // A restored checkpoint can already contain projected history. The opening
    // request has its own refusal in the engine and must never be dropped here.
    if (
      message.origin === undefined &&
      message.voiceTranscriptDestination !== undefined &&
      message.voiceTranscriptDestination !== deps.voiceTranscriptDestination
    )
      continue;
    const verified = current !== undefined && message.privateHistoryScope === current;
    const projected = projectContinuationDescription(message, verified);
    if (projected !== null && (!scopedHistory(projected) || verified)) visible.push(projected);
  }
  return visible;
}
