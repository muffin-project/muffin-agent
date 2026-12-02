import { createHash, randomUUID } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { ensurePrivateDir, isSelfOwned, PRIVATE_FILE_MODE } from '../config/private-fs.js';
import type { Principal } from '../policy/types.js';

const MAX_SUBJECTS = 10;
const MAX_SUBJECT_LENGTH = 180;
const MAX_RECEIPT_BYTES = 16_384;
export const UPDATE_SUMMARY_SURFACE = 'software-update';
export const UPDATE_WITHOUT_DETAILS =
  'Muffin si è aggiornato. Al momento non ho dettagli verificabili sulle modifiche.';
const fullSha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
const receiptSchema = z.strictObject({
  previous: fullSha,
  current: fullSha,
  channel: z.enum(['dev', 'main']),
  count: z.number().int().nonnegative().nullable(),
  subjects: z.array(z.string().max(MAX_SUBJECT_LENGTH)).max(MAX_SUBJECTS).nullable().catch(null),
  activatedAt: z.iso.datetime().optional(),
});

export type SoftwareUpdateIntent = z.infer<typeof receiptSchema>;
export type ActivatedSoftwareUpdate = SoftwareUpdateIntent & { activatedAt: string };

export function softwareUpdateTurnId(
  intent: Pick<SoftwareUpdateIntent, 'previous' | 'current'>,
): string {
  const pair = createHash('sha256').update(`${intent.previous}:${intent.current}`).digest('hex');
  return `software-update-${pair}`;
}

/** Only bare destinations are resolved by these adapters to the verified owner DM. */
export function isSoftwareUpdateDestination(channel: unknown): channel is 'telegram' | 'discord' {
  return channel === 'telegram' || channel === 'discord';
}

export function isSoftwareUpdateSummary(turn: {
  id: string;
  tenant: string;
  principal: Principal;
  surface: string;
}): boolean {
  return (
    turn.tenant === 'host' &&
    turn.principal.kind === 'system' &&
    turn.principal.source === 'automation' &&
    turn.surface === UPDATE_SUMMARY_SURFACE &&
    /^software-update-[0-9a-f]{64}$/.test(turn.id)
  );
}

function safeReceiptDirectory(home: string): string | null {
  const directory = join(home, 'software-updates');
  const leaf = lstatSync(directory, { throwIfNoEntry: false });
  if (leaf === undefined) return null;
  if (
    !lstatSync(home).isDirectory() ||
    !leaf.isDirectory() ||
    (leaf.mode & 0o077) !== 0 ||
    !isSelfOwned(directory)
  ) {
    throw new Error('registro degli aggiornamenti non privato');
  }
  return directory;
}

function receiptPath(home: string, previous: string, current: string): string {
  return join(
    home,
    'software-updates',
    `${fullSha.parse(previous)}-${fullSha.parse(current)}.json`,
  );
}

export function readSoftwareUpdateIntent(
  home: string,
  previous: string,
  current: string,
): SoftwareUpdateIntent | null {
  if (
    previous === current ||
    !fullSha.safeParse(previous).success ||
    !fullSha.safeParse(current).success
  )
    return null;
  if (safeReceiptDirectory(home) === null) return null;
  const file = receiptPath(home, previous, current);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry?.isFile() || entry.size > MAX_RECEIPT_BYTES || !isSelfOwned(file)) return null;
  const data = receiptSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  return data.previous === previous && data.current === current ? data : null;
}

function publishReceipt(file: string, receipt: SoftwareUpdateIntent, replace: boolean): void {
  if (!ensurePrivateDir(dirname(file)))
    throw new Error('registro degli aggiornamenti non scrivibile');
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staged, `${JSON.stringify(receiptSchema.parse(receipt))}\n`, {
      flag: 'wx',
      mode: PRIVATE_FILE_MODE,
      flush: true,
    });
    if (replace) renameSync(staged, file);
    else linkSync(staged, file);
  } finally {
    rmSync(staged, { force: true });
  }
}

/** Record only evidence captured by a forward update, prior to changing the launchers. */
export function prepareSoftwareUpdate(
  home: string,
  input: Omit<SoftwareUpdateIntent, 'activatedAt'>,
): void {
  if (input.previous === input.current) return;
  const file = receiptPath(home, input.previous, input.current);
  if (readSoftwareUpdateIntent(home, input.previous, input.current) !== null) return;
  const subjects = input.subjects?.slice(0, MAX_SUBJECTS).map((text) =>
    text
      .replace(/\p{Cc}/gu, ' ')
      .slice(0, MAX_SUBJECT_LENGTH)
      .trim(),
  );
  try {
    publishReceipt(file, { ...input, subjects: subjects ?? null }, false);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
      readSoftwareUpdateIntent(home, input.previous, input.current) === null
    ) {
      throw error;
    }
  }
}

/** Activation is a separate durable fact, even when there is no delivery route yet. */
export function markSoftwareUpdateActivated(
  home: string,
  receipt: SoftwareUpdateIntent,
  now: Date,
): ActivatedSoftwareUpdate {
  if (receipt.activatedAt !== undefined) return { ...receipt, activatedAt: receipt.activatedAt };
  const current = readSoftwareUpdateIntent(home, receipt.previous, receipt.current);
  if (current === null) throw new Error('ricevuta di aggiornamento non disponibile');
  if (current.activatedAt !== undefined) return { ...current, activatedAt: current.activatedAt };
  const activated = { ...current, activatedAt: now.toISOString() };
  publishReceipt(receiptPath(home, receipt.previous, receipt.current), activated, true);
  return activated;
}

/** Visit a bounded number of receipts per serving beat, including earlier builds. */
export function scanActivatedSoftwareUpdates(
  home: string,
  after: string | null,
  pageSize = 8,
): { receipts: ActivatedSoftwareUpdate[]; next: string | null; unreadable: boolean } {
  const directory = safeReceiptDirectory(home);
  if (directory === null) return { receipts: [], next: null, unreadable: false };
  const names = readdirSync(directory).sort();
  const first = after === null ? 0 : names.findIndex((name) => name > after);
  if (first === -1) return { receipts: [], next: null, unreadable: false };

  const receipts: ActivatedSoftwareUpdate[] = [];
  let unreadable = false;
  for (const name of names.slice(first, first + pageSize)) {
    const pair = /^([a-f0-9]+)-([a-f0-9]+)\.json$/.exec(name);
    if (pair?.[1] === undefined || pair[2] === undefined) continue;
    try {
      const intent = readSoftwareUpdateIntent(home, pair[1], pair[2]);
      if (intent === null) unreadable = true;
      else if (intent.activatedAt !== undefined)
        receipts.push({ ...intent, activatedAt: intent.activatedAt });
    } catch {
      unreadable = true;
    }
  }
  return {
    receipts,
    next: first + pageSize < names.length ? (names[first + pageSize - 1] ?? null) : null,
    unreadable,
  };
}
