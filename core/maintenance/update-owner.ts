import { loadConfig } from '../config/config.js';
import { discordOwner, loadSealedOwner, telegramOwner } from '../rot/owner.js';
import type { AuthenticatedUpdateOrigin, SubmitUpdate } from './update-requests.js';

/** Recheck the installation's live private binding, including after a gateway restart. */
export function updateOwnerIsCurrent(
  home: string,
  origin: Pick<AuthenticatedUpdateOrigin, 'surface' | 'ownerId' | 'directAddress'>,
): boolean {
  if (origin.surface === 'cli') return origin.ownerId === 'local' && origin.directAddress === null;
  try {
    const config = loadConfig(home);
    if (!config.surfaces.enabled.includes(origin.surface)) return false;
    const sealed = loadSealedOwner(home);
    if (origin.surface === 'discord') {
      return discordOwner(sealed, config.surfaces.discord).userId === origin.ownerId;
    }
    const telegram = telegramOwner(sealed, config.surfaces.telegram);
    return (
      telegram.userId !== undefined &&
      String(telegram.userId) === origin.ownerId &&
      String(telegram.chatId ?? telegram.userId) === origin.directAddress &&
      origin.directAddress === origin.ownerId
    );
  } catch {
    return false;
  }
}

export function restrictUpdateSubmissionToCurrentOwner(
  home: string,
  submit: SubmitUpdate,
): SubmitUpdate {
  return (origin, channel) => {
    if (
      origin.principal.kind !== 'owner' ||
      !updateOwnerIsCurrent(home, {
        surface: origin.surface,
        ownerId: origin.principal.externalId,
        directAddress: origin.surface === 'cli' ? null : origin.directAddress,
      })
    ) {
      return { kind: 'denied' };
    }
    return submit(origin, channel);
  };
}
