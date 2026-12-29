import { describe, expect, it } from 'vitest';
import {
  measureReply,
  parseRoomSnapshot,
  resolveRoutineRoom,
  resolveTurnRoom,
  roomPromptClass,
  roomStateAudience,
} from './room.js';
import { identify } from './types.js';

/**
 * #1308 room resolution. Falsifiers: side session collapsing to `owner`,
 * a group/unknown room mapping to owner-private, a routine `#thread`
 * accepted without paired-owner proof, a tampered snapshot widening.
 */

const OWNER = '4242';

describe('room resolution at ingress', () => {
  it('main and side are distinct rooms/sessions on the same host tenant', () => {
    const main = identify(
      { connector: 'telegram', authorId: OWNER, conversationId: OWNER, direct: true },
      OWNER,
    );
    const side = identify(
      {
        connector: 'telegram',
        authorId: OWNER,
        conversationId: OWNER,
        direct: true,
        threadId: '77',
      },
      OWNER,
    );
    expect(main.sessionKey).toBe('owner');
    expect(main.room.audience.kind).toBe('owner-private');
    expect(main.room.replyBudget.softChars).toBe(900);
    expect(side.sessionKey).toBe('owner:telegram:4242#77');
    expect(side.tenant).toBe('host');
    expect(side.room).toMatchObject({
      id: 'telegram:4242#77',
      place: 'direct',
      threadId: '77',
      audience: { kind: 'owner-private' },
      sensitivityCeiling: 'private',
    });
    expect(side.room.replyBudget.softChars).toBe(1800);
  });

  it('group (owner present), group topic and direct-unverified never widen', () => {
    const group = identify(
      { connector: 'telegram', authorId: OWNER, conversationId: '-100', direct: false },
      OWNER,
    );
    expect(group.room.audience).toEqual({
      kind: 'group',
      tenantId: 'group:telegram:-100',
      ownerPresent: true,
      membersKnown: false,
    });
    expect(group.room.sensitivityCeiling).toBe('public');
    expect(roomPromptClass(group.room)).toBe('group');
    expect(roomStateAudience(group.room)).toEqual({
      kind: 'group',
      tenantId: 'group:telegram:-100',
    });
    expect(group.room.replyBudget).toMatchObject({
      softChars: 600,
      hardChars: 1200,
      maxOutputTokens: 768,
    });

    const topic = identify(
      {
        connector: 'telegram',
        authorId: '9',
        conversationId: '-100',
        direct: false,
        threadId: '5',
      },
      OWNER,
    );
    expect(topic.room.place).toBe('topic');
    expect(topic.sessionKey).toBe('telegram:-100#5');

    const direct = identify(
      { connector: 'telegram', authorId: '999', conversationId: '999', direct: true },
      OWNER,
    );
    expect(direct.room.audience.kind).toBe('direct-unverified');
    expect(roomStateAudience(direct.room)).toEqual({ kind: 'unknown' });
    expect(roomPromptClass(direct.room)).toBe('group');
  });

  it('discord stays frozen: owner DM is main, no side session', () => {
    const dm = identify(
      { connector: 'discord', authorId: '1', conversationId: '2', direct: true, threadId: '3' },
      '1',
    );
    expect(dm.sessionKey).toBe('owner');
    expect(dm.room.audience.kind).toBe('owner-private');
  });
});

