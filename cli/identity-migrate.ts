import { existsSync, linkSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveIdentityLayers } from '../agent/context/identity.js';
import { paths } from '../core/config/config.js';
import { backupOwnerConfigSnapshot } from '../core/rot/backup.js';
import { publishStagedOwnerFile } from '../core/rot/staged-write.js';
import { sha256 } from '../core/rot/verify.js';
import { displayInHome } from './home-display.js';

/**
 * The assisted cut-over of ADR-0112 (amendment of 26/11/2026): from a
 * hand-edited `~/.muffin/rot/identity.md` to the shipped foundation plus
 * `~/.muffin/user.md`, without asking the owner to diff two files by hand.
 *
 * Lives in `cli/`, not next to `resolveIdentityLayers`: it is the one product
 * path that writes `user.md`, and only an owner-invoked command may do that
 * (the agent never does — ADR-0112 point 3). It writes nothing unless the
 * owner applies it, never overwrites an existing `user.md`, never touches
 * `rot/identity.md` (it stays where it is, backed up, and is simply no longer
 * read). The only eligible text is the same proven appendix the runtime
 * already uses, within its existing overlay ceiling.
 */

export type IdentityMigrationPlan =
  | { kind: 'not-needed'; reason: string }
  | { kind: 'needs-review'; reason: string }
  | {
      kind: 'ready';
      homeCopy: string;
      sourceSha256: string;
      userFile: string;
      text: string;
      tokens: number;
    };

function userFileText(text: string, now: Date, backup: string | null): string {
  const header = [
    '<!--',
    `  Le tue preferenze personali (ADR-0112). Le ha spostate qui \`muffin rot migrate\``,
    `  il ${now.toISOString().slice(0, 10)} dalla tua copia di rot/identity.md${backup ? ` (backup: ${backup})` : ''}.`,
    '  Rileggile e tieni solo come vuoi essere aiutato: il resto del carattere',
    '  arriva dalla fondazione del prodotto e si aggiorna con `muffin update`.',
    '  Questo commento non entra nel prompt.',
    '-->',
  ].join('\n');
  return `${header}\n\n${text}\n`;
}

export function planIdentityMigration(home: string): IdentityMigrationPlan {
  const homeCopy = join(paths(home).rot, 'identity.md');
  const source = existsSync(homeCopy) ? readFileSync(homeCopy) : null;
  const layers = resolveIdentityLayers(home);
  switch (layers.mode) {
    case 'foundation':
      return { kind: 'not-needed', reason: 'la fondazione arriva già dal prodotto' };
    case 'foundation+user':
      return {
        kind: 'not-needed',
        reason: `${displayInHome(home, 'user.md')} esiste già: non lo sovrascrivo`,
      };
    case 'legacy-home':
      return layers.foundationMissing
        ? {
            kind: 'not-needed',
            reason: 'questa build non contiene defaults/rot/identity.md',
          }
        : {
            kind: 'needs-review',
            reason:
              'il patto personalizzato resta attivo. Passare alla fondazione può ripristinare indicazioni che avevi tolto ' +
              'o sostituire quelle che avevi riscritto. Puoi tenere il patto oppure scegliere quali preferenze portare nella nuova identità.',
          };
    case 'foundation+legacy-preferences': {
      const overlay = layers.user;
      if (overlay === null) throw new Error('Missing legacy preferences');
      if (source === null || !readFileSync(overlay.file).equals(source)) {
        return { kind: 'needs-review', reason: 'il patto è cambiato durante l’anteprima: riprova' };
      }
      return {
        kind: 'ready',
        homeCopy: overlay.file,
        sourceSha256: sha256(source),
        userFile: paths(home).user,
        text: overlay.text,
        tokens: overlay.tokens,
      };
    }
  }
}

export type AppliedMigration = { userFile: string; backup: string | null };

/**
 * Backs up the home copy, then creates `user.md` (0600, exclusive create: a
 * `user.md` that appeared meanwhile is never overwritten). The home copy is
 * left in place; with `user.md` present `resolveIdentityLayers` stops reading
 * it, which is the whole activation.
 */
export function applyIdentityMigration(
  home: string,
  plan: Extract<IdentityMigrationPlan, { kind: 'ready' }>,
  now: Date = new Date(),
): AppliedMigration {
  const userFile = paths(home).user;
  const existingUserFile = () => new Error(`${userFile} esiste già: non lo sovrascrivo`);
  if (lstatSync(userFile, { throwIfNoEntry: false }) !== undefined) {
    throw existingUserFile();
  }
  const current = planIdentityMigration(home);
  const changed = () =>
    new Error('le preferenze sono cambiate dopo l’anteprima: rivedi il patto e riprova');
  if (
    current.kind !== 'ready' ||
    current.homeCopy !== plan.homeCopy ||
    current.userFile !== plan.userFile ||
    current.sourceSha256 !== plan.sourceSha256 ||
    current.text !== plan.text
  ) {
    throw changed();
  }
  const source = readFileSync(current.homeCopy);
  if (sha256(source) !== current.sourceSha256) throw changed();
  const backup = backupOwnerConfigSnapshot(home, current.homeCopy, source, now);
  publishStagedOwnerFile(userFile, userFileText(current.text, now, backup), (staged) => {
    if (!readFileSync(current.homeCopy).equals(source)) throw changed();
    try {
      linkSync(staged, userFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw existingUserFile();
      throw error;
    }
  });
  return { userFile, backup };
}
