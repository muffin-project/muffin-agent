import type {
  AuthenticatedUpdateOrigin,
  ReleaseObservation,
  UpdateChannel,
  UpdateRequestStore,
} from './update-requests.js';

type Candidate = {
  previousSha: string;
  targetSha: string;
};

export type ManagedUpdateWorker = {
  ownerIsCurrent: (origin: AuthenticatedUpdateOrigin) => boolean;
  /** Match the intended Home and its owned launcher and running ready gateway. */
  observeInstallation: () => Promise<ReleaseObservation>;
  /** The updater calls this guard after fetch but before release materialization. */
  install: (
    channel: UpdateChannel,
    guard: (candidate: Candidate) => void,
  ) => { code: number; installedSha?: string };
  /** Return only a replacement actually observed ready for the supplied target. */
  restart: (targetSha: string) => Promise<string | null>;
};

/** Reconcile the durable result. A recovery helper never invokes the installer branch. */
export async function settleUpdateRequest(
  store: UpdateRequestStore,
  id: string,
  worker: Pick<ManagedUpdateWorker, 'observeInstallation' | 'restart' | 'ownerIsCurrent'>,
  allowRestart: boolean,
): Promise<void> {
  const observed = await worker.observeInstallation().catch(
    (): ReleaseObservation => ({
      activeLauncherSha: null,
      runningReadySha: null,
      metadata: 'unknown',
    }),
  );
  const settled = store.recoverStoppedWorker(id, observed);
  if (settled !== 'pending_restart' || !allowRestart) return;
  const receipt = store.byId(id);
  if (
    receipt === null ||
    receipt.targetSha === null ||
    !worker.ownerIsCurrent(receipt.origin) ||
    !store.claimRestart(id)
  )
    return;
  const readback = await worker.restart(receipt.targetSha);
  if (readback === receipt.targetSha) {
    const after = await worker.observeInstallation();
    store.verifyRestart(id, readback, after.metadata);
  }
}

/** Entry point for the worker owned by the supervisor, outside the gateway service. */
export async function executeUpdateRequest(
  store: UpdateRequestStore,
  id: string,
  worker: ManagedUpdateWorker,
): Promise<void> {
  const receipt = store.byId(id);
  if (receipt === null || !store.claim(id)) return;
  try {
    if (!worker.ownerIsCurrent(receipt.origin)) {
      store.fail(id);
      return;
    }
    const before = await worker.observeInstallation();
    if (
      before.metadata !== 'previous' ||
      before.activeLauncherSha === null ||
      before.activeLauncherSha !== before.runningReadySha
    ) {
      store.fail(id);
      return;
    }

    const result = worker.install(receipt.channel, ({ previousSha, targetSha }) => {
      if (
        previousSha !== before.activeLauncherSha ||
        !worker.ownerIsCurrent(receipt.origin) ||
        !store.planActivation(id, previousSha, targetSha)
      ) {
        throw new Error('update request or installation changed before activation');
      }
    });
    const target = store.byId(id)?.targetSha;
    await settleUpdateRequest(
      store,
      id,
      worker,
      result.code === 0 && target !== null && target === result.installedSha,
    );
  } catch {
    await settleUpdateRequest(store, id, worker, false);
  }
}
