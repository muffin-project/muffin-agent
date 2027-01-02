import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import DatabaseCtor from 'better-sqlite3';
import { loadAudio } from '../agent/audio.js';
import { aiuto, eseguiComando } from '../agent/comandi.js';
import { loadImage } from '../agent/images.js';
import { renderDebugReport } from '../agent/loop/turn-timing.js';
import type { Approver } from '../agent/loop.js';
import {
  audioDestination,
  configuredAudio,
  configuredProvider,
  voiceTarget,
} from '../agent/providers/configured.js';
import { immagineAccettata } from '../agent/providers/modalita.js';
import type { Runtime } from '../agent/runtime.js';
import { SCHEDULED_DELIVERY_VERSION, usesRoutineWorkReceipt } from '../agent/scheduler-run.js';
import { makeSendFileTool, sendFileCapability } from '../agent/tools/deliver.js';
import type { FsScope } from '../agent/tools/fs.js';
import { makeOpenViewTool } from '../agent/tools/open-view.js';
import type { AttachStream, LaneDeliver } from '../agent/turn-lane.js';
import { DiscordApi } from '../connectors/discord/api.js';
import {
  DiscordConnector,
  type ConnectorDeps as DiscordConnectorDeps,
} from '../connectors/discord/connector.js';
import { DiscordInbox } from '../connectors/discord/inbox.js';
import { DISCORD_ID, discordSurface } from '../connectors/discord/surface.js';
import type { IngressPort } from '../connectors/shared/ingress/types.js';
import { TelegramApi } from '../connectors/telegram/api.js';
import { type ConnectorDeps, TelegramConnector } from '../connectors/telegram/connector.js';
import {
  deliverTelegram,
  type TelegramDeliveryOutcome,
  TelegramDeliveryStore,
} from '../connectors/telegram/delivery.js';
import { splitHtml, toTelegramHtml } from '../connectors/telegram/render.js';
import {
  TELEGRAM_ID,
  telegramAddress,
  telegramDeliveryResult,
  telegramSurface,
} from '../connectors/telegram/surface.js';
import { UpdateInbox } from '../connectors/telegram/updates.js';
import { readActivityDetail, readActivityOverview } from '../core/activity/snapshot.js';
import { sintetizza } from '../core/audio/sintetizza.js';
import {
  assicuraModello,
  prerequisitiTrascrizione,
  smokeTrascrizione,
} from '../core/audio/trascrivi.js';
import { decidiVoce, type VoiceReader } from '../core/audio/voce.js';
import type { VoiceOut } from '../core/audio/voce-uscita.js';
import { recordVoiceOutcome, recordVoiceOutOutcome } from '../core/audio/voice-stats.js';
import { chainSnapshot } from '../core/config/chain-describe.js';
import {
  type Config,
  type ConfigError,
  inferenceProvider,
  loadConfig,
  paths,
  readSecret,
  saveConfig,
  writeAuthoritativeSecret,
} from '../core/config/config.js';
import { generatePairingCode, startPairing } from '../core/config/pairing.js';
import { ensurePrivateDir } from '../core/config/private-fs.js';
import { authReconnectStatus, prepareAuthReconnect } from '../core/connections/auth-reconnect.js';
import {
  calendarConnectAvailability,
  prepareCalendarConnect,
} from '../core/connections/calendar-connect.js';
import { prepareConnectionCheck } from '../core/connections/check.js';
import { createConnectionController } from '../core/connections/controller.js';
import { prepareConnectionDisconnect } from '../core/connections/disconnect.js';
import { localConnectionStatus } from '../core/connections/status.js';
import { openDb } from '../core/db/open.js';
import { readInstalledBuildSha } from '../core/gateway/installed-build.js';
import { HEARTBEAT_MS } from '../core/gateway/lock.js';
import { localExecAllowed } from '../core/gateway/ownership.js';
import { DRAIN_BUDGET_MS } from '../core/gateway/service.js';
import { isSoftwareUpdateSummary } from '../core/gateway/software-update.js';
import { githubConnectionProvider } from '../core/github/connection.js';
import { replyCapability } from '../core/policy/doors.js';
import { mandatoryGuards } from '../core/rot/guards.js';
import {
  discordOwner,
  loadSealedOwner,
  type SealedOwner,
  sealOwnerBinding,
  telegramOwner,
} from '../core/rot/owner.js';
import { Pausa } from '../core/runtime/pausa.js';
import type { Deliver, ScheduledDelivery } from '../core/scheduler/scheduler.js';
import { adoptOwnerState } from '../core/surface/adopt-owner.js';
import { type CliWriter, cliSurface, writeCliLine } from '../core/surface/cli.js';
import { SurfaceRegistry } from '../core/surface/registry.js';
import { SaluteSuperfici } from '../core/surface/salute.js';
import {
  type DeliveryOutcome,
  type FileSpec,
  notDelivered,
  type Surface,
} from '../core/surface/types.js';
import type { ModelLane } from '../core/turns/model-lane.js';
import type { TurnRecord } from '../core/turns/store.js';
import { decidiVista, type Vista } from '../core/vista/vista.js';
import { openConsentBrowser } from './browser.js';
import { runDoctor } from './doctor.js';
import { cmdModel } from './model.js';
import { secretStoreHint } from './prompt.js';
import { SystemStatusReporter, systemCommandBusy } from './system-status.js';

/**
 * Surfaces are enabled, not launched.
 *
 * `muffin telegram run` was wrong twice over. As a verb: talking to your agent
 * is not a subcommand, and every mechanism that grew its own imperative buried
 * `muffin` — the thing you actually type — under operator plumbing. As a
 * process: ADR-0022 prescribes a single process, and a connector you launch
 * separately is a second one.
 *
 * So the shape is the one ADR-0021 already wrote: a registry. A surface is
 * *enabled* once, and from then on it is connected whenever Muffin is running —
 * `muffin` starts the REPL in the foreground and every enabled surface inside
 * the same process. The verbs that remain under `muffin surface` are operator
 * verbs about the registry, not ways of running the agent.
 */

/**
 * Le superfici che questa build conosce.
 *
 * Una lista sola, perché `surface list` la percorreva con un letterale suo e
 * `surface default` non ce l'aveva affatto: chiedere `default pippo` rimandava
 * a `enable pippo`, che rispondeva «superficie sconosciuta» — un vicolo cieco
 * in due passi. Aggiungere una superficie senza toccarla è il modo in cui i due
 * elenchi finiscono per non essere d'accordo.
 */

/**
 * Le porte d'ingresso registrate — una riga per porta, e **nessuna lista di id
 * scritta a mano** (slice 14, §5).
 *
 * Prima di questa fetta il file conteneva due `if (runtime.config.surfaces
 * .enabled.includes('telegram'))` lunghi un centinaio di righe ciascuno, e
 * accanto tre mappe (`doors`, `streams`, `approvers`) riempite con lo stesso
 * letterale scritto un'altra volta. Il difetto che quella forma nasconde è
 * preciso: una terza porta si aggiungeva con un terzo `if` e poteva
 * dimenticarsi una delle tre mappe senza che nulla diventasse rosso, mentre
 * `turns.surface` — la chiave durevole che dopo un riavvio decide chi
 * risponde a un turno sospeso (§4 invariante 1) — la scriveva il connettore
 * per conto suo.
 *
 * Adesso c'è un solo posto: `connect()` restituisce l'`IngressPort` che il
 * connettore userà davvero, e il ciclo qui sotto registra le mappe sotto
 * `port.surface.id`, cioè esattamente la stringa che lo stadio `work`
 * (`connectors/shared/ingress/work.ts`) scrive nella colonna.
 *
 * `id` resta come chiave *statica* per le due viste che parlano di una porta
 * prima che esista un client (`surface list`, `surface enable`): è la stessa
 * costante che il modulo del connettore usa per il suo `Surface.id`, e
 * `connectSurfaces` rifiuta di partire se le due non coincidono.
 */
type PortRegistration = {
  readonly id: string;
  /** Dove sta il token di questa porta. */
  readonly secret: string;
  /** La tabella d'inbox da cui `surface list` legge la coda. */
  readonly inbox: 'telegram_updates' | 'discord_messages';
  /** Chi è l'owner secondo il sigillo, per questa porta. */
  readonly ownerOf: (sealed: SealedOwner, config: Config) => string | number | undefined;
  readonly enable: (home: string, ownerFlag?: string, apiBaseFlag?: string) => Promise<number>;
  /** `null` quando la porta è abilitata ma non può partire e l'ha già detto. */
  readonly connect: (ctx: PortConnectContext) => PortConnection | null;
};

type PortConnectContext = {
  readonly runtime: Runtime;
  readonly home: string;
  readonly log: SinkDiLog;
  readonly salute: SaluteSuperfici;
  readonly adesso: () => Date;
  readonly sealedOwner: SealedOwner;
  readonly gatewayAtBoot: { pid: number } | null;
  readonly onWork: (() => void) | undefined;
  /** Le righe d'avvio, per la porta che deve dire perché **non** parte. */
  readonly lines: string[];
  /** La ModelLane dell'execution owner — da `connectSurfaces`, mai ricostruita qui dentro. */
  readonly lane: ModelLane;
  readonly telegramDelivery: () => TelegramDeliveryStore;
};

type PortConnection = {
  /** La porta vera, costruita col client vero: da qui vengono le chiavi delle mappe. */
  readonly port: IngressPort;
  readonly surface: Surface;
  readonly routineOwner: () => string | null;
  readonly start: () => void;
  readonly stopPoller: () => void;
  readonly stop: (budgetMs: number) => Promise<void>;
  readonly door?:
    | ((turnId: string, replyTo: Record<string, unknown>, text: string) => ReturnType<LaneDeliver>)
    | undefined;
  readonly stream?: AttachStream | undefined;
  readonly approver?: Approver | undefined;
  readonly line: string;
};

const INGRESS_PORTS: readonly PortRegistration[] = [
  {
    id: TELEGRAM_ID,
    secret: 'secret://telegram_token',
    inbox: 'telegram_updates',
    ownerOf: (sealed, config) => telegramOwner(sealed, config.surfaces.telegram).chatId,
    enable: (home, ownerFlag, apiBaseFlag) => enableTelegram(home, ownerFlag, apiBaseFlag),
    connect: connectTelegram,
  },
  {
    id: DISCORD_ID,
    secret: 'secret://discord_token',
    inbox: 'discord_messages',
    ownerOf: (sealed, config) => discordOwner(sealed, config.surfaces.discord).userId,
    enable: (home, ownerFlag) => enableDiscord(home, ownerFlag),
    connect: connectDiscord,
  },
];

/** Gli id delle porte registrate, derivati dalla tabella e mai riscritti a mano. */
export const INGRESS_PORT_IDS: readonly string[] = INGRESS_PORTS.map((r) => r.id);

const SUPERFICI_NOTE: readonly string[] = ['cli', ...INGRESS_PORT_IDS];

export const SURFACE_USAGE = `usage:
  muffin surface list                     le superfici e il loro stato
  muffin surface enable telegram [--owner <chat-id>] [--download-voice-model]
  muffin surface enable discord [--owner <user-id>]
                                 --download-voice-model: consenso registrato a
                                 scaricare il modello whisper (~142 MiB) per le
                                 note vocali trascritte in casa
  muffin surface disable telegram|discord
  muffin surface default <id>             dove Muffin parla quando nessuno ha chiesto
`;

/**
 * `surfaces.default` era una manopola senza porta, e la porta mancante costava
 * una promessa.
 *
 * Il campo si dichiara da sempre come *«dove Muffin parla quando nessuno ha
 * chiesto»* — ed e' cio' che leggono sia `muffin observe` sia la corsia degli
 * impegni (ADR-0060) — ma `DEFAULT_CONFIG` lo mette a `cli`, `muffin surface
 * enable telegram` non lo tocca, e non esisteva nessun comando per cambiarlo.
 * Sull'installazione reale dell'owner: `default: "cli"` con `enabled:
 * ["cli","telegram","discord"]`. Sotto un supervisore quel `cli` e' il journal,
 * quindi un messaggio non richiesto finiva in un log e nessuno poteva
 * spostarlo senza aprire `config.json` a mano.
 *
 * Non lo cambia nessun altro comando, di proposito: `enable` che sposta il
 * canale predefinito sarebbe un effetto che l'owner non ha chiesto sul verbo
 * che usa per fare tutt'altro. Quello che `enable` fa adesso e' **dirlo**.
 */
export function cmdSurfaceDefault(home: string, id: string): number {
  const config = loadConfig(home);
  // `cli` e' sempre abilitata (L0-1) e non compare necessariamente in `enabled`
  // di ogni config scritta a mano: l'unica superficie che non ha bisogno del
  // permesso di essere scelta.
  // Una superficie che non esiste si dice qui. Prima il ramo era uno solo e
  // mandava a `surface enable pippo`, che risponde «superficie sconosciuta»:
  // un vicolo cieco in due passi, trovato da un giudice.
  if (!SUPERFICI_NOTE.includes(id)) {
    process.stderr.write(
      `superficie sconosciuta: ${id}\n  quelle che esistono: ${SUPERFICI_NOTE.join(', ')}\n`,
    );
    return 78;
  }
  if (id !== 'cli' && !config.surfaces.enabled.includes(id)) {
    process.stderr.write(
      `${id} non è abilitata: non può essere la superficie predefinita
` +
        `→ muffin surface enable ${id}
`,
    );
    return 78;
  }
  if (config.surfaces.default === id) {
    process.stdout.write(`${id} è già la superficie predefinita
`);
    return 0;
  }
  saveConfig({ ...config, surfaces: { ...config.surfaces, default: id } }, home);
  process.stdout.write(
    `superficie predefinita: ${id}
` +
      `  è dove finisce ciò che Muffin dice di sua iniziativa — promemoria scaduti, osservazioni.
` +
      // Vero perché la corsia rilegge `config.json` a ogni giro
      // (`Runtime.defaultChannel`). Prima non lo era, e il giudice l'ha
      // misurato: l'owner girava la manopola, il gateway continuava per giorni
      // a rispondere `cli`, e niente distingueva il rimedio da un difetto.
      `  un gateway già in esecuzione la prende al giro dopo, senza riavvio.
`,
  );
  return 0;
}

