import { type CheckpointCause, type CheckpointOutcome, CheckpointStore } from './shadow.js';

/**
 * Le capability che cambiano un albero e che il git ombra sa disfare.
 *
 * Una lista per nome, non «ogni capability `host`»: `sys.shell` (la corsia di
 * sola lettura) è `host` e non scrive nel workspace, e un checkpoint per ogni
 * `ls` sarebbe un costo senza un effetto da disfare. Una capability di scrittura
 * nuova va aggiunta qui, e il test di `checkpointer.test.ts` fallisce se un
 * tool di `fs.ts` che scrive non c'è.
 *
 * Un solo meccanismo per ogni radice (#1339): workspace, progetto concesso e
 * worktree di task passano tutti da qui, ognuno col suo store shadow-git
 * sulla radice esatta. Niente secondo journal per i progetti.
 */
export const CHECKPOINTED_CAPABILITIES: ReadonlySet<string> = new Set([
  'fs.write',
  'fs.edit',
  'fs.patch',
  'sys.shell.write',
  'sys.project.exec',
]);

export type Checkpointer = {
  covers: (capability: string) => boolean;
  before: (info: {
    turnId: string;
    callId: string;
    capability: string;
    mayStartTurn: boolean;
    /** Exact tree root this call may change. Defaults to the workspace. */
    root?: string;
  }) => Promise<CheckpointOutcome>;
};

/** Un comando di shell può scrivere ovunque: un checkpoint per comando. Un tool file, uno per turno. */
export function causeFor(capability: string): CheckpointCause {
  return capability === 'sys.shell.write' || capability === 'sys.project.exec'
    ? 'pre-exec'
    : 'pre-turn';
}

export function makeCheckpointer(store: CheckpointStore): Checkpointer {
  return {
    covers: (capability) => CHECKPOINTED_CAPABILITIES.has(capability),
    before: (info) => store.before({ ...info, cause: causeFor(info.capability) }),
  };
}

/**
 * The production checkpointer: one shadow-git store per exact root, opened
 * on first use and cached. The workspace store opens eagerly so a broken
 * workspace surfaces at boot wiring, as before.
 */
export function makeRootCheckpointer(baseDir: string, workspace: string): Checkpointer {
  const stores = new Map<string, CheckpointStore>();
  const storeFor = (root: string): CheckpointStore => {
    let store = stores.get(root);
    if (store === undefined) {
      store = new CheckpointStore(baseDir, root);
      stores.set(root, store);
      void store.prune().catch(() => undefined);
    }
    return store;
  };
  storeFor(workspace);
  return {
    covers: (capability) => CHECKPOINTED_CAPABILITIES.has(capability),
    before: (info) =>
      storeFor(info.root ?? workspace).before({ ...info, cause: causeFor(info.capability) }),
  };
}
