import type { Principal, TenantId } from '../policy/types.js';
import type { IncomingIdentity, Place } from './types.js';

/**
 * Room (#1308): the audience of a turn, resolved once at ingress.
 *
 * Before this type the same question — who can read this answer? — was
 * recomputed in five places with five rules (`tenantClass`,
 * `stateAudience`, `routineDestination`, `privateHistoryScope`,
 * `stanzaDi`) and the answers disagreed: an owner side topic was direct
 * for rendering, owner for prompt/tools, amnesic for history admission,
 * and "others" for a routine delivered there. A Room is the one
 * resolution every consumer derives from: prompt class, state audience,
 * private-history admission, routine destination, rendering place and
 * reply budget. Removing the gate (mapping a group/unknown room to
 * owner-private) is exactly what the leakage canary tests catch.
 *
 * Privacy is compilation, not instruction: what must not be said in a
 * room never enters that room's context. The audience here is what the
 * deterministic pre-context gates read; the model is never asked to
 * keep a secret it was handed.
 */

export type RoomAudience =
  | { kind: 'owner-private' }
  | { kind: 'direct-unverified'; tenantId: string }
  | {
      kind: 'group';
      tenantId: string;
      /** Never widens the ceiling: the owner in a group is read by the group. */
      ownerPresent: boolean | 'unknown';
      /** No reliable member list exists; unknown members means public. */
      membersKnown: boolean;
    }
  | { kind: 'unknown' };

export type ReplyBudget = {
  /** Target length in characters, named in context. Null = measure only. */
  softChars: number | null;
  /** Measurement threshold (eval/receipt), never a silent truncation. */
  hardChars: number | null;
  /** Target sentence range for conversational rooms, when one applies. */
  sentences?: string;
  /** Delivered-message target, when the surface splits replies. */
  maxMessages?: number;
  /** Provider output cap; only group rooms cap, work rooms never do. */
  maxOutputTokens?: number;
};

export type Room = {
  id: string;
  surface: string;
  place: Place;
  threadId?: string;
  tenant: TenantId;
  sessionKey: string;
  audience: RoomAudience;
  modality: 'text' | 'voice-note' | 'terminal' | 'routine';
  sensitivityCeiling: 'private' | 'personal' | 'public';
  replyBudget: ReplyBudget;
};

const GROUP_BUDGET: ReplyBudget = {
  softChars: 600,
  hardChars: 1200,
  sentences: '1-3 frasi',
  maxMessages: 1,
  maxOutputTokens: 768,
};
const MAIN_BUDGET: ReplyBudget = { softChars: 900, hardChars: 2500, sentences: '1-3 frasi' };
const SIDE_BUDGET: ReplyBudget = { softChars: 1800, hardChars: 4096, maxMessages: 1 };
const TERMINAL_BUDGET: ReplyBudget = { softChars: null, hardChars: null };

function budgetFor(audience: RoomAudience, place: Place, side: boolean): ReplyBudget {
  if (place === 'terminal') return { ...TERMINAL_BUDGET };
  if (audience.kind === 'owner-private') return { ...(side ? SIDE_BUDGET : MAIN_BUDGET) };
  return { ...GROUP_BUDGET };
}

function ceilingFor(audience: RoomAudience): Room['sensitivityCeiling'] {
  return audience.kind === 'owner-private' ? 'private' : 'public';
}

/** Rendering place for a Telegram-shaped room; side topics render direct. */
export function telegramPlace(isPrivate: boolean, threadId?: string | number): Place {
  if (isPrivate) return 'direct';
  return threadId === undefined ? 'group' : 'topic';
}

export function ownerSideSessionKey(
  connector: string,
  conversationId: string,
  threadId: string,
): string {
  return `owner:${connector}:${conversationId}#${threadId}`;
}

export function isOwnerSideSession(sessionId: string): boolean {
  return /^owner:telegram:-?\d+#\d+$/.test(sessionId);
}

/**
 * Resolve the room for an incoming surface message, beside `identify`
 * (which stays the only identity rule). `identity` is identify's answer;
 * this function adds audience/place/budget and never re-decides who the
 * sender is. Discord is frozen: it resolves conservatively exactly as
 * before (owner DM main, everything else group/direct), no side rooms.
 */
