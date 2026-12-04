import type { TurnRecord } from '../../core/turns/store.js';
import type { ToolContext } from '../loop/types.js';

export const ARTIFACTS_UNAVAILABLE = 'Work artifact receipts are unavailable in this origin.';

export function privateTerminalWork(row: TurnRecord | null, ctx: ToolContext): TurnRecord | null {
  if (
    ctx.tenant !== 'host' ||
    ctx.principal.kind !== 'owner' ||
    ctx.principal.connector !== 'cli' ||
    ctx.principal.externalId !== 'local' ||
    row === null ||
    row.tenant !== ctx.tenant ||
    row.sessionId !== ctx.sessionId ||
    row.surface !== 'cli' ||
    row.principal.kind !== 'owner' ||
    row.principal.connector !== ctx.principal.connector ||
    row.principal.externalId !== ctx.principal.externalId ||
    row.jobId !== null ||
    row.projectSelection !== undefined
  )
    return null;
  return row;
}
