import { z } from 'zod';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { OwnerVerdict, RoutineJudgmentStore } from '../../core/scheduler/routine-judgment.js';
import type { RegisteredTool } from '../loop.js';
import type { ToolSpec } from '../providers/types.js';

/**
 * `routine_feedback` (#1311): the owner closes the judgment loop in words
 * ("ok così", "troppo", "dovevi dirmelo") and the verdict lands on the
 * most recent compatible routine occurrence in the deviation ledger.
 * Host-only, owner principal and owner-private room re-checked in the
 * handler: a group member cannot mark the owner's brief a false alarm.
 */

export const routineFeedbackCapability: CapabilityDecl = {
  id: 'routines.feedback',
  effect: 'context',
  risk: 'low',
  // Honest: the first verdict on an occurrence is immutable — there
  // is no undo, only the audit history behind it.
  reversible: 'no',
  rerunnable: false,
  resourceKind: 'none',
  policyArgs: ['verdict'],
  hostOnly: true,
  // A verdict is the owner's word about their own routine; a turn
  // steered by tier-2+ content must not be able to record one.
  maxTaint: 1,
};

const spec: ToolSpec = {
  name: 'routine_feedback',
  description:
    'Use it when the owner gives a verdict. Not for inferring one. Record the owner verdict on the most recent scheduled-routine/brief occurrence, only when the owner says so in this private room: ' +
    '"accepted" (it was right / ok così), "false_alarm" (troppo, non serviva, falso allarme), ' +
    '"should_have_told" (dovevi dirmelo — a skipped routine/brief they wanted). ' +
    'Never infer a verdict from silence or politeness. Optionally name the job id prefix.',
  inputSchema: {
    type: 'object',
    properties: {
      verdict: { type: 'string', enum: ['accepted', 'false_alarm', 'should_have_told'] },
      job_id: { type: 'string', description: 'Optional job id or prefix.' },
    },
    required: ['verdict'],
    additionalProperties: false,
  },
};

const args = z.strictObject({
  verdict: z.enum(['accepted', 'false_alarm', 'should_have_told']),
  job_id: z.string().min(1).max(80).optional(),
});

export function makeRoutineFeedbackTool(store: RoutineJudgmentStore): RegisteredTool {
  return {
    capability: routineFeedbackCapability.id,
    spec,
    throwTier: 0,
    handler: (raw, ctx) => {
      if (ctx.principal.kind !== 'owner' || ctx.tenant !== 'host') {
        return { content: 'routine feedback is owner-only', isError: true, tier: 0 };
      }
      // Fail closed: an absent room proves nothing about the audience,
      // so it refuses exactly like a group room does.
      if (ctx.room?.audience.kind !== 'owner-private') {
        return {
          content: 'routine feedback belongs in the owner-private room',
          isError: true,
          tier: 0,
        };
      }
      // Handler-side taint refusal, behind the capability's maxTaint:
      // the kernel ceiling is one lock, this is the second.
      if (Math.max(ctx.taint(), ctx.intrinsicTaint()) > 1) {
        return {
          content: 'routine feedback rifiutato: turno a taint troppo alto per un verdetto owner',
          isError: true,
          tier: 0,
        };
      }
      const parsed = args.safeParse(raw ?? {});
      if (!parsed.success) {
        return { content: 'verdict non valido', isError: true, tier: 0 };
      }
      const row = store.recordFeedback(parsed.data.verdict as OwnerVerdict, {
        jobId: parsed.data.job_id,
      });
      if (row === null) {
        return {
          content:
            'nessuna occorrenza routine recente compatibile da valutare (o verdetto già registrato): niente registrato',
          isError: true,
          tier: 0,
        };
      }
      return {
        content: `feedback registrato: ${row.ownerVerdict} su routine ${row.jobId.slice(0, 8)} (${row.outcome}, ${row.scheduledFor})`,
        tier: 0,
      };
    },
  };
}
