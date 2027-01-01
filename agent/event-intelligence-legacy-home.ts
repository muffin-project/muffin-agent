import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import {
  diagnoseUnsupportedLegacyStartup,
  inspectLegacyJsonlStore,
  type LegacyPausedRecoveryManifest,
  stageLegacyWatchesPaused,
} from 'mcp-event-intelligence/host/recovery';
import { schemaVersionOf } from '../core/db/migrate.js';
import { readGateway } from '../core/gateway/lock.js';
import { EXIT_PERMANENT } from '../core/gateway/unit.js';

/**
 * Host-owned recovery for a populated Event Intelligence 0.11 Home.
 *
 * EI 1.1.0 public `host/recovery` exports inventory a quiesced JSONL store,
 * refuse startup, and stage a separate paused candidate. They do not back up
 * Muffin's Home, reconcile TurnStore receipts, activate a candidate, or roll
 * back. Those steps stay in this module. `safeToResumeOrDeploy` stays false.
 */

export const LEGACY_HOME_BACKUP_SCHEMA = 'muffin-ei-legacy-home-backup.v1';
export const DECLARED_LEGACY_EI_VERSION = '0.11.0' as const;

export type HomeBackupFile = {
  path: string;
  sha256: string;
  bytes: number;
};

export type HomeBackupManifest = {
  schema: typeof LEGACY_HOME_BACKUP_SCHEMA;
  createdAt: string;
  files: HomeBackupFile[];
  sqlite: {
    present: boolean;
    quickCheck: string | null;
    schemaVersion: number | null;
  };
  skippedRuntimeEntries: string[];
};

export class LegacyHomeRecoveryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'LegacyHomeRecoveryError';
    this.code = code;
  }
}

function sha256File(path: string): { sha256: string; bytes: number } {
  const bytes = readFileSync(path);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

function requireStat(path: string): NonNullable<ReturnType<typeof lstatSync>> {
  const stat = lstatSync(path);
  if (stat === undefined) {
    throw new LegacyHomeRecoveryError('UNREGULAR_ENTRY', `missing Home entry ${path}`);
  }
  return stat;
}

function isRuntimeSocket(stat: NonNullable<ReturnType<typeof lstatSync>>): boolean {
  return stat.isSocket() || stat.isFIFO();
}

function walkHome(
  root: string,
  prefix = '',
  skipped: string[] = [],
): { files: HomeBackupFile[]; skippedRuntimeEntries: string[] } {
  const files: HomeBackupFile[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(root, entry.name);
    const stat = requireStat(full);
    if (stat.isSymbolicLink()) {
      throw new LegacyHomeRecoveryError(
        'SYMLINK_REFUSED',
        `refusing to copy symlink ${rel}; the coeval Home backup requires a regular tree`,
      );
    }
    if (stat.isDirectory()) {
      const nested = walkHome(full, rel, skipped);
      files.push(...nested.files);
    } else if (stat.isFile()) files.push({ path: rel, ...sha256File(full) });
    else if (isRuntimeSocket(stat)) skipped.push(rel);
    else {
      throw new LegacyHomeRecoveryError(
        'UNREGULAR_ENTRY',
        `refusing non-regular Home entry ${rel}`,
      );
    }
  }
  return {
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
    skippedRuntimeEntries: skipped.sort((a, b) => a.localeCompare(b)),
  };
}

function copyHomeTree(source: string, dest: string, skipped: string[], prefix = ''): void {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const from = join(source, entry.name);
    const to = join(dest, entry.name);
    const stat = requireStat(from);
    if (stat.isSymbolicLink()) {
      throw new LegacyHomeRecoveryError(
        'SYMLINK_REFUSED',
        `refusing to copy symlink ${rel}; the coeval Home backup requires a regular tree`,
      );
    }
    if (stat.isDirectory()) copyHomeTree(from, to, skipped, rel);
    else if (stat.isFile()) {
      copyFileSync(from, to);
      chmodSync(to, Number(stat.mode) & 0o777);
    } else if (isRuntimeSocket(stat)) skipped.push(rel);
    else {
      throw new LegacyHomeRecoveryError(
        'UNREGULAR_ENTRY',
        `refusing non-regular Home entry ${rel}`,
      );
    }
  }
}

export function gatewayIsLive(home: string): boolean {
  const dbPath = join(home, 'muffin.db');
  if (!existsSync(dbPath)) return false;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return readGateway(db) !== null;
  } finally {
    db.close();
  }
}

