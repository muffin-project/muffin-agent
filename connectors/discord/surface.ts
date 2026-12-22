import { readFileSync, statSync } from 'node:fs';
import {
  DELIVERED,
  type DeliveryOutcome,
  type FileSpec,
  fileModeFor,
  type Negotiation,
  notDelivered,
  type Place,
  type Surface,
} from '../../core/surface/types.js';
import { type IngressPort, makeIngressPort } from '../shared/ingress/types.js';
import type { DiscordApi } from './api.js';
import { DISCORD_MAX, renderForDiscord } from './render.js';

/**
 * Discord as a delivery target, separate from Discord as a listener — the
 * same split `connectors/telegram/surface.ts` makes, for the same reason: a
 * job firing at 08:00 has no message to reply to and no gateway session to
 * keep alive, only a channel and some text.
 *
 * ## Addressing
 *
 * `discord` means the owner's DM — resolved through `api.openDm(ownerUserId)`
 * on every call rather than cached, because that call is documented
 * idempotent ("if one already exists, it will be returned instead") and a
 * cached id would go stale the one time a DM channel is invalidated with no
 * way for this file to find out. `discord:<channelId>` names one explicitly
 * (ADR-0021), sent to directly with no `openDm` round trip — it is already
 * a channel id, not a user id to resolve one from.
 *
 * `maxUploadBytes`/`maxDownloadBytes` are not yet in this repo's own testing
 * matrix — `docs/evidence/capability-output-telegram-e-discord.md` reports
 * Discord's free-tier upload ceiling (10MB) and the 25 MiB request-size cap
 * from the platform's own docs, not from a probe against a live bot. Declared
 * as read, not measured; `deliverFile` still checks it before spending a
 * multipart upload on a file the API is going to reject anyway.
 */

function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]{5,25}$/.test(value);
}

/** `discord` or `discord:<channelId>` → the channel to send to, or null when it is neither. */
function channelIdFor(channel: string, ownerUserId: string | undefined): string | null {
  if (channel === 'discord') return ownerUserId !== undefined ? DEFAULT_CHANNEL : null;
  if (!channel.startsWith('discord:')) return null;
  const id = channel.slice('discord:'.length);
  // A snowflake is digits only; anything else is a channel string that looks
  // almost right, which `handles` should refuse rather than pass to the API
  // and let Discord's own 400 stand in for this file's own validation.
  return isSnowflake(id) ? id : null;
}

/** Sentinel meaning "resolve the owner's DM lazily" — never sent to the API as a literal id. */
const DEFAULT_CHANNEL = '__owner_dm__';

async function resolveChannelId(
  api: DiscordApi,
  channelId: string,
  ownerUserId: string | undefined,
): Promise<string> {
  if (channelId !== DEFAULT_CHANNEL) return channelId;
  // `ownerUserId` is checked non-undefined by `channelIdFor` before this sentinel
  // is ever produced, so this call site only reaches Discord once that holds.
  const dm = await api.openDm(ownerUserId as string);
  return dm.id;
}

/** L'id di questa porta, scritto una volta — vedi `TELEGRAM_ID`. */
export const DISCORD_ID = 'discord';

/** L'unica stanza che questa porta serve: `parseMessage` accetta solo DM. */
export const DISCORD_PLACES: readonly Place[] = ['direct'] as const;

/** Niente in diretta, un allegato vero sotto il tetto, poi il percorso a parole. */
const DISCORD_DM: Negotiation = {
  stream: ['off'],
  editEveryMs: 0,
  maxEditsPerMinute: 0,
  draftTtlMs: 0,
  files: ['native', 'say'],
};

export function negoziazioneDiscord(place: Place): Negotiation {
  return place === 'direct'
    ? DISCORD_DM
    : { stream: ['off'], editEveryMs: 0, maxEditsPerMinute: 0, draftTtlMs: 0, files: ['say'] };
}

