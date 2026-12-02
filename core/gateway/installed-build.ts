import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BUILD_FILE = 'muffin-installed-build.json';

export function isFullBuildSha(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

/** Record the verified candidate beside its compiled files before activation. */
export function writeInstalledBuildSha(dist: string, sha: string): void {
  if (!isFullBuildSha(sha)) throw new Error('SHA della release non valido');
  writeFileSync(join(dist, BUILD_FILE), `${JSON.stringify({ sha })}\n`, { flag: 'wx' });
}

/** Read the stamp of this process's own artifact, without following a launcher. */
export function readInstalledBuildSha(cliModuleDir: string): string | null {
  const file = join(cliModuleDir, '..', BUILD_FILE);
  try {
    if (!lstatSync(file).isFile()) return null;
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const sha = (data as { sha?: unknown } | null)?.sha;
    return isFullBuildSha(sha) ? sha : null;
  } catch {
    return null;
  }
}
