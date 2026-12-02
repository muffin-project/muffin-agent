import { existsSync } from 'node:fs';
import { shippedPathOf } from '../core/config/defaults-drift.js';
import { type AdoptDeps, inspectAdoptDefaults } from './adopt.js';
import { displayInHome } from './home-display.js';
import { planIdentityMigration } from './identity-migrate.js';
import { inspectRotBudgets } from './rot-migrate.js';

export const MIGRATION_PLAN_USAGE = `uso: muffin migrate
  Mostra il piano per questa installazione e i comandi da usare per applicarlo.
  Non scrive e non chiede conferma.`;

type MigrationPlanDeps = Pick<AdoptDeps, 'checkoutRoot' | 'git' | 'out'> & {
  err: (line: string) => void;
};

/** Inspect both owner-command plans without invoking either write path. */
export function cmdMigrationPlan(home: string, argv: string[], deps: MigrationPlanDeps): number {
  if (argv.length > 0) {
    deps.err(MIGRATION_PLAN_USAGE);
    return 78;
  }

  const { out } = deps;
  out('Piano di migrazione dell’installazione (anteprima)');
  const { checkoutRoot, drift } = inspectAdoptDefaults(home, deps);
  const ordinary = drift.filter((entry) => !entry.sealed);
  const available =
    checkoutRoot === null
      ? []
      : ordinary.filter((entry) => existsSync(shippedPathOf(checkoutRoot, entry.path)));
  const missing = available.filter((entry) => entry.status === 'missing');
  const adoptable = available.filter((entry) => entry.status === 'adoptable');
  const kept = ordinary.filter(
    (entry) => entry.status === 'owner-modified' || entry.status === 'unknown',
  );

  if (missing.length > 0) {
    out(
      `Default mancanti installabili da muffin update: ${missing.map((entry) => entry.path).join(', ')}`,
    );
  }
  if (adoptable.length > 0) {
    out(
      `Default aggiornabili, mai modificati da te: ${adoptable.map((entry) => entry.path).join(', ')}`,
    );
  }
  if (missing.length > 0 || adoptable.length > 0) {
    out(
      '  Usa `muffin adopt <percorso>` per un file o `muffin adopt --tutto` per tutti i default elencati sopra.',
    );
  }
  if (kept.length > 0) {
    out(
      `Default personalizzati o di origine incerta: ${kept.map((entry) => entry.path).join(', ')}`,
    );
  }
  if (checkoutRoot === null || drift.length === 0) {
    out('Default spediti: nessun checkout leggibile da cui ricostruire il piano completo.');
  }
  const missingRot = drift.filter((entry) => entry.sealed && entry.status === 'missing');
  if (missingRot.length > 0) {
    out(
      `File mancanti in rot/: ${missingRot.map((entry) => entry.path).join(', ')}. Ripristinali da backup o con \`muffin init\`.`,
    );
  }

  let canMigrateRot = false;
  let budgetPending = false;
  try {
    const budgets = inspectRotBudgets(home);
    if (budgets === null) {
      out('Budget: il default spedito non è disponibile.');
    } else {
      const { preview } = budgets;
      canMigrateRot = preview.writable;
      budgetPending = preview.pendingBudgetFields.length > 0;
      if (!canMigrateRot) {
        for (const note of preview.notes) out(note);
      } else if (budgetPending) {
        out(
          `Budget: campi da aggiungere a rot/budgets.json (${preview.pendingBudgetFields.join(', ')}). Fuso e valori esistenti restano.`,
        );
      } else if (preview.preserved.includes('rot/budgets.json')) {
        out('Budget: nessun campo da aggiungere.');
      } else {
        out('Budget: rot/budgets.json non disponibile.');
      }
    }
  } catch {
    out('Budget: piano non disponibile. Controlla che rot/budgets.json sia leggibile e valido.');
  }

  const identity = planIdentityMigration(home);
  if (identity.kind === 'ready') {
    const user = displayInHome(home, 'user.md');
    out(`Identità: puoi salvare le preferenze già attive in ${user} dopo averle riviste.`);
  } else {
    out(`Identità: ${identity.reason}`);
  }
  if (canMigrateRot && (budgetPending || identity.kind === 'ready')) {
    out('  Rivedi e conferma con `muffin rot migrate`.');
  }

  return canMigrateRot ? 0 : 1;
}
