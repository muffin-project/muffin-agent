import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  composeMoveDm,
  decideGroupIntervention,
  GROUP_DEFLECTION,
  GroupInterventionStore,
  groupLiveText,
  parseGroupDeclaration,
  stripGroupDecision,
} from './group-intervention.js';

const NOW = new Date('2026-12-29T10:00:00.000Z');
const ROOM = 'telegram:-100123';
const TENANT = 'group:telegram:-100123';

function store(clock: () => Date = () => NOW) {
  const db = new DatabaseCtor(':memory:');
  return { db, store: new GroupInterventionStore(db, clock) };
}

const base = {
  speaksLastHour: 0,
  speaksInCooldownWindow: 0,
  movesTodayRoom: 0,
  movesTodayTotal: 0,
};

describe('group intervention rails (#1315 4a)', () => {
  it('command and reply are never silenced, whatever the model declares', () => {
    for (const addressKind of ['command', 'reply'] as const) {
      expect(
        decideGroupIntervention({
          ...base,
          addressKind,
          declaration: { verdict: 'silence', reason: 'incidental_mention' },
        }),
      ).toEqual({ verdict: 'speak', reason: 'addressed' });
    }
  });

  it('mention silence is honoured only for incidental/already-answered', () => {
    expect(
      decideGroupIntervention({
        ...base,
        addressKind: 'mention',
        declaration: { verdict: 'silence', reason: 'incidental_mention' },
      }),
    ).toEqual({ verdict: 'silence', reason: 'incidental_mention' });
    expect(
      decideGroupIntervention({
        ...base,
        addressKind: 'mention',
        declaration: { verdict: 'silence', reason: 'addressed' },
      }).verdict,
    ).toBe('speak');
  });

  it('missing declaration defaults to speak, recorded as invalid', () => {
    expect(decideGroupIntervention({ ...base, addressKind: 'mention', declaration: null })).toEqual(
      { verdict: 'speak', reason: 'invalid_declaration' },
    );
  });

  it('move-private only for a private topic; caps downgrade to deflection-only speak', () => {
    expect(
      decideGroupIntervention({
        ...base,
        addressKind: 'mention',
        declaration: { verdict: 'move_private', reason: 'private_topic' },
      }),
    ).toEqual({ verdict: 'move_private', reason: 'private_topic' });
    expect(
      decideGroupIntervention({
        ...base,
        addressKind: 'mention',
        declaration: { verdict: 'move_private', reason: 'addressed' },
      }).verdict,
    ).toBe('speak');
    expect(
      decideGroupIntervention({
        ...base,
        movesTodayRoom: 5,
        addressKind: 'reply',
        declaration: { verdict: 'move_private', reason: 'private_topic' },
      }),
    ).toEqual({ verdict: 'speak', reason: 'rate_cap', deflectionOnly: true });
  });

  it('cooldown and hourly cap silence mention-only speaks, never commands', () => {
    expect(
      decideGroupIntervention({
        ...base,
        speaksInCooldownWindow: 5,
        addressKind: 'mention',
        declaration: { verdict: 'speak', reason: 'addressed' },
      }),
    ).toEqual({ verdict: 'silence', reason: 'cooldown' });
    expect(
      decideGroupIntervention({
        ...base,
        speaksLastHour: 20,
        addressKind: 'mention',
        declaration: { verdict: 'speak', reason: 'addressed' },
      }),
    ).toEqual({ verdict: 'silence', reason: 'rate_cap' });
    expect(
      decideGroupIntervention({
        ...base,
        speaksLastHour: 99,
        speaksInCooldownWindow: 99,
        addressKind: 'command',
        declaration: { verdict: 'speak', reason: 'addressed' },
      }).verdict,
    ).toBe('speak');
  });

  it('declaration parse/strip/live guard never leak machinery', () => {
    expect(parseGroupDeclaration('GROUP_DECISION: silence incidental_mention\n')).toEqual({
      declaration: { verdict: 'silence', reason: 'incidental_mention' },
      rest: '',
    });
    expect(parseGroupDeclaration('GROUP_DECISION: silence inventato\nx')).toBeNull();
    expect(stripGroupDecision('ciao\n**GROUP_DECISION:** speak addressed\nmondo')).toBe(
      'ciao\nmondo',
    );
    expect(stripGroupDecision('parliamo di group_decision in generale')).toBe(
      'parliamo di group_decision in generale',
    );
    // Live group text is '' until the verdict settles: a silence/move
    // body streamed early would already have spoken in the room.
    expect(groupLiveText('GROUP_DEC')).toBe('');
    expect(groupLiveText('GROUP_DECISION: speak addressed\nCiao a tutti')).toBe('');
    expect(groupLiveText('GROUP_DECISION: silence incidental_mention\nCANARY')).toBe('');
  });
});

