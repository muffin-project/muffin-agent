import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { RIMEDIO_FFMPEG, trovaBinario } from './trascrivi.js';

const esegui = promisify(execFile);

/**
 * La voce di Muffin, sintetizzata **in casa** (#1319, slice 5).
 *
 * Speculare a `trascrivi.ts`: stesso contratto (non lancia mai,
 * `{ok} | {ok:false, why, rimedio}`), stessi prerequisiti dichiarati,
 * niente installato o scaricato da Muffin, processi decisi da Muffin con
 * array di argomenti e mai una shell. Il testo da dire è la risposta
 * owner-private — il contenuto più sensibile che Muffin produce — quindi
 * non esce di casa: nessun provider cloud, nessuna clonazione, la voce è
 * un modello Piper locale scelto e dichiarato dall'owner in config
 * (`audio.tts`), e senza quella dichiarazione la funzione è spenta.
 *
 * **Due binari, nessuno dei due lo installiamo noi.** Piper legge testo da
 * stdin e scrive WAV (`piper --model <voce.onnx> --output_file out.wav`,
 * verificato sul README di piper1-gpl il 29/12/2026); Telegram vuole
 * Ogg/Opus per la bolla vocale, quindi `ffmpeg` — già prerequisito
 * dell'ingresso — converte. Il testo viaggia su **stdin**, mai come
 * argomento: un argomento finisce in `ps`, stdin no.
 *
 * Il modello è un file `.onnx` con il suo `.onnx.json` accanto (la coppia
 * che Piper esige). Un nome nudo senza percorso non viene risolto né
 * scaricato: `piper-tts` saprebbe scaricare la voce da solo, e scaricare
 * ~63 MiB sulla macchina di qualcuno senza chiederglielo non è un
 * default, è una decisione presa al posto suo — stessa regola del
 * modello whisper.
 */

/** Stage timings in milliseconds. Never carries text or audio content. */
export type SintesiTimings = {
  piperMs?: number;
  ffmpegMs?: number;
  totalMs?: number;
};

export type Sintesi =
  | {
      ok: true;
      /** Ogg/Opus bytes, ready for Telegram `sendVoice`. */
      ogg: Buffer;
      /** Declared duration from the WAV header, when readable. */
      durationSeconds?: number;
      timings: SintesiTimings;
    }
  | { ok: false; why: string; rimedio?: string; timings: SintesiTimings };

export type SintetizzaDeps = {
  /** Il binario Piper. Default: `piper`, cercato nel PATH. */
  piperBin?: string;
  /** Il modello voce `.onnx` (con `.onnx.json` accanto). Nessun default. */
  piperModel?: string | undefined;
  /** Speaker index for multi-speaker models (`--speaker`). Default: Piper's. */
  speaker?: number;
  /** Il convertitore. Default: `ffmpeg`, cercato nel PATH. */
  ffmpegBin?: string;
  /** Per-process deadline. 600 spoken chars synthesize in seconds even on a slow CPU. */
  timeoutMs?: number;
  /** Solo per i test. `input` is stdin: the text to speak, never an argument. */
  run?: (
    bin: string,
    args: string[],
    timeoutMs: number,
    input?: string,
  ) => Promise<{ stdout: string }>;
};

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * A Piper voice is tens of MiB (`it_IT-paola-medium` is ~63 MiB); a file
 * under 1 MiB at the model path is an error page or a truncated download,
 * not a voice. Plausibility gate only: the smoke synthesis is the proof.
 */
export const VOCE_MIN_BYTE = 1024 * 1024;

/**
 * One remedy per piece, read from two places: here when a reply already
 * wants speaking, and from `muffin doctor` before one does. Commands
 * verified 2026-12-29: `pip install piper-tts` installs the `piper`
 * command (piper1-gpl README); the voice pair lives at
 * `rhasspy/piper-voices` under `it/it_IT/paola/medium/`.
 */
export const RIMEDIO_PIPER = 'pip install piper-tts   # oppure: github.com/OHF-Voice/piper1-gpl';
export const VOCE_URL_BASE =
  'https://huggingface.co/rhasspy/piper-voices/resolve/main/it/it_IT/paola/medium';
export const VOCE_MANCANTE = [
  'curl -L --create-dirs -o ~/.muffin/models/it_IT-paola-medium.onnx \\',
  `  ${VOCE_URL_BASE}/it_IT-paola-medium.onnx`,
  'curl -L -o ~/.muffin/models/it_IT-paola-medium.onnx.json \\',
  `  ${VOCE_URL_BASE}/it_IT-paola-medium.onnx.json`,
  '# poi in config.json: "audio": { "tts": { "piperModel": "<home>/.muffin/models/it_IT-paola-medium.onnx" } }',
].join('\n');

function nonInstallato(nome: string, bin: string): string {
  return `${nome} non è installato (${bin} non è nel PATH)`;
}

