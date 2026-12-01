import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { HarnessHost } from './types.js';

/** Un eseguibile sul PATH dell'owner, risolto senza lanciarlo. */
function which(bin: string, pathEnv: string | undefined): string | undefined {
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, bin);
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // non qui
    }
  }
  return undefined;
}

/**
 * L'host vero per `probe`. Gli unici comandi che esegue sono quelli di stato di una
 * CLI già installata (`--version`, `login status`): nessun lavoro, nessuna rete di
 * proposito, ambiente = quello dell'owner (che è dove la CLI trova il suo login).
 */
export function realHarnessHost(): HarnessHost {
  return {
    platform: process.platform,
    env: process.env,
    home: homedir(),
    which: (bin) => which(bin, process.env.PATH),
    exec: (bin, args) =>
      new Promise((resolve) => {
        execFile(
          bin,
          [...args],
          { timeout: 15_000, maxBuffer: 64_000, env: process.env },
          (error, stdout, stderr) => {
            const code =
              error === null ? 0 : typeof error.code === 'number' ? error.code : (null as null);
            resolve({ code, stdout: String(stdout), stderr: String(stderr) });
          },
        );
      }),
    exists: (path) => existsSync(path),
  };
}