describe('group intervention store (#1315 4a-4c)', () => {
  it('silence verdict: no room text, ledger row without content', () => {
    const { db, store: s } = store();
    const out = s.settle({
      turnId: 't1',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'mention',
      text: 'GROUP_DECISION: silence incidental_mention\nCANARY-BODY',
      quote: '@bot guarda CANARY-QUOTE',
      senderId: '7001',
    });
    expect(out.groupText).toBe('');
    expect(out.row).toMatchObject({ verdict: 'silence', reason: 'incidental_mention' });
    const raw = JSON.stringify(db.prepare(`SELECT * FROM group_interventions`).all());
    expect(raw).not.toContain('CANARY');
  });

  it('move-private: deflection only in room, fenced quote journaled, body discarded', () => {
    const { store: s } = store();
    const out = s.settle({
      turnId: 't2',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'mention',
      text: 'GROUP_DECISION: move_private private_topic\nCANARY-DETAIL the owner is ill',
      quote: '@bot come sta con CANARY-QUOTE?',
      senderId: '7001',
      ownerChatId: 4242,
    });
    expect(out.groupText).toBe(GROUP_DEFLECTION);
    // Owner snapshot journaled with the move, for the send-time
    // pairing re-verification.
    expect(out.move?.ownerChatId).toBe(4242);
    expect(out.groupText).not.toContain('CANARY');
    expect(out.move).not.toBeNull();
    expect(out.move?.dmText).toContain('CANARY-QUOTE');
    expect(out.move?.dmText).not.toContain('CANARY-DETAIL');
    expect(out.move?.dmText).toContain('tier 2');
    expect(out.move?.dmText).toMatch(/<<<gruppo_[a-f0-9]+/);
    expect(out.move?.dmText).toContain(ROOM);
    // Idempotent replay: same verdict, same move key, no second row.
    const again = s.settle({
      turnId: 't2',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'mention',
      text: 'GROUP_DECISION: speak addressed\naltro',
      quote: 'altro',
    });
    expect(again.created).toBe(false);
    expect(again.groupText).toBe(GROUP_DEFLECTION);
    expect(again.move?.messageId).toBe(out.move?.messageId);
    expect(s.listRecent()).toHaveLength(1);
  });

  it('markMove terminal scrubs the quote; deferred keeps it pending', () => {
    const { db, store: s } = store();
    s.settle({
      turnId: 't3',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'reply',
      text: 'GROUP_DECISION: move_private private_topic',
      quote: 'CANARY-QUOTE',
    });
    s.markMove('t3', 'pending', { nextAttemptAt: '2026-12-29T11:00:00.000Z' });
    expect(s.pendingMove('t3')?.dmText).toContain('CANARY-QUOTE');
    expect(s.pendingMove('t3')?.attempts).toBe(1);
    expect(s.pendingMove('t3')?.nextAttemptAt).toBe('2026-12-29T11:00:00.000Z');
    // Not due inside the retry window; due at the instant, and the
    // wake query names it.
    expect(s.pendingMoves(20, new Date('2026-12-29T10:59:59.000Z'))).toHaveLength(0);
    expect(s.nextPendingAttemptAt(new Date('2026-12-29T10:59:59.000Z'))).toBe(
      '2026-12-29T11:00:00.000Z',
    );
    expect(s.pendingMoves(20, new Date('2026-12-29T11:00:00.000Z'))).toHaveLength(1);
    s.markMove('t3', 'sent');
    expect(s.pendingMove('t3')).toBeNull();
    expect(s.get('t3')?.dmStatus).toBe('sent');
    const raw = JSON.stringify(db.prepare(`SELECT * FROM group_private_moves`).all());
    expect(raw).not.toContain('CANARY');
  });

  it('speak on command overrides a silence declaration and keeps the body', () => {
    const { store: s } = store();
    const out = s.settle({
      turnId: 't4',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'command',
      text: 'GROUP_DECISION: silence incidental_mention\nEccomi, dimmi.',
      quote: '/ciao',
    });
    expect(out.groupText).toBe('Eccomi, dimmi.');
    expect(out.row.verdict).toBe('speak');
  });

  it('ingress denominator is aggregate only; metrics reproduce from ledgers', () => {
    const { store: s } = store();
    s.recordIngress({ roomId: ROOM, tenantId: TENANT, kind: 'ignored' });
    s.recordIngress({ roomId: ROOM, tenantId: TENANT, kind: 'ignored' });
    s.recordIngress({ roomId: ROOM, tenantId: TENANT, kind: 'mention' });
    s.recordIngress({ roomId: ROOM, tenantId: TENANT, kind: 'command' });
    s.settle({
      turnId: 'm1',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'mention',
      text: 'GROUP_DECISION: speak addressed\nCiao!',
      quote: '@bot ciao',
    });
    s.settle({
      turnId: 'm2',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'mention',
      text: 'GROUP_DECISION: silence already_answered',
      quote: '@bot e quindi?',
    });
    const m = s.metrics(7, NOW);
    expect(m.ignored).toBe(2);
    expect(m.addressed).toEqual({ command: 1, reply: 0, mention: 1 });
    expect(m.verdicts).toEqual({ speak: 1, silence: 1, move_private: 0 });
    expect(m.replyCharsMedian).toBe(5);
    expect(m.rooms).toEqual([{ roomId: ROOM, speak: 1, silence: 1, movePrivate: 0, ignored: 2 }]);
  });

  it('feedback: compatible, immutable, no skipping past a newer verdict', () => {
    const { store: s } = store();
    s.settle({
      turnId: 'f1',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'mention',
      text: 'GROUP_DECISION: silence incidental_mention',
      quote: '@bot x',
      at: new Date(NOW.getTime() - 60_000),
    });
    // should_have_spoken judges the silence; too_much does not skip to older.
    expect(s.recordFeedback('too_much', { now: NOW })).toBeNull();
    const row = s.recordFeedback('should_have_spoken', { now: NOW });
    expect(row?.ownerVerdict).toBe('should_have_spoken');
    expect(s.recordFeedback('should_have_spoken', { now: NOW })).toBeNull();
    expect(s.metrics(7, NOW).feedback.should_have_spoken).toBe(1);
  });

  it('composeMoveDm caps and redacts the quote', () => {
    const dm = composeMoveDm({
      roomId: ROOM,
      senderId: '7001',
      ownerRaised: false,
      quote: 'x'.repeat(900),
    });
    expect(dm.length).toBeLessThan(900);
    expect(dm).toContain('telegram:7001');
  });
});

describe('group private move journal snapshot', () => {
  it('a move journaled without an owner snapshot reads back null (refused at send)', () => {
    const { store: s } = store();
    const out = s.settle({
      turnId: 'legacy',
      roomId: ROOM,
      tenantId: TENANT,
      addressKind: 'mention',
      text: 'GROUP_DECISION: move_private private_topic',
      quote: '@bot x',
    });
    expect(out.move?.ownerChatId).toBeNull();
    expect(s.pendingCount()).toBe(1);
  });
});
