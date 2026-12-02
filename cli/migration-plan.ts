import { loadConfig } from '../core/config/config.js';
import { applyRotBudgetPlan, type RotMigrateReport } from '../core/rot/migrate.js';
import { type AdoptDeps, inspectAdoptDefaults, runAdoptPlan } from './adopt.js';
import { displayInHome } from './home-display.js';
import {
  applyIdentityMigration,
  type IdentityMigrationPlan,
  planIdentityMigration,
} from './identity-migrate.js';
import { inspectRotBudgets } from './rot-migrate.js';

export const MIGRATION_PLAN_USAGE = `uso: muffin migrate [--apply]
  Senza opzioni mostra il piano. Non scrive e non chiede conferma.
  --apply mostra e applica i cambiamenti sicuri del piano corrente.`;

type MigrationPlanDeps = Pick<AdoptDeps, 'checkoutRoot' | 'sourceRoot' | 'git' | 'out'> & {
  err: (line: string) => void;
};

/** Review or apply one captured plan using the same guards as the focused commands. */
export function cmdMigrationPlan(home: string, argv: string[], deps: MigrationPlanDeps): number {
  const apply = argv.length === 1 && argv[0] === '--apply';
  if (argv.length > 0 && !apply) {
    deps.err(MIGRATION_PLAN_USAGE);
    return 78;
  }

  const { out } = deps;
  out('Piano di migrazione dell’installazione');
  const adopt = inspectAdoptDefaults(home, deps);
  const { checkoutRoot, sourceRoot, drift } = adopt;
  const ordinary = drift.filter((entry) => !entry.sealed);
  const available = ordinary.filter((entry) => entry.copyFingerprint?.shipped != null);
  const missing = available.filter((entry) => entry.status === 'missing');
  const adoptable = available.filter((entry) => entry.status === 'adoptable');
  const pendingCopies = ordinary.filter((entry) => entry.pendingCopy !== undefined);
  const kept = ordinary.filter(
    (entry) =>
      entry.pendingCopy === undefined &&
      (entry.status === 'owner-modified' || entry.status === 'unknown'),
  );

  if (missing.length > 0) {
    const installedByUpdate = checkoutRoot === null ? '' : ' installabili da muffin update';
    out(`Default mancanti${installedByUpdate}: ${missing.map((entry) => entry.path).join(', ')}`);
  }
  if (adoptable.length > 0) {
    out(
      `Default aggiornabili, mai modificati da te: ${adoptable.map((entry) => entry.path).join(', ')}`,
    );
  }
  if (pendingCopies.length > 0) {
    out(
      `Default già copiati con registrazione da completare: ${pendingCopies.map((entry) => entry.path).join(', ')}`,
    );
  }
  if (kept.length > 0) {
    out(
      `Default personalizzati o di origine incerta: ${kept.map((entry) => entry.path).join(', ')}`,
    );
  }
  const incompleteDefaults =
    sourceRoot === null ||
    drift.length === 0 ||
    ordinary.some(
      (entry) =>
        (entry.status === 'unknown' && entry.pendingCopy === undefined) ||
        ((entry.status === 'missing' || entry.status === 'adoptable') &&
          entry.copyFingerprint?.shipped == null),
    );
  if (incompleteDefaults) {
    out(
      'Default: piano parziale. Alcuni file spediti o la loro provenienza non sono verificabili.',
    );
  }
  const missingRot = drift.filter((entry) => entry.sealed && entry.status === 'missing');
  if (missingRot.length > 0) {
    out(
      `File mancanti in rot/: ${missingRot.map((entry) => entry.path).join(', ')}. Ripristinali da backup o con \`muffin init\`.`,
    );
  }

  let configReady = true;
  try {
    loadConfig(home);
  } catch {
    configReady = false;
    out('Configurazione: correggi config.json prima di migrare budget o identità.');
  }
  let budgets: RotMigrateReport | null = null;
  try {
    budgets = inspectRotBudgets(home);
    if (budgets === null) {
      out('Budget: il default spedito non è disponibile.');
    } else if (!budgets.writable) {
      for (const note of budgets.notes) out(note);
    } else if (budgets.pendingBudgetFields.length > 0) {
      out(
        `Budget: campi da aggiungere a rot/budgets.json (${budgets.pendingBudgetFields.join(', ')}). Fuso e valori esistenti restano.`,
      );
    } else if (budgets.preserved.includes('rot/budgets.json')) {
      out('Budget: nessun campo da aggiungere.');
    } else {
      out('Budget: rot/budgets.json non disponibile.');
    }
  } catch {
    out('Budget: piano non disponibile. Controlla che rot/budgets.json sia leggibile e valido.');
  }

  let identity: IdentityMigrationPlan | null = null;
  try {
    identity = planIdentityMigration(home);
  } catch {
    // A damaged identity file should leave the unrelated plans available.
  }
  if (identity === null) {
    out(
      'Identità: piano non disponibile. Controlla che rot/identity.md e user.md siano leggibili.',
    );
  } else if (identity.kind === 'ready') {
    const user = displayInHome(home, 'user.md');
    out(`Identità: puoi salvare le preferenze già attive in ${user} dopo averle riviste.`);
  } else {
    out(`Identità: ${identity.reason}`);
  }
  const toAdopt = [
    ...new Set([...missing, ...adoptable, ...pendingCopies].map((entry) => entry.path)),
  ];
  const writableBudgets = configReady && budgets?.writable ? budgets : null;
  const pendingBudgetWrite = writableBudgets?.budgetWrite !== undefined;
  const readyIdentity = writableBudgets !== null && identity?.kind === 'ready' ? identity : null;
  const pending = toAdopt.length > 0 || pendingBudgetWrite || readyIdentity !== null;
  const partial = writableBudgets === null || incompleteDefaults || identity === null;
  if (!apply) {
    if (pending) out('Per applicare il piano usa `muffin migrate --apply`.');
    if (readyIdentity !== null) out('Per leggere le preferenze prima usa `muffin rot migrate`.');
    return partial ? 1 : 0;
  }

  let failed = partial || identity?.kind === 'needs-review';
  if (!pending) {
    out('Nessuna modifica automatica da applicare.');
    return failed ? 1 : 0;
  }
  if (toAdopt.length > 0) {
    try {
      if (runAdoptPlan(home, { paths: toAdopt, tutto: false }, adopt, deps) !== 0) failed = true;
    } catch (error) {
      out(`Default: adozione incompleta. ${(error as Error).message}`);
      failed = true;
    }
  }
  if (pendingBudgetWrite) {
    try {
      const done = applyRotBudgetPlan(home, writableBudgets);
      if (done !== null) out(`Budget: aggiornato ${done.file}. Backup: ${done.backup}`);
    } catch (error) {
      out(`Budget: migrazione non completata. ${(error as Error).message}`);
      failed = true;
    }
  }
  if (readyIdentity !== null) {
    try {
      const done = applyIdentityMigration(home, readyIdentity);
      out(`Identità: scritto ${done.userFile}.`);
      if (done.backup !== null) out(`Backup: ${done.backup}`);
    } catch (error) {
      out(`Identità: migrazione non completata. ${(error as Error).message}`);
      failed = true;
    }
  }
  if (failed) out('Rileggi il piano prima di riprovare con `muffin migrate`.');
  return failed ? 1 : 0;
}
