import {
  activatePausedLegacyHome,
  backupWholeHome,
  defaultBackupDestination,
  diagnoseLegacyHome,
  inspectLegacyHome,
  LegacyHomeRecoveryError,
  launchdPermanentExitWarning,
  reconcileLegacyReceipts,
  rollbackWholeHome,
  stageLegacyHomePaused,
  verifyWholeHomeBackup,
} from '../agent/event-intelligence-legacy-home.js';
import { paths } from '../core/config/config.js';

export const EI_LEGACY_USAGE = `uso:
  muffin ei-legacy backup [--home DIR] [--out DIR]
  muffin ei-legacy diagnose [--home DIR]
  muffin ei-legacy inspect [--home DIR]
  muffin ei-legacy reconcile [--home DIR]
  muffin ei-legacy stage --backup DIR --target DIR --approval-id ID --yes [--home DIR] [--owner-principal ID] [--tenant ID]
  muffin ei-legacy activate --backup DIR --staged DIR --yes [--home DIR]
  muffin ei-legacy rollback --backup DIR --yes [--home DIR]
  muffin ei-legacy verify-backup --backup DIR

Whole-Home recovery for a populated Event Intelligence 0.11 store.
muffin backup / muffin update copy only muffin.db. This command copies the
whole Home, writes a SHA-256 manifest, and runs SQLite quick_check.
Paused staging uses mcp-event-intelligence/host/recovery and never resumes
watches. safeToResumeOrDeploy stays false.`;

function flag(rest: string[], name: string): string | undefined {
  const index = rest.indexOf(name);
  if (index === -1) return undefined;
  return rest[index + 1];
}

function homeOf(rest: string[]): string {
  return flag(rest, '--home') ?? paths().home;
}

function fail(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  return error instanceof LegacyHomeRecoveryError ? 1 : 1;
}

export async function cmdEiLegacy(rest: string[]): Promise<number> {
  const verb = rest[0];
  if (!verb || verb === '--help' || verb === '-h') {
    process.stdout.write(`${EI_LEGACY_USAGE}\n`);
    return verb ? 0 : 2;
  }
  try {
    switch (verb) {
      case 'backup': {
        const home = homeOf(rest);
        const out = flag(rest, '--out') ?? defaultBackupDestination(home);
        const manifest = backupWholeHome(home, out);
        process.stdout.write(
          `backup: ${out}\nfiles: ${manifest.files.length}\nsqlite quick_check: ${manifest.sqlite.quickCheck ?? 'absent'}\n`,
        );
        process.stdout.write(`${launchdPermanentExitWarning()}\n`);
        return 0;
      }
      case 'diagnose': {
        const disposition = await diagnoseLegacyHome(homeOf(rest));
        process.stdout.write(`${JSON.stringify(disposition, null, 2)}\n`);
        return disposition.status === 'refused' ? 0 : 1;
      }
      case 'inspect': {
        const inventory = await inspectLegacyHome(homeOf(rest));
        process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`);
        return 0;
      }
      case 'reconcile': {
        const report = reconcileLegacyReceipts(homeOf(rest));
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return report.missingTurns.length === 0 ? 0 : 1;
      }
      case 'stage': {
        if (!rest.includes('--yes')) {
          process.stderr.write('stage writes a separate paused candidate; pass --yes\n');
          return 1;
        }
        const backup = flag(rest, '--backup');
        const target = flag(rest, '--target');
        const approvalId = flag(rest, '--approval-id');
        if (!backup || !target || !approvalId) {
          process.stderr.write(`${EI_LEGACY_USAGE}\n`);
          return 2;
        }
        const manifest = await stageLegacyHomePaused({
          home: homeOf(rest),
          targetDir: target,
          backupDir: backup,
          approvalId,
          ownerPrincipalId: flag(rest, '--owner-principal') ?? 'muffin:legacy-home-operator',
          tenantId: flag(rest, '--tenant') ?? 'host',
        });
        process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
        return 0;
      }
      case 'activate': {
        const backup = flag(rest, '--backup');
        const staged = flag(rest, '--staged');
        if (!backup || !staged) {
          process.stderr.write(`${EI_LEGACY_USAGE}\n`);
          return 2;
        }
        const result = activatePausedLegacyHome({
          home: homeOf(rest),
          stagedDir: staged,
          backupDir: backup,
          yes: rest.includes('--yes'),
        });
        process.stdout.write(
          `activated paused candidate; original store archived at ${result.archivedStore}\n`,
        );
        process.stdout.write(
          'watches remain paused; safeToResumeOrDeploy is false; resume is a separate owner action\n',
        );
        process.stdout.write(`${result.launchdWarning}\n`);
        return 0;
      }
      case 'rollback': {
        const backup = flag(rest, '--backup');
        if (!backup) {
          process.stderr.write(`${EI_LEGACY_USAGE}\n`);
          return 2;
        }
        const result = rollbackWholeHome({
          home: homeOf(rest),
          backupDir: backup,
          yes: rest.includes('--yes'),
        });
        process.stdout.write(`rolled back Home from ${result.restoredFrom}\n`);
        return 0;
      }
      case 'verify-backup': {
        const backup = flag(rest, '--backup');
        if (!backup) {
          process.stderr.write(`${EI_LEGACY_USAGE}\n`);
          return 2;
        }
        const manifest = verifyWholeHomeBackup(backup);
        process.stdout.write(
          `backup ok: ${manifest.files.length} files, quick_check ${manifest.sqlite.quickCheck ?? 'absent'}\n`,
        );
        return 0;
      }
      default:
        process.stderr.write(`unknown ei-legacy verb: ${verb}\n${EI_LEGACY_USAGE}\n`);
        return 2;
    }
  } catch (error) {
    return fail(error);
  }
}
