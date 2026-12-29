import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioLoad } from '../../agent/audio.js';
import type { AudioBlock } from '../../agent/providers/types.js';
import { MODELLO_MAGIC_GGML, MODELLO_MIN_BYTE } from './trascrivi.js';
import { decidiVoce, type MisuraAudio } from './voce.js';

/**
 * Il bivio che l'owner ha disegnato il 28/08/2026: «se il modello supporta
 * audio lo mandiamo al modello direttamente, altrimenti usiamo whisper.cpp,
 * quindi facciamo entrambe le cose, ma scegliamo quale fare in base al modello
 * a cui stiamo mandando».
 *
 * Misura e caricamento sono stub iniettati; whisper resta vero ma finto
 * (`run` scrive la trascrizione senza eseguire niente). Questi test provano
 * che la scelta la fa il **modello** e non una manopola, e soprattutto che non
 * esiste un terzo esito silenzioso: una nota vocale ricevuta di cui nessuno
 * dice niente è un pezzo di conversazione perso senza traccia.
 *
 * I byte veri restano coperti da `agent/audio.test.ts`; il cablaggio di
 * produzione (`carica: loadAudio`, `misuraAudio: audioAccettato`) vive in
 * `cli/surface.ts` ed è garantito dal typecheck.
 */

const BLOCCO: AudioBlock = { type: 'audio', mediaType: 'audio/ogg', data: 'T2dnUw==' };

const caricaOk = (_percorso: string): AudioLoad => ({ ok: true, block: BLOCCO });
const caricaRotta =
  (why: string): ((_percorso: string) => AudioLoad) =>
  (_percorso) => ({ ok: false, why });

const misuraSi: MisuraAudio = async () => true;
const misuraNo: MisuraAudio = async () => false;

let dir: string;
let audio: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muffin-voce-test-'));
  audio = join(dir, 'vocale.ogg');
  writeFileSync(audio, Buffer.concat([Buffer.from('OggS', 'latin1'), Buffer.alloc(32)]));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Un modello whisper che esiste, e un `run` che finge di trascrivere. */
const conWhisper = (): {
  whisperModel: string;
  run: (b: string, a: string[]) => Promise<{ stdout: string }>;
} => {
  const m = join(dir, 'ggml-base.bin');
  const byte = Buffer.alloc(MODELLO_MIN_BYTE);
  byte.writeUInt32LE(MODELLO_MAGIC_GGML, 0);
  writeFileSync(m, byte);
  return {
    whisperModel: m,
    run: async (bin, args) => {
      const out = args[args.indexOf('-of') + 1];
      if (bin === 'whisper-cli' && out !== undefined) {
        writeFileSync(`${out}.txt`, 'ciao, è una nota vocale');
      }
      return { stdout: '' };
    },
  };
};

