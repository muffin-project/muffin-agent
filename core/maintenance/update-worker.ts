import type {
  AuthenticatedUpdateOrigin,
  UpdateChannel,
  UpdateRequestStore,
} from './update-requests.js';

type InstallationObservation = {
  activeLauncherSha: string | null;
  runningReadySha: string | null;
};

type Candidate = {
  previousSha: string;
  targetSha: string;
};

export type ManagedUpdateWorker = {
  ownerIsCurrent: (origin: AuthenticatedUpdateOrigin) => boolean;
  /** Match the intended Home and its owned launcher and running ready gateway. */
  observeInstallation: () => Promise<InstallationObservation>;
  /** The updater calls this guard after fetch but before release materialization. */
  install: (
    channel: UpdateChannel,
    guard: (candidate: Candidate) => void,
  ) => { code: number; installedSha?: string };
  /** Return only a replacement actually observed ready for the supplied target. */
  restart: (targetSha: string) => Promise<string | null>;
};

/** Entry point for the worker owned by the supervisor, outside the gateway service. */
export async function executeUpdateRequest(
  store: UpdateRequestStore,
  id: string,
  worker: ManagedUpdateWorker,
): Promise<void> {
  const receipt = store.byId(id);
  if (receipt === null || !store.claim(id)) return;
  const recover = async (): Promise<void> => {
    let observed: InstallationObservation;
    try {
      observed = await worker.observeInstallation();
    } catch {
      observed = { activeLauncherSha: null, runningReadySha: null };
    }
    store.recoverStoppedWorker(id, observed);
  };
  try {
    if (!worker.ownerIsCurrent(receipt.origin)) {
      store.fail(id);
      return;
    }
    const before = await worker.observeInstallation();
    if (before.activeLauncherSha === null || before.activeLauncherSha !== before.runningReadySha) {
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
    if (result.code !== 0 || target == null || result.installedSha !== target) {
      await recover();
      return;
    }
    if (store.unchanged(id)) return;
    if (!store.awaitRestart(id)) {
      await recover();
      return;
    }
    const readback = await worker.restart(target);
    if (readback === target) store.verifyRestart(id, readback);
  } catch {
    await recover();
  }
}