export function discordSurface(
  api: DiscordApi,
  ownerUserId: string | undefined,
  isCurrentOwner: () => boolean = () => true,
): Surface {
  // N1 (judge, PR #42): `deliverFile`'s size check used to hand-write
  // `10 * 1024 * 1024` again instead of reading the number it had already
  // declared here — two literals that agreed today and had no reason to keep
  // agreeing tomorrow. One value, read back from the object callers see.
  const limits = {
    maxMessageChars: DISCORD_MAX,
    maxUploadBytes: 10 * 1024 * 1024,
    maxDownloadBytes: 25 * 1024 * 1024,
  };

  return {
    id: DISCORD_ID,
    limits,
    // B17: Discord is explicitly out of scope for B11. `'off'` is the honest
    // answer today, not a placeholder for "not implemented yet" — nothing in
    // this file has ever progressively rewritten a message.
    streaming: { transport: 'off' },

    // Dichiarato com'è **oggi**, non come sarà: `connectors/discord/
    // connector.ts` non riscrive mai un messaggio già inviato (il suo
    // `streaming.transport` è `'off'` da sempre) e `parseMessage` accetta
    // solo DM uno-a-uno, quindi l'unica stanza che questa porta serve è
    // `'direct'`. Promettere `'edit'` qui renderebbe falsa la tabella di
    // `parita.test.ts` il giorno in cui viene scritta.
    places: DISCORD_PLACES,
    negotiate: negoziazioneDiscord,

    handles: (channel) =>
      channelIdFor(channel, ownerUserId) !== null && (channel !== DISCORD_ID || isCurrentOwner()),

    deliver: async (channel, text, turn): Promise<DeliveryOutcome> => {
      const target = channelIdFor(channel, ownerUserId);
      // An explicit channel fixes the destination, but a daily answer
      // still needs a live binding for this connector and bot credential.
      const ownerChanged = () =>
        (channel === DISCORD_ID || !!turn?.claimRoutine) && !isCurrentOwner();
      if (ownerChanged()) {
        if (turn?.claimRoutine) return notDelivered('Discord routine binding changed');
        return {
          delivered: false,
          status: 'deferred',
          why: 'binding Discord cambiato prima della consegna',
        };
      }
      if (target === null)
        return notDelivered(`"${channel}" non è un canale discord indirizzabile`);

      let channelId: string;
      try {
        channelId = await resolveChannelId(api, target, ownerUserId);
      } catch (error) {
        return notDelivered(
          `impossibile aprire il DM con l'owner: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (turn?.claimRoutine && !isSnowflake(channelId))
        return notDelivered('Indirizzo Discord non verificabile');
      const parts = renderForDiscord(text);
      for (const [i, part] of parts.entries()) {
        if (ownerChanged())
          return {
            delivered: false,
            status: i === 0 ? 'deferred' : 'possibly_sent',
            why: 'binding Discord cambiato durante la consegna',
          };
        if (i === 0 && turn?.claimRoutine) {
          if (!turn.claimRoutine())
            return { delivered: false, status: 'deferred', why: 'Discord attempt not claimed' };
          // A competing SQLite writer can hold the claim across revocation.
          // Re-read authority first, then sample the date after disk I/O.
          if (ownerChanged())
            return { delivered: false, status: 'deferred', why: 'Discord routine binding changed' };
        }
        if (turn?.canAttemptRoutine?.() === false)
          return {
            delivered: false,
            status: i === 0 ? 'deferred' : 'possibly_sent',
            why: 'Routine expired during Discord delivery',
          };
        try {
          const message =
            turn?.singleAttempt || turn?.claimRoutine
              ? await api.sendMessage(channelId, part, {
                  singleAttempt: true,
                  ...(turn.claimRoutine ? { redirect: 'error' } : {}),
                })
              : await api.sendMessage(channelId, part);
          if (turn?.claimRoutine && (!isSnowflake(message?.id) || message.channel_id !== channelId))
            return {
              delivered: false,
              status: 'possibly_sent',
              why: 'Ricevuta Discord non verificabile',
            };
        } catch (error) {
          if (turn?.claimRoutine)
            return { delivered: false, status: 'possibly_sent', why: 'Consegna Discord incerta' };
          const why = error instanceof Error ? error.message : String(error);
          return notDelivered(
            parts.length === 1
              ? `discord ha rifiutato il messaggio: ${why}`
              : `discord ha rifiutato la parte ${i + 1} di ${parts.length}${i > 0 ? ' (le precedenti sono arrivate)' : ''}: ${why}`,
          );
        }
      }
      return DELIVERED;
    },

    deliverFile: async (channel, file: FileSpec): Promise<DeliveryOutcome> => {
      const target = channelIdFor(channel, ownerUserId);
      if (target === null)
        return notDelivered(`"${channel}" non è un canale discord indirizzabile`);

      let bytes: number;
      try {
        bytes = statSync(file.absolutePath).size;
      } catch (error) {
        return notDelivered(
          `${file.absolutePath} non è leggibile: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Stessa catena di Telegram, stesso fondo: un file troppo grande non è
      // un fallimento muto, è un percorso detto a parole.
      if (fileModeFor(negoziazioneDiscord('direct'), limits, bytes) !== 'native') {
        const target2 = await resolveChannelId(api, target, ownerUserId).catch(() => null);
        if (target2 === null)
          return notDelivered(
            `impossibile aprire il DM con l'owner per dire dove sta ${file.filename}`,
          );
        try {
          await api.sendMessage(
            target2,
            `${file.filename} è pronto ma pesa ${(bytes / 1e6).toFixed(1)}MB, oltre il limite di upload di ${(limits.maxUploadBytes / 1e6).toFixed(0)}MB (Nitro alza il tetto ma non è verificato qui): sta in ${file.absolutePath}`,
          );
          return DELIVERED;
        } catch (error) {
          return notDelivered(
            `discord ha rifiutato anche il messaggio con il percorso: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      let channelId: string;
      try {
        channelId = await resolveChannelId(api, target, ownerUserId);
      } catch (error) {
        return notDelivered(
          `impossibile aprire il DM con l'owner: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      try {
        const content = readFileSync(file.absolutePath);
        await api.sendFile(
          channelId,
          content,
          file.filename,
          file.caption ? { content: file.caption } : {},
        );
        return DELIVERED;
      } catch (error) {
        return notDelivered(
          `discord ha rifiutato l'allegato: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

/**
 * Discord as an **ingress** port (slice 14, §2.3).
 *
 * Every inbound-only capability is declared as it is **today**, not as slice
 * 15 will leave it: `connectors/discord/connector.ts` has no slash commands
 * (its own docstring says so), no approval buttons, no streaming transport
 * (`streaming: {transport: \'off\'}` above, which `makeIngressPort` checks
 * `edit: false` against) and no queue notice. Declaring any of them true here
 * would make `DIVERGENZE_AMMESSE` (slice 16) a fiction on the day it is
 * written.
 */
export function discordPort(api: DiscordApi, ownerUserId: string | undefined): IngressPort {
  return makeIngressPort(discordSurface(api, ownerUserId), {
    commands: false,
    buttons: false,
    edit: false,
    typing: true,
    upload: true,
  });
}
