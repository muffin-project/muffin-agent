import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BUILD_FILE = 'muffin-installed-build.json';

export function isFullBuildSha(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

/** Hash file paths and bytes from the managed dist tree with unambiguous framing. */
function artifactDigest(dist: string): string {
  if (!lstatSync(join(dist, 'cli', 'main.js')).isFile()) {
    throw new Error('manca il programma compilato della release');
  }
  const hash = createHash('sha256');
  const visit = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (prefix === '' && name === BUILD_FILE) continue;
      const file = join(dir, name);
      const relative = `${prefix}${name}`;
      const entry = lstatSync(file);
      if (entry.isDirectory()) {
        visit(file, `${relative}/`);
      } else if (entry.isFile()) {
        const bytes = readFileSync(file);
        hash.update(`${JSON.stringify([relative, bytes.length])}\n`).update(bytes);
      } else {
        throw new Error(`l’artefatto compilato contiene un file non regolare: ${relative}`);
      }
    }
  };
  visit(dist, '');
  return hash.digest('hex');
}

/** Record the verified candidate beside its compiled files before activation. */
export function writeInstalledBuildSha(dist: string, sha: string): void {
  if (!isFullBuildSha(sha)) throw new Error('SHA della release non valido');
  const digest = artifactDigest(dist);
  writeFileSync(join(dist, BUILD_FILE), `${JSON.stringify({ sha, digest })}\n`, { flag: 'wx' });
}

/** Read the stamp of this process's own artifact, without following a launcher. */
export function readInstalledBuildSha(cliModuleDir: string): string | null {
  const dist = join(cliModuleDir, '..');
  const file = join(dist, BUILD_FILE);
  try {
    if (!lstatSync(file).isFile()) return null;
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const stamp = data as { sha?: unknown; digest?: unknown } | null;
    if (stamp === null || !isFullBuildSha(stamp.sha) || typeof stamp.digest !== 'string') {
      return null;
    }
    return artifactDigest(dist) === stamp.digest ? stamp.sha : null;
  } catch {
    return null;
  }
}
