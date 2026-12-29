import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const esegui = promisify(execFile);

/**
 * La voce dell'owner, trascritta **in casa**.
 *
 * È metà di una decisione che l'owner ha preso il 28/08/2026: «se il modello
 * supporta audio lo mandiamo al modello direttamente, altrimenti usiamo
 * whisper.cpp». L'altra metà è `agent/providers/modalita.ts`, che decide quale
 * dei due rami prendere chiedendolo al provider invece di indovinarlo.
 *
 * Oggi questo è il ramo che gira: `qwen/qwen3.8-27b` dichiara
 * `["text","image","video"]` — misurato sull'elenco modelli di OpenRouter
 * quello stesso giorno — quindi la voce non esce di casa, e il ramo diretto si
 * accende da solo il giorno in cui il modello cambia.
 *
 * **Due binari, e nessuno dei due lo installiamo noi.** `whisper-cli` legge
 * solo WAV a 16 bit (README di whisper.cpp, letto il 28/08/2026), mentre una
 * nota vocale di Telegram è Ogg/Opus: serve `ffmpeg` in mezzo. Quando manca
 * qualcosa questa funzione **lo dice, con il comando che lo ripara**, come fa
 * `muffin surface enable telegram` quando manca il token. Scaricare 142 MiB di
 * modello sulla macchina di qualcuno senza chiederglielo non è un default, è
 * una decisione presa al posto suo.
 *
 * **Perché è sicuro far girare due processi qui.** Il sandbox
 * (`core/sandbox/`) esiste per i processi che decide il *modello*; questi due
 * li decide Muffin. Gli argomenti sono nostri — il percorso viene dal vault,
 * che i nomi non li pulisce ma li **ricostruisce** da un alfabeto sicuro
 * (`connectors/telegram/media.ts`) — si passa un array e mai una shell, e i
 * byte dell'audio non diventano mai un argomento: viaggiano su disco.
 */

/** Stage timings in milliseconds. Never carries audio or transcript content. */
export type VoiceStageTimings = {
  probeMs?: number;
  ffmpegMs?: number;
  whisperMs?: number;
  totalMs?: number;
};

export type Trascrizione =
  | { ok: true; testo: string; timings?: VoiceStageTimings }
  /**
   * Un comando **vero** da mostrare all'owner, quando ce n'è uno.
   *
   * Verificato prima di scriverlo, il 28/08/2026: la formula Homebrew
   * `whisper-cpp` (1.9.2) installa proprio `whisper-cli` — lo chiama così il
   * suo stesso test — e i suoi caveats dicono che i modelli non li scarica
   * nessuno per te. L'URL del modello risponde 200. Nominare un comando che
   * non esiste è il difetto riparato in #223 e #224: non se ne aggiunge un
   * terzo.
   */
  | { ok: false; why: string; rimedio?: string; timings?: VoiceStageTimings };

export type TrascriviDeps = {
  /** Il binario di whisper.cpp. Default: `whisper-cli`, cercato nel PATH. */
  whisperBin?: string;
  /** Il modello ggml. Nessun default sensato: senza, non si trascrive. */
  whisperModel?: string | undefined;
  /** Il convertitore. Default: `ffmpeg`, cercato nel PATH. */
  ffmpegBin?: string;
  /**
   * Il tetto di tempo, per processo.
   *
   * Un modello grande su una VPS piccola è lento — `small` fa circa 0,4-0,6×
   * il tempo reale su un Raspberry Pi 5, misura pubblicata da chi lo confronta
   * — quindi il tetto è per **processo** e non per nota vocale, ed è alto: una
   * nota di dieci minuti su una macchina lenta è lecita, un processo appeso no.
   */
  timeoutMs?: number;
  /**
   * Declared note duration (Telegram `voice.duration`), when the port knows
   * it. Derives the per-process deadline via `voiceTimeoutMs` instead of the
   * flat ten minutes: a 20-second note must not hold ingest hostage for
   * 600s+600s. Absent (document audio, unknown) keeps the flat ceiling.
   */
  durationSeconds?: number;
  /** Solo per i test. */
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<{ stdout: string }>;
  /**
   * Download a missing model only when requested explicitly by the caller.
   * The voice reader requires an existing local model.
   */
  provisiona?: boolean;
  /** Solo per i test, come `run`. */
  fetch?: typeof globalThis.fetch;
};

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Per-process deadline from the declared duration: `max(30s, 4×duration)`,
 * capped at the old flat ceiling. 4× leaves room for a slow machine running
 * `base` well under realtime; the 30s floor covers process start and model
 * load on a short note. To be retuned from the recorded stage timings
 * (`voice-last.json`), not from impressions.
 */