export function resolveIncomingRoom(
  incoming: IncomingIdentity,
  identity: { principal: Principal; tenant: TenantId; sessionKey: string },
  ownerId: string | undefined,
): Room {
  const threadId =
    incoming.threadId === undefined || incoming.threadId === '' ? undefined : incoming.threadId;
  const side =
    identity.principal.kind === 'owner' &&
    incoming.connector === 'telegram' &&
    incoming.direct &&
    threadId !== undefined;
  const place: Place = incoming.direct ? 'direct' : threadId === undefined ? 'group' : 'topic';
  let audience: RoomAudience;
  if (identity.principal.kind === 'owner' && identity.tenant === 'host') {
    audience = { kind: 'owner-private' };
  } else if (incoming.direct) {
    audience = { kind: 'direct-unverified', tenantId: identity.tenant };
  } else {
    audience = {
      kind: 'group',
      tenantId: identity.tenant,
      ownerPresent:
        ownerId !== undefined && ownerId !== '' && incoming.authorId !== ''
          ? incoming.authorId === ownerId
          : 'unknown',
      membersKnown: false,
    };
  }
  return {
    id: side
      ? `${incoming.connector}:${incoming.conversationId}#${threadId}`
      : identity.principal.kind === 'owner'
        ? 'owner-main'
        : threadId === undefined
          ? `${incoming.connector}:${incoming.conversationId}`
          : `${incoming.connector}:${incoming.conversationId}#${threadId}`,
    surface: incoming.connector,
    place,
    ...(threadId === undefined ? {} : { threadId }),
    tenant: identity.tenant,
    sessionKey: identity.sessionKey,
    audience,
    modality: 'text',
    sensitivityCeiling: ceilingFor(audience),
    replyBudget: budgetFor(audience, place, side),
  };
}

export type OwnerBinding = { userId?: number | undefined; chatId?: number | undefined } | null;

/**
 * Routine destination as a room: the destination channel is the audience.
 * `telegram:<ownerChat>#<thread>` is the owner's side room only when the
 * chat is the paired owner chat; the same shape on any other chat is
 * others. Anything unproven is `unknown`, which projects nothing private.
 */