describe('routine destination room', () => {
  const owner = { userId: 4242, chatId: 4242 };
  it('owner side channel is owner-private only with paired proof', () => {
    const side = resolveRoutineRoom({
      channel: 'telegram:4242#77',
      tenant: 'host',
      sessionKey: 'job-x',
      owner,
    });
    expect(side.audience.kind).toBe('owner-private');
    expect(side.threadId).toBe('77');

    const otherChat = resolveRoutineRoom({
      channel: 'telegram:9999#77',
      tenant: 'host',
      sessionKey: 'job-x',
      owner,
    });
    expect(otherChat.audience.kind).toBe('unknown');
    expect(roomStateAudience(otherChat)).toEqual({ kind: 'unknown' });

    const unproven = resolveRoutineRoom({
      channel: 'telegram:4242#77',
      tenant: 'host',
      sessionKey: 'job-x',
      owner: null,
    });
    expect(unproven.audience.kind).toBe('unknown');
  });

  it('group channel on its own tenant is group; on host it is unknown', () => {
    expect(
      resolveRoutineRoom({
        channel: 'telegram:-100',
        tenant: 'group:telegram:-100',
        sessionKey: 'job-x',
        owner,
      }).audience.kind,
    ).toBe('group');
    expect(
      resolveRoutineRoom({
        channel: 'telegram:-100',
        tenant: 'host',
        sessionKey: 'job-x',
        owner,
      }).audience.kind,
    ).toBe('unknown');
    expect(
      resolveRoutineRoom({ channel: 'discord:1', tenant: 'host', sessionKey: 'job-x', owner })
        .audience.kind,
    ).toBe('unknown');
  });

  it('fallback turn room: scheduler surface/channel disagreement narrows', () => {
    const room = resolveTurnRoom({
      principal: { kind: 'system', source: 'scheduler' },
      tenant: 'host',
      surface: 'telegram:4242',
      sessionKey: 'job-x',
      replyTo: { channel: 'telegram:-100' },
      jobId: 'job-1',
      owner,
    });
    expect(room.audience.kind).toBe('unknown');
  });

  it('system/agent host fallback is its destination, never owner by tenant alone', () => {
    // EI wake: system/automation on host, answer lands in a group.
    const wake = resolveTurnRoom({
      principal: { kind: 'system', source: 'automation' },
      tenant: 'host',
      surface: 'telegram',
      sessionKey: 'wake-1',
      replyTo: { chatId: -100, channel: 'telegram:-100', messageId: 1 },
      owner,
    });
    expect(wake.audience.kind).toBe('unknown');
    expect(roomStateAudience(wake)).toEqual({ kind: 'unknown' });
    expect(roomPromptClass(wake)).toBe('group');

    // Observe compose: scheduler principal, no jobId, group channel.
    const observe = resolveTurnRoom({
      principal: { kind: 'system', source: 'scheduler' },
      tenant: 'host',
      surface: 'telegram:-100',
      sessionKey: 'observe-1',
      owner,
    });
    expect(observe.audience.kind).toBe('unknown');

    // Legacy resume shape: agent, host, group reply address, no snapshot.
    const legacy = resolveTurnRoom({
      principal: { kind: 'agent', role: 'dev' },
      tenant: 'host',
      surface: 'telegram',
      sessionKey: 'legacy-1',
      replyTo: { chatId: -100 },
      owner,
    });
    expect(legacy.audience.kind).toBe('unknown');

    // No destination named at all: unknown, not owner-private.
    expect(
      resolveTurnRoom({
        principal: { kind: 'system', source: 'automation' },
        tenant: 'host',
        surface: 'software-update',
        sessionKey: 'wake-2',
        owner,
      }).audience.kind,
    ).toBe('unknown');

    // Proven owner destinations still resolve owner-private: paired
    // side chat, bare owner channel (observe default), cli terminal.
    const side = resolveTurnRoom({
      principal: { kind: 'system', source: 'automation' },
      tenant: 'host',
      surface: 'telegram',
      sessionKey: 'wake-3',
      replyTo: { chatId: 4242, channel: 'telegram:4242#77', threadId: 77 },
      owner,
    });
    expect(side.audience.kind).toBe('owner-private');
    expect(side.threadId).toBe('77');
    expect(
      resolveTurnRoom({
        principal: { kind: 'system', source: 'scheduler' },
        tenant: 'host',
        surface: 'telegram',
        sessionKey: 'observe-2',
        owner,
      }).audience.kind,
    ).toBe('owner-private');
    expect(
      resolveTurnRoom({
        principal: { kind: 'agent', role: 'dev' },
        tenant: 'host',
        surface: 'cli',
        sessionKey: 'dev-1',
        owner,
      }).audience.kind,
    ).toBe('owner-private');
    // An unproven positive chat (no pairing) does not widen.
    expect(
      resolveTurnRoom({
        principal: { kind: 'system', source: 'automation' },
        tenant: 'host',
        surface: 'telegram',
        sessionKey: 'wake-4',
        replyTo: { chatId: 9999, channel: 'telegram:9999' },
        owner: null,
      }).audience.kind,
    ).toBe('unknown');
  });
});

