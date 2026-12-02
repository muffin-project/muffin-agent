import {
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { PRIVATE_FILE_MODE } from '../config/private-fs.js';

/** Prepare and sync a private sibling before the caller's single link or rename. */
export function publishStagedOwnerFile<T>(
  destination: string,
  contents: string | Buffer,
  publish: (staged: string) => T,
  mode = PRIVATE_FILE_MODE,
): T {
  const directory = mkdtempSync(join(dirname(destination), '.muffin-owner-write-'));
  const staged = join(directory, 'pending');
  try {
    const fd = openSync(staged, 'wx', PRIVATE_FILE_MODE);
    try {
      writeFileSync(fd, contents);
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return publish(staged);
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Private scratch is never a live config. Cleanup cannot undo a publication.
    }
  }
}