export function resolveRoutineRoom(args: {
  channel: string;
  tenant: TenantId;
  sessionKey: string;
  owner: OwnerBinding;
}): Room {
  const { channel, tenant, sessionKey, owner } = args;
  const base = { surface: 'routine', tenant, sessionKey, modality: 'routine' as const };
  const ownerChat = owner?.chatId ?? owner?.userId;
  const tg = /^telegram:(-?\d+)(?:#(\d+))?$/.exec(channel);
  if (channel === 'cli' || channel === 'telegram') {
    const audience: RoomAudience = { kind: 'owner-private' };
    return {
      ...base,
      id: 'owner-main',
      place: channel === 'cli' ? 'terminal' : 'direct',
      audience,
      sensitivityCeiling: 'private',
      replyBudget: budgetFor(audience, 'direct', false),
    };
  }
  if (tg !== null) {
    const chatId = Number(tg[1]);
    const threadId = tg[2];
    if (ownerChat !== undefined && chatId > 0 && chatId === ownerChat && tenant === 'host') {
      const audience: RoomAudience = { kind: 'owner-private' };
      const side = threadId !== undefined;
      return {
        ...base,
        id: side ? `telegram:${chatId}#${threadId}` : 'owner-main',
        place: 'direct',
        ...(threadId === undefined ? {} : { threadId }),
        audience,
        sensitivityCeiling: 'private',
        replyBudget: budgetFor(audience, 'direct', side),
      };
    }
    if (chatId < 0 && tenant === `group:telegram:${chatId}`) {
      const audience: RoomAudience = {
        kind: 'group',
        tenantId: tenant,
        ownerPresent: 'unknown',
        membersKnown: false,
      };
      const place = telegramPlace(false, threadId);
      return {
        ...base,
        id: threadId === undefined ? channel : `telegram:${chatId}#${threadId}`,
        place,
        ...(threadId === undefined ? {} : { threadId }),
        audience,
        sensitivityCeiling: 'public',
        replyBudget: budgetFor(audience, place, false),
      };
    }
    // Provably someone else, or a group channel on the host tenant: the
    // output leaves the owner, so the audience is unknown (fail-closed)
    // even though the tenant still holds owner memory.
    const audience: RoomAudience = { kind: 'unknown' };
    const place = telegramPlace(chatId > 0, threadId);
    return {
      ...base,
      id: channel,
      place,
      ...(threadId === undefined ? {} : { threadId }),
      audience,
      sensitivityCeiling: 'public',
      replyBudget: budgetFor(audience, place, false),
    };
  }
  if (tenant.startsWith('group:')) {
    const audience: RoomAudience = {
      kind: 'group',
      tenantId: tenant,
      ownerPresent: 'unknown',
      membersKnown: false,
    };
    return {
      ...base,
      id: channel,
      place: 'group',
      audience,
      sensitivityCeiling: 'public',
      replyBudget: budgetFor(audience, 'group', false),
    };
  }
  const audience: RoomAudience = { kind: 'unknown' };
  return {
    ...base,
    id: channel === '' ? 'unknown' : channel,
    place: 'group',
    audience,
    sensitivityCeiling: 'public',
    replyBudget: budgetFor(audience, 'group', false),
  };
}

/**
 * Destination channels a system/agent turn actually names: the durable
 * reply address (`replyTo.channel`, or a Telegram `chatId`) and, when
 * the surface itself is channel-shaped, the surface (a scheduler job's
 * surface IS its channel; an observe run's surface is its delivery
 * channel). A bare connector name in `surface` beside a reply address
 * is not a second destination, and a non-channel surface
 * (`software-update`) names no destination at all.
 */
/**
 * A destination that is named but cannot be proven. Resolves to
 * `unknown` in `resolveRoutineRoom`, and the most-restrictive-wins
 * reduction in `resolveTurnRoom` lets it narrow any proven channel
 * named beside it.
 */
const UNPROVEN_DESTINATION = 'unproven:reply-chat-id';

function destinationChannels(
  surface: string,
  replyTo: Record<string, unknown> | undefined,
): string[] {
  const channels: string[] = [];
  const add = (channel: unknown) => {
    if (typeof channel === 'string' && channel !== '' && !channels.includes(channel)) {
      channels.push(channel);
    }
  };
  add(replyTo?.['channel']);
  const chatId = replyTo?.['chatId'];
  if (chatId !== undefined) {
    if (typeof chatId === 'number' && Number.isSafeInteger(chatId)) {
      const threadId = replyTo?.['threadId'];
      add(
        typeof threadId === 'number' || typeof threadId === 'string'
          ? `telegram:${chatId}#${threadId}`
          : `telegram:${chatId}`,
      );
    } else {
      // A present chatId that is not a safe-integer number — a string
      // ("-100", "4242", "abc"), null, a float — names a destination
      // this resolution cannot prove. Ignoring it used to leave the
      // bare `telegram` surface as the only channel, widening the
      // turn to owner-private while the reply address pointed
      // elsewhere. It narrows to unknown instead, even when the
      // string spells the paired owner chat: the type is the proof.
      add(UNPROVEN_DESTINATION);
    }
  }
  if (/^(cli|telegram|discord)(:.*)?$/.test(surface)) add(surface);
  return channels;
}

/**
 * Fallback for callers that did not resolve a room at ingress (CLI,
 * scheduler, legacy tests). Conservative: owner on host is private,
 * member tenants keep their shape, a system/agent turn is its proven
 * destination, everything else is unknown. A caller-supplied room
 * wins over this only through `resolveEntryRoom`'s narrowing check;
 * the snapshot on the turn record wins on resume under the same check.
 */
export function resolveTurnRoom(args: {
  principal: Principal;
  tenant: TenantId;
  surface: string;
  sessionKey: string;
  replyTo?: Record<string, unknown> | undefined;
  jobId?: string | undefined;
  owner?: OwnerBinding;
  hasAudio?: boolean;
}): Room {
  const { principal, tenant, surface, sessionKey, replyTo } = args;
  const threadId =
    typeof replyTo?.['threadId'] === 'number' || typeof replyTo?.['threadId'] === 'string'
      ? String(replyTo['threadId'])
      : undefined;
  const modality: Room['modality'] =
    surface === 'cli' ? 'terminal' : args.hasAudio === true ? 'voice-note' : 'text';
  if (principal.kind === 'owner' && tenant === 'host') {
    const side =
      isOwnerSideSession(sessionKey) || (surface === 'telegram' && threadId !== undefined);
    const audience: RoomAudience = { kind: 'owner-private' };
    const place: Place = surface === 'cli' ? 'terminal' : 'direct';
    return {
      id:
        side && threadId !== undefined
          ? `telegram:${String(replyTo?.['chatId'] ?? '')}#${threadId}`
          : 'owner-main',
      surface,
      place,
      ...(threadId === undefined ? {} : { threadId }),
      tenant,
      sessionKey,
      audience,
      modality,
      sensitivityCeiling: 'private',
      replyBudget: budgetFor(audience, place, side),
    };
  }
  if (tenant.startsWith('direct:')) {
    const audience: RoomAudience = { kind: 'direct-unverified', tenantId: tenant };
    return {
      id: sessionKey,
      surface,
      place: 'direct',
      ...(threadId === undefined ? {} : { threadId }),
      tenant,
      sessionKey,
      audience,
      modality,
      sensitivityCeiling: 'public',
      replyBudget: budgetFor(audience, 'direct', false),
    };
  }
  if (tenant.startsWith('group:')) {
    const audience: RoomAudience = {
      kind: 'group',
      tenantId: tenant,
      ownerPresent: 'unknown',
      membersKnown: false,
    };
    const place: Place = threadId === undefined ? 'group' : 'topic';
    return {
      id: sessionKey,
      surface,
      place,
      ...(threadId === undefined ? {} : { threadId }),
      tenant,
      sessionKey,
      audience,
      modality,
      sensitivityCeiling: 'public',
      replyBudget: budgetFor(audience, place, false),
    };
  }
  if (principal.kind === 'system' || principal.kind === 'agent') {
    // Round-1 review: host tenant alone used to widen every system/agent
    // turn to owner-private, ignoring where its answer lands — an EI
    // wake replying into a group, an observe run composing for a group
    // channel, a legacy resume with a group reply address all received
    // the owner-private context. The destination is the audience:
    // owner-private only when every named destination channel proves
    // owner (paired chat, cli, bare owner channel), the most
    // restrictive reading wins, and no named destination is unknown.
    const channels = destinationChannels(surface, replyTo);
    if (channels.length > 0 && tenant === 'host') {
      const rank = (r: Room) =>
        r.audience.kind === 'owner-private' ? 0 : r.audience.kind === 'group' ? 1 : 2;
      const resolved = channels
        .map((channel) =>
          resolveRoutineRoom({ channel, tenant, sessionKey, owner: args.owner ?? null }),
        )
        .reduce((worst, room) => (rank(room) > rank(worst) ? room : worst));
      const routine =
        principal.kind === 'system' && principal.source === 'scheduler' && args.jobId !== undefined;
      return routine ? resolved : { ...resolved, surface, modality };
    }
    // No proven destination: fall through to unknown below.
  }
  const audience: RoomAudience = { kind: 'unknown' };
  return {
    id: sessionKey === '' ? 'unknown' : sessionKey,
    surface,
    place: 'group',
    tenant,
    sessionKey,
    audience,
    modality,
    sensitivityCeiling: 'public',
    replyBudget: budgetFor(audience, 'group', false),
  };
}

/** Prompt/tool class from the room: only owner-private gets the owner class. */
export function roomPromptClass(room: Room): 'owner' | 'group' {
  return room.audience.kind === 'owner-private' ? 'owner' : 'group';
}

/** State audience from the room, 1:1; direct-unverified/unknown project nothing. */
export function roomStateAudience(
  room: Room,
):
  | { kind: 'owner-private'; tenantId: string }
  | { kind: 'group'; tenantId: string }
  | { kind: 'unknown' } {
  switch (room.audience.kind) {
    case 'owner-private':
      return { kind: 'owner-private', tenantId: room.tenant };
    case 'group':
      return { kind: 'group', tenantId: room.audience.tenantId };
    default:
      return { kind: 'unknown' };
  }
}

/** The volatile context line naming the room and its numeric reply budget. */
export function roomContextLine(room: Room): string {
  const where =
    room.audience.kind === 'owner-private'
      ? room.threadId !== undefined && room.surface === 'telegram'
        ? 'stanza: side chat privata con l’owner'
        : room.place === 'terminal'
          ? 'stanza: terminale privato dell’owner'
          : 'stanza: privata con l’owner'
      : room.audience.kind === 'group'
        ? `stanza: gruppo${room.threadId !== undefined ? ' (topic)' : ''}, altre persone leggono${
            room.audience.ownerPresent === true
              ? '; l’owner è presente ma legge anche il gruppo'
              : ''
          }`
        : room.audience.kind === 'direct-unverified'
          ? 'stanza: privata con una persona non verificata come owner'
          : 'stanza: pubblico non provato; tratta tutto come leggibile da altri';
  const b = room.replyBudget;
  const budget =
    b.softChars === null
      ? 'budget risposta: libero, solo misurato'
      : `budget risposta: ${b.sentences !== undefined ? `${b.sentences}, ` : ''}circa ${b.softChars} caratteri${
          b.maxMessages !== undefined ? `, ${b.maxMessages} messaggio` : ''
        }; il dettaglio lungo va in privato o in un file, non qui`;
  return `- ${where}; ${budget}.`;
}

export type ReplyMeasure = {
  roomId: string;
  audience: RoomAudience['kind'];
  chars: number;
  sentences: number;
  messages: number;
  softChars: number | null;
  hardChars: number | null;
  overSoft: boolean;
  overHard: boolean;
};

/**
 * Anti-wall measurement, recorded on the turn counters/receipt. Soft is
 * the context target, hard is the measurement threshold; neither ever
 * truncates a reply silently — a wall is counted, not cut.
 */
export function measureReply(room: Room, text: string, messages = 1): ReplyMeasure {
  const chars = [...text].length;
  const sentences = text.trim() === '' ? 0 : (text.match(/[.!?…]+(?=\s|$)/g)?.length ?? 1);
  const b = room.replyBudget;
  return {
    roomId: room.id,
    audience: room.audience.kind,
    chars,
    sentences,
    messages,
    softChars: b.softChars,
    hardChars: b.hardChars,
    overSoft: b.softChars !== null && chars > b.softChars,
    overHard:
      (b.hardChars !== null && chars > b.hardChars) ||
      (b.maxMessages !== undefined && messages > b.maxMessages),
  };
}

const PLACES: readonly string[] = ['direct', 'group', 'topic', 'terminal'];
const MODALITIES: readonly string[] = ['text', 'voice-note', 'terminal', 'routine'];

/**
 * Defensive read of the room snapshot persisted on the turn record.
 * A snapshot can only narrow, never widen: audience/tenant consistency
 * is checked and ceiling/budget are recomputed canonically, so a
 * tampered or stale snapshot cannot promote a group turn to private.
 * Returns null on anything unrecognised; the caller falls back to a
 * fresh conservative resolution.
 */
export function parseRoomSnapshot(raw: unknown): Room | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r['id'] !== 'string' ||
    typeof r['surface'] !== 'string' ||
    typeof r['place'] !== 'string' ||
    !PLACES.includes(r['place']) ||
    typeof r['tenant'] !== 'string' ||
    typeof r['sessionKey'] !== 'string' ||
    typeof r['modality'] !== 'string' ||
    !MODALITIES.includes(r['modality'])
  )
    return null;
  const aud = r['audience'] as Record<string, unknown> | undefined;
  if (typeof aud !== 'object' || aud === null) return null;
  let audience: RoomAudience;
  switch (aud['kind']) {
    case 'owner-private':
      if (r['tenant'] !== 'host') return null;
      audience = { kind: 'owner-private' };
      break;
    case 'direct-unverified':
      if (typeof aud['tenantId'] !== 'string' || aud['tenantId'] !== r['tenant']) return null;
      if (!aud['tenantId'].startsWith('direct:')) return null;
      audience = { kind: 'direct-unverified', tenantId: aud['tenantId'] };
      break;
    case 'group':
      if (typeof aud['tenantId'] !== 'string' || aud['tenantId'] !== r['tenant']) return null;
      if (!aud['tenantId'].startsWith('group:')) return null;
      audience = {
        kind: 'group',
        tenantId: aud['tenantId'],
        ownerPresent:
          aud['ownerPresent'] === true || aud['ownerPresent'] === false
            ? aud['ownerPresent']
            : 'unknown',
        membersKnown: false,
      };
      break;
    case 'unknown':
      audience = { kind: 'unknown' };
      break;
    default:
      return null;
  }
  const place = r['place'] as Place;
  const threadId =
    typeof r['threadId'] === 'string' && r['threadId'] !== '' ? r['threadId'] : undefined;
  const side = audience.kind === 'owner-private' && threadId !== undefined;
  return {
    id: r['id'],
    surface: r['surface'],
    place,
    ...(threadId === undefined ? {} : { threadId }),
    tenant: r['tenant'],
    sessionKey: r['sessionKey'],
    audience,
    modality: r['modality'] as Room['modality'],
    sensitivityCeiling: ceilingFor(audience),
    replyBudget: budgetFor(audience, place, side),
  };
}
