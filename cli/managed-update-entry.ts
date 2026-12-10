import { installedHome, runManagedUpdateWorker } from './managed-update.js';

const [requestId, ...args] = process.argv.slice(2);
if (requestId === undefined || args.length !== 0) {
  process.exitCode = 78;
} else {
  process.exitCode = await runManagedUpdateWorker(installedHome(), requestId).catch(() => 1);
}
