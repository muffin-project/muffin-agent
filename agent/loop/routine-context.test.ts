import { describe, expect, it } from 'vitest';
import { ownerClockApplies, routineMayRecallOwnerMemory } from './routine-context.js';
import type { LoopDeps } from './types.js';

/**
 * #1308 destination trichotomy, string chatId: a reply address whose
 * chatId is the string "9999" names someone else's chat beside a bare
 * owner channel. It must narrow recall and the owner clock exactly
 * like the numeric 9999; ignoring the string form re-widened both.
 */

const deps = {
  workMessageOwner: () => ({ userId: 4242, chatId: 4242 }),
} as unknown as LoopDeps;

const routineTo = (chatId: unknown) => ({
  principal: { kind: 'system', source: 'scheduler' } as const,
  tenant: 'host',
  surface: 'telegram',
  replyTo: { channel: 'telegram', chatId },
});

describe('routine destination from a string chatId', () => {
  it("a positive string chatId naming someone else ('9999') blocks recall and owner clock", () => {
    const input = routineTo('9999');
    expect(routineMayRecallOwnerMemory(deps, { ...input, jobId: 'job-1' })).toBe(false);
    expect(ownerClockApplies(deps, input)).toBe(false);
  });

  it('owner and unproven string chatIds keep the recall/clock they always had', () => {
    for (const chatId of ['4242', 'abc']) {
      const input = routineTo(chatId);
      expect(routineMayRecallOwnerMemory(deps, { ...input, jobId: 'job-1' })).toBe(true);
      expect(ownerClockApplies(deps, input)).toBe(true);
    }
    const group = routineTo('-100');
    expect(routineMayRecallOwnerMemory(deps, { ...group, jobId: 'job-1' })).toBe(false);
    expect(ownerClockApplies(deps, group)).toBe(false);
  });
});
