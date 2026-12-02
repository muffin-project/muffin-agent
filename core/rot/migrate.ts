import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';
import { backupOwnerConfigSnapshot } from './backup.js';
import { publishStagedOwnerFile } from './staged-write.js';

export const ROT_OWNERSHIP_COMMAND = (home: string): string => {
  const rot = join(home, 'rot');
  const anchor = join(home, '.rot-anchor');
  const targets = existsSync(anchor) ? `'${rot}' '${anchor}'` : `'${rot}'`;
  return `sudo chown -R "$(id -un):$(id -gn)" ${targets}`;
};

export type RotMigrateReport = {
  writable: boolean;
  ownershipCommand: string | null;
  written: string[];
  /** Files that would be written; populated even on a preview (`apply: false`). */
  pendingWrite: string[];
  pendingBudgetFields: string[];
  budgetWrite?: BudgetWrite;
  backedUp: string[];
  preserved: string[];
  notes: string[];
};

export type MigrateRotHomeOptions = {
  /**
   * When false, compute the report without writing or backing up. The default
   * is true so existing call sites that want the merge still get it.
   */
  apply?: boolean;
};

type BudgetsFile = {
  _comment?: unknown;
  schemaVersion?: unknown;
  monthlyUsd?: unknown;
  perTenantDailyUsd?: unknown;
  quietHours?: unknown;
  unmetered?: unknown;
  [key: string]: unknown;
};

type BudgetSnapshot = { bytes: Buffer; file: Stats; directory: Stats };
type BudgetWrite = {
  source: BudgetSnapshot;
  contents: string;
};

const BUDGETS_PATH = 'rot/budgets.json';

function readBudgetSnapshot(home: string): BudgetSnapshot | null {
  const directory = lstatSync(join(home, 'rot'));
  if (!directory.isDirectory() || !lstatSync(home).isDirectory()) {
    throw new Error('La home e rot/ devono essere directory reali.');
  }
  const path = join(home, BUDGETS_PATH);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return null;
  if (!entry.isFile()) throw new Error('rot/budgets.json deve essere un file regolare.');

  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.ino !== entry.ino || file.dev !== entry.dev) {
      throw new Error('rot/budgets.json è cambiato durante la lettura. Rivedi il piano.');
    }
    return { bytes: readFileSync(fd), file, directory };
  } finally {
    closeSync(fd);
  }
}

function requireBudgetSource(home: string, source: BudgetSnapshot): void {
  const current = readBudgetSnapshot(home);
  if (
    current === null ||
    current.directory.dev !== source.directory.dev ||
    current.directory.ino !== source.directory.ino ||
    current.file.dev !== source.file.dev ||
    current.file.ino !== source.file.ino ||
    current.file.mode !== source.file.mode ||
    current.file.uid !== source.file.uid ||
    current.file.gid !== source.file.gid ||
    !current.bytes.equals(source.bytes)
  ) {
    throw new Error('rot/budgets.json è cambiato dopo l’anteprima. Rivedi il piano.');
  }
}

/** Use the bytes from the accepted preview. A retry builds a fresh plan. */
export function applyRotBudgetPlan(
  home: string,
  preview: RotMigrateReport,
  now: Date = new Date(),
): { file: string; backup: string } | null {
  const write = preview.budgetWrite;
  if (!preview.writable || write === undefined) return null;
  if (process.getuid !== undefined && write.source.file.uid !== process.getuid()) {
    throw new Error('rot/budgets.json appartiene a un altro utente.');
  }

  requireBudgetSource(home, write.source);
  const file = join(home, BUDGETS_PATH);
  const backup = backupOwnerConfigSnapshot(home, file, write.source.bytes, now);
  try {
    publishStagedOwnerFile(
      file,
      write.contents,
      (staged) => {
        requireBudgetSource(home, write.source);
        renameSync(staged, file);
      },
      write.source.file.mode & 0o777,
    );
  } catch (error) {
    throw new Error(`${(error as Error).message} Backup: ${backup}`, { cause: error });
  }
  return { file: BUDGETS_PATH, backup };
}

