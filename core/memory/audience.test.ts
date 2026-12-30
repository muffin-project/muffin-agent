import { describe, expect, it } from 'vitest';
import type { RoomAudience } from '../surface/room.js';
import {
  audienceVisibility,
  canRoomSee,
  effectiveAudience,
  importAudience,
  isNarrowing,
  legacyAudience,
  OWNER_PRIVATE,
  PUBLIC,
  restrictAll,
  sensitivityOf,
} from './audience.js';

const GROUP_A = { kind: 'group', tenantId: 'group:telegram:-100' } as const;
const GROUP_B = { kind: 'group', tenantId: 'group:telegram:-200' } as const;
const DIRECT = { kind: 'direct', tenantId: 'direct:telegram:9' } as const;
const room = {
  owner: { kind: 'owner-private' } as RoomAudience,
  groupA: {
    kind: 'group',
    tenantId: 'group:telegram:-100',
    ownerPresent: true,
    membersKnown: false,
  } as RoomAudience,
  groupB: {
    kind: 'group',
    tenantId: 'group:telegram:-200',
    ownerPresent: 'unknown',
    membersKnown: false,
  } as RoomAudience,
  direct: { kind: 'direct-unverified', tenantId: 'direct:telegram:9' } as RoomAudience,
  unknown: { kind: 'unknown' } as RoomAudience,
};

describe('record audience gate', () => {
  it('private is owner-only; group is its group plus owner-private (owner decision)', () => {
    expect(canRoomSee(OWNER_PRIVATE, room.owner)).toBe(true);
    for (const r of [room.groupA, room.groupB, room.direct, room.unknown]) {
      expect(canRoomSee(OWNER_PRIVATE, r)).toBe(false);
    }
    // Owner decision 2026-12-30: group material is visible in the
    // owner's private room, every group, and nowhere else new.
    expect(canRoomSee(GROUP_A, room.groupA)).toBe(true);
    expect(canRoomSee(GROUP_A, room.owner)).toBe(true);
    expect(canRoomSee(GROUP_B, room.owner)).toBe(true);
    for (const r of [room.groupB, room.direct, room.unknown]) {
      expect(canRoomSee(GROUP_A, r)).toBe(false);
    }
    // The widening stops at group: another person's direct records
    // stay out of the owner room.
    expect(canRoomSee(DIRECT, room.direct)).toBe(true);
    for (const r of [room.owner, room.groupA, room.groupB, room.unknown]) {
      expect(canRoomSee(DIRECT, r)).toBe(false);
    }
    for (const r of Object.values(room)) expect(canRoomSee(PUBLIC, r)).toBe(true);
    expect(audienceVisibility(room.unknown)).toEqual({ exact: ['public'], anyGroup: false });
    expect(audienceVisibility(room.owner).anyGroup).toBe(true);
    for (const r of [room.groupA, room.direct, room.unknown]) {
      expect(audienceVisibility(r).anyGroup).toBe(false);
    }
  });

  it('legacy NULL derives from tenant; garbage and ambiguity fail closed', () => {
    expect(legacyAudience('host')).toEqual(OWNER_PRIVATE);
    expect(legacyAudience('group:telegram:-100')).toEqual(GROUP_A);
    expect(effectiveAudience(null, 'group:telegram:-100')).toEqual(GROUP_A);
    expect(effectiveAudience('nonsense', 'group:telegram:-100')).toEqual(OWNER_PRIVATE);
    expect(importAudience(null)).toEqual(OWNER_PRIVATE);
    expect(importAudience(undefined)).toEqual(OWNER_PRIVATE);
  });

  it('derived records inherit the most restrictive audience', () => {
    expect(restrictAll([PUBLIC, GROUP_A])).toEqual(GROUP_A);
    expect(restrictAll([GROUP_A, OWNER_PRIVATE])).toEqual(OWNER_PRIVATE);
    expect(restrictAll([GROUP_A, GROUP_B])).toEqual(OWNER_PRIVATE);
    expect(restrictAll([])).toEqual(OWNER_PRIVATE);
  });

  it('import may narrow, never widen', () => {
    expect(isNarrowing(PUBLIC, GROUP_A)).toBe(true);
    expect(isNarrowing(GROUP_A, OWNER_PRIVATE)).toBe(true);
    expect(isNarrowing(GROUP_A, GROUP_A)).toBe(true);
    expect(isNarrowing(GROUP_A, PUBLIC)).toBe(false);
    expect(isNarrowing(GROUP_A, GROUP_B)).toBe(false);
    expect(isNarrowing(OWNER_PRIVATE, PUBLIC)).toBe(false);
  });

  it('sensitivity never outruns audience', () => {
    expect(sensitivityOf(OWNER_PRIVATE)).toBe('private');
    expect(sensitivityOf(GROUP_A)).toBe('personal');
    expect(sensitivityOf(PUBLIC)).toBe('public');
  });
});
