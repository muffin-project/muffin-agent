import { z } from 'zod';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type {
  GroupFeedbackVerdict,
  GroupInterventionStore,
} from '../../core/surface/group-intervention.js';
import type { RegisteredTool } from '../loop.js';
import type { ToolSpec } from '../providers/types.js';

/**
 * `group_feedback` (#1315): the owner closes the intervention loop in
 * words ("hai parlato troppo", "dovevi parlare", "spostamento giusto /
 * sbagliato") and the verdict lands on the most recent compatible
 * group intervention. Host-only, owner principal and owner-private
 * room re-checked in the handler: a group member cannot mark their
 * own silencing a false alarm, and feedback about a group never
 * happens inside the group.
 */

export const groupFeedbackCapability: CapabilityDecl = {
  id: 'groups.feedback',
  effect: 'context',
  risk: 'low',
  // Honest: the first verdict on an intervention is immutable — there
  // is no undo, only the audit history behind it.
  reversible: 'no',
  rerunnable: false,
  resourceKind: 'none',
  policyArgs: ['verdict'],
  hostOnly: true,
  // A verdict is the owner's word about their own agent's judgment; a
  // turn steered by tier-2+ content must not be able to record one.
  maxTaint: 1,
};

const spec: ToolSpec = {
  name: 'group_feedback',
  description:
    'Use it when the owner gives a verdict on how Muffin behaved in a group. Not for inferring one. Record the owner verdict on the most recent group intervention, only when the owner says so in this private room: ' +
    '"too_much" (hai parlato troppo — a group reply that should not have happened), ' +
    '"should_have_spoken" (dovevi parlare — a silence they wanted broken), ' +
    '"move_right" / "move_wrong" (spostamento in privato giusto/sbagliato). ' +
    'Never infer a verdict from silence or politeness. Optionally name the room id prefix.',
  inputSchema: {
    type: 'object',
    properties: {
      verdict: {
        type: 'string',
        enum: ['too_much', 'should_have_spoken', 'move_right', 'move_wrong'],
      },
      room_id: { type: 'string', description: 'Optional room id or prefix.' },
    },
    required: ['verdict'],
    additionalProperties: false,
  },
};

const args = z.strictObject({
  verdict: z.enum(['too_much', 'should_have_spoken', 'move_right', 'move_wrong']),
  room_id: z.string().min(1).max(80).optional(),
});

export function makeGroupFeedbackTool(store: GroupInterventionStore): RegisteredTool {
  return {
    capability: groupFeedbackCapability.id,
    spec,
    throwTier: 0,
    handler: (raw, ctx) => {
      if (ctx.principal.kind !== 'owner' || ctx.tenant !== 'host') {
        return { content: 'group feedback is owner-only', isError: true, tier: 0 };
      }
      // Fail closed: an absent room proves nothing about the audience,
      // so it refuses exactly like a group room does.
      if (ctx.room?.audience.kind !== 'owner-private') {
        return {
          content: 'group feedback belongs in the owner-private room',
          isError: true,
          tier: 0,
        };
      }
      // Handler-side taint refusal, behind the capability's maxTaint:
      // the kernel ceiling is one lock, this is the second.
      if (Math.max(ctx.taint(), ctx.intrinsicTaint()) > 1) {
        return {
          content: 'group feedback rifiutato: turno a taint troppo alto per un verdetto owner',
          isError: true,
          tier: 0,
        };
      }
      const parsed = args.safeParse(raw ?? {});
      if (!parsed.success) {
        return { content: 'verdict non valido', isError: true, tier: 0 };
      }
      const row = store.recordFeedback(parsed.data.verdict as GroupFeedbackVerdict, {
        roomId: parsed.data.room_id,
      });
      if (row === null) {
        return {
          content:
            'nessun intervento di gruppo recente compatibile da valutare (o verdetto già registrato): niente registrato',
          isError: true,
          tier: 0,
        };
      }
      return {
        content: `feedback registrato: ${row.ownerVerdict} su intervento ${row.verdict} in ${row.roomId} (${row.reason}, ${row.decidedAt})`,
        tier: 0,
      };
    },
  };
}
