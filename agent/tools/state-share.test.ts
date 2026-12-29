import DatabaseCtor from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../../core/memory/store.js';
import { createDecide } from '../../core/policy/decide.js';
import { POLICY_FLOOR } from '../../core/policy/matrix.js';
import type { TrustTier } from '../../core/policy/types.js';
import { identify } from '../../core/surface/types.js';
import type { Message } from '../providers/types.js';
import { shareState, stateShareCapability } from './state-share.js';

/**
 * #1308 share producer: only verified owner words in an owner-private
 * room produce a grant. A member/group room, a forged quote, or a
 * sensitive dimension writes nothing.
 */

const NOW = new Date('2026-12-29T10:00:00.000Z');
const TEXT = 'nel gruppo Amici puoi dire la mia attività';

function ctx(roomKind: 'owner' | 'group', text = TEXT) {
  const identity =
    roomKind === 'owner'
      ? identify(
          { connector: 'telegram', authorId: '4242', conversationId: '4242', direct: true },
          '4242',
        )
      : identify(
          { connector: 'telegram', authorId: '9', conversationId: '-100', direct: false },
          '4242',
        );
  const messages: Message[] = [
    { role: 'user', origin: 'owner', content: [{ type: 'text', text }] },
  ];
  return {
    tenant: roomKind === 'owner' ? 'host' : 'group:telegram:-100',
    turnId: 'turn-1',
    room: identity.room,
    now: () => NOW,
    getSource: () => ({
      id: 'turn-1',
      tenant: 'host',
      principal: { kind: 'owner', connector: 'telegram', externalId: '4242' } as const,
      inputText: text,
      messages,
    }),
  };
}

const args = {
  action: 'share',
  dimension: 'activity',
  target_tenant: 'group:telegram:-100',
  target_name: 'Amici',
  instruction: TEXT,
};