export function cmdSurfaceList(home: string): number {
  const config = loadConfig(home);
  // La stessa precedenza che usa `connectSurfaces`: questa vista deve dire
  // l'owner che i connettori riconosceranno davvero, non quello scritto in
  // `config.json` — che dal sigillo in poi può essere un residuo legacy o,
  // peggio, una riscrittura che nessuno ha autorizzato.
  const sealedOwner = loadSealedOwner(home);
  const lines: string[] = [];

  for (const id of SUPERFICI_NOTE) {
    const enabled = config.surfaces.enabled.includes(id);
    const isDefault = config.surfaces.default === id;
    let detail = '';

    // Una riga sola per ogni porta registrata, e nessun `if` su un id: il
    // difetto che questa tabella chiude è che una terza porta si aggiungeva
    // con un terzo `if` qui e restava fuori da `doors`/`streams`/`approvers`
    // senza che nulla diventasse rosso (§5).
    const reg = INGRESS_PORTS.find((r) => r.id === id);
    if (reg) {
      const token = hasSecret(reg.secret, home);
      const owner = reg.ownerOf(sealedOwner, config);
      if (enabled) {
        detail = ` · token ${token ? 'presente' : 'MANCANTE'} · owner ${owner ?? 'MANCANTE'}`;
        const stats = inboxStats(home, reg.inbox);
        if (stats)
          detail += ` · ${stats.pending} in coda${stats.failed > 0 ? ` · ${stats.failed} falliti` : ''}`;
      } else {
        detail = token ? ` · token presente, abilitala con \`muffin surface enable ${id}\`` : '';
      }
    }

    lines.push(`${enabled ? '●' : '○'} ${id.padEnd(10)}${isDefault ? ' (default)' : ''}${detail}`);
  }

  /**
   * La riga che mancava, e non e' cosmetica.
   *
   * `default: "cli"` con una superficie remota accesa e' la configurazione
   * dell'owner, ed e' quella in cui un promemoria scaduto finisce sul
   * terminale — cioe' nel journal, sotto un supervisore. Detto qui perche'
   * `surface list` e' il posto dove si va a guardare, e perche' fino a questa
   * slice non esisteva nemmeno il comando per cambiarlo.
   */
  const remote = config.surfaces.enabled.filter((s) => s !== 'cli');
  if (config.surfaces.default === 'cli' && remote.length > 0) {
    lines.push(
      '',
      `! ciò che Muffin dice di sua iniziativa va su "cli": in un processo senza terminale`,
      `  finisce nel log e nessuno lo legge — \`muffin surface default ${remote[0]}\``,
    );
  }

  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

/**
 * Enabling a surface is the onboarding, in one idempotent command.
 *
 * It verifies the token against the real server, finds or pairs the owner, and
 * writes the config. Run it before messaging the bot and it tells you the
 * missing step; run it again after and it finishes. No environment variable:
 * the owner id is configuration, and configuration lives in the config.
 */
export type SurfaceEnableDeps = {
  /** Recorded consent to download the whisper model (~142 MiB). */
  downloadVoiceModel?: boolean;
  /** Test seams for the provisioning download, smoke and catalogue probe. */
  fetch?: typeof globalThis.fetch;
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<{ stdout: string }>;
  accettaAudio?: () => Promise<boolean | undefined>;
};

export async function cmdSurfaceEnable(
  home: string,
  id: string,
  ownerFlag?: string,
  apiBaseFlag?: string,
  promptSecret?: ((question: string) => Promise<string | undefined>) | undefined,
  deps: SurfaceEnableDeps = {},
): Promise<number> {
  if (id === 'cli') {
    process.stderr.write(`la CLI è sempre abilitata\n`);
    return 0;
  }
  const reg = INGRESS_PORTS.find((r) => r.id === id);
  const codice =
    id === 'telegram'
      ? await enableTelegram(home, ownerFlag, apiBaseFlag, promptSecret)
      : reg === undefined
        ? null
        : await reg.enable(home, ownerFlag, apiBaseFlag);
  if (codice === null) {
    process.stderr.write(`superficie sconosciuta: ${id}\n${SURFACE_USAGE}`);
    return 78;
  }
  if (codice === 0) await dichiaraVoce(home, id, deps);
  return codice;
}

/**
 * Voice readiness, said at enable time — before the first voice note, not
 * discovered from it, and conditioned on the route a voice note would
 * really take (`voceFor`): surface, `audio.mode`, chained destinations and
 * measured audio capability. Declaring local transcription "not ready" (or
 * downloading 142 MiB) when notes go straight to the model, are held as
 * unverified, are refused by `direct`, or cannot bind to one destination
 * in a chain would be a declaration about a route that never runs.
 *
 * Only when the local route is the real one: with `--download-voice-model`
 * the consent is recorded in config (`audio.provisionModel`), the model is
 * downloaded now and the real transcription chain is smoked; without it,
 * nothing is downloaded and the missing pieces are named with the flag that
 * fixes the model part.
 */
async function dichiaraVoce(home: string, id: string, deps: SurfaceEnableDeps): Promise<void> {
  // Voice notes are wired only into Telegram ingest; Discord attachments
  // never reach `voceFor`. Say so instead of preparing a model for a
  // surface that cannot use it.
  if (id !== 'telegram') {
    process.stdout.write(
      `note vocali: su ${id} non sono ancora ascoltate (solo telegram le trascrive o le manda al modello); nessun modello scaricato\n`,
    );
    return;
  }
  let config = loadConfig(home);
  const audio = config.audio;
  const modello = audio?.whisperModel ?? paths(home).whisperModel;
  const mode = audio?.mode ?? 'auto';
  const chained = (config.fallbacks?.main?.length ?? 0) > 0;
  if (deps.downloadVoiceModel === true && audio?.provisionModel !== true) {
    config = { ...config, audio: { ...audio, provisionModel: true } };
    saveConfig(config, home);
  }
  const consent = config.audio?.provisionModel === true;
  const consensoNonUsato =
    deps.downloadVoiceModel === true
      ? ' Consenso al modello registrato, ma non scaricato: questa rotta non lo usa.'
      : '';
  if (mode === 'local') {
    if (chained) {
      process.stdout.write(
        `note vocali: audio.mode è "local" ma con più destinazioni la trascrizione in casa è sospesa ` +
          `(non si può vincolare al modello selezionato): il vocale resta senza invio né trascrizione.${consensoNonUsato}\n` +
          `  → una sola destinazione, oppure un modello che accetta audio con audio.mode "auto" o "direct"\n`,
      );
      return;
    }
  } else {
    const { accepted, nomeModello } = await capacitaAudio(config, home, chained, deps);
    if (accepted === true) {
      if (mode === 'direct' || chained) {
        process.stdout.write(
          `note vocali: ${nomeModello} accetta audio, le note vocali vanno al modello` +
            `${mode === 'direct' ? ' (audio.mode è "direct")' : ''}.${consensoNonUsato}\n`,
        );
        return;
      }
      // auto, single destination: a voice file the provider cannot load
      // (format/size) falls back to local transcription, so prepare and
      // smoke that route too instead of declaring it unused.
      process.stdout.write(
        `note vocali: ${nomeModello} accetta audio, le note vocali vanno al modello; ` +
          `se un file non è inviabile, trascrivo in casa:\n`,
      );
    } else if (accepted === undefined) {
      process.stdout.write(
        `note vocali: capacità audio di ${nomeModello} non verificata: il vocale resta senza invio né trascrizione.${consensoNonUsato}\n` +
          `  → verifica la destinazione, oppure dichiara audio.mode: "local" in config.json per trascrivere sempre in casa\n`,
      );
      return;
    }
    if (mode === 'direct') {
      process.stdout.write(
        `note vocali: audio.mode è "direct" ma ${nomeModello} non accetta audio: il vocale resta senza invio né trascrizione.${consensoNonUsato}\n` +
          `  → dichiara audio.mode: "auto" o "local" in config.json per la trascrizione in casa\n`,
      );
      return;
    }
    if (chained) {
      process.stdout.write(
        `note vocali: ${nomeModello} non accetta audio e con più destinazioni la trascrizione in casa è sospesa ` +
          `(non si può vincolare al modello selezionato): il vocale resta senza invio né trascrizione.${consensoNonUsato}\n` +
          `  → usa un modello che accetta audio o una sola destinazione per la trascrizione locale\n`,
      );
      return;
    }
  }
  // The local route is the real one from here: provision, prerequisites, smoke.
  if (consent) {
    const esito = await assicuraModello(modello, {
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    });
    if (esito.esito === 'fallito') {
      process.stdout.write(
        `note vocali: consenso al modello registrato, ma il download non è riuscito (${esito.why}); ` +
          `verrà riprovato al primo vocale che ne ha bisogno\n`,
      );
      return;
    }
    process.stdout.write(
      esito.esito === 'scaricato'
        ? `note vocali: modello whisper scaricato (${Math.round(esito.byte / 1024 / 1024)} MiB) in ${modello}\n`
        : `note vocali: modello whisper già presente in ${modello}\n`,
    );
  }
  const prerequisiti = prerequisitiTrascrizione({
    whisperModel: modello,
    ...(audio?.whisperBin === undefined ? {} : { whisperBin: audio.whisperBin }),
    ...(audio?.ffmpegBin === undefined ? {} : { ffmpegBin: audio.ffmpegBin }),
  });
  const mancanti = prerequisiti.filter((x) => !x.ok);
  if (mancanti.length > 0) {
    process.stdout.write(
      `note vocali: trascrizione in casa non pronta — ${mancanti.map((x) => (x.ok ? '' : x.why)).join(' · ')}\n` +
        mancanti.map((x) => (x.ok ? '' : `  → ${x.rimedio}\n`)).join('') +
        (consent
          ? ''
          : '  → oppure: muffin surface enable telegram --download-voice-model (scarica il modello ~142 MiB, consenso registrato)\n'),
    );
    return;
  }
  const smokeDeps = {
    whisperModel: modello,
    ...(audio?.whisperBin === undefined ? {} : { whisperBin: audio.whisperBin }),
    ...(audio?.ffmpegBin === undefined ? {} : { ffmpegBin: audio.ffmpegBin }),
    ...(deps.run === undefined ? {} : { run: deps.run }),
  };
  let smoke = await smokeTrascrizione(smokeDeps);
  // A plausible-looking model whisper cannot load is corrupt past the gate.
  // With recorded consent, replace it once and smoke again instead of
  // declaring failure over a file consent already authorizes replacing.
  if (!smoke.ok && smoke.stage === 'whisper' && consent) {
    const sostituito = await assicuraModello(modello, {
      sostituisci: true,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    });
    if (sostituito.esito === 'scaricato') {
      process.stdout.write(
        `note vocali: la prova falliva sul modello presente, sostituito con uno nuovo (${Math.round(sostituito.byte / 1024 / 1024)} MiB)\n`,
      );
      smoke = await smokeTrascrizione(smokeDeps);
    } else if (sostituito.esito === 'fallito') {
      process.stdout.write(
        `note vocali: la prova di trascrizione fallisce (${smoke.why}) e la sostituzione del modello non è riuscita (${sostituito.why})\n` +
          `  → ${smoke.rimedio ?? 'muffin surface enable telegram --download-voice-model'}\n`,
      );
      return;
    }
  }
  process.stdout.write(
    smoke.ok
      ? `note vocali: trascrizione in casa pronta (prova riuscita: ffmpeg ${Math.round(smoke.timings.ffmpegMs ?? 0)}ms · whisper ${Math.round(smoke.timings.whisperMs ?? 0)}ms)\n`
      : `note vocali: i pezzi ci sono ma la prova di trascrizione fallisce: ${smoke.why}${smoke.rimedio === undefined ? '' : `\n  → ${smoke.rimedio}`}\n`,
  );
}

/**
 * Measured audio capability of the live destination, for the enable-time
 * declaration. Chained destinations resolve through the real provider chain
 * (as `doctor` does); any failure to resolve is `undefined` — unverified,
 * never guessed.
 */
async function capacitaAudio(
  config: Config,
  home: string,
  chained: boolean,
  deps: SurfaceEnableDeps,
): Promise<{ accepted: boolean | undefined; nomeModello: string }> {
  if (deps.accettaAudio !== undefined)
    return { accepted: await deps.accettaAudio(), nomeModello: config.models.main };
  try {
    const target = voiceTarget(
      config,
      chained
        ? configuredProvider(config, home, undefined, 'main', { persistChainState: true })
        : undefined,
    );
    const { accepted } = await configuredAudio(target, home);
    return { accepted, nomeModello: target?.model ?? config.models.main };
  } catch {
    return { accepted: undefined, nomeModello: config.models.main };
  }
}

async function enableTelegram(
  home: string,
  ownerFlag?: string,
  apiBaseFlag?: string,
  promptSecret?: ((question: string) => Promise<string | undefined>) | undefined,
): Promise<number> {
  let token: string;
  try {
    token = readSecret('secret://telegram_token', home);
  } catch (error) {
    if (!promptSecret) {
      process.stderr.write(`${(error as ConfigError).message}\n`);
      process.stderr.write(`  → ${secretStoreHint('telegram_token')}\n`);
      return 78;
    }
    const entered = await promptSecret('Token Telegram (nascosto — da @BotFather): ');
    if (!entered) {
      process.stderr.write('Telegram non abilitata: manca il token.\n');
      return 78;
    }
    writeAuthoritativeSecret('telegram_token', entered, home);
    token = entered;
  }

  const config = loadConfig(home);
  // `--api-base` wins over what is stored, and what is stored wins over
  // Telegram's own host — the ordinary precedence for a flag that overrides
  // configuration. A self-hosted Bot API server is a documented deployment
  // (core.telegram.org/bots/api), so this is a real knob, not a test hook.
  const apiBase = apiBaseFlag ?? config.surfaces.telegram?.apiBase;

  // Against the real server, now: a bad token should fail here, in the command
  // whose job is configuration, not tonight when the surface tries to connect.
  const api = apiBase === undefined ? new TelegramApi(token) : new TelegramApi(token, apiBase);
  const me = await api.getMe();

  let ownerChatId = config.surfaces.telegram?.ownerChatId;
  let ownerUserId = config.surfaces.telegram?.ownerUserId;

  if (ownerFlag !== undefined) {
    const parsed = Number(ownerFlag);
    if (!Number.isInteger(parsed) || parsed === 0) {
      // A *user* id now, not a chat id: the escape hatch for someone who
      // already knows theirs and does not want the round trip.
      process.stderr.write(`--owner deve essere una user id numerica\n`);
      return 78;
    }
    ownerUserId = parsed;
    ownerChatId = parsed; // in a private chat the two coincide
  }

  /**
   * Pairing, not election.
   *
   * This used to make the owner whoever had messaged the bot first — and the
   * bot's username is discoverable, so you only had to arrive before the owner
   * did. A code printed here and echoed to the bot binds "whoever holds this
   * machine" to "whoever holds that account", which is a claim nothing else in
   * the system can make. Ten minutes, one use, five wrong guesses and it burns.
   */
  let pairing = config.surfaces.telegram?.pairing;
  if (ownerUserId === undefined) {
    const code = generatePairingCode();
    pairing = startPairing(code, new Date());
    // The one secret in this system deliberately shown to a human: the file
    // gets the digest, the plaintext exists only on this screen.
    process.stderr.write(`\n  @${me.username ?? me.id} è raggiungibile.\n\n`);
    process.stderr.write(`  Mandagli questo codice dal tuo account, entro 10 minuti:\n\n`);
    process.stderr.write(`      ${code}\n\n`);
    process.stderr.write(`  Fino ad allora nessuno è l'owner — chi scrive è uno sconosciuto.\n\n`);
  }

  const next = {
    ...config,
    surfaces: {
      ...config.surfaces,
      enabled: config.surfaces.enabled.includes('telegram')
        ? config.surfaces.enabled
        : [...config.surfaces.enabled, 'telegram'],
      // All three, or the code printed above would be generated and thrown
      // away — the message on screen promising a pairing that nothing stored.
      telegram: {
        ...(ownerUserId === undefined ? {} : { ownerUserId }),
        ...(ownerChatId === undefined ? {} : { ownerChatId }),
        ...(pairing === undefined ? {} : { pairing }),
        ...(apiBase === undefined ? {} : { apiBase }),
      },
    },
  };
  saveConfig(next, home);
  // Il legame, quando c'è già, va sotto il sigillo qui: questo comando è la
  // porta che l'owner digita, ed è anche il rimedio che `muffin doctor`
  // nomina per una casa legacy — legame in `config.json` e sigillo che non ne
  // sa niente. Senza owner (pairing in corso) non c'è ancora niente da
  // sigillare: lo farà `savePairing` quando il codice torna indietro.
  if (ownerUserId !== undefined) {
    sealOwnerBinding(
      home,
      { telegram: { userId: ownerUserId, chatId: ownerChatId ?? ownerUserId } },
      { out: (riga) => process.stdout.write(`${riga}\n`) },
    );
  }
  process.stdout.write(`telegram abilitata: @${me.username ?? me.id}, owner ${ownerChatId}\n`);
  process.stdout.write(`si connette al prossimo \`muffin\`\n`);
  ricordaLaPredefinita(home, 'telegram');
  return 0;
}

/**
 * Same shape as `enableTelegram`, one real difference: there is no chat id to
 * derive alongside the user id. A Discord DM channel is its own id, resolved
 * lazily through `openDm` (`connectors/discord/surface.ts`) rather than stored
 * — Telegram's `ownerChatId` exists because a private chat id and a user id
 * happen to coincide there and Telegram hands it over for free; Discord hands
 * over neither for free, and inventing a stored "owner channel id" would be a
 * second cache to keep in sync with something `openDm` already keeps current.
 *
 * **The onboarding step this cannot skip, stated so it is not discovered the
 * hard way**: Discord does not offer a public "message this bot" search the
 * way opening a Telegram chat by username does. The realistic path — not
 * verified live against a real application, since this slice runs with no
 * Discord token (see the brief) — is inviting the bot to a server the owner
 * controls via an OAuth2 URL with the `bot` scope and no permissions, then
 * DMing it there; printed below so the step is not silently assumed.
 */
async function enableDiscord(home: string, ownerFlag?: string): Promise<number> {
  let token: string;
  try {
    token = readSecret('secret://discord_token', home);
  } catch (error) {
    process.stderr.write(`${(error as ConfigError).message}\n`);
    process.stderr.write(
      `  → crea un'app su discord.com/developers/applications, prendi il token del bot, poi:\n    ${secretStoreHint('discord_token')}\n`,
    );
    return 78;
  }

  const api = new DiscordApi(token);
  const me = await api.me();

  const config = loadConfig(home);
  let ownerUserId = config.surfaces.discord?.ownerUserId;

  if (ownerFlag !== undefined) {
    if (!/^[0-9]{5,25}$/.test(ownerFlag)) {
      process.stderr.write(`--owner deve essere uno snowflake Discord (solo cifre)\n`);
      return 78;
    }
    ownerUserId = ownerFlag;
  }

  let pairing = config.surfaces.discord?.pairing;
  if (ownerUserId === undefined) {
    const code = generatePairingCode();
    pairing = startPairing(code, new Date());
    process.stderr.write(`\n  @${me.username} (${me.id}) è raggiungibile.\n\n`);
    process.stderr.write(
      `  Se non l'hai già fatto: invitalo su un server che controlli —\n` +
        `  https://discord.com/oauth2/authorize?client_id=${me.id}&scope=bot&permissions=0\n` +
        `  — poi mandagli questo codice in DM, entro 10 minuti:\n\n`,
    );
    process.stderr.write(`      ${code}\n\n`);
    process.stderr.write(`  Fino ad allora nessuno è l'owner — chi scrive è uno sconosciuto.\n\n`);
  }

  const next = {
    ...config,
    surfaces: {
      ...config.surfaces,
      enabled: config.surfaces.enabled.includes('discord')
        ? config.surfaces.enabled
        : [...config.surfaces.enabled, 'discord'],
      discord: {
        ...(ownerUserId === undefined ? {} : { ownerUserId }),
        ...(pairing === undefined ? {} : { pairing }),
      },
    },
  };
  saveConfig(next, home);
  // Stessa ragione di `enableTelegram`.
  if (ownerUserId !== undefined) {
    sealOwnerBinding(
      home,
      { discord: { userId: ownerUserId } },
      { out: (riga) => process.stdout.write(`${riga}\n`) },
    );
  }
  process.stdout.write(
    `discord abilitata: @${me.username} (${me.id})${ownerUserId ? `, owner ${ownerUserId}` : ''}\n`,
  );
  process.stdout.write(`si connette al prossimo \`muffin\`\n`);
  ricordaLaPredefinita(home, 'discord');
  return 0;
}
/**
 * Detto, mai fatto di nascosto.
 *
 * `enable` non sposta `surfaces.default` — spostarlo sarebbe un effetto che
 * l'owner non ha chiesto sul verbo che sta usando per altro — ma tacere e'
 * come si e' arrivati a un'installazione con Telegram acceso e i messaggi non
 * richiesti diretti al terminale. Una riga, con il comando esatto.
 */
function ricordaLaPredefinita(home: string, id: string): void {
  const config = loadConfig(home);
  if (config.surfaces.default === id) return;
  process.stdout.write(
    `ciò che Muffin dice di sua iniziativa continua ad andare su "${config.surfaces.default}"\n` +
      `  → muffin surface default ${id}\n`,
  );
}

export function cmdSurfaceDisable(home: string, id: string): number {
  if (id === 'cli') {
    // L0-1: the CLI is the surface of last resort and cannot be turned off.
    process.stderr.write(`la CLI non si disabilita: è la superficie di ultima istanza\n`);
    return 78;
  }
  const config = loadConfig(home);
  if (!config.surfaces.enabled.includes(id)) {
    process.stderr.write(`${id} non è abilitata\n`);
    return 1;
  }
  // Spegnere la superficie predefinita la riporta a `cli`, e lo dice. Lasciarla
  // puntata a una superficie ora spenta era uno stato che nessun comando poteva
  // produrre di proposito: `reachesOwner` avrebbe risposto «sì» (non è `cli`) e
  // la consegna sarebbe tornata `{ delivered: false }` a ogni giro, con
  // l'impegno dovuto per sempre e nessuna riga che nominasse la causa.
  const eraPredefinita = config.surfaces.default === id;
  saveConfig(
    {
      ...config,
      surfaces: {
        ...config.surfaces,
        enabled: config.surfaces.enabled.filter((s) => s !== id),
        ...(eraPredefinita ? { default: 'cli' } : {}),
      },
    },
    home,
  );
  process.stdout.write(`${id} disabilitata\n`);
  if (eraPredefinita) {
    process.stdout.write(
      `  era la superficie predefinita: torna a cli\n` +
        `  → muffin surface default <id> per mandarla altrove\n`,
    );
  }
  return 0;
}

/**
 * A gateway log line carries its time.
 *
 * `gateway.err` recorded only failures and never dated them: it said *how
 * many* times Telegram polling failed, never *for how long* — and deducing a
 * duration from that file cost nineteen hours of misdiagnosis once (handoff,
 * 2026-08-30). One prefix, one place, for every surface that logs here.
 */
export function rigaDiLog(line: string): void {
  process.stderr.write(`\r${rigaDatata(line)}\n`);
}

/**
 * Dove va la riga è del chiamante; **quando è successo** no.
 *
 * Il prefisso sta qui e non nei due scrittori, o il REPL — che dal 03/09/2026
 * scrive le stesse righe passando dal togli/scrivi/rimetti della casella
 * (`makeReplLog`) — avrebbe la sua idea del formato, e la data sarebbe una
 * cosa che una delle due destinazioni può dimenticare. È esattamente il modo
 * in cui `gateway.err` è finito senza date.
 */
export function rigaDatata(line: string): string {
  return `${new Date().toISOString()} ${line}`;
}

/** Dove finisce una riga di log di superficie: stderr, o la regione sopra la casella. */
export type SinkDiLog = (line: string) => void;

/**
 * The production voice reader. Routing is measured on the provider catalogue
 * (authenticated probe) unless the owner declared `audio.mode`; the whisper
 * model downloads on first need only with recorded consent
 * (`audio.provisionModel`, written by `surface enable --download-voice-model`).
 * Every outcome is recorded content-free for `doctor` (`voice-last.json`).
 * An unverified route keeps the note in the vault.
 */
export function voceFor(runtime: Runtime, home: string): VoiceReader {
  return async (percorso, retainPrivateHistory, opts) => {
    const audio = runtime.config.audio;
    const modello = audio?.whisperModel ?? paths(home).whisperModel;
    const mode = audio?.mode ?? 'auto';
    // Attachment intake runs before runTurn, including while the execution lane is busy.
    // Use the same live model refresh and chain order as the turn itself.
    const current = () => {
      runtime.deps.prepareTurn?.();
      return voiceTarget(runtime.config, runtime.deps.provider);
    };
    // In local mode there is no catalogue question to ask: the transcript is
    // bound to the live destination exactly as in auto mode.
    const capability =
      mode === 'local'
        ? (() => {
            const target = current();
            return {
              accepted: false as boolean | undefined,
              destination: target === undefined ? undefined : audioDestination(target),
            };
          })()
        : await configuredAudio(current(), home);
    // A catalogue request can outlive a model switch. Never start a local reader
    // or load original bytes on the strength of a different destination.
    const live = current();
    const verified = live !== undefined && audioDestination(live) === capability.destination;
    const chained = (runtime.config.fallbacks?.main?.length ?? 0) > 0;
    const result = await decidiVoce(percorso, {
      carica: loadAudio,
      misuraAudio: async () => (verified ? capability.accepted : undefined),
      // Local mode skips the catalogue, not the destination binding: a switch
      // between the two reads above refuses instead of transcribing onto a
      // stale destination.
      destinationVerified: verified,
      mode,
      directOnly: chained,
      whisperModel: modello,
      provisiona: audio?.provisionModel === true,
      ...(opts?.durationSeconds === undefined ? {} : { durationSeconds: opts.durationSeconds }),
      retainPrivateHistory: retainPrivateHistory === true && audio?.whisperModel !== undefined,
      ...(audio?.whisperBin === undefined ? {} : { whisperBin: audio.whisperBin }),
      ...(audio?.ffmpegBin === undefined ? {} : { ffmpegBin: audio.ffmpegBin }),
    });
    recordVoiceOutcome(home, {
      at: new Date().toISOString(),
      outcome:
        result.modo === 'ascolta' ? 'direct' : result.modo === 'trascritto' ? 'local' : 'failed',
      ...(opts?.durationSeconds === undefined ? {} : { durationSeconds: opts.durationSeconds }),
      timings: result.timings ?? {},
    });
    if (result.modo === 'no' || capability.destination === undefined) return result;
    if (result.modo === 'trascritto') return { ...result, destination: capability.destination };
    return { ...result, blocco: { ...result.blocco, destination: capability.destination } };
  };
}

/**
 * The production voice-out port (#1319). Config is read live at each call,
 * like `voceFor`: declaring `audio.tts` in config.json turns speaking on
 * without a restart, removing it turns it off. Absent `audio.tts` means
 * off (declared in doctor); present but incomplete synthesizes into the
 * declared refusal, which the connector says beside the text. Every
 * outcome is recorded content-free for doctor (`voice-out-last.json`).
 */
export function voceUscitaFor(runtime: Runtime, home: string): VoiceOut {
  return {
    configurata: () => runtime.config.audio?.tts !== undefined,
    sintetizza: (testoParlato) => {
      const audio = runtime.config.audio;
      const tts = audio?.tts;
      return sintetizza(testoParlato, {
        ...(tts?.piperModel === undefined ? {} : { piperModel: tts.piperModel }),
        ...(tts?.piperBin === undefined ? {} : { piperBin: tts.piperBin }),
        ...(tts?.speaker === undefined ? {} : { speaker: tts.speaker }),
        ...(audio?.ffmpegBin === undefined ? {} : { ffmpegBin: audio.ffmpegBin }),
      });
    },
    registra: (esito) => {
      recordVoiceOutOutcome(home, { at: new Date().toISOString(), ...esito });
    },
  };
}

/**
 * Come questa installazione tratta le immagini che il modello non vede.
 *
 * Gemella di `voceFor`: la decisione la prende `decidiVista` misurando la
 * vista sul provider, e la descrizione — l'unica parte che costa una chiamata,
 * a tetto piccolo — passa dalla corsia leggera, che la fattura come tutto il
 * resto che fa. Il connettore riceve la funzione già decisa, come `voce`.
 */
export function vistaFor(runtime: Runtime): (percorso: string) => Promise<Vista> {
  return (percorso) => {
    // Snapshot all lane inputs at call start: a config refresh can replace the
    // light provider between calls, while an image already being described
    // stays on the route it began with.
    const leggera = runtime.config.models.light;
    const lightProvider = runtime.light.provider;
    const baseUrl = inferenceProvider(runtime.config, 'main').baseUrl;
    const lightBaseUrl = inferenceProvider(runtime.config, 'light').baseUrl;
    return decidiVista(percorso, {
      baseUrl,
      lightBaseUrl,
      mainModel: runtime.config.models.main,
      lightModel: leggera,
      carica: loadImage,
      misuraVista: immagineAccettata,
      descrivi: async (immagine) => {
        const esito = await lightProvider.chat({
          model: leggera,
          system: [{ type: 'text', text: 'Descrivi immagini con precisione, in italiano.' }],
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: 'Descrivi con precisione cosa mostra questa immagine. Solo la descrizione, niente altro.',
                },
                immagine,
              ],
            },
          ],
          maxOutputTokens: 400,
          stream: false,
        });
        if (esito.text === null || esito.text.trim() === '')
          throw new Error('il modello leggero non ha risposto alla descrizione');
        return esito.text;
      },
    });
  };
}