export function voiceTimeoutMs(durationSeconds: number | undefined): number {
  if (durationSeconds === undefined || !Number.isFinite(durationSeconds) || durationSeconds <= 0)
    return DEFAULT_TIMEOUT_MS;
  return Math.min(DEFAULT_TIMEOUT_MS, Math.max(30_000, Math.ceil(durationSeconds * 4_000)));
}

/**
 * Plausible means ggml-shaped, not merely present or big.
 *
 * A whisper ggml file starts with the little-endian magic `0x67676d6c`
 * ("ggml") and the smallest real model (quantized `tiny`) is tens of MiB.
 * Size alone let a >1 MiB file of zeros — or a truncated download with the
 * right head — count as "present": `doctor` green, first voice note red,
 * and `existsSync` blocking every re-download forever. 16 MiB sits safely
 * below the smallest quantized model and far above an HTML error page, a
 * placeholder or a download that stopped early. It is a plausibility gate,
 * not proof: the smoke transcription is the proof, and with recorded
 * consent a smoke failure at the whisper stage replaces the file.
 */
export const MODELLO_MIN_BYTE = 16 * 1024 * 1024;
export const MODELLO_MAGIC_GGML = 0x67676d6c;

function bytePlausibili(byte: Buffer): boolean {
  return byte.byteLength >= MODELLO_MIN_BYTE && byte.readUInt32LE(0) === MODELLO_MAGIC_GGML;
}