describe('state_share producer', () => {
  it('owner quote in a private room grants, revoke closes', () => {
    const store = new MemoryStore(new DatabaseCtor(':memory:'));
    const out = shareState(store.state, ctx('owner'), args);
    expect(out.isError).toBeUndefined();
    expect(store.state.sharesFor('group:telegram:-100')).toHaveLength(1);
    const revokeText = 'non dire più la mia attività nel gruppo Amici';
    const revoked = shareState(store.state, ctx('owner', revokeText), {
      ...args,
      action: 'revoke',
      instruction: revokeText,
    });
    expect(revoked.content).toContain('revocata');
    expect(store.state.sharesFor('group:telegram:-100')).toEqual([]);
  });

  it('group room, forged quote and sensitive dimension write nothing', () => {
    const store = new MemoryStore(new DatabaseCtor(':memory:'));
    expect(shareState(store.state, ctx('group'), args).isError).toBe(true);
    expect(shareState(store.state, ctx('owner', 'ciao'), args).isError).toBe(true);
    expect(
      shareState(store.state, ctx('owner'), { ...args, dimension: 'inner_state' }).isError,
    ).toBe(true);
    expect(shareState(store.state, ctx('owner'), { ...args, target_tenant: 'host' }).isError).toBe(
      true,
    );
    expect(store.state.sharesFor('group:telegram:-100')).toEqual([]);
  });

  it('a banal quote, an unnamed target, a wrong dimension or action write nothing', () => {
    const store = new MemoryStore(new DatabaseCtor(':memory:'));
    // Banal verified owner words + arbitrary model-chosen args.
    expect(
      shareState(store.state, ctx('owner', 'ciao, come va?'), {
        ...args,
        instruction: 'ciao, come va?',
      }).isError,
    ).toBe(true);
    // Dimension named, target group not named in the owner's words.
    const noTarget = 'puoi dire la mia attività in quel gruppo';
    expect(
      shareState(store.state, ctx('owner', noTarget), { ...args, instruction: noTarget }).isError,
    ).toBe(true);
    // Target named, but for a different dimension than the args claim.
    expect(shareState(store.state, ctx('owner'), { ...args, dimension: 'place' }).isError).toBe(
      true,
    );
    // Share words cannot revoke; revoke words cannot share.
    expect(shareState(store.state, ctx('owner'), { ...args, action: 'revoke' }).isError).toBe(true);
    const revokeText = 'non dire più la mia attività nel gruppo Amici';
    expect(
      shareState(store.state, ctx('owner', revokeText), { ...args, instruction: revokeText })
        .isError,
    ).toBe(true);
    // A generic target_name names no specific group.
    expect(shareState(store.state, ctx('owner'), { ...args, target_name: 'gruppo' }).isError).toBe(
      true,
    );
    expect(store.state.sharesFor('group:telegram:-100')).toEqual([]);
  });

  it('negated words never grant: non/mai/never/don’t dire is revoke, not share', () => {
    const store = new MemoryStore(new DatabaseCtor(':memory:'));
    const negated = [
      'non dire dove sono nel gruppo Amici',
      'mai dire dove sono nel gruppo Amici',
      'non puoi dire dove sono nel gruppo Amici',
      'senza dire dove sono nel gruppo Amici',
      'niente condivisione di dove sono nel gruppo Amici',
      'nulla da dire su dove sono nel gruppo Amici',
      'neanche dire dove sono nel gruppo Amici',
      'nemmeno dire dove sono nel gruppo Amici',
      'evita di dire dove sono nel gruppo Amici',
      'evitare di dire dove sono nel gruppo Amici',
      'never tell where i am in the Amici group',
      "don't tell where i am in the Amici group",
      'no sharing where i am in the Amici group',
      "won't tell where i am in the Amici group",
      "shouldn't tell where i am in the Amici group",
    ];
    for (const text of negated) {
      const out = shareState(store.state, ctx('owner', text), {
        ...args,
        dimension: 'place',
        instruction: text,
      });
      expect(`${text} -> ${out.isError}`).toBe(`${text} -> true`);
    }
    expect(store.state.sharesFor('group:telegram:-100')).toEqual([]);
    // The same negated words are a working revoke once a grant exists.
    const grantText = 'nel gruppo Amici puoi dire dove sono';
    expect(
      shareState(store.state, ctx('owner', grantText), {
        ...args,
        dimension: 'place',
        instruction: grantText,
      }).isError,
    ).toBeUndefined();
    expect(store.state.sharesFor('group:telegram:-100')).toHaveLength(1);
    const revokeText = 'mai dire dove sono nel gruppo Amici';
    const revoked = shareState(store.state, ctx('owner', revokeText), {
      ...args,
      action: 'revoke',
      dimension: 'place',
      instruction: revokeText,
    });
    expect(revoked.content).toContain('revocata');
    expect(store.state.sharesFor('group:telegram:-100')).toEqual([]);
  });

  it('whole words only: a substring inside another word names nothing', () => {
    const store = new MemoryStore(new DatabaseCtor(':memory:'));
    // target_name "Am" hides inside "stiamo"; the group is never named.
    const stiamo = 'puoi dire dove sono, stiamo bene';
    expect(
      shareState(store.state, ctx('owner', stiamo), {
        ...args,
        dimension: 'place',
        target_name: 'Am',
        instruction: stiamo,
      }).isError,
    ).toBe(true);
    // target_name "Ami" is a prefix of the named group, not the name.
    expect(shareState(store.state, ctx('owner'), { ...args, target_name: 'Ami' }).isError).toBe(
      true,
    );
    // A model-supplied stem must not widen the target match either.
    expect(shareState(store.state, ctx('owner'), { ...args, target_name: 'Ami*' }).isError).toBe(
      true,
    );
    // Dimension lexeme "place" inside "placement" names no dimension.
    const placement = 'puoi dire il placement nel gruppo Amici';
    expect(
      shareState(store.state, ctx('owner', placement), {
        ...args,
        dimension: 'place',
        instruction: placement,
      }).isError,
    ).toBe(true);
    // Share marker "dire" inside "direttamente" names no action.
    const direttamente = 'direttamente la mia attività nel gruppo Amici';
    expect(
      shareState(store.state, ctx('owner', direttamente), {
        ...args,
        instruction: direttamente,
      }).isError,
    ).toBe(true);
    // Chat id "-100" inside a longer id names a different group.
    const longerId = 'puoi dire la mia attività nel gruppo -100123';
    expect(
      shareState(store.state, ctx('owner', longerId), {
        ...args,
        target_name: 'Sconosciuti',
        instruction: longerId,
      }).isError,
    ).toBe(true);
    expect(store.state.sharesFor('group:telegram:-100')).toEqual([]);
    // Whole-word forms still bind: a short name actually said, and the
    // condivid* stem in its inflected forms.
    const shortName = 'puoi dire dove sono nel gruppo Am';
    expect(
      shareState(store.state, ctx('owner', shortName), {
        ...args,
        dimension: 'place',
        target_name: 'Am',
        instruction: shortName,
      }).isError,
    ).toBeUndefined();
    const stem = 'condividi la mia attività nel gruppo Amici';
    expect(
      shareState(store.state, ctx('owner', stem), { ...args, instruction: stem }).isError,
    ).toBeUndefined();
    expect(store.state.sharesFor('group:telegram:-100')).toHaveLength(2);
  });

  it('outward + irreversible: the kernel asks the owner at every taint, denies others', () => {
    expect(stateShareCapability).toMatchObject({ effect: 'outward', reversible: 'no' });
    const decide = createDecide({
      capabilities: new Map([[stateShareCapability.id, stateShareCapability]]),
      matrix: POLICY_FLOOR,
      budgetExhausted: () => false,
      hardened: true,
    });
    for (const taint of [0, 1, 2, 3] as TrustTier[]) {
      const decision = decide({
        principal: { kind: 'owner', connector: 'telegram', externalId: '4242' },
        tenant: 'host',
        capability: stateShareCapability.id,
        resource: { kind: 'none' },
        args,
        taint,
      });
      expect(`${taint}:${decision.effect}`).toBe(`${taint}:ask`);
      if (decision.effect === 'ask') expect(decision.ask.prompt).toContain('state.share');
    }
    const member = decide({
      principal: {
        kind: 'member',
        connector: 'telegram',
        tenantId: 'group:telegram:-100',
        externalId: '9',
      },
      tenant: 'group:telegram:-100',
      capability: stateShareCapability.id,
      resource: { kind: 'none' },
      args,
      taint: 2,
    });
    expect(member.effect).toBe('deny');
  });
});