describe('chi ascolta, ascolta', () => {
  it('un modello con audio in ingresso riceve i byte, e whisper non gira nemmeno', async () => {
    let girato = false;
    const esito = await decidiVoce(audio, {
      carica: caricaOk,
      misuraAudio: misuraSi,
      ...conWhisper(),
      run: async () => {
        girato = true;
        return { stdout: '' };
      },
    });
    expect(esito.modo).toBe('ascolta');
    if (esito.modo !== 'ascolta') return;
    expect(esito.blocco.mediaType).toBe('audio/ogg');
    expect(girato).toBe(false);
  });

  it('retains a bounded local excerpt when the configured transcription is ready', async () => {
    const { whisperModel } = conWhisper();
    const whisperBin = join(dir, 'whisper-cli');
    const ffmpegBin = join(dir, 'ffmpeg');
    writeFileSync(whisperBin, '');
    writeFileSync(ffmpegBin, '');
    const prefix = 'x'.repeat(2046);
    const esito = await decidiVoce(audio, {
      carica: caricaOk,
      misuraAudio: misuraSi,
      retainPrivateHistory: true,
      whisperModel,
      whisperBin,
      ffmpegBin,
      run: async (bin, args, timeoutMs) => {
        expect(timeoutMs).toBe(10_000);
        if (bin === whisperBin) {
          writeFileSync(`${args[args.indexOf('-of') + 1]}.txt`, `${prefix}🦊 local suffix`);
        }
        return { stdout: '' };
      },
    });
    expect(esito).toMatchObject({
      modo: 'ascolta',
      blocco: BLOCCO,
      privateHistoryExcerpt: `${prefix}…`,
    });
  });

  it('keeps the direct audio path without provisioning when local transcription is unavailable', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const run = vi.fn(async () => ({ stdout: '' }));
    const esito = await decidiVoce(audio, {
      carica: caricaOk,
      misuraAudio: misuraSi,
      retainPrivateHistory: true,
      whisperModel: join(dir, 'missing.bin'),
      provisiona: true,
      fetch,
      run,
    });
    expect(esito).toMatchObject({ modo: 'ascolta', blocco: BLOCCO });
    expect(fetch).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('chi non ascolta, legge', () => {
  /**
   * È il caso dell'owner oggi: `qwen/qwen3.8-27b` dichiara
   * `["text","image","video"]`, misurato il 28/08/2026. La voce non esce di
   * casa, e nessun byte audio parte.
   */
  it('un modello senza audio in ingresso fa trascrivere in casa', async () => {
    const esito = await decidiVoce(audio, {
      carica: caricaOk,
      misuraAudio: misuraNo,
      ...conWhisper(),
    });
    expect(esito).toMatchObject({
      modo: 'trascritto',
      testo: 'ciao, è una nota vocale',
      fallbackReason: 'il modello non accetta audio',
    });
  });

  it.each([true, false])(
    'does not create a transferable transcript for a chain (audio %s)',
    async (accepts) => {
      const whisper = conWhisper();
      const run = vi.fn(whisper.run);
      const result = await decidiVoce(audio, {
        ...whisper,
        run,
        directOnly: true,
        carica: caricaRotta('codec'),
        misuraAudio: async () => accepts,
      });
      expect(result).toMatchObject({
        modo: 'no',
        why: expect.stringContaining(accepts ? 'codec' : 'non accetta audio'),
      });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('holds unverified audio even when private history and local transcription are available', async () => {
    const carica = vi.fn(caricaOk);
    const whisper = conWhisper();
    const run = vi.fn(whisper.run);
    const esito = await decidiVoce(audio, {
      carica,
      misuraAudio: async () => undefined,
      retainPrivateHistory: true,
      ...whisper,
      run,
    });
    expect(esito).toMatchObject({
      modo: 'no',
      why: expect.stringContaining('capacità audio non verificata'),
    });
    expect(carica).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('e quando non si può fare né l uno né l altro', () => {
  it('lo dice, con il rimedio, invece di tacere', async () => {
    const esito = await decidiVoce(audio, {
      carica: caricaOk,
      misuraAudio: misuraNo,
      run: async () => ({ stdout: '' }),
    });
    expect(esito.modo).toBe('no');
    if (esito.modo !== 'no') return;
    expect(esito.why).toContain('non accetta audio');
    expect(esito.rimedio).toContain('huggingface.co');
  });

  /**
   * Il modello ascolterebbe, ma questi byte non glieli possiamo dare: il file
   * non è un audio riconoscibile. Non è la fine — la trascrizione locale non ha
   * quel limite, e provarla è meglio che chiudere lì.
   */
  it('un modello che ascolta ma byte che non sappiamo nominare ricade sulla trascrizione', async () => {
    const esito = await decidiVoce(join(dir, 'roba.ogg'), {
      carica: caricaRotta('non è Ogg, WAV, MP3 o MP4/M4A'),
      misuraAudio: misuraSi,
      ...conWhisper(),
    });
    expect(esito).toMatchObject({
      modo: 'trascritto',
      fallbackReason: expect.stringContaining('codec'),
    });
  });
});

describe('audio.mode dichiarato (#1316)', () => {
  it('local transcribes without probing the catalogue at all', async () => {
    const misura = vi.fn(async () => undefined);
    const carica = vi.fn(caricaOk);
    const esito = await decidiVoce(audio, {
      carica,
      misuraAudio: misura,
      mode: 'local',
      ...conWhisper(),
    });
    expect(esito.modo).toBe('trascritto');
    expect(misura).not.toHaveBeenCalled();
    expect(carica).not.toHaveBeenCalled();
    expect(esito.timings?.probeMs).toBeUndefined();
    expect(esito.timings?.totalMs).toBeTypeOf('number');
  });

  it('local still honours an unverified destination, without probing', async () => {
    const misura = vi.fn(async () => false);
    const whisper = conWhisper();
    const run = vi.fn(whisper.run);
    const esito = await decidiVoce(audio, {
      carica: caricaOk,
      misuraAudio: misura,
      mode: 'local',
      destinationVerified: false,
      ...whisper,
      run,
    });
    expect(esito).toMatchObject({
      modo: 'no',
      why: expect.stringContaining('destinazione non verificata'),
    });
    expect(misura).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('direct refuses local transcription and says so', async () => {
    const whisper = conWhisper();
    const run = vi.fn(whisper.run);
    const esito = await decidiVoce(audio, {
      carica: caricaOk,
      misuraAudio: misuraNo,
      mode: 'direct',
      ...whisper,
      run,
    });
    expect(esito).toMatchObject({ modo: 'no', why: expect.stringContaining('"direct"') });
    expect(run).not.toHaveBeenCalled();
  });

  it('unverified in auto names the local-mode way out', async () => {
    const esito = await decidiVoce(audio, {
      carica: caricaOk,
      misuraAudio: async () => undefined,
      ...conWhisper(),
    });
    expect(esito).toMatchObject({
      modo: 'no',
      rimedio: expect.stringContaining('audio.mode'),
    });
  });
});