/**
 * I comandi della CLI, eseguibili da Telegram.
 *
 * L'owner l'ha chiesto con una parola sola: «tutti i / commands che abbiamo
 * nella CLI dobbiamo riportarli su telegram, SEMPRE». Il "sempre" non regge
 * copiandoli — regge perché `agent/comandi.ts` è l'unico posto dove sono
 * scritti, e qui si costruisce soltanto il **contesto** che quel modulo non
 * può avere: la config di questa home, il conto, il profilo caricato.
 *
 * Le tre differenze fra le due superfici, e perché stanno qui e non lì:
 *
 * - **`/exit`** non esiste. Su Telegram non c'è nessun processo da chiudere,
 *   e `puoiUscire: false` lo toglie sia dall'aiuto sia dal menu.
 * - **`/new`** non apre un id nuovo. L'id di sessione lo decide la chat
 *   (`telegram:<chatId>`), quindi «una conversazione nuova» è `rotate`: il
 *   file viene messo da parte e la stessa chat riparte vuota. Il messaggio lo
 *   dice esplicitamente, perché qui la storia resta visibile scorrendo in su
 *   — e la cosa peggiore sarebbe che l'owner rilegga uno scambio che Muffin
 *   non ha più.
 * - **Un comando che non esiste** riceve l'aiuto invece di finire al modello.
 *   Su Telegram lo slash è un gesto: apre il menu, non capita per sbaglio a
 *   inizio frase come un percorso in un terminale.
 *
 * `runtime.config` viene riscritta in memoria dopo `/model` e `/think` per lo
 * stesso motivo per cui lo fa il REPL: senza, il turno dopo continuerebbe a
 * leggere la config di prima, e la manopola sembrerebbe non aver fatto niente.
 */
