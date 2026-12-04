import type { TurnResult } from '../../agent/loop.js';

/**
 * Shared by `repl` and `run`. A cancelled turn may already have had effects.
 * Keep that uncertainty visible and give the owner a turn ID to check.
 */
export function describeAbort(result: TurnResult): string {
  const spesa = result.usage.inputTokens + result.usage.outputTokens;
  if (result.iterations === 0 && spesa === 0)
    return 'annullato prima di iniziare — niente è partito';
  return (
    `annullato dopo ${result.iterations} passaggi — potrebbe aver già eseguito qualcosa ` +
    `(turno ${result.turnId.slice(0, 12)})`
  );
}