export type PrerequisitoSintesi =
  | { cosa: 'ffmpeg' | 'piper' | 'voce piper'; ok: true; dove: string }
  | { cosa: 'ffmpeg' | 'piper' | 'voce piper'; ok: false; why: string; rimedio: string };

function vocePlausibile(percorso: string): { ok: true } | { ok: false; why: string } {
  // A bare model name must never reach Piper, which downloads it silently:
  // only an explicit .onnx path is a voice the owner chose on disk.
  if (!percorso.includes('/') || !percorso.endsWith('.onnx'))
    return {
      ok: false,
      why: `la voce piper configurata non è un percorso .onnx: ${percorso} (un nome nudo farebbe scaricare la voce a Piper)`,
    };
  try {
    const stat = statSync(percorso);
    if (!stat.isFile())
      return { ok: false, why: `la voce piper configurata non è un file: ${percorso}` };
    if (stat.size < VOCE_MIN_BYTE)
      return {
        ok: false,
        why: `la voce piper sembra corrotta o incompleta (${percorso}): ${stat.size} byte, una voce vera è decine di MiB`,
      };
  } catch {
    return { ok: false, why: `la voce piper configurata non c'è: ${percorso}` };
  }
  if (!existsSync(`${percorso}.json`))
    return {
      ok: false,
      why: `manca la configurazione della voce piper: ${percorso}.json (Piper esige la coppia .onnx + .onnx.json)`,
    };
  return { ok: true };
}

/**
 * Ciò che `sintetizza` troverebbe mancante, detto **prima** che una
 * risposta voglia essere parlata — la stessa domanda che `doctor` pone
 * per l'ingresso. Non esegue niente.
 */
export function prerequisitiSintesi(
  deps: Pick<SintetizzaDeps, 'piperBin' | 'piperModel' | 'ffmpegBin'>,
  path: string = process.env['PATH'] ?? '',
): PrerequisitoSintesi[] {
  const ffmpegBin = deps.ffmpegBin ?? 'ffmpeg';
  const piperBin = deps.piperBin ?? 'piper';
  const ffmpeg = trovaBinario(ffmpegBin, path);
  const piper = trovaBinario(piperBin, path);
  const modello = deps.piperModel;
  const voce =
    modello === undefined || modello === ''
      ? {
          cosa: 'voce piper' as const,
          ok: false as const,
          why: 'nessuna voce piper configurata (audio.tts.piperModel)',
          rimedio: VOCE_MANCANTE,
        }
      : (() => {
          const esito = vocePlausibile(modello);
          return esito.ok
            ? { cosa: 'voce piper' as const, ok: true as const, dove: modello }
            : {
                cosa: 'voce piper' as const,
                ok: false as const,
                why: esito.why,
                rimedio: VOCE_MANCANTE,
              };
        })();
  return [
    ffmpeg === null
      ? {
          cosa: 'ffmpeg',
          ok: false,
          why: nonInstallato('ffmpeg', ffmpegBin),
          rimedio: RIMEDIO_FFMPEG,
        }
      : { cosa: 'ffmpeg', ok: true, dove: ffmpeg },
    piper === null
      ? { cosa: 'piper', ok: false, why: nonInstallato('piper', piperBin), rimedio: RIMEDIO_PIPER }
      : { cosa: 'piper', ok: true, dove: piper },
    voce,
  ];
}