function spawnDetached(
  home: string,
  args: string[],
  onLaunchFailure?: (reason: string) => void,
): void {
  // Outcome is logged, never silent: system-commands.log in the home.
  // On systemd the child must leave the gateway cgroup (KillMode=mixed
  // would SIGKILL it when the main process exits): transient user unit.
  const log = join(home, 'system-commands.log');
  appendFileSync(log, `\n[${new Date().toISOString()}] muffin ${args.join(' ')}\n`);
  writeFileSync(join(home, 'system-command.inflight'), String(Date.now()));
  const env = { ...process.env, MUFFIN_HOME: home };
  const launcher = process.argv[1] ?? '';
  const useSystemd = process.platform === 'linux' && process.env.XDG_RUNTIME_DIR !== undefined;
  const child = useSystemd
    ? spawn(
        'systemd-run',
        [
          '--user',
          '--collect',
          `--unit=muffin-system-${Date.now()}`,
          `--property=StandardOutput=append:${log}`,
          `--property=StandardError=append:${log}`,
          `--setenv=MUFFIN_HOME=${home}`,
          `--setenv=PATH=${process.env.PATH ?? ''}`,
          `--setenv=HOME=${process.env.HOME ?? ''}`,
          `--property=ExecStopPost=/bin/rm -f ${join(home, 'system-command.inflight')}`,
          process.execPath,
          launcher,
          ...args,
        ],
        { detached: true, stdio: ['ignore', 'ignore', 'pipe'], env },
      )
    : spawn(process.execPath, [launcher, ...args], {
        detached: true,
        stdio: ['ignore', openSync(log, 'a'), openSync(log, 'a')],
        env,
      });
  child.stderr?.on('data', (d) => appendFileSync(log, String(d)));
  child.on('error', (e) => {
    appendFileSync(log, `spawn error: ${e.message}\n`);
    rmSync(join(home, 'system-command.inflight'), { force: true });
    onLaunchFailure?.(`non sono riuscito ad avviare il processo: ${e.message}`);
  });
  if (useSystemd) {
    // systemd-run exits after starting the transient unit: non-zero =
    // launch failed, release the interlock and say so in the log.
    child.on('exit', (code) => {
      if (code !== 0 && code !== null) {
        appendFileSync(log, `systemd-run exit ${code}: lancio fallito\n`);
        rmSync(join(home, 'system-command.inflight'), { force: true });
        onLaunchFailure?.(`il lancio fuori dal gateway è fallito (codice ${code})`);
      }
    });
  } else {
    child.on('exit', (code) => {
      rmSync(join(home, 'system-command.inflight'), { force: true });
      if (code !== 0 && code !== null)
        onLaunchFailure?.(`il processo è uscito con codice ${code} senza confermare l’esito`);
    });
  }
  child.unref();
}

/**
 * Boot wiring for the live status message (#1333): only the gateway
 * process resumes and watches it; a REPL/observe window sharing the home
 * must not double-edit or close it on its own boot.
 */
export function startSystemStatusOnBoot(
  reporter: Pick<SystemStatusReporter, 'resumeOnBoot' | 'startWatching'>,
  isGateway: boolean,
  versionAfter?: string,
): void {
  if (!isGateway) return;
  void reporter.resumeOnBoot(versionAfter).catch(() => {});
  reporter.startWatching();
}

export function comandiPerTelegram(
  runtime: Runtime,
  home: string,
  statusReporter?: SystemStatusReporter,
  spawnFn: typeof spawnDetached = spawnDetached,
): NonNullable<ConnectorDeps['comandi']> {
  // Commodity C2 (#1312): one pending confirmation per runtime, bound to
  // the previewed SHA. Execution is a detached child of this same
  // launcher, outside the gateway process, so restart/update survive it.
  const sistema: import('../agent/comandi.js').SistemaComandi = {
    // Preview runs in an async child: runUpdate is spawnSync with git
    // fetch, and must never freeze the gateway event loop.
    anteprimaAggiornamento: () =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [process.argv[1] ?? '', 'update', '--channel', 'dev', '--dry-run'],
          { env: { ...process.env, MUFFIN_HOME: home } },
        );
        let out = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
        child.stdout.on('data', (d) => (out = (out + d).slice(-20_000)));
        child.stderr.on('data', (d) => (out = (out + d).slice(-20_000)));
        child.on('error', (e) =>
          resolve({ ok: false as const, testo: `anteprima fallita: ${e.message}` }),
        );
        child.on('close', (code) => {
          clearTimeout(timer);
          const sha = /--expect-sha ([0-9a-f]{40,64})/.exec(out)?.[1];
          if (code !== 0 || sha === undefined)
            return resolve({ ok: false as const, testo: out.trim() || 'anteprima non riuscita.' });
          if (/già aggiornato|build precedente/.test(out))
            return resolve({
              ok: false as const,
              testo: 'già aggiornato sul canale dev: niente da fare.',
            });
          const dettaglio =
            out
              .split('\n')
              .find((l) => l.includes('dietro di'))
              ?.trim() ?? 'anteprima pronta.';
          resolve({ ok: true as const, canale: 'dev', sha, dettaglio });
        });
      }),
    inCorso: () => systemCommandBusy(home),
    // #1333: open the one live status message before spawning, so the
    // detached process and the next gateway resume the same message.
    // '' = status message sent, no second reply; a declared fallback
    // text when the status message itself could not be sent.
    riavvia: async (chatId) => {
      const versionBefore =
        readInstalledBuildSha(dirname(fileURLToPath(import.meta.url))) ?? undefined;
      const begun =
        statusReporter !== undefined && chatId !== undefined
          ? await statusReporter.begin('restart', chatId, { versionBefore })
          : { sent: false };
      if (begun.refused === true)
        return 'un aggiornamento/riavvio è già in corso: aspetta che finisca.';
      spawnFn(home, ['gateway', 'restart'], (reason) => {
        void statusReporter?.advance(
          'failed',
          { reason, remedy: 'riprova con /riavvia, o controlla con `muffin gateway status`' },
          { kind: 'restart' },
        );
      });
      return begun.sent
        ? ''
        : 'riavvio avviato. Non sono riuscito a mandare il messaggio di stato live: ' +
            'l’esito ti arriverà come nuovo messaggio.';
    },
    aggiorna: async (sha, chatId) => {
      const versionBefore =
        readInstalledBuildSha(dirname(fileURLToPath(import.meta.url))) ?? undefined;
      const begun =
        statusReporter !== undefined && chatId !== undefined
          ? await statusReporter.begin('update', chatId, {
              versionBefore,
              targetVersion: sha,
            })
          : { sent: false };
      if (begun.refused === true)
        return 'un aggiornamento/riavvio è già in corso: aspetta che finisca.';
      spawnFn(home, ['update', '--channel', 'dev', '--expect-sha', sha, '--yes'], (reason) => {
        void statusReporter?.advance(
          'failed',
          { reason, remedy: 'riprova con /aggiorna, o controlla con `muffin gateway status`' },
          { kind: 'update', targetVersion: sha },
        );
      });
      return begun.sent
        ? ''
        : `aggiornamento a dev ${sha.slice(0, 12)} avviato. Non sono riuscito a mandare ` +
            'il messaggio di stato live: l’esito ti arriverà come nuovo messaggio.';
    },
  };
  return async (riga, sessionId, controlli, _owner, _threadId, chatId) => {
    const esito = await eseguiComando(riga, {
      home,
      // Le leve sul turno vivo le tiene il connettore, che sa quale chat è
      // (ADR-0054); qui passano e basta.
      controlli,
      config: runtime.config,
      onConfig: (next) => {
        Object.assign(runtime.config, next);
      },
      profilo: { name: runtime.deps.profile.name, thinking: runtime.deps.profile.thinking },
      onThinking: (t) => {
        runtime.deps.profile.thinking = t;
      },
      budget: runtime.budget,
      sessionId,
      coding: {
        list: (sid: string) => runtime.codingSessionGrants.list(sid),
        revoke: (sid: string) => runtime.codingSessionGrants.revoke(sid),
      },
      // Telegram non ha una riga di stato né un footer dove metterli: il
      // livello di dettaglio parte da quello normale a ogni avvio, e `/debug`
      // qui cambia soltanto cosa risponde il comando stesso. Vedi
      // `agent/comandi.ts`.
      verbosity: 'normale',
      puoiUscire: false,
      model: (argv, out) => cmdModel(home, argv, { out }),
      sistema,
      ...(chatId === undefined ? {} : { chatId }),
      // /debug (#1325): live dispatch facts + offline doctor. The
      // connector gates this to the owner DM before it can run;
      // doctor details are check names/details/remedies only — the
      // same lines `muffin doctor` prints, no secrets by construction.
      debug: async (dettaglio) => {
        let doctor: Awaited<ReturnType<typeof runDoctor>>['checks'] | undefined;
        try {
          doctor = (await runDoctor(home)).checks;
        } catch {
          doctor = undefined;
        }
        // Chain snapshots from a fresh config read + this home (#1342):
        // the report names the next link's model and, in dettaglio, every
        // link/cooldown/last error. A config that will not load degrades
        // to the dispatch facts alone, never to a dead /debug.
        let chains: ReturnType<typeof chainSnapshot>[] | undefined;
        try {
          const fresh = loadConfig(home);
          chains = [chainSnapshot(fresh, 'main', home), chainSnapshot(fresh, 'light', home)];
        } catch {
          chains = undefined;
        }
        return renderDebugReport(
          {
            model: runtime.deps.model,
            providerKind: runtime.deps.runtimeInfo?.providerKind,
            providerBaseUrl: runtime.deps.runtimeInfo?.providerBaseUrl,
            lightModel: runtime.deps.runtimeInfo?.lightModel,
            last: runtime.deps.turnTiming?.last(),
            totals: runtime.deps.turnTiming?.totals(),
            doctor,
            safeMode: runtime.safeMode?.reason ?? null,
            chains,
          },
          dettaglio,
        );
      },
    });
    if (esito.sconosciuto === true) return { testo: `comando sconosciuto.\n${aiuto(false)}` };
    if (esito.nuovaSessione === true) {
      // Stessa semantica del REPL qui sopra: rotazione del transcript quando
      // c'è, generazione sempre avanti — anche a transcript assente, perché
      // è l'intento `/new` a chiudere la conversazione, non il file.
      const archivio = runtime.deps.sessions.newConversation(runtime.deps.sessions.open(sessionId));
      return {
        testo:
          archivio === null
            ? "non c'era niente da archiviare: la conversazione era già nuova."
            : `${esito.testo}\nQui sopra resta scritto, ma per me quella conversazione è chiusa.`,
      };
    }
    return { testo: esito.testo };
  };
}