function modelloPlausibile(percorso: string): boolean {
  try {
    const stat = statSync(percorso);
    if (!stat.isFile() || stat.size < MODELLO_MIN_BYTE) return false;
    const fd = openSync(percorso, 'r');
    try {
      const testa = Buffer.alloc(4);
      return readSync(fd, testa, 0, 4, 0) === 4 && testa.readUInt32LE(0) === MODELLO_MAGIC_GGML;
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * 142 MiB, e li scarica l'owner.
 *
 * `base` e non `small` (466 MiB) né `tiny`: è il compromesso che la
 * documentazione di whisper.cpp descrive come utile davvero, e su un M2 Pro fa
 * 60 secondi di audio in circa 2,8 — misura pubblicata da chi lo confronta,
 * non nostra. Chi vuole `small` cambia una riga di config; chi non vuole
 * scaricare niente non trascrive, e Muffin glielo dice invece di provarci.
 */
export const MODELLO_URL =
  'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin';
export const MODELLO_MANCANTE = [
  'curl -L --create-dirs -o ~/.muffin/models/ggml-base.bin \\',
  `  ${MODELLO_URL}`,
].join('\n');

/**
 * Un rimedio solo per ciascun pezzo, letto da due posti: da `trascrivi`, quando
 * la nota vocale è già arrivata, e da `muffin doctor`, prima che arrivi. Se
 * fossero due stringhe, un giorno direbbero due cose diverse — e quella di
 * `doctor` sarebbe quella non provata.
 */
export const RIMEDIO_FFMPEG = 'brew install ffmpeg   # su Linux: apt install ffmpeg';
export const RIMEDIO_WHISPER =
  'brew install whisper-cpp   # su Linux: github.com/ggml-org/whisper.cpp';

/** La frase di `manca()` per un `ENOENT`, e la stessa che `doctor` stampa in anticipo. */
function nonInstallato(nome: string, bin: string): string {
  return `${nome} non è installato (${bin} non è nel PATH)`;
}

/**
 * Un binario, cercato come lo cercherà `execFile`: per nome lungo il PATH, o
 * al suo percorso se ne ha uno. Una passeggiata sul PATH e non `which` — lo
 * stesso motivo di `cli/gateway.ts`: `which` non è garantito su un'immagine
 * minima, ed `existsSync` risponde alla stessa domanda senza un processo.
 */
/** Shared with `sintetizza.ts`: one PATH walk for every declared binary. */
export function trovaBinario(bin: string, path: string): string | null {
  if (bin.includes('/')) return existsSync(bin) ? bin : null;
  for (const dir of path.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidato = join(dir, bin);
    if (existsSync(candidato)) return candidato;
  }
  return null;
}

export type Prerequisito =
  | { cosa: 'ffmpeg' | 'whisper.cpp' | 'modello whisper'; ok: true; dove: string }
  | { cosa: 'ffmpeg' | 'whisper.cpp' | 'modello whisper'; ok: false; why: string; rimedio: string };

/**
 * Ciò che `trascrivi` troverebbe mancante, detto **prima** che una nota vocale
 * arrivi.
 *
 * Misurato il 02/09/2026 sull'installazione dell'owner: il modello non
 * accetta audio, `whisper-cli` e `ffmpeg` non c'erano, il modello ggml
 * nemmeno, e `muffin doctor` era tutto verde — il primo a saperlo sarebbe
 * stato l'owner, dalla prima nota vocale non capita. Stessi default, stessi
 * nomi e stessi rimedi di `trascrivi`, per costruzione: questa funzione non
 * ha una lista sua.
 *
 * Non esegue niente. Un binario che c'è ma non parte lo scopre `trascrivi`,
 * e lo dice con l'errore del comando — qui si risponde alla domanda che si
 * può rispondere senza un processo.
 */
export function prerequisitiTrascrizione(
  deps: Pick<TrascriviDeps, 'whisperBin' | 'whisperModel' | 'ffmpegBin'>,
  path: string = process.env['PATH'] ?? '',
): Prerequisito[] {
  const ffmpegBin = deps.ffmpegBin ?? 'ffmpeg';
  const whisperBin = deps.whisperBin ?? 'whisper-cli';
  const ffmpeg = trovaBinario(ffmpegBin, path);
  const whisper = trovaBinario(whisperBin, path);
  const modello = deps.whisperModel;
  return [
    ffmpeg === null
      ? {
          cosa: 'ffmpeg',
          ok: false,
          why: nonInstallato('ffmpeg', ffmpegBin),
          rimedio: RIMEDIO_FFMPEG,
        }
      : { cosa: 'ffmpeg', ok: true, dove: ffmpeg },
    whisper === null
      ? {
          cosa: 'whisper.cpp',
          ok: false,
          why: nonInstallato('whisper.cpp', whisperBin),
          rimedio: RIMEDIO_WHISPER,
        }
      : { cosa: 'whisper.cpp', ok: true, dove: whisper },
    modello === undefined || modello === ''
      ? {
          cosa: 'modello whisper',
          ok: false,
          why: 'nessun modello whisper configurato',
          rimedio: MODELLO_MANCANTE,
        }
      : !existsSync(modello)
        ? {
            cosa: 'modello whisper',
            ok: false,
            why: `il modello whisper configurato non c'è: ${modello}`,
            rimedio: MODELLO_MANCANTE,
          }
        : modelloPlausibile(modello)
          ? { cosa: 'modello whisper', ok: true, dove: modello }
          : {
              cosa: 'modello whisper',
              ok: false,
              why: `il modello whisper sembra corrotto o incompleto (${modello}): non ha magic ggml e dimensione da modello`,
              rimedio: `rm ${modello}\n${MODELLO_MANCANTE}`,
            },
  ];
}

/**
 * Trascrive un file audio, o dice **perché no**.
 *
 * Non lancia: stessa postura di `loadImage`/`loadAudio`. Ogni fallimento qui è
 * una cosa da raccontare all'owner («questa nota vocale non l'ho capita, ed
 * ecco perché»), mai uno stack — e mai un silenzio, che sarebbe l'unico esito
 * davvero inaccettabile: una nota vocale ricevuta e non trascritta di cui
 * nessuno dice niente è un pezzo di conversazione perso senza traccia.
 */
export async function trascrivi(
  percorsoAudio: string,
  deps: TrascriviDeps = {},
): Promise<Trascrizione> {
  const whisperBin = deps.whisperBin ?? 'whisper-cli';
  const ffmpegBin = deps.ffmpegBin ?? 'ffmpeg';
  const timeoutMs = deps.timeoutMs ?? voiceTimeoutMs(deps.durationSeconds);
  const timings: VoiceStageTimings = {};
  const run =
    deps.run ??
    (async (bin, args, ms) => {
      const { stdout } = await esegui(bin, args, { timeout: ms, maxBuffer: 32 * 1024 * 1024 });
      return { stdout: String(stdout) };
    });

  if (deps.whisperModel === undefined || deps.whisperModel === '') {
    return {
      ok: false,
      why: 'nessun modello whisper configurato per la trascrizione in casa',
      rimedio: MODELLO_MANCANTE,
    };
  }
  // An implausible file at the model path (HTML error page, zeros, truncated
  // download) is named corrupt instead of handed to whisper to fail obscurely.
  // With recorded consent it is replaced; without, the remedy says how.
  if (existsSync(deps.whisperModel) && !modelloPlausibile(deps.whisperModel)) {
    if (deps.provisiona !== true) {
      return {
        ok: false,
        why: `il modello whisper sembra corrotto o incompleto (${deps.whisperModel}): non ha magic ggml e dimensione da modello`,
        rimedio: `rm ${deps.whisperModel}\n${MODELLO_MANCANTE}`,
      };
    }
    try {
      rmSync(deps.whisperModel, { force: true });
    } catch {
      // A directory or undeletable file at the path: the download below
      // fails honestly and the corrupt-file refusal after it stands.
    }
  }
  if (!existsSync(deps.whisperModel)) {
    // Checking again handles a failed explicit download without losing the remedy.
    if (deps.provisiona === true) {
      await assicuraModello(deps.whisperModel, {
        ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      });
    }
    if (!existsSync(deps.whisperModel)) {
      return {
        ok: false,
        why: `il modello whisper configurato non c'è: ${deps.whisperModel}`,
        rimedio: MODELLO_MANCANTE,
      };
    }
  }
  if (!modelloPlausibile(deps.whisperModel)) {
    return {
      ok: false,
      why: `il modello whisper sembra corrotto o incompleto (${deps.whisperModel}): non ha magic ggml e dimensione da modello`,
      rimedio: `rm ${deps.whisperModel}\n${MODELLO_MANCANTE}`,
    };
  }

  // Una cartella per chiamata, cancellata comunque vada. Il WAV convertito è
  // la voce dell'owner in chiaro e non deve restare in giro: `finally` la
  // toglie anche quando whisper fallisce, che è proprio il caso in cui
  // qualcuno sarebbe tentato di lasciarla lì «per guardarci».
  const lavoro = mkdtempSync(join(tmpdir(), 'muffin-audio-'));
  const wav = join(lavoro, 'audio.wav');
  const timed = async (
    stage: 'ffmpegMs' | 'whisperMs',
    bin: string,
    args: string[],
  ): Promise<{ stdout: string }> => {
    const start = Date.now();
    try {
      return await run(bin, args, timeoutMs);
    } finally {
      timings[stage] = Date.now() - start;
    }
  };
  try {
    try {
      // 16 kHz, mono, PCM 16 bit: è la forma che `whisper-cli` sa leggere, ed è
      // scritta così nel README di whisper.cpp.
      await timed('ffmpegMs', ffmpegBin, [
        '-nostdin',
        '-loglevel',
        'error',
        '-i',
        percorsoAudio,
        '-ar',
        '16000',
        '-ac',
        '1',
        '-c:a',
        'pcm_s16le',
        '-y',
        wav,
      ]);
    } catch (error) {
      return { ...manca(ffmpegBin, error, 'ffmpeg', RIMEDIO_FFMPEG), timings };
    }

    let stdout: string;
    try {
      // `-nt`: niente marcatori temporali, che qui sarebbero rumore dentro una
      // frase. `-l auto`: la lingua la riconosce lui — l'owner parla italiano,
      // ma inchiodarla vorrebbe dire trascrivere male ogni nota in un'altra.
      const res = await timed('whisperMs', whisperBin, [
        '-m',
        deps.whisperModel,
        '-f',
        wav,
        '-nt',
        '-l',
        'auto',
        '--output-txt',
        '-of',
        join(lavoro, 'out'),
      ]);
      stdout = res.stdout;
    } catch (error) {
      return { ...manca(whisperBin, error, 'whisper.cpp', RIMEDIO_WHISPER), timings };
    }

    // Il file, quando c'è: `--output-txt` scrive la trascrizione pulita, mentre
    // stdout porta anche le righe di avanzamento. Si legge il file e si ricade
    // su stdout solo se non è stato scritto.
    const file = `${join(lavoro, 'out')}.txt`;
    const testo = (existsSync(file) ? readFileSync(file, 'utf8') : stdout).trim();
    if (testo === '')
      return {
        ok: false,
        why: 'whisper non ha prodotto testo: forse la nota è silenziosa',
        timings,
      };
    return { ok: true, testo, timings };
  } finally {
    rmSync(lavoro, { recursive: true, force: true });
  }
}

/**
 * Un binario che non c'è dice una cosa sola e la dice bene; qualunque altro
 * fallimento resta quello che era.
 *
 * `ENOENT` da `execFile` significa «quel comando non esiste», e confonderlo con
 * un errore del comando stesso manderebbe l'owner a cercare un guasto in
 * whisper invece che a installarlo.
 */
function manca(
  bin: string,
  error: unknown,
  nome: string,
  rimedio: string,
): Extract<Trascrizione, { ok: false }> {
  const codice = (error as { code?: unknown } | null)?.code;
  if (codice === 'ENOENT') {
    return { ok: false, why: nonInstallato(nome, bin), rimedio };
  }
  const why = error instanceof Error ? error.message : String(error);
  return { ok: false, why: `${nome} ha fallito: ${why}` };
}

export type ModelloAssicurato =
  /** C'era già: nessuna rete toccata. */
  | { esito: 'presente' }
  /** Scaricato ora (142 MiB): la prossima nota vocale non aspetta nessuno. */
  | { esito: 'scaricato'; byte: number }
  /** Non c'è e non si è scaricato: la casa resta com'era, e lo si dice. */
  | { esito: 'fallito'; why: string };

export type AssicuraModelloDeps = {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  /**
   * Replace even a plausible-looking file. Only for recorded consent after
   * the smoke transcription failed at the whisper stage: magic and size
   * passed, whisper still cannot load it, so it is corrupt in a way the
   * plausibility gate cannot see. The old file stays until the new one is
   * validated and renamed over it.
   */
  sostituisci?: boolean;
};

/**
 * Il modello whisper c'è, o arriva adesso.
 *
 * Whisper remains the automatic fallback for attachments that require
 * local transcription. Setup does not need the model to connect the surface.
 *
 * Non lancia mai e su fallimento non lascia pezzi: la casa resta esattamente
 * com'era, e il chiamante dice il `why` invece di fingere. Un file plausibile
 * non si tocca, salvo `sostituisci` con consenso registrato.
 */
const downloadInCorso = new Map<string, Promise<ModelloAssicurato>>();

export async function assicuraModello(
  percorso: string,
  deps: AssicuraModelloDeps = {},
): Promise<ModelloAssicurato> {
  if (deps.sostituisci !== true && existsSync(percorso) && modelloPlausibile(percorso))
    return { esito: 'presente' };
  // Single-flight: two voice notes at once share one 142 MiB download.
  const inCorso = downloadInCorso.get(percorso);
  if (inCorso) return inCorso;
  const lavoro = scaricaModello(percorso, deps).finally(() => downloadInCorso.delete(percorso));
  downloadInCorso.set(percorso, lavoro);
  return lavoro;
}

async function scaricaModello(
  percorso: string,
  deps: AssicuraModelloDeps,
): Promise<ModelloAssicurato> {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? 10 * 60_000;
  let risposta: Response;
  try {
    risposta = await fetchFn(MODELLO_URL, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return {
      esito: 'fallito',
      why: `modello whisper non scaricato: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!risposta.ok) {
    return { esito: 'fallito', why: `modello whisper non scaricato: HTTP ${risposta.status}` };
  }
  const byte = Buffer.from(await risposta.arrayBuffer());
  if (byte.byteLength === 0)
    return { esito: 'fallito', why: 'modello whisper non scaricato: risposta vuota' };
  // A 200 that is not a model (HTML error page, zeros, truncated body) must
  // not be saved as one: existence used to make the corruption permanent.
  // Same gate as an existing file: ggml magic and a model's dimension.
  if (!bytePlausibili(byte))
    return {
      esito: 'fallito',
      why: `modello whisper non scaricato: risposta non plausibile (${byte.byteLength} byte, atteso un modello ggml)`,
    };
  // Unique per process (and per attempt): the gateway and a `surface enable`
  // CLI can provision at once, and a shared `.part` would interleave two
  // 142 MiB writes into one corrupt file renamed over the model.
  const parte = `${percorso}.${process.pid}.${randomUUID()}.part`;
  try {
    mkdirSync(dirname(percorso), { recursive: true });
    writeFileSync(parte, byte, { flag: 'wx' });
    renameSync(parte, percorso);
  } catch (error) {
    rmSync(parte, { force: true });
    return {
      esito: 'fallito',
      why: `modello whisper non scaricato: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { esito: 'scaricato', byte: byte.byteLength };
}

export type SmokeTrascrizione =
  | { ok: true; timings: VoiceStageTimings }
  | {
      ok: false;
      why: string;
      rimedio?: string;
      timings: VoiceStageTimings;
      /** Which process failed, when one ran: a whisper-stage failure on a
       * known-good silent WAV implicates the model (or the binary), and with
       * recorded consent the caller replaces the model and smokes again. */
      stage?: 'ffmpeg' | 'whisper';
    };

/** One second of 16 kHz mono PCM16 silence as a WAV file, built in memory. */
function wavSilenzio(): Buffer {
  const samples = 16_000;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(16_000, 24);
  buffer.writeUInt32LE(32_000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  return buffer;
}

/**
 * Green means it transcribed, not that files exist.
 *
 * Runs the real chain — ffmpeg converts a generated silent WAV, whisper-cli
 * loads the configured model and transcribes it — with a short deadline.
 * Silence may legitimately produce no text, so success is both processes
 * exiting cleanly, not non-empty output. A binary that is present but not
 * executable, or a corrupt model, fails here with the process error instead
 * of failing on the owner's first voice note.
 */
export async function smokeTrascrizione(
  deps: Pick<TrascriviDeps, 'whisperBin' | 'whisperModel' | 'ffmpegBin' | 'run'> & {
    timeoutMs?: number;
  } = {},
): Promise<SmokeTrascrizione> {
  const timings: VoiceStageTimings = {};
  const mancanti = prerequisitiTrascrizione(deps).filter(
    (x): x is Extract<Prerequisito, { ok: false }> => !x.ok,
  );
  if (mancanti.length > 0)
    return {
      ok: false,
      why: mancanti.map((x) => x.why).join(' · '),
      rimedio: mancanti.map((x) => x.rimedio).join('\n'),
      timings,
    };
  const ffmpegBin = deps.ffmpegBin ?? 'ffmpeg';
  const whisperBin = deps.whisperBin ?? 'whisper-cli';
  const timeoutMs = deps.timeoutMs ?? 60_000;
  const run =
    deps.run ??
    (async (bin: string, args: string[], ms: number) => {
      const { stdout } = await esegui(bin, args, { timeout: ms, maxBuffer: 32 * 1024 * 1024 });
      return { stdout: String(stdout) };
    });
  const lavoro = mkdtempSync(join(tmpdir(), 'muffin-audio-smoke-'));
  try {
    const sorgente = join(lavoro, 'silenzio.wav');
    const wav = join(lavoro, 'audio.wav');
    writeFileSync(sorgente, wavSilenzio());
    let start = Date.now();
    try {
      await run(
        ffmpegBin,
        [
          '-nostdin',
          '-loglevel',
          'error',
          '-i',
          sorgente,
          '-ar',
          '16000',
          '-ac',
          '1',
          '-c:a',
          'pcm_s16le',
          '-y',
          wav,
        ],
        timeoutMs,
      );
    } catch (error) {
      timings.ffmpegMs = Date.now() - start;
      const esito = manca(ffmpegBin, error, 'ffmpeg', RIMEDIO_FFMPEG);
      return {
        ...esito,
        rimedio: esito.rimedio ?? RIMEDIO_FFMPEG,
        stage: 'ffmpeg' as const,
        timings,
      };
    }
    timings.ffmpegMs = Date.now() - start;
    start = Date.now();
    try {
      await run(
        whisperBin,
        [
          '-m',
          deps.whisperModel ?? '',
          '-f',
          wav,
          '-nt',
          '-l',
          'auto',
          '--output-txt',
          '-of',
          join(lavoro, 'out'),
        ],
        timeoutMs,
      );
    } catch (error) {
      timings.whisperMs = Date.now() - start;
      const esito = manca(whisperBin, error, 'whisper.cpp', RIMEDIO_WHISPER);
      // The WAV is known-good and ffmpeg already passed, so a whisper-stage
      // failure means the binary or the model file. The remedy names both:
      // reinstall whisper, or replace a model that only looked plausible.
      const modello = deps.whisperModel ?? '';
      return {
        ...esito,
        rimedio:
          esito.rimedio ??
          `${RIMEDIO_WHISPER}\noppure il modello è corrotto: rm ${modello}\n${MODELLO_MANCANTE}`,
        stage: 'whisper' as const,
        timings,
      };
    }
    timings.whisperMs = Date.now() - start;
    return { ok: true, timings };
  } finally {
    rmSync(lavoro, { recursive: true, force: true });
  }
}