export function assertGatewayStopped(home: string): void {
  if (gatewayIsLive(home)) {
    throw new LegacyHomeRecoveryError(
      'GATEWAY_LIVE',
      'the gateway is live; stop it before backup, staging, activation or rollback',
    );
  }
}

function sqliteVerdict(dbPath: string): HomeBackupManifest['sqlite'] {
  if (!existsSync(dbPath)) return { present: false, quickCheck: null, schemaVersion: null };
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const verdict = db.pragma('quick_check', { simple: true });
    return {
      present: true,
      quickCheck: String(verdict),
      schemaVersion: schemaVersionOf(db),
    };
  } finally {
    db.close();
  }
}

export function backupWholeHome(
  home: string,
  destination: string,
  now = new Date(),
): HomeBackupManifest {
  assertGatewayStopped(home);
  const source = resolve(home);
  const dest = resolve(destination);
  if (dest === source || dest.startsWith(`${source}/`)) {
    throw new LegacyHomeRecoveryError(
      'BACKUP_DESTINATION_OVERLAP',
      'backup destination must sit outside the live Home',
    );
  }
  if (existsSync(dest)) {
    throw new LegacyHomeRecoveryError(
      'BACKUP_DESTINATION_EXISTS',
      `backup destination already exists: ${dest}`,
    );
  }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  const skipped: string[] = [];
  copyHomeTree(source, dest, skipped);
  const sqlite = sqliteVerdict(join(dest, 'muffin.db'));
  if (sqlite.present && sqlite.quickCheck !== 'ok') {
    rmSync(dest, { recursive: true, force: true });
    throw new LegacyHomeRecoveryError(
      'SQLITE_QUICK_CHECK_FAILED',
      `copied muffin.db failed quick_check: ${sqlite.quickCheck}`,
    );
  }
  const walked = walkHome(dest);
  const manifest: HomeBackupManifest = {
    schema: LEGACY_HOME_BACKUP_SCHEMA,
    createdAt: now.toISOString(),
    files: walked.files,
    sqlite,
    skippedRuntimeEntries: [...new Set([...skipped, ...walked.skippedRuntimeEntries])].sort(
      (a, b) => a.localeCompare(b),
    ),
  };
  writeFileSync(join(dest, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  return manifest;
}

export function verifyWholeHomeBackup(backupDir: string): HomeBackupManifest {
  const manifestPath = join(backupDir, 'MANIFEST.json');
  if (!existsSync(manifestPath)) {
    throw new LegacyHomeRecoveryError('BACKUP_MANIFEST_MISSING', `missing ${manifestPath}`);
  }
  const recorded = JSON.parse(readFileSync(manifestPath, 'utf8')) as HomeBackupManifest;
  if (recorded.schema !== LEGACY_HOME_BACKUP_SCHEMA) {
    throw new LegacyHomeRecoveryError('BACKUP_MANIFEST_SCHEMA', 'backup manifest schema mismatch');
  }
  const actual = walkHome(backupDir).files.filter((file) => file.path !== 'MANIFEST.json');
  if (JSON.stringify(actual) !== JSON.stringify(recorded.files)) {
    throw new LegacyHomeRecoveryError(
      'BACKUP_MANIFEST_MISMATCH',
      'backup bytes no longer match the SHA-256 manifest',
    );
  }
  const sqlite = sqliteVerdict(join(backupDir, 'muffin.db'));
  if (sqlite.present && sqlite.quickCheck !== 'ok') {
    throw new LegacyHomeRecoveryError(
      'SQLITE_QUICK_CHECK_FAILED',
      `backup muffin.db failed quick_check: ${sqlite.quickCheck}`,
    );
  }
  return recorded;
}

export async function diagnoseLegacyHome(home: string) {
  const dataDir = join(home, 'event-intelligence');
  const before = existsSync(dataDir) ? walkHome(dataDir).files : [];
  const disposition = await diagnoseUnsupportedLegacyStartup({
    dataDir,
    declaredVersion: DECLARED_LEGACY_EI_VERSION,
  });
  const after = existsSync(dataDir) ? walkHome(dataDir).files : [];
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new LegacyHomeRecoveryError(
      'DIAGNOSIS_MUTATED_STORE',
      'read-only diagnosis changed Event Intelligence bytes',
    );
  }
  return disposition;
}

export async function inspectLegacyHome(home: string) {
  return inspectLegacyJsonlStore(join(home, 'event-intelligence'), {
    declaredVersion: DECLARED_LEGACY_EI_VERSION,
  });
}

export type ReceiptReconciliationRow = {
  wakeId: string;
  runtimeReceiptId: string;
  turnPresent: boolean;
};

export type ReceiptReconciliation = {
  deliveredReceipts: number;
  matchedTurns: number;
  missingTurns: ReceiptReconciliationRow[];
  hostBoundary: string;
};

function latestDeliveries(
  dataDir: string,
): Array<{ wakeId: string; status: string; runtimeReceiptId?: string }> {
  const file = join(dataDir, 'wake-deliveries.jsonl');
  if (!existsSync(file)) return [];
  const latest = new Map<string, { wakeId: string; status: string; runtimeReceiptId?: string }>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as {
      wakeId?: unknown;
      status?: unknown;
      runtimeReceiptId?: unknown;
    };
    if (typeof row.wakeId !== 'string' || typeof row.status !== 'string') {
      throw new LegacyHomeRecoveryError(
        'INVALID_WAKE_DELIVERY',
        'wake-deliveries.jsonl has an invalid row',
      );
    }
    latest.set(row.wakeId, {
      wakeId: row.wakeId,
      status: row.status,
      ...(typeof row.runtimeReceiptId === 'string'
        ? { runtimeReceiptId: row.runtimeReceiptId }
        : {}),
    });
  }
  return [...latest.values()];
}

