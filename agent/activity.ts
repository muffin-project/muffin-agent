import type Database from 'better-sqlite3';
import { readActivityOverview } from '../core/activity/snapshot.js';
import { OWNER_SESSION_KEY, telegramChannel } from '../core/surface/types.js';
import type { TurnRecord } from '../core/turns/store.js';
import { privateHistoryAdmission } from './loop/private-history.js';
import type { LoopDeps } from './loop/types.js';

/** The model can request a summary of its own audience. Detail stays in the surface. */
export function activityForTurn(
  db: Database.Database,
  turn: TurnRecord | null,
  workMessageOwner: LoopDeps['workMessageOwner'],
) {
  if (
    turn === null ||
    turn.status !== 'running' ||
    turn.tenant !== 'host' ||
    turn.principal.kind !== 'owner' ||
    turn.jobId !== null ||
    turn.projectSelection !== undefined ||
    turn.surface !== turn.principal.connector
  )
    return null;
  const sessionId = turn.sessionId;
  const owner = turn.principal;
  const now = new Date();
  const excludeTurnId = turn.id;
  if (
    owner.connector === 'cli' &&
    owner.externalId === 'local' &&
    sessionId === OWNER_SESSION_KEY
  ) {
    const scope = privateHistoryAdmission(
      { workMessageOwner },
      {
        session: { id: sessionId },
        surface: 'cli',
        tenant: 'host',
        principal: owner,
      },
    );
    return typeof scope === 'string'
      ? readActivityOverview(db, now, { sessionId, owner }, { excludeTurnId, terminalScope: scope })
      : null;
  }
  if (owner.connector !== 'telegram' || workMessageOwner === undefined) return null;
  const reply = turn.replyTo;
  const chatId = reply?.chatId;
  const threadId = typeof reply?.threadId === 'number' ? reply.threadId : undefined;
  const messageId = reply?.messageId;
  if (
    typeof chatId !== 'number' ||
    !Number.isSafeInteger(chatId) ||
    chatId <= 0 ||
    typeof messageId !== 'number' ||
    !Number.isSafeInteger(messageId) ||
    messageId <= 0 ||
    (reply?.threadId !== undefined &&
      (threadId === undefined || !Number.isSafeInteger(threadId) || threadId <= 0)) ||
    owner.externalId !== String(chatId) ||
    reply?.channel !== telegramChannel(chatId, threadId) ||
    (sessionId !== OWNER_SESSION_KEY && sessionId !== `owner:telegram:${chatId}#${threadId}`)
  )
    return null;
  try {
    const binding = workMessageOwner();
    if (binding.userId !== chatId || (binding.chatId ?? binding.userId) !== chatId) return null;
  } catch {
    return null;
  }
  return readActivityOverview(
    db,
    now,
    {
      // Work overview is owner-scoped, not side-session-scoped: a side
      // room sees the same owner Work as main, filtered by thread.
      sessionId: OWNER_SESSION_KEY,
      owner,
      ...(threadId === undefined ? {} : { threadId }),
    },
    { excludeTurnId },
  );
}