describe('replyTo chatId proof', () => {
  const owner = { userId: 4242, chatId: 4242 };
  it('a present non-numeric chatId narrows to unknown, never owner by surface', () => {
    // String chatIds — group, paired-owner digits, garbage — plus
    // null/float: each names a destination that cannot be proven, so
    // the bare `telegram` surface must not widen the turn.
    for (const chatId of ['-100', '4242', 'abc', null, 4242.5]) {
      const room = resolveTurnRoom({
        principal: { kind: 'system', source: 'automation' },
        tenant: 'host',
        surface: 'telegram',
        sessionKey: 'wake-string-chat',
        replyTo: { chatId },
        owner,
      });
      expect(`${String(chatId)}:${room.audience.kind}`).toBe(`${String(chatId)}:unknown`);
      expect(roomStateAudience(room)).toEqual({ kind: 'unknown' });
      expect(roomPromptClass(room)).toBe('group');
    }
    // The unproven chatId also narrows a proven owner channel beside it.
    const mixed = resolveTurnRoom({
      principal: { kind: 'agent', role: 'dev' },
      tenant: 'host',
      surface: 'telegram',
      sessionKey: 'wake-mixed-chat',
      replyTo: { channel: 'telegram:4242', chatId: '-100' },
      owner,
    });
    expect(mixed.audience.kind).toBe('unknown');
    // Absent chatId keeps the proven readings: bare owner channel and
    // numeric paired chat still resolve owner-private.
    expect(
      resolveTurnRoom({
        principal: { kind: 'system', source: 'automation' },
        tenant: 'host',
        surface: 'telegram',
        sessionKey: 'wake-no-chat',
        replyTo: {},
        owner,
      }).audience.kind,
    ).toBe('owner-private');
    expect(
      resolveTurnRoom({
        principal: { kind: 'system', source: 'automation' },
        tenant: 'host',
        surface: 'telegram',
        sessionKey: 'wake-numeric-chat',
        replyTo: { chatId: 4242 },
        owner,
      }).audience.kind,
    ).toBe('owner-private');
  });
});

describe('snapshot + budget measurement', () => {
  it('a tampered snapshot cannot widen audience, ceiling or budget', () => {
    const group = identify(
      { connector: 'telegram', authorId: '9', conversationId: '-100', direct: false },
      OWNER,
    ).room;
    const tampered = {
      ...group,
      sensitivityCeiling: 'private',
      replyBudget: { softChars: 99999, hardChars: 99999 },
    };
    const parsed = parseRoomSnapshot(tampered);
    expect(parsed?.audience.kind).toBe('group');
    expect(parsed?.sensitivityCeiling).toBe('public');
    expect(parsed?.replyBudget.softChars).toBe(600);
    // Owner-private claimed on a group tenant is refused outright.
    expect(parseRoomSnapshot({ ...group, audience: { kind: 'owner-private' } })).toBeNull();
    expect(parseRoomSnapshot({ nonsense: true })).toBeNull();
    expect(parseRoomSnapshot(undefined)).toBeNull();
  });

  it('measureReply flags soft/hard without truncating', () => {
    const group = identify(
      { connector: 'telegram', authorId: '9', conversationId: '-100', direct: false },
      OWNER,
    ).room;
    const wall = 'x'.repeat(2000);
    const m = measureReply(group, wall);
    expect(m).toMatchObject({ chars: 2000, overSoft: true, overHard: true, audience: 'group' });
    const short = measureReply(group, 'Ciao. Eccomi!');
    expect(short).toMatchObject({ sentences: 2, overSoft: false, overHard: false });
  });
});