/** Expiry or revocation blocks a new send. It cannot revoke an earlier effect. */
function interruptedTelegramRoutine(
  journal: TelegramDeliveryStore,
  record: TurnRecord,
): TelegramDeliveryOutcome | undefined {
  const outcome = journal.recordedOutcome(record.id, record.leaseIndex);
  if (outcome !== undefined) return outcome;
  const parts = journal.parts(record.id, record.leaseIndex);
  if (parts.some((part) => part.status === 'attempting')) return 'deferred';
  if (
    parts.some((part) => part.status === 'sent' || part.status === 'possibly_sent') ||
    record.replyTo?.scheduledDeliveryVersion !== SCHEDULED_DELIVERY_VERSION
  )
    return 'possibly_sent';
  return undefined;
}

/**
 * Connects every enabled surface, inside this process.
 *
 * Called by the REPL and by headless serve alike. Returns the stops, a line per
 * surface for the prompt — including the surface that *should* be up and is
 * not, because a surface silently missing is how "Muffin non risponde su
 * Telegram" becomes a mystery instead of a line of output — and **the registry**,
 * which is what anything wanting to *send* now asks.
 *
 * The registry is the half that was missing. Delivery used to be three
 * hand-rolled `Deliver` functions, one per caller, each with its own opinion
 * about which channels were real; two of the three said "consegna remota da
 * cablare" for everything that was not the terminal, so a job targeting Telegram
 * never arrived even on a home where Telegram was connected and answering
 * messages a metre away. The connector and the delivery path did not know about
 * each other. Now they are built together, here, from the same token.
 */