function rotWritable(home: string): boolean {
  const rot = join(home, 'rot');
  if (!existsSync(rot)) return false;
  try {
    accessSync(rot, constants.W_OK);
    for (const name of ['budgets.json', 'policy.json', 'identity.md']) {
      const file = join(rot, name);
      if (existsSync(file)) accessSync(file, constants.W_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Merge additive shipped budget fields into an existing owner file.
 * Caps and quiet hours (including timezone) already on disk are kept.
 * `identity.md` is never written.
 */
export function migrateRotHome(
  home: string,
  shippedBudgets: BudgetsFile | null,
  now: Date = new Date(),
  options: MigrateRotHomeOptions = {},
): RotMigrateReport {
  const apply = options.apply !== false;
  const notes: string[] = [];
  const written: string[] = [];
  const pendingWrite: string[] = [];
  const backedUp: string[] = [];
  const preserved: string[] = ['rot/identity.md'];
  const ownershipCommand = ROT_OWNERSHIP_COMMAND(home);

  if (!existsSync(join(home, 'rot'))) {
    return {
      writable: false,
      ownershipCommand: null,
      written,
      pendingWrite: [],
      pendingBudgetFields: [],
      backedUp,
      preserved: [],
      notes: [`${join(home, 'rot')} non esiste`],
    };
  }

  if (!rotWritable(home)) {
    return {
      writable: false,
      ownershipCommand,
      written,
      pendingWrite: [],
      pendingBudgetFields: [],
      backedUp,
      preserved,
      notes: [
        `rot/ non è scrivibile da questo utente. Non eseguo io il cambio di proprietà.`,
        `Lancia tu, in un terminale: ${ownershipCommand}`,
        'Poi ripeti `muffin rot migrate`.',
      ],
    };
  }

  const source = readBudgetSnapshot(home);
  let pendingBudgetFields: string[] = [];
  let budgetWrite: BudgetWrite | undefined;
  if (source !== null && shippedBudgets !== null) {
    const current = JSON.parse(source.bytes.toString('utf8')) as BudgetsFile;
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      throw new Error('rot/budgets.json deve contenere un oggetto JSON.');
    }
    pendingBudgetFields = Object.keys(shippedBudgets).filter((key) => !Object.hasOwn(current, key));
    if (pendingBudgetFields.length > 0) {
      pendingWrite.push(BUDGETS_PATH);
      if (current.quietHours !== undefined) preserved.push('rot/budgets.json quietHours');
      if (current.monthlyUsd !== undefined) preserved.push('rot/budgets.json caps');
      const next: BudgetsFile = { ...shippedBudgets, ...current };
      budgetWrite = { source, contents: `${JSON.stringify(next, null, 2)}\n` };
      const fields = pendingBudgetFields.join(', ');
      if (apply) {
        notes.push(`Campi aggiunti ai budget (${fields}). Fuso e tetti già impostati conservati.`);
      } else {
        notes.push(
          `Campi da aggiungere a rot/budgets.json (${fields}). Fuso e tetti restano. Niente scritto senza --apply.`,
        );
      }
    } else {
      preserved.push(BUDGETS_PATH);
      notes.push('rot/budgets.json già allineato nei campi operativi');
    }
  } else if (source === null) {
    notes.push(
      'rot/budgets.json assente: non lo creo io; `muffin init` o un restore lo ripristinano',
    );
  }

  notes.push(
    'rot/identity.md non è stato toccato: un cambio di identità è una tua scelta, non una copia dai default',
  );
  notes.push(
    'rot/policy.json non è stato riscritto: il kernel già applica i pavimenti di policy sul file esistente',
  );

  const report: RotMigrateReport = {
    writable: true,
    ownershipCommand: null,
    written,
    pendingWrite,
    pendingBudgetFields,
    ...(budgetWrite === undefined ? {} : { budgetWrite }),
    backedUp,
    preserved,
    notes,
  };
  if (apply) {
    const done = applyRotBudgetPlan(home, report, now);
    if (done !== null) {
      written.push(done.file);
      backedUp.push(done.backup);
    }
  }
  return report;
}

export function readShippedBudgets(defaultsRotDir: string): BudgetsFile | null {
  const file = join(defaultsRotDir, 'budgets.json');
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as BudgetsFile;
}