/** Duration from a PCM WAV header, or undefined when the header is unreadable. */
export function durataWav(byte: Buffer): number | undefined {
  try {
    if (byte.byteLength < 44 || byte.toString('latin1', 0, 4) !== 'RIFF') return undefined;
    let offset = 12;
    let byteRate: number | undefined;
    while (offset + 8 <= byte.byteLength) {
      const id = byte.toString('latin1', offset, offset + 4);
      const size = byte.readUInt32LE(offset + 4);
      if (id === 'fmt ' && size >= 16 && offset + 8 + 16 <= byte.byteLength) {
        byteRate = byte.readUInt32LE(offset + 8 + 8);
      } else if (id === 'data') {
        if (byteRate === undefined || byteRate <= 0) return undefined;
        const seconds = Math.round(size / byteRate);
        return seconds > 0 ? seconds : undefined;
      }
      offset += 8 + size + (size % 2);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Dice un testo, o dice **perché no**. Non lancia mai: ogni fallimento è
 * una cosa da raccontare accanto al testo già consegnato, mai uno stack
 * e mai un silenzio.
 */
export async function sintetizza(testo: string, deps: SintetizzaDeps = {}): Promise<Sintesi> {
  const started = Date.now();
  const timings: SintesiTimings = {};
  const done = (esito: Sintesi): Sintesi => ({
    ...esito,
    timings: { ...timings, totalMs: Date.now() - started },
  });
  if (testo.trim() === '')
    return done({ ok: false, why: 'niente da dire: il testo è vuoto', timings });
  // The voice pair is checked before any process runs — a bare model name
  // must never reach Piper, which would download it silently. The two
  // binaries are not pre-checked: `ENOENT` from the run itself is the
  // same fact `prerequisitiSintesi` reports to doctor, said once.
  const modello = deps.piperModel;
  if (modello === undefined || modello === '')
    return done({
      ok: false,
      why: 'nessuna voce piper configurata (audio.tts.piperModel)',
      rimedio: VOCE_MANCANTE,
      timings,
    });
  const voce = vocePlausibile(modello);
  if (!voce.ok) return done({ ok: false, why: voce.why, rimedio: VOCE_MANCANTE, timings });

  const piperBin = deps.piperBin ?? 'piper';
  const ffmpegBin = deps.ffmpegBin ?? 'ffmpeg';
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run =
    deps.run ??
    (async (bin: string, args: string[], ms: number, input?: string) => {
      const { stdout } = await esegui(bin, args, {
        timeout: ms,
        maxBuffer: 32 * 1024 * 1024,
        ...(input === undefined ? {} : { input }),
      });
      return { stdout: String(stdout) };
    });

  // Una cartella per chiamata, cancellata comunque vada: il WAV è la
  // risposta dell'owner in chiaro e non deve restare in giro.
  const lavoro = mkdtempSync(join(tmpdir(), 'muffin-voce-uscita-'));
  const wav = join(lavoro, 'voce.wav');
  const ogg = join(lavoro, 'voce.ogg');
  const timed = async (
    stage: 'piperMs' | 'ffmpegMs',
    bin: string,
    args: string[],
    input?: string,
  ): Promise<void> => {
    const start = Date.now();
    try {
      await run(bin, args, timeoutMs, input);
    } finally {
      timings[stage] = Date.now() - start;
    }
  };
  try {
    try {
      await timed(
        'piperMs',
        piperBin,
        [
          '--model',
          modello,
          ...(deps.speaker === undefined ? [] : ['--speaker', String(deps.speaker)]),
          '--output_file',
          wav,
        ],
        `${testo}\n`,
      );
    } catch (error) {
      return done({ ...manca(piperBin, error, 'piper', RIMEDIO_PIPER), timings });
    }
    let wavBytes: Buffer;
    try {
      wavBytes = readFileSync(wav);
    } catch {
      return done({ ok: false, why: 'piper non ha prodotto audio', timings });
    }
    if (wavBytes.byteLength <= 44 || wavBytes.toString('latin1', 0, 4) !== 'RIFF')
      return done({
        ok: false,
        why: 'piper non ha prodotto audio (WAV vuoto o illeggibile)',
        timings,
      });
    const durationSeconds = durataWav(wavBytes);
    try {
      // Ogg/Opus mono: la forma che `sendVoice` esige per la bolla vocale.
      await timed('ffmpegMs', ffmpegBin, [
        '-nostdin',
        '-loglevel',
        'error',
        '-i',
        wav,
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-ar',
        '48000',
        '-ac',
        '1',
        '-y',
        ogg,
      ]);
    } catch (error) {
      return done({ ...manca(ffmpegBin, error, 'ffmpeg', RIMEDIO_FFMPEG), timings });
    }
    let oggBytes: Buffer;
    try {
      oggBytes = readFileSync(ogg);
    } catch {
      return done({ ok: false, why: 'ffmpeg non ha prodotto audio', timings });
    }
    if (oggBytes.byteLength === 0 || oggBytes.toString('latin1', 0, 4) !== 'OggS')
      return done({
        ok: false,
        why: 'ffmpeg non ha prodotto audio (Ogg vuoto o illeggibile)',
        timings,
      });
    return done({
      ok: true,
      ogg: oggBytes,
      ...(durationSeconds === undefined ? {} : { durationSeconds }),
      timings,
    });
  } finally {
    rmSync(lavoro, { recursive: true, force: true });
  }
}

function manca(
  bin: string,
  error: unknown,
  nome: string,
  rimedio: string,
): Extract<Sintesi, { ok: false }> {
  const codice = (error as { code?: unknown } | null)?.code;
  if (codice === 'ENOENT')
    return { ok: false, why: nonInstallato(nome, bin), rimedio, timings: {} };
  const why = error instanceof Error ? error.message : String(error);
  // Process errors can echo argv (paths), never the spoken text: the text
  // travels on stdin precisely so it cannot land in an error string.
  return { ok: false, why: `${nome} ha fallito: ${why}`, timings: {} };
}

export type SmokeSintesi =
  | { ok: true; timings: SintesiTimings }
  | { ok: false; why: string; rimedio?: string; timings: SintesiTimings };

/**
 * Green means it spoke, not that files exist: synthesize one fixed short
 * phrase (no owner content) through the real Piper + ffmpeg chain.
 */
export async function smokeSintesi(deps: SintetizzaDeps = {}): Promise<SmokeSintesi> {
  const esito = await sintetizza('Prova.', deps);
  if (esito.ok) return { ok: true, timings: esito.timings };
  return {
    ok: false,
    why: esito.why,
    ...(esito.rimedio === undefined ? {} : { rimedio: esito.rimedio }),
    timings: esito.timings,
  };
}
