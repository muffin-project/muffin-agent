import type { CheckpointCause, CheckpointOutcome, CheckpointStore } from './shadow.js';

/**
 * Le capability che cambiano il workspace e che il git ombra sa disfare.
 *
 * Una lista per nome, non «ogni capability `host`»: `sys.shell` (la corsia di
 * sola lettura) è `host` e non scrive nel workspace, e un checkpoint per ogni
 * `ls` sarebbe un costo senza un effetto da disfare. Una capability di scrittura
 * nuova va aggiunta qui, e il test di `checkpointer.test.ts` fallisce se un
 * tool di `fs.ts` che scrive non c'è.
 */
export const CHECKPOINTED_CAPABILITIES: ReadonlySet<string> = new Set([
  'fs.write',
  'fs.edit',
  'fs.patch',
  'sys.shell.write',
]);

export type Checkpointer = {
  covers: (capability: string) => boolean;
  before: (info: {
    turnId: string;
    callId: string;
    capability: string;
    mayStartTurn: boolean;
  }) => Promise<CheckpointOutcome>;
};

/** Un comando di shell può scrivere ovunque: un checkpoint per comando. Un tool file, uno per turno. */
export function causeFor(capability: string): CheckpointCause {
  return capability === 'sys.shell.write' ? 'pre-exec' : 'pre-turn';
}

export function makeCheckpointer(store: CheckpointStore): Checkpointer {
  return {
    covers: (capability) => CHECKPOINTED_CAPABILITIES.has(capability),
    before: (info) => store.before({ ...info, cause: causeFor(info.capability) }),
  };
}
