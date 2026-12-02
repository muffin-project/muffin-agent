import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, linkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ensurePrivateDir, tightenPrivateFile } from '../config/private-fs.js';
import { publishStagedOwnerFile } from './staged-write.js';

/**
 * Copy an owner-owned config file aside before a tool-driven write (ADR-0108).
 * The agent still cannot write `rot/` from a turn; this is for CLI/setup
 * paths that the owner invoked (egress widen, owner binding, migrate).
 *
 * Returns the backup path. A missing source is not a backup: the caller is
 * creating a file, not replacing one.
 */
export function backupOwnerConfigFile(
  home: string,
  sourcePath: string,
  now: Date = new Date(),
): string | null {
  if (!existsSync(sourcePath)) return null;
  const dest = backupTarget(home, sourcePath, now);
  const backup = createUniqueBackup(dest, (target) => {
    copyFileSync(sourcePath, target, constants.COPYFILE_EXCL);
  });
  tightenPrivateFile(backup);
  return backup;
}

/** Publish exactly the input bytes held by a migration plan, already read by its caller. */
export function backupOwnerConfigSnapshot(
  home: string,
  sourcePath: string,
  contents: Buffer,
  now: Date = new Date(),
): string {
  const dest = backupTarget(home, sourcePath, now);
  return publishStagedOwnerFile(dest, contents, (staged) =>
    createUniqueBackup(dest, (target) => linkSync(staged, target)),
  );
}

function backupTarget(home: string, sourcePath: string, now: Date): string {
  const dir = join(home, 'backups');
  if (!ensurePrivateDir(dir)) {
    throw new Error(
      `non posso scrivere il backup in ${dir}: la directory privata non è stata stabilita (symlink sulla catena)`,
    );
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return join(dir, `${basename(sourcePath)}-${stamp}`);
}

function createUniqueBackup(dest: string, create: (target: string) => void): string {
  try {
    create(dest);
    return dest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Distinct defaults such as skills/*/SKILL.md can share a name and a timestamp.
    const unique = `${dest}-${randomUUID()}`;
    create(unique);
    return unique;
  }
}