export function connectSurfaces(
  runtime: Runtime,
  home: string,
  /**
   * La ModelLane dell'execution owner di questo processo (#533).
   *
   * Terzo parametro e obbligatorio — prima degli opzionali — perché
   * dimenticarla deve essere un errore di compilazione, non un default che
   * esegue turni in arrivo fuori dalla corsia unica della Home. Il gateway
   * passa la sua condivisa; il REPL la sua (usata dai turni in arrivo solo
   * quando un gateway c'è o dietro l'hatch — senza gateway e senza hatch
   * nessun polling parte, ADR-0103).
   */
  lane: ModelLane,
  /**
   * Where the CLI surface writes. The REPL has to reprint its prompt after, and
   * a gateway's stdout is the journal — so the destination is the caller's, and
   * only the decision to *have* a CLI surface is made here (L0-1: it is the
   * surface of last resort and is never absent).
   */
  cliWrite: CliWriter = (text, confirm) => writeCliLine(`${text}\n`, confirm),
  /**
   * «C'è un turno pronto adesso»: una spinta alla corsia, non un secondo
   * esecutore.
   *
   * Serve a una cosa sola, ed è la differenza fra usabile e irritante: quando
   * l'owner preme «consenti», il connettore riporta la riga a `runnable` ma a
   * farla girare è la corsia del gateway, che batte ogni 30 secondi. Senza
   * questa spinta, premere il pulsante e non veder succedere niente per mezzo
   * minuto è la forma che ha «non ha funzionato».
   *
   * Assente dove non c'è nessuna corsia da spingere: il REPL cede i turni al
   * gateway (ADR-0035), quindi lì non esiste niente da svegliare — e un turno
   * sospeso su un'installazione senza gateway aspetta la sua scadenza, che è
   * la stessa cosa che vale già per `wait`.
   */
  onWork?: () => void,
  /**
   * Dove i connettori scrivono le loro righe — e perché è un parametro.
   *
   * Una riga di log è una scrittura **fuori banda**, della stessa classe di una
   * consegna: arriva quando arriva, e in un REPL arriva mentre la casella
   * dell'input è a schermo. Fino al 03/09/2026 `rigaDiLog` scriveva dritto su
   * stderr, quindi ogni riga si stampava *dentro* la casella e ne mangiava il
   * bordo — visto in `tmux capture-pane` sull'installazione dell'owner, due
   * secondi dopo l'avvio, che è il motivo per cui la casella «non si vedeva».
   *
   * Il rimedio non è tacere: è passare dalla stessa strada che il REPL ha già
   * per le consegne (togli il riquadro, scrivi, rimettilo). Quella strada la
   * conosce solo chi possiede il terminale, cioè `cli/repl.ts` — e questo file
   * non deve importare la textzone per saperlo, o la dipendenza si
   * rovescerebbe. Quindi il sink lo dà il chiamante: il REPL il suo
   * (`makeReplLog`), `cli/gateway.ts` niente, cioè `rigaDiLog` — dove stderr è
   * un file e una sequenza di escape sarebbe sporcizia dentro `gateway.err`.
   */
  log: SinkDiLog = rigaDiLog,
  /**
   * «Le superfici le sta gia' servendo il gateway?» — e chi.
   *
   * Il difetto che ha prodotto questo parametro, 03/09/2026, macchina
   * dell'owner: con un gateway sotto supervisore, aprire il REPL stampava
   * `telegram: 409, un altro getUpdates e' attivo — attendo` ogni pochi
   * secondi, per sempre. Questa funzione veniva chiamata da **entrambi** i
   * processi senza che nessuno dei due si chiedesse se l'altro c'era gia': due
   * `getUpdates` sullo stesso token, Telegram ne serve uno e risponde 409
   * all'altro. ADR-0022 dice un processo; il REPL cedeva gia' lo scheduler
   * (ADR-0035) e non cedeva la bocca.
   *
   * E' un **cancello, non un muro**, e distingue ricevere da mandare. Chi cede
   * non fa partire il poller: niente `getUpdates`, niente websocket, nessuna
   * riga a timer. Ma la superficie entra lo stesso nel `SurfaceRegistry`, la
   * porta della corsia resta registrata e l'approvatore pure — cioe' consegne,
   * approvazioni e `send_file` da un turno del REPL continuano ad arrivare,
   * perche' mandare non e' contendere: `sendMessage` non ha nessun 409, ce
   * l'ha solo il long-poll.
   *
   * Ri-chiesto ogni `HEARTBEAT_MS`, non solo all'avvio, perche' entrambi gli
   * ordini sono ordinari: un gateway installato mentre il terminale e' aperto,
   * e un gateway che muore (o un coperchio chiuso che gli fa scadere la
   * claim). Chi passa la funzione decide anche come si annuncia il passaggio —
   * `surfaceStandDown` in `cli/repl.ts`. Assente = «sono io il processo che
   * serve», che e' il caso del gateway stesso e di `observe`.
   */
  gatewayServes?: () => { pid: number } | null,
  /** A local REPL may not start receiving until its EI startup gate succeeds. */
  ingressReady: () => boolean = () => true,
): {
  lines: string[];
  /**
   * Stops every connector this call started, and — unlike the `void` fire-
   * and-forget `stop()` this used to be — **waits** for each of them to be
   * genuinely gone: no `getUpdates` still in flight, no drain still writing,
   * before the caller (`cli/gateway.ts`'s `close`) lets the database under
   * them close. `budgetMs` is the gateway's own drain budget, passed through
   * rather than a second one invented here — a connector that does not answer
   * in time gives up honestly (each connector's own `stop()` logs the line)
   * instead of hanging this past the drain the owner was already told about.
   *
   * `budgetMs` defaults to the same `DRAIN_BUDGET_MS` the gateway's own drain
   * uses, for the callers that are not the gateway (`muffin observe --send`,
   * `cli/repl.ts`'s own shutdown) and so have no `remainingMs` of their own to
   * pass through.
   */
  stop: (budgetMs?: number) => Promise<void>;
  registry: SurfaceRegistry;
  deliverToChannel: Deliver;
  deliver: LaneDeliver;
  attachStream: AttachStream;
  salute: SaluteSuperfici;
} {
  const lines: string[] = [];
  /**
   * Letto una volta qui, e poi solo dal sorvegliante in fondo: le righe di
   * avvio devono dire *la stessa cosa* che il cancello ha deciso, e due
   * letture a distanza di qualche riga potrebbero non dirla.
   */
  const gatewayAtBoot = gatewayServes?.() ?? null;
  /**
   * ADR-0103: senza gateway i poller non partono, salvo hatch di test. Vedi
   * il cancello all'avvio e il sorvegliante in fondo: la stessa costante
   * decide entrambi, mai due letture diverse. `gatewayServes` assente = sono
   * io il processo che serve (il gateway stesso, `observe`): lì si riceve
   * sempre, l'hatch non serve.
   */
  const pollEnabled = gatewayServes === undefined || gatewayAtBoot !== null || localExecAllowed();
  const shouldReceive = (served: boolean): boolean => pollEnabled && !served && ingressReady();
  /**
   * Chi è l'owner secondo il sigillo — letto una volta, per tutte le superfici.
   *
   * `note` non si perde in un booleano: «il legame sigillato non si verifica»
   * è il fatto che deve arrivare all'owner, e senza questa riga una superficie
   * smetterebbe di riconoscerlo senza che nulla lo dica. `muffin doctor` lo
   * ripete con il rimedio; qui basta che non sia silenzioso.
   */
  const sealedOwner = loadSealedOwner(home);
  if (sealedOwner.note !== undefined) log(`root of trust: ${sealedOwner.note}`);
  /**
   * I poller che il cancello governa — uno per superficie che ne ha uno.
   *
   * Registrati invece che avviati sul posto, perche' il passaggio avviene in
   * due direzioni: `start` viene richiamata quando il gateway se ne va, `stop`
   * quando arriva. Sono le stesse due funzioni dell'avvio e della chiusura, non
   * una seconda coppia.
   */
  const pollers: { start: () => void; stop: () => void }[] = [];
  /**
   * Chi sta rispondendo, adesso.
   *
   * Le righe qui sotto raccontano **l'avvio** e poi tacciono per sempre: e' il
   * caso opposto quello che nessuno sapeva vedere — connessa all'avvio e poi
   * caduta, con `doctor` che restava verde sia durante un blip sia durante
   * un'interruzione, perche' guardava il processo e non la superficie. Questo
   * registro lo tengono aggiornato i connettori mentre girano, e il socket di
   * controllo lo serve a `doctor`.
   */
  const salute = new SaluteSuperfici();
  const adesso = (): Date => new Date();
  const stops: ((budgetMs: number) => Promise<void>)[] = [];
  const surfaces: Surface[] = [cliSurface(cliWrite)];
  const routineOwners = new Map<string, () => string | null>();
  let telegramJournal: TelegramDeliveryStore | undefined;
  const telegramDelivery = (): TelegramDeliveryStore =>
    (telegramJournal ??= new TelegramDeliveryStore(runtime.db));
  /**
   * How a turn the **lane** finished gets back to whoever asked for it.
   *
   * Keyed by `turn.surface`, and separate from `SurfaceRegistry` above rather
   * than folded into it: the lane resumes a row whose address is the opaque
   * `replyTo` a connector wrote at creation time (a chat id *and* a message
   * id, for Telegram), not a `SurfaceRegistry` channel string — the two
   * addressing schemes exist for different callers (a job has no message to
   * reply to; a resumed turn does) and collapsing them would mean inventing a
   * channel string with nowhere to put the part `SurfaceRegistry.find` does
   * not need. This map is filled by whichever surfaces actually came up, so a
   * turn addressed to a surface that failed to connect is reported as
   * undeliverable rather than sent nowhere.
   */
  const doors = new Map<
    string,
    (turnId: string, replyTo: Record<string, unknown>, text: string) => ReturnType<LaneDeliver>
  >();
  /**
   * The lane's own half of B11/B13 for a resumed turn — same shape as
   * `doors` immediately above, and for the same reason: keyed by
   * `record.surface`, filled only by whichever connector actually came up
   * in this process. Absent for a surface with no live sink to attach (a
   * job, `cli` — the REPL never resumes a turn, ADR-0035) means exactly
   * what it always meant before this slice: the resumed turn runs silent
   * until its final answer.
   */
  const streams = new Map<string, AttachStream>();

  /**
   * Una porta per giro, dalla tabella `INGRESS_PORTS`.
   *
   * Le mappe si riempiono qui, tutte con la **stessa** chiave —
   * `conn.port.surface.id`, cioè il valore che lo stadio `work` scrive in
   * `turns.surface` — e non con tre letterali che si somigliavano. È
   * l'invariante 1 reso meccanico: un turno sospeso ritrovato dopo un riavvio
   * cerca la sua porta con `doors.get(turn.surface)`, e finché quella stringa
   * nasce da un posto solo non può non trovarla.
   */
  for (const reg of INGRESS_PORTS) {
    if (!runtime.config.surfaces.enabled.includes(reg.id)) continue;
    try {
      const conn = reg.connect({
        runtime,
        home,
        log,
        salute,
        adesso,
        sealedOwner,
        gatewayAtBoot,
        onWork,
        lines,
        lane,
        telegramDelivery,
      });
      // La porta è abilitata ma non può partire, e l'ha già detto con la sua
      // frase e la sua caduta: niente da registrare.
      if (conn === null) continue;
      if (conn.port.surface.id !== reg.id) {
        // Non un commento e non un divieto: la registrazione e la porta vera
        // devono essere la stessa cosa, o `doors.get(turn.surface)` fallirebbe
        // in silenzio dopo il primo riavvio dell'owner.
        throw new Error(`porta "${reg.id}" registrata ma costruita come "${conn.port.surface.id}"`);
      }
      const id = conn.port.surface.id;
      // Registrato prima di far partire il connettore: un turno che chiede
      // un'approvazione al primo messaggio non deve trovare l'instradatore
      // vuoto e rispondere «qui non posso chiedertelo».
      if (conn.approver !== undefined) runtime.approvers.set(id, conn.approver);
      if (conn.door !== undefined) doors.set(id, conn.door);
      if (conn.stream !== undefined) streams.set(id, conn.stream);
      routineOwners.set(id, conn.routineOwner);
      surfaces.push(conn.surface);
      pollers.push({ start: conn.start, stop: conn.stopPoller });
      // ADR-0103: i poller partono solo se un gateway c'è già (poi cede a
      // lui) o dietro l'hatch di test. Senza gateway e senza hatch le
      // superfici restano registrate send-only — Telegram tiene gli update
      // lato server, quindi è ritardo, non perdita — ma nessun polling
      // parte in questo processo.
      if (shouldReceive(gatewayAtBoot !== null)) conn.start();
      stops.push(conn.stop);
      lines.push(conn.line);
      if (!pollEnabled) {
        lines.push(
          `${reg.id}: solo invio — i turni girano sul gateway (muffin gateway install --write --start)`,
        );
      }
    } catch (error) {
      // Il rimedio esplicito, perche' quello di default direbbe «riavvia il
      // gateway» e un segreto che manca non si ripara riavviando.
      salute.caduta(
        reg.id,
        `non parte — ${(error as ConfigError).message}`,
        adesso(),
        'non e la rete: risolvi cio che la causa nomina (di solito `muffin secret set`), poi riavvia il gateway',
      );
      lines.push(`${reg.id}: abilitata ma non parte — ${(error as ConfigError).message}`);
    }
  }

  /**
   * Il passaggio della bocca, mentre il processo gira.
   *
   * Un poller non e' un tick: non basta una condizione ri-chiesta a ogni giro,
   * perche' il giro qui e' un long-poll che dura. Quindi il cancello si rilegge
   * a `HEARTBEAT_MS` — lo stesso ritmo con cui il gateway batte, cioe' il piu'
   * fitto che possa dire qualcosa di nuovo — e sul cambio si passa la bocca:
   * il gateway compare e questa finestra smette di ricevere. Se sparisce,
   * questa finestra ricomincia a ricevere solo dietro l'hatch di test
   * (ADR-0103: senza gateway e senza hatch i poller restano fermi, fail
   * closed — gli update restano lato server, ritardo non perdita).
   * `gatewayServes` annuncia da se' il passaggio (una riga per
   * cambio, mai a timer).
   *
   * `unref` perche' questo timer non e' una ragione per restare vivi: un
   * processo che ha finito deve poter uscire, e un test non deve restare
   * appeso a un intervallo di trenta secondi.
   */
  if (gatewayServes !== undefined && pollers.length > 0) {
    let receiving = shouldReceive(gatewayAtBoot !== null);
    const vigile = setInterval(() => {
      const next = shouldReceive(gatewayServes() !== null);
      if (next === receiving) return;
      receiving = next;
      for (const p of pollers) (next ? p.start : p.stop)();
    }, HEARTBEAT_MS);
    vigile.unref();
    stops.push(async () => {
      clearInterval(vigile);
    });
  }

  // Re-read enabled surfaces at delivery time so a connector enabled since
  // boot can be distinguished from an unknown channel.
  const registry = new SurfaceRegistry(surfaces, () => {
    try {
      return loadConfig(home).surfaces.enabled;
    } catch {
      return [];
    }
  });

  const routineOwner = (channel: string): string | null => {
    const surface = registry.find(channel);
    return surface ? (routineOwners.get(surface.id)?.() ?? null) : null;
  };
  runtime.deps.routineOwner = routineOwner;
  function authorizedRoutine(record: TurnRecord, channel: string, telegram: boolean): boolean {
    if (channel === 'cli') return true;
    const owner = routineOwner(channel);
    if (!owner) return false;
    const original = record.replyTo?.routineOwner;
    if (original !== undefined || !telegram) return original === owner;
    // A pre-binding Work can only resume a plan already frozen to the
    // still-paired DM. The current value of an alias alone proves nothing.
    const parts = telegramDelivery().parts(record.id, record.leaseIndex);
    return (
      parts.length > 0 &&
      parts.every((part) => part.threadId === null && `telegram:${part.chatId}` === owner)
    );
  }

  const isTelegramChannel = (channel: string): boolean =>
    channel === TELEGRAM_ID || telegramAddress(channel, undefined) !== null;
  // Shared by the scheduler and Work resumed after a wait. Reconcile an
  // existing effect first, even if the occurrence is now out of date.
  async function scheduledDelivery(
    record: TurnRecord,
    channel: string,
    text: string,
    recovered?: true,
  ): Promise<ScheduledDelivery | undefined> {
    if (record.jobId === null || record.replyTo?.channel !== channel) return;
    const telegram = isTelegramChannel(channel);
    const receipt =
      recovered && telegram
        ? telegramDelivery().recordedOutcome(record.id, record.leaseIndex)
        : undefined;
    const job = record.outcome === 'answered' ? runtime.jobs.get(record.jobId) : null;
    if (!job?.oncePerLocalDay)
      return receipt === undefined ? undefined : telegramDeliveryResult(receipt);
    const deferred: ScheduledDelivery = {
      delivered: false,
      status: 'deferred',
      why: 'Routine receipt unavailable or already claimed',
    };
    if (record.delivery !== 'pending') return deferred;
    // A competing reader can finish the suffix after we observe a prefix
    // and before the caller writes the Work. Read the journal and commit
    // the resulting receipt together, after that final await.
    const withReceipt = (
      result: DeliveryOutcome,
      source: 'journal' | 'attempt',
    ): ScheduledDelivery => {
      if (!telegram || (!result.delivered && result.status !== 'possibly_sent')) return result;
      return {
        ...result,
        commitReceipt: () => {
          try {
            const journal = telegramDelivery();
            return runtime.db
              .transaction(() => {
                const latest =
                  source === 'journal'
                    ? interruptedTelegramRoutine(journal, record)
                    : journal.recordedOutcome(record.id, record.leaseIndex);
                if (latest === 'deferred') return;
                // A direct attempt can lose its own acknowledgement or release.
                // Only that attempt can report uncertainty without a part receipt.
                const state =
                  latest ??
                  (source === 'attempt' && !result.delivered ? 'possibly_sent' : undefined);
                if (
                  !state ||
                  !runtime.jobFires.recordPendingAnswer(job.id, record.id, record.leaseIndex, state)
                )
                  return;
                return telegramDeliveryResult(state);
              })
              .immediate();
          } catch {
            // Leave an unreadable or contested receipt for the next tick.
            return;
          }
        },
      };
    };
    if (receipt !== undefined) return withReceipt(telegramDeliveryResult(receipt), 'journal');
    // An older executable could have exposed a pending answer. Reconcile
    // that uncertainty before deciding that yesterday's answer was silent.
    const workReceipt = usesRoutineWorkReceipt(channel);
    if (
      workReceipt &&
      recovered &&
      record.replyTo.scheduledDeliveryVersion !== SCHEDULED_DELIVERY_VERSION
    )
      return { delivered: false, status: 'possibly_sent', why: 'No routine attempt receipt' };
    const expired: ScheduledDelivery = {
      delivered: false,
      silent: true,
      why: 'Routine answer expired on its local date',
    };
    const initialWindow = runtime.jobFires.answerWindow(job, record.id);
    // A competing sender may have claimed the Work while this process
    // resolved a DM. Reconcile Telegram parts and close an unclaimed
    // answer under the same writer lock. No transport call runs here.
    const closeUnsent = (why?: string): ScheduledDelivery => {
      try {
        const journal = telegram ? telegramDelivery() : undefined;
        return runtime.db
          .transaction((): ScheduledDelivery => {
            if (journal) {
              const outcome = interruptedTelegramRoutine(journal, record);
              if (outcome !== undefined)
                return withReceipt(telegramDeliveryResult(outcome), 'journal');
            }
            if (why !== undefined) {
              return runtime.jobFires.recordPendingAnswer(
                job.id,
                record.id,
                record.leaseIndex,
                `failed:${why}`,
              )
                ? { delivered: false, failureRecorded: true, why }
                : deferred;
            }
            // Replay an existing receipt. A competing writer that closed
            // this occurrence during dispatch wins the conditional write.
            if (initialWindow !== 'silent') runtime.jobFires.silenceAnswer(job.id, record.id);
            return expired;
          })
          .immediate();
      } catch {
        // Leave an unreadable or contested receipt for the next tick.
        return deferred;
      }
    };
    const canAttemptRoutine = () => !runtime.jobFires.expiredAnswer(job, record.id);
    if (initialWindow === 'current') {
      if (!workReceipt && !telegram) return;
      let claimedAt: string | null = null;
      const claimRoutine = () => {
        // Discord may have crossed midnight opening the owner's DM.
        if (!canAttemptRoutine()) return false;
        claimedAt = runtime.deps.turns.claimRoutineDelivery(record.id, job.id, channel);
        return claimedAt !== null;
      };
      const result = authorizedRoutine(record, channel, telegram)
        ? await registry.deliver(channel, text, {
            id: record.id,
            ...(recovered ? { recovered } : {}),
            // Telegram owns individual parts. A reader with a stale plan
            // must still find a pending Work after claiming the next part.
            canAttemptRoutine: telegram
              ? () =>
                  runtime.deps.turns.get(record.id)?.delivery === 'pending' && canAttemptRoutine()
              : canAttemptRoutine,
            ...(workReceipt ? { singleAttempt: true, claimRoutine } : {}),
          })
        : notDelivered('Daily routine owner binding changed or unavailable');
      if (claimedAt !== null && !result.delivered) {
        // Only a deferral before the first write can release a Work claim.
        // Partial delivery and an interrupted release both stay uncertain.
        if (result.status === 'deferred') {
          try {
            if (
              !canAttemptRoutine() &&
              runtime.jobFires.silenceUnsentClaim(job.id, record.id, claimedAt)
            )
              return expired;
          } catch {
            // The original possibly_sent receipt survives a rollback.
          }
        }
        return { ...result, status: 'possibly_sent' };
      }
      if (!result.delivered && result.status === undefined) return closeUnsent(result.why);
      if (result.delivered || result.status !== 'deferred' || canAttemptRoutine())
        return withReceipt(result, 'attempt');
    }
    return closeUnsent();
  }
  const deliverToChannel: Deliver = async (channel, text, turn) => {
    if (turn && !turn.singleAttempt) {
      try {
        const record = runtime.deps.turns.get(turn.id);
        if (record) {
          const receipt = await scheduledDelivery(record, channel, text, turn.recovered);
          if (receipt) return receipt;
        }
      } catch {
        // An unreadable receipt does not tell us that it is safe to send again.
        return notDelivered('Scheduled delivery receipt is unreadable');
      }
    }
    return registry.deliver(channel, text, turn);
  };

  return {
    lines,
    salute,
    // Concurrent, not sequential: each connector's `stop()` already carries
    // its own bounded wait against the *same* budget, so running them one
    // after another would let two slow connectors add their waits together
    // instead of sharing one clock.
    stop: (budgetMs = DRAIN_BUDGET_MS) =>
      Promise.all(stops.map((s) => s(budgetMs))).then(() => undefined),
    registry,
    deliverToChannel,
    /**
     * The lane's delivery, over whichever surfaces are up.
     *
     * `cli` writes to stdout — under a supervisor that is the journal, which is
     * the honest place for an answer nobody was there to read, and the same
     * choice `SurfaceRegistry`'s own `cliSurface` makes for a scheduled job. An
     * unknown surface **throws**, so the row gets `failed:` and the answer
     * stays visible as owed instead of being reported as sent.
     */
    deliver: async (turn, text, recovered) => {
      const channel = turn.replyTo?.channel;
      if (typeof turn.jobId === 'string' && typeof channel === 'string') {
        const result = isTelegramChannel(channel)
          ? await deliverToChannel(channel, text, {
              id: turn.id,
              ...(recovered ? { recovered } : {}),
            })
          : await scheduledDelivery(turn, channel, text, recovered);
        if (result) {
          if ('commitReceipt' in result && result.commitReceipt)
            return { commitReceipt: result.commitReceipt };
          if (result.delivered) return;
          if ('silent' in result) return 'silent';
          if ('failureRecorded' in result) return 'failure_recorded';
          if (result.status !== undefined) return result.status;
          throw new Error(result.why);
        }
      }
      if (turn.surface === 'cli') {
        process.stdout.write(`↩︎ ${text}\n`);
        return;
      }
      const door = doors.get(turn.surface);
      if (!door) {
        // A revoked binding can keep the connector offline altogether. The
        // journal can still settle a known result without a Telegram client.
        if (recovered && turn.surface === TELEGRAM_ID && turn.ownerQuestionFinal) {
          const receipt = telegramDelivery().recordedOutcome(turn.id, turn.leaseIndex);
          if (receipt !== undefined) return receipt === 'sent' ? undefined : receipt;
        }
        throw new Error(`superficie "${turn.surface}" non connessa in questo processo`);
      }
      if (turn.replyTo === null)
        throw new Error(`turno ${turn.id.slice(0, 12)} senza indirizzo di risposta`);
      return door(turn.id, turn.replyTo, text);
    },
    attachStream: (record) => streams.get(record.surface)?.(record),
  };
}

