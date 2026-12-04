import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir } from '../config/private-fs.js';

export const gmailAddress = z
  .email()
  .max(254)
  .transform((email) => email.toLowerCase());

const grantSchema = z.strictObject({
  schemaVersion: z.literal(1),
  account: gmailAddress,
  revision: z.uuid(),
});

export type GmailGrant = z.infer<typeof grantSchema>;

export function gmailGrantPath(home: string): string {
  return join(home, 'gmail-metadata.json');
}

export function loadGmailGrant(home: string): GmailGrant | null {
  let fd: number;
  try {
    fd = openSync(
      gmailGrantPath(home),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024) throw new Error('Invalid Gmail grant');
    return grantSchema.parse(JSON.parse(readFileSync(fd, 'utf8')));
  } finally {
    closeSync(fd);
  }
}

export function selectGmailAccount(home: string, account: string): void {
  const revision = randomUUID();
  const grant = grantSchema.parse({ schemaVersion: 1, account, revision });
  if (!ensurePrivateDir(home)) throw new Error('Invalid Muffin Home');
  const target = gmailGrantPath(home);
  const temporary = `${target}.${revision}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(grant), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function disconnectGmail(home: string): void {
  rmSync(gmailGrantPath(home), { force: true });
}