/**
 * Host-side receipt check. EI recovery exports do not read Muffin's TurnStore
 * and do not import historical receipts into a staged candidate.
 */
export function reconcileLegacyReceipts(home: string): ReceiptReconciliation {
  const deliveries = latestDeliveries(join(home, 'event-intelligence')).filter(
    (row) => row.status === 'delivered',
  );
  const dbPath = join(home, 'muffin.db');
  if (!existsSync(dbPath)) {
    throw new LegacyHomeRecoveryError('TURNSTORE_MISSING', `missing ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const lookup = db.prepare('SELECT id FROM turns WHERE id = ?');
    const rows: ReceiptReconciliationRow[] = deliveries.map((row) => {
      const runtimeReceiptId = row.runtimeReceiptId ?? '';
      const turnPresent = runtimeReceiptId.length > 0 && lookup.get(runtimeReceiptId) !== undefined;
      return { wakeId: row.wakeId, runtimeReceiptId, turnPresent };
    });
    return {
      deliveredReceipts: rows.length,
      matchedTurns: rows.filter((row) => row.turnPresent).length,
      missingTurns: rows.filter((row) => !row.turnPresent),
      hostBoundary:
        'EI v1.1.0 host/recovery does not import old receipts or cursors. This host check only asks whether each delivered runtimeReceiptId still exists in TurnStore. It does not enqueue, replay, or authorize resume.',
    };
  } finally {
    db.close();
  }
}

export async function stageLegacyHomePaused(options: {
  home: string;
  targetDir: string;
  backupDir: string;
  approvalId: string;
  ownerPrincipalId: string;
  tenantId: string;
}): Promise<LegacyPausedRecoveryManifest> {
  assertGatewayStopped(options.home);
  verifyWholeHomeBackup(options.backupDir);
  const inventory = await inspectLegacyHome(options.home);
  mkdirSync(dirname(resolve(options.targetDir)), { recursive: true, mode: 0o700 });
  const sourceDir = join(options.home, 'event-intelligence');
  const before = walkHome(sourceDir).files;
  const manifest = await stageLegacyWatchesPaused({
    sourceDir,
    targetDir: options.targetDir,
    expectedSourceSnapshotSha256: inventory.sourceSnapshotSha256,
    declaredVersion: DECLARED_LEGACY_EI_VERSION,
    authorizeReset: async (request) => ({
      ...request,
      approvalId: options.approvalId,
      acceptsHistoricalLoss: true,
      acceptsDowntime: true,
      backupVerifiedByHost: true,
    }),
    authorizeWatch: async () => ({
      owner: {
        type: 'owner',
        principal_id: options.ownerPrincipalId,
        tenant_id: options.tenantId,
      },
      actor: {
        type: 'agent',
        principal_id: 'muffin:event-intelligence',
        tenant_id: options.tenantId,
      },
    }),
  });
  if (JSON.stringify(walkHome(sourceDir).files) !== JSON.stringify(before)) {
    throw new LegacyHomeRecoveryError(
      'STAGING_MUTATED_SOURCE',
      'paused staging changed the original Event Intelligence store',
    );
  }
  if (manifest.safeToResumeOrDeploy !== false || manifest.allWatchesPaused !== true) {
    throw new LegacyHomeRecoveryError(
      'STAGED_CANDIDATE_NOT_PAUSED',
      'staged candidate is not a paused, non-deployable quarantine',
    );
  }
  return manifest;
}

function readPausedManifest(stagedDir: string): LegacyPausedRecoveryManifest {
  const path = join(stagedDir, 'legacy-recovery-quarantine.json');
  if (!existsSync(path)) {
    throw new LegacyHomeRecoveryError('STAGED_MANIFEST_MISSING', `missing ${path}`);
  }
  return JSON.parse(readFileSync(path, 'utf8')) as LegacyPausedRecoveryManifest;
}

export function activatePausedLegacyHome(options: {
  home: string;
  stagedDir: string;
  backupDir: string;
  yes: boolean;
}): { archivedStore: string; launchdWarning: string } {
  if (!options.yes) {
    throw new LegacyHomeRecoveryError(
      'OWNER_CONFIRMATION_REQUIRED',
      'activation replaces the live Event Intelligence directory with the paused candidate; pass --yes after reviewing diagnosis, backup and receipt reconciliation',
    );
  }
  assertGatewayStopped(options.home);
  verifyWholeHomeBackup(options.backupDir);
  const reconciliation = reconcileLegacyReceipts(options.home);
  if (reconciliation.missingTurns.length > 0) {
    throw new LegacyHomeRecoveryError(
      'RECEIPT_RECONCILIATION_INCOMPLETE',
      'one or more delivered EI receipts are missing from TurnStore; activation stays refused',
    );
  }
  const staged = readPausedManifest(options.stagedDir);
  if (staged.safeToResumeOrDeploy !== false || staged.allWatchesPaused !== true) {
    throw new LegacyHomeRecoveryError(
      'STAGED_CANDIDATE_NOT_PAUSED',
      'activation requires a paused candidate with safeToResumeOrDeploy false',
    );
  }
  const live = join(options.home, 'event-intelligence');
  const archived = join(
    options.home,
    `event-intelligence.legacy-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  );
  if (!existsSync(live)) {
    throw new LegacyHomeRecoveryError('LIVE_STORE_MISSING', `missing ${live}`);
  }
  renameSync(live, archived);
  cpSync(options.stagedDir, live, { recursive: true, dereference: false, errorOnExist: true });
  return {
    archivedStore: archived,
    launchdWarning: launchdPermanentExitWarning(),
  };
}

export function rollbackWholeHome(options: { home: string; backupDir: string; yes: boolean }): {
  restoredFrom: string;
} {
  if (!options.yes) {
    throw new LegacyHomeRecoveryError(
      'OWNER_CONFIRMATION_REQUIRED',
      'rollback replaces the live Home with the verified coeval backup; pass --yes',
    );
  }
  assertGatewayStopped(options.home);
  verifyWholeHomeBackup(options.backupDir);
  const home = resolve(options.home);
  const aside = `${home}.pre-rollback-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  renameSync(home, aside);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(options.backupDir)) {
    if (entry === 'MANIFEST.json') continue;
    const from = join(options.backupDir, entry);
    const to = join(home, entry);
    const stat = requireStat(from);
    if (stat.isDirectory()) copyHomeTree(from, to, []);
    else if (stat.isFile()) {
      copyFileSync(from, to);
      chmodSync(to, Number(stat.mode) & 0o777);
    }
  }
  return { restoredFrom: resolve(options.backupDir) };
}

export function launchdPermanentExitWarning(): string {
  return (
    `On macOS, launchd has no RestartPreventExitStatus equivalent. ` +
    `A gateway that exits ${EXIT_PERMANENT} (EXIT_PERMANENT) is restarted. ` +
    `After a legacy-Home refusal, run \`muffin gateway stop\` or \`launchctl bootout\` ` +
    `before backup or migration; do not leave the service looping on exit 78. ` +
    `See core/gateway/unit.ts.`
  );
}

export function defaultBackupDestination(home: string, now = new Date()): string {
  return join(
    dirname(resolve(home)),
    `muffin-home-backup-${now.toISOString().replace(/[:.]/g, '-')}`,
  );
}