/**
 * Registers `send_file` (DAY-1 requirement B14) against the registry `connectSurfaces`
 * just built.
 *
 * Separate call, not folded into `connectSurfaces`, for the reason `attachMcp`
 * is separate from `buildRuntime`: the tool needs a `SurfaceRegistry` that
 * does not exist until surfaces have connected, and `Runtime.register` is
 * exactly the seam built for a tool that cannot exist at `buildRuntime` time.
 * Called identically by `runRepl` and `cmdGatewayRun`, right after
 * `connectSurfaces`, so a home with no surfaces enabled still gets `send_file`
 * wired to `cliSurface` — the terminal is always in the registry (L0-1).
 */
export function attachSendFile(
  runtime: Runtime,
  home: string,
  registry: SurfaceRegistry,
  deliverFile: (channel: string, file: FileSpec) => Promise<DeliveryOutcome> = registry.deliverFile,
): void {
  const vaultRoot = paths(home).vault;
  /**
   * Two read scopes, in this order: the project the agent writes into, then the
   * vault an owner's attachment lands in. The workspace was missing until
   * 19/10/2026, so a report produced by `fs_write` could not be sent at all —
   * `send_file` looked only in the vault (G4).
   */
  const projectGuards = mandatoryGuards(home, runtime.workspace);
  const projectScope: FsScope = {
    root: runtime.workspace,
    denyWrite: projectGuards.denyWrite,
    denyRead: projectGuards.denyRead,
  };
  const vaultGuards = mandatoryGuards(home, vaultRoot);
  const vaultScope: FsScope = {
    root: vaultRoot,
    denyWrite: vaultGuards.denyWrite,
    denyRead: vaultGuards.denyRead,
  };
  runtime.register(
    makeSendFileTool({ scopes: [projectScope, vaultScope], deliverFile }),
    sendFileCapability,
  );
}

/**
 * The attachment adapter shared by production and its connector acceptance test.
 *
 * The tenant is an authority boundary, not decoration. Keeping this adapter as
 * one named unit means the test exercises the exact place where production once
 * replaced every resolved group tenant with `host`.
 */
export function telegramVault(runtime: Runtime, root: string): NonNullable<ConnectorDeps['vault']> {
  return {
    root,
    reindexPath: (tenantId, vaultPath, defaultTier) =>
      runtime.vault.reindexPath(tenantId, vaultPath, {
        defaultTier,
        vectors: runtime.memory.recall.vectors,
      }),
  };
}

/** Same adapter as `telegramVault`, over Discord's connector deps shape. */
function discordVault(runtime: Runtime, root: string): NonNullable<DiscordConnectorDeps['vault']> {
  return {
    root,
    reindexPath: (tenantId, vaultPath, defaultTier) =>
      runtime.vault.reindexPath(tenantId, vaultPath, {
        defaultTier,
        vectors: runtime.memory.recall.vectors,
      }),
  };
}

function hasSecret(ref: string, home: string): boolean {
  try {
    readSecret(ref, home);
    return true;
  } catch {
    return false;
  }
}

function inboxStats(
  home: string,
  table: 'telegram_updates' | 'discord_messages',
): { pending: number; failed: number } | null {
  const db = new DatabaseCtor(paths(home).db, { readonly: true });
  try {
    return db
      .prepare(
        `SELECT sum(CASE WHEN processed_at IS NULL THEN 1 ELSE 0 END) AS pending,
                sum(CASE WHEN failure IS NOT NULL THEN 1 ELSE 0 END) AS failed
         FROM ${table}`,
      )
      .get() as { pending: number; failed: number };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * Telegram, dal token alla porta registrata.
 *
 * Il corpo è quello che stava dentro `if (…includes('telegram'))` prima della
 * slice 14, spostato senza riscritture: quello che cambia è **chi decide
 * quando chiamarlo** (la tabella) e **sotto quale chiave finiscono door,
 * stream e approvatore** (`port.surface.id`, non un letterale).
 */
function connectTelegram(ctx: PortConnectContext): PortConnection | null {
  const { runtime, home, log, salute, adesso, sealedOwner, gatewayAtBoot, onWork, lines, lane } =
    ctx;
  const token = readSecret('secret://telegram_token', home);
  const tg = runtime.config.surfaces.telegram;
  // Il legame owner viene dal sigillo quando il sigillo ne ha uno; da
  // `config.json` solo su una casa che il sigillo non ha mai coperto (B15). Un
  // file sigillato che non si verifica non retrocede su `config.json`: non
  // autentica nessuno — vedi `core/rot/owner.ts`.
  const legato = telegramOwner(sealedOwner, tg);
  const ownerUserId = legato.userId;
  const ownerChatId = legato.chatId;

  // Repair installations that already accumulated a private conversation
  // before this release classified it correctly. Idempotent, so boot is also
  // the retry path if the process died immediately after pairing.
  if (ownerUserId !== undefined) {
    const conversationId = ownerChatId ?? ownerUserId;
    const adopted = adoptOwnerState(runtime.db, home, TELEGRAM_ID, String(conversationId));
    if (adopted.movedRows > 0 || adopted.transcriptRows > 0) {
      log(
        `telegram: adottata la conversazione pre-pairing ` +
          `(${adopted.movedRows} righe, ${adopted.transcriptRows} messaggi)`,
      );
    }
  }
  // Unpaired but with a code outstanding is a legitimate running state: the
  // surface has to be up to receive the code. What it must not do is treat
  // anyone as the owner while it waits.
  if (ownerUserId === undefined && tg?.pairing === undefined) {
    salute.caduta(
      TELEGRAM_ID,
      'abilitata ma senza owner',
      adesso(),
      '`muffin surface enable telegram`',
    );
    lines.push('telegram: abilitata ma senza owner — `muffin surface enable telegram`');
    return null;
  }
  const base = tg?.apiBase;
  const pairedPrivateChat = (): number | undefined => {
    const owner = runtime.deps.workMessageOwner?.();
    const userId = owner?.userId;
    return userId !== undefined && (owner?.chatId ?? userId) === userId ? userId : undefined;
  };
  const pairedChat = (chatId: number) => pairedPrivateChat() === chatId;
  const api = new TelegramApi(token, base, pairedChat);
  // Question answers and their inbox consumption commit together.
  const inbox = new UpdateInbox(runtime.db);
  const delivery = ctx.telegramDelivery();
  const vaultRoot = paths(home).vault;
  if (!ensurePrivateDir(join(vaultRoot, 'inbox'))) {
    salute.caduta(
      TELEGRAM_ID,
      'inbox non scrivibile in modo privato',
      adesso(),
      'rimuovi il symlink sotto il vault e riavvia',
    );
    lines.push(
      'telegram: directory inbox non stabilita in modo privato (symlink sulla catena) — superficie non avviata',
    );
    return null;
  }
  // Pairing can complete while the gateway runs. Compare live authority
  // against the same binding the connector uses, including a new pairing.
  const connected: ConnectorDeps['config'] = {
    token,
    ...(ownerUserId === undefined ? {} : { ownerUserId }),
    ...(ownerChatId === undefined ? {} : { ownerChatId }),
    ...(tg?.pairing === undefined ? {} : { pairing: tg.pairing }),
  };
  const currentRoutineBinding = (): boolean => {
    try {
      const current = loadConfig(home).surfaces;
      const owner = telegramOwner(loadSealedOwner(home), current.telegram);
      return (
        current.enabled.includes(TELEGRAM_ID) &&
        current.telegram?.apiBase === base &&
        connected.ownerUserId !== undefined &&
        Number.isSafeInteger(connected.ownerUserId) &&
        connected.ownerUserId > 0 &&
        (connected.ownerChatId ?? connected.ownerUserId) === connected.ownerUserId &&
        owner.userId === connected.ownerUserId &&
        (owner.chatId ?? owner.userId) === connected.ownerUserId &&
        readSecret('secret://telegram_token', home) === token
      );
    } catch {
      return false;
    }
  };
  // #1333: one live status message for /riavvia and /aggiorna. Only the
  // gateway process watches/resumes it; a REPL window sharing the home
  // must not double-edit or close it on its own boot.
  const statusReporter = new SystemStatusReporter(home, api, {
    ownerChat: pairedPrivateChat,
  });
  const connector = new TelegramConnector({
    loop: runtime.deps,
    sessions: runtime.deps.sessions,
    lane,
    inbox,
    delivery,
    api,
    // Keep connector indexing and document_read on the same vault root.
    vault: telegramVault(runtime, vaultRoot),
    voce: voceFor(runtime, home),
    voceUscita: voceUscitaFor(runtime, home),
    vista: vistaFor(runtime),
    comandi: comandiPerTelegram(runtime, home, statusReporter),
    activity: {
      overview: (audience) => readActivityOverview(runtime.db, new Date(), audience),
      detail: (audience, id) => readActivityDetail(runtime.db, new Date(), audience, id),
    },
    ...(gatewayAtBoot === null && onWork !== undefined
      ? {
          connectionStatus: (provider) => localConnectionStatus(home, provider),
        }
      : {}),
    browserControl: {
      status: () => runtime.browser.status().plain,
      control: async (command) => (await runtime.browser.control(command)).plain,
    },
    serviceConnections: createConnectionController(
      [githubConnectionProvider(home)],
      (id) => prepareConnectionCheck(home, id),
      (id) => prepareConnectionDisconnect(home, id),
      () => prepareCalendarConnect(home, openConsentBrowser),
      () => calendarConnectAvailability(home),
      {
        prepare: (provider) => prepareAuthReconnect(home, provider, openConsentBrowser),
        status: (provider) => authReconnectStatus(home, provider),
      },
    ),
    // Live read: `/config set surfaces.telegram.notifications …` applies without a restart.
    notifications: () => runtime.config.surfaces.telegram?.notifications,
    // ADR-0054 §4: il fatto durevole che scheduler e corsia leggono.
    pausa: new Pausa(runtime.db),
    // La metà che torna indietro: i pulsanti li manda l'approvatore qui sotto,
    // il dito che li preme lo gestisce il connettore. Condizionale e non un
    // cast: `LoopDeps.approvals` è opzionale nel tipo, e un runtime senza
    // registro è un runtime dove i pulsanti non si mandano — quindi non c'è
    // niente da gestire quando tornano.
    ...(runtime.deps.approvals === undefined ? {} : { approvals: runtime.deps.approvals }),
    ...(onWork === undefined ? {} : { onWork }),
    salute,
    config: connected,
    // The pairing outcome has to reach disk, or the bind lasts until the
    // process exits and the owner has to do it again every restart.
    savePairing: (next) => {
      const current = loadConfig(home);
      saveConfig(
        {
          ...current,
          surfaces: {
            ...current.surfaces,
            telegram: {
              ...current.surfaces.telegram,
              ...(next.ownerUserId === undefined ? {} : { ownerUserId: next.ownerUserId }),
              ...(next.ownerChatId === undefined ? {} : { ownerChatId: next.ownerChatId }),
              ...(next.pairing === null ? { pairing: undefined } : { pairing: next.pairing }),
            },
          },
        },
        home,
      );
      // E poi sotto il sigillo, nello stesso atto (B15): un legame che vive
      // solo in `config.json` lo riscrive qualunque processo che gira come
      // l'owner. Il campo legacy resta scritto qui sopra per una release — una
      // casa che torna a un binario precedente deve continuare a riconoscere
      // il suo owner.
      if (next.ownerUserId !== undefined) {
        sealOwnerBinding(
          home,
          // In una chat privata Telegram fa coincidere i due id, ed è l'unico
          // caso in cui il pairing può concludersi.
          { telegram: { userId: next.ownerUserId, chatId: next.ownerChatId ?? next.ownerUserId } },
          { out: (riga) => log(`telegram: ${riga}`) },
        );

        // The code that proves who the owner is is also the boundary at which
        // their pre-pairing private state becomes owner state. Evidence keeps
        // its old tier; historical work is deliberately not promoted.
        const conversationId = next.ownerChatId ?? next.ownerUserId;
        const adopted = adoptOwnerState(runtime.db, home, TELEGRAM_ID, String(conversationId));
        if (adopted.movedRows > 0 || adopted.transcriptRows > 0) {
          log(
            `telegram: adottata la conversazione pre-pairing ` +
              `(${adopted.movedRows} righe, ${adopted.transcriptRows} messaggi)`,
          );
        }
      }
    },
    log,
  });
  if (gatewayAtBoot === null && onWork !== undefined) {
    runtime.deps.reactionToolFor = connector.reactionToolFor;
    runtime.deps.sendWorkMessage = connector.sendWorkMessage;
    runtime.deps.sendInterimMessage = connector.sendInterimMessage;
    // #1315: fixed-destination move-private DM, same wiring condition
    // as the other journaled Telegram ports.
    runtime.deps.sendOwnerPrivateMove = connector.sendOwnerPrivateMove;
    // #1336: real-time browser status to the owner DM.
    runtime.browser.onStatus = (status) => {
      void connector.sendBrowserStatus(status.plain);
    };
  }

  // Same process, background. A crash of the surface is reported and does not
  // take the REPL down: the terminal is the surface of last resort, and it
  // stays up when the others fall over.
  // Sincrono, prima che il connettore abbia parlato con qualcuno: fra qui e il
  // primo battito passano fino a due minuti se la rete e' lenta, e in quella
  // finestra l'assenza di una riga non deve poter essere letta come «non e'
  // stata nemmeno tentata».
  const avvia = (): void => {
    salute.inAvvio(TELEGRAM_ID, adesso());
    startSystemStatusOnBoot(
      statusReporter,
      gatewayAtBoot === null && onWork !== undefined,
      readInstalledBuildSha(dirname(fileURLToPath(import.meta.url))) ?? undefined,
    );
    void connector.run().catch((error: unknown) => {
      const causa = error instanceof Error ? error.message : String(error);
      salute.caduta(TELEGRAM_ID, causa, adesso());
      log(`telegram: caduta — ${causa}`);
    });
  };

  if (gatewayAtBoot === null && onWork !== undefined) {
    runtime.register(makeOpenViewTool(connector.openConnectionView), replyCapability);
  }

  return {
    // La porta del connettore stesso, non una seconda costruita qui: è quella
    // il cui `surface.id` finisce in `turns.surface`.
    port: connector.ingressPort,
    routineOwner: () => (currentRoutineBinding() ? `telegram:${connected.ownerUserId}` : null),
    // Delivery for `SurfaceRegistry`, from the same token the listener uses.
    // `ownerChatId` is what makes `handles('telegram')` true, so an unpaired
    // surface listens but does not claim to be a destination — which is the
    // honest answer while nobody is the owner yet.
    surface: telegramSurface(api, ownerChatId, async (turn, address, text) => {
      const record = runtime.deps.turns.get(turn.id);
      if (record === null) throw new Error('turno schedulato non trovato');
      if (turn.singleAttempt && isSoftwareUpdateSummary(record)) {
        const canAttempt = (part: { chatId: number }): boolean => {
          try {
            return (
              address.threadId === undefined &&
              pairedPrivateChat() === address.chatId &&
              part.chatId === address.chatId &&
              loadConfig(home).surfaces.enabled.includes(TELEGRAM_ID) &&
              readSecret('secret://telegram_token', home) === token
            );
          } catch {
            return false;
          }
        };
        if (!canAttempt(address)) return 'deferred';
        const [html] = splitHtml(toTelegramHtml(text));
        if (html === undefined) throw new Error('riepilogo vuoto');
        return deliverTelegram(
          delivery,
          api,
          turn.id,
          [
            {
              operation: 'send',
              chatId: address.chatId,
              threadId: null,
              replyTo: null,
              editMessageId: null,
              html,
            },
          ],
          () => adesso().toISOString(),
          record.leaseIndex,
          canAttempt,
        );
      }
      // Older gateways could send without a journal. For a recovered terminal
      // turn, an empty journal cannot establish that those bytes never went out.
      if (
        turn.recovered &&
        record.replyTo?.scheduledDeliveryVersion !== SCHEDULED_DELIVERY_VERSION &&
        delivery.parts(turn.id, record.leaseIndex).length === 0
      )
        return 'possibly_sent';
      const target = address.chatId;
      // Include groups, topics and explicitly registered destinations. A
      // stale bot cannot initiate a new effect or retry a rejected part.
      const inWindow = turn.canAttemptRoutine;
      if (inWindow && !currentRoutineBinding()) throw new Error('Telegram routine binding changed');
      const canAttemptRoutine = inWindow ? () => currentRoutineBinding() && inWindow() : undefined;
      const jobId = record.jobId;
      const channel = record.replyTo?.channel;
      const declaredAddress =
        typeof channel === 'string' ? telegramAddress(channel, undefined) : null;
      const hasExplicitRoute = (): boolean => {
        if (jobId === null) return false;
        const job = runtime.jobs.get(jobId);
        return (
          job !== null &&
          job.channel === channel &&
          job.origin.surface === 'cli' &&
          job.origin.tenant === 'host' &&
          job.origin.principal === 'owner' &&
          job.origin.turnId === null
        );
      };
      if (
        !record.ownerQuestionFinal &&
        record.replyTo?.scheduledDeliveryVersion === SCHEDULED_DELIVERY_VERSION &&
        declaredAddress !== null &&
        declaredAddress.chatId === target &&
        declaredAddress.threadId === address.threadId &&
        Number.isSafeInteger(target) &&
        target > 0 &&
        hasExplicitRoute()
      ) {
        const ownerAtStart = pairedPrivateChat();
        if (ownerAtStart !== undefined && target !== ownerAtStart) {
          const parts = delivery.parts(turn.id, record.leaseIndex);
          if (
            parts.some(
              (part) =>
                part.chatId !== target || part.threadId !== (declaredAddress.threadId ?? null),
            )
          ) {
            throw new Error('Scheduled delivery plan does not match the registered address');
          }
          // The registered CLI job supplies the destination. The live binding
          // and persisted route still have to agree at every Bot API attempt.
          const scheduledApi = new TelegramApi(
            token,
            base,
            (chatId) =>
              chatId === target && pairedPrivateChat() === ownerAtStart && hasExplicitRoute(),
            canAttemptRoutine,
          );
          return connector.deliverTo(turn.id, address, text, scheduledApi);
        }
      }
      const destination = canAttemptRoutine
        ? new TelegramApi(token, base, pairedChat, canAttemptRoutine)
        : api;
      return connector.deliverTo(turn.id, address, text, destination);
    }),
    start: avvia,
    // Fire-and-forget on purpose here: the mouth handoff is not a shutdown,
    // nothing downstream is about to close the database, and the interval
    // callback that calls this must not block on it.
    stopPoller: () => {
      statusReporter.stopWatching();
      void connector.stop();
    },
    stop: (budgetMs) => {
      statusReporter.stopWatching();
      return connector.stop(budgetMs).then(() => undefined);
    },
    // The door for the lane. Returned next to the connector that owns it, so a
    // surface that did not come up simply has none — the honest state, rather
    // than a door onto a dead poller.
    door: async (turnId, replyTo, text) => {
      const outcome = await connector.deliverTo(turnId, replyTo, text);
      return outcome === 'sent' ? undefined : outcome;
    },
    stream: connector.resumeStream,
    approver: (request, where) => connector.approval(request, where),
    line:
      gatewayAtBoot !== null
        ? `telegram: la riceve il gateway (pid ${gatewayAtBoot.pid}) — questa finestra manda soltanto`
        : ownerUserId === undefined
          ? 'telegram: connessa, in attesa del codice — nessuno è owner finché non arriva'
          : `telegram: connessa (owner ${ownerUserId})`,
  };
}

/** Discord, stessa forma e stesso ciclo. Invariato dalla slice 14: la porta arriva alla fetta 15. */
function connectDiscord(ctx: PortConnectContext): PortConnection | null {
  const { runtime, home, log, salute, adesso, sealedOwner, gatewayAtBoot, lines, lane } = ctx;
  const token = readSecret('secret://discord_token', home);
  const dc = runtime.config.surfaces.discord;
  // Stessa precedenza di Telegram, stessa funzione: il sigillo prima.
  const ownerUserId = discordOwner(sealedOwner, dc).userId;
  if (ownerUserId === undefined && dc?.pairing === undefined) {
    salute.caduta(
      DISCORD_ID,
      'abilitata ma senza owner',
      adesso(),
      '`muffin surface enable discord`',
    );
    lines.push('discord: abilitata ma senza owner — `muffin surface enable discord`');
    return null;
  }
  const api = new DiscordApi(token);
  const inbox = new DiscordInbox(openDb(paths(home).db));
  const vaultRoot = paths(home).vault;
  if (!ensurePrivateDir(join(vaultRoot, 'inbox'))) {
    salute.caduta(
      DISCORD_ID,
      'inbox non scrivibile in modo privato',
      adesso(),
      'rimuovi il symlink sotto il vault e riavvia',
    );
    lines.push(
      'discord: directory inbox non stabilita in modo privato (symlink sulla catena) — superficie non avviata',
    );
    return null;
  }
  const connected: DiscordConnectorDeps['config'] = {
    token,
    ...(ownerUserId === undefined ? {} : { ownerUserId }),
    ...(dc?.pairing === undefined ? {} : { pairing: dc.pairing }),
  };
  const connector = new DiscordConnector({
    loop: runtime.deps,
    sessions: runtime.deps.sessions,
    lane,
    inbox,
    api,
    vault: discordVault(runtime, vaultRoot),
    salute,
    config: connected,
    // ADR-0054 §4: la stessa leva durevole che riceve Telegram. Prima della
    // fetta 15 Discord non la guardava, quindi `/pause` fermava i job e
    // Telegram e lasciava questa porta a rispondere.
    pausa: new Pausa(runtime.db),
    savePairing: (next) => {
      const current = loadConfig(home);
      saveConfig(
        {
          ...current,
          surfaces: {
            ...current.surfaces,
            discord: {
              ...current.surfaces.discord,
              ...(next.ownerUserId === undefined ? {} : { ownerUserId: next.ownerUserId }),
              ...(next.pairing === null ? { pairing: undefined } : { pairing: next.pairing }),
            },
          },
        },
        home,
      );
      // Stessa ragione di Telegram, qui sopra: il legame va sotto il sigillo
      // appena esiste.
      if (next.ownerUserId !== undefined) {
        sealOwnerBinding(
          home,
          { discord: { userId: next.ownerUserId } },
          { out: (riga) => log(`discord: ${riga}`) },
        );
      }
    },
    log,
  });

  // Sincrono, prima che il connettore abbia parlato con qualcuno: fra qui e il
  // primo battito passano fino a due minuti se la rete e' lenta, e in quella
  // finestra l'assenza di una riga non deve poter essere letta come «non e'
  // stata nemmeno tentata».
  const avvia = (): void => {
    salute.inAvvio(DISCORD_ID, adesso());
    void connector.run().catch((error: unknown) => {
      const causa = error instanceof Error ? error.message : String(error);
      salute.caduta(DISCORD_ID, causa, adesso());
      log(`discord: caduta — ${causa}`);
    });
  };

  const currentRoutineBinding = (): boolean => {
    try {
      const current = loadConfig(home);
      return (
        connected.ownerUserId !== undefined &&
        current.surfaces.enabled.includes(DISCORD_ID) &&
        discordOwner(loadSealedOwner(home), current.surfaces.discord).userId ===
          connected.ownerUserId &&
        readSecret('secret://discord_token', home) === token
      );
    } catch {
      return false;
    }
  };
  return {
    // La porta del connettore stesso, non una seconda costruita qui: è quella
    // il cui `surface.id` finisce in `turns.surface` (§4 invariante 1). Fino
    // alla fetta 14 era `discordPort(api, ownerUserId)` scritto qui, perché
    // nessun codice di Discord leggeva ancora una `IngressPort`; dalla fetta
    // 15 il connettore la costruisce e la percorre.
    port: connector.ingressPort,
    routineOwner: () => (currentRoutineBinding() ? `discord:${connected.ownerUserId}` : null),
    surface: discordSurface(api, ownerUserId, currentRoutineBinding),
    start: avvia,
    // Fire-and-forget for the same reason Telegram's poller stop is. Stessa
    // ragione di Telegram: una sola gateway websocket per token, altrimenti
    // ogni messaggio viene servito due volte.
    stopPoller: () => void connector.stop(),
    stop: (budgetMs) => connector.stop(budgetMs).then(() => undefined),
    // N2 (judge, PR #42): questa riga diceva «connessa» prima che `api.me()`
    // — chiamata dentro `connector.run()`, fire-and-forget — avesse davvero
    // risposto. Un token sbagliato stampava «connessa» e, un attimo dopo,
    // «discord: caduta»: due righe che si contraddicono, nell'ordine che
    // nasconde quale delle due è vera.
    line:
      gatewayAtBoot !== null
        ? `discord: la riceve il gateway (pid ${gatewayAtBoot.pid}) — questa finestra manda soltanto`
        : ownerUserId === undefined
          ? 'discord: in connessione, in attesa del codice — nessuno è owner finché non arriva'
          : `discord: in connessione (owner ${ownerUserId})`,
  };
}
