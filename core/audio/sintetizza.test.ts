import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  durataWav,
  prerequisitiSintesi,
  sintetizza,
  smokeSintesi,
  VOCE_MIN_BYTE,
} from './sintetizza.js';

/**
 * La voce in uscita sintetizzata in casa (#1319), speculare a
 * `trascrivi.test.ts`: nessun test lancia Piper davvero, il seam `run`
 * finge i due processi. Ciò che si prova è il contratto — rimedi veri,
 * testo su stdin e mai in argv, differenza fra «non installato» e
 * «ha fallito», niente scaricato in silenzio.
 */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muffin-sintetizza-test-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A plausible voice pair on disk: model over the size gate, config beside it. */
const voceFinta = (): string => {
  const modello = join(dir, 'it_IT-paola-medium.onnx');
  writeFileSync(modello, Buffer.alloc(VOCE_MIN_BYTE));
  writeFileSync(`${modello}.json`, '{}');
  return modello;
};

/** One second of 22050 Hz mono PCM16 WAV, built in memory. */
const wavUnSecondo = (): Buffer => {
  const rate = 22_050;
  const buffer = Buffer.alloc(44 + rate * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + rate * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(rate * 2, 40);
  return buffer;
};

/** Fake piper + ffmpeg: piper writes the WAV it was told to, ffmpeg the Ogg. */
const processiFinti =
  (visti: { bin: string; args: string[]; input?: string }[]) =>
  async (bin: string, args: string[], _ms: number, input?: string) => {
    visti.push({ bin, args, ...(input === undefined ? {} : { input }) });
    if (bin.includes('piper')) {
      writeFileSync(args[args.indexOf('--output_file') + 1]!, wavUnSecondo());
    } else {
      writeFileSync(args[args.length - 1]!, Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64)]));
    }
    return { stdout: '' };
  };

describe('sintetizza: piper poi ffmpeg, testo su stdin', () => {
  it('produce Ogg/Opus con durata, e il testo non è mai un argomento', async () => {
    const visti: { bin: string; args: string[]; input?: string }[] = [];
    const esito = await sintetizza('Ciao Giusto, ecco la risposta.', {
      piperModel: voceFinta(),
      run: processiFinti(visti),
    });
    expect(esito.ok).toBe(true);
    if (!esito.ok) return;
    expect(esito.ogg.toString('latin1', 0, 4)).toBe('OggS');
    expect(esito.durationSeconds).toBe(1);
    expect(esito.timings.piperMs).toBeDefined();
    expect(esito.timings.ffmpegMs).toBeDefined();
    const piper = visti.find((v) => v.bin.includes('piper'))!;
    expect(piper.input).toContain('Ciao Giusto');
    expect(piper.args.join(' ')).not.toContain('Ciao');
    expect(piper.args).toContain('--model');
    const ffmpeg = visti.find((v) => v.bin.includes('ffmpeg'))!;
    expect(ffmpeg.args).toContain('libopus');
  });

  it('speaker configurato passa a piper, assente non passa', async () => {
    const visti: { bin: string; args: string[]; input?: string }[] = [];
    await sintetizza('Prova.', { piperModel: voceFinta(), speaker: 2, run: processiFinti(visti) });
    expect(visti[0]!.args).toContain('--speaker');
    expect(visti[0]!.args).toContain('2');
  });

  it('testo vuoto: rifiuto dichiarato, nessun processo', async () => {
    let girato = false;
    const esito = await sintetizza('  ', {
      piperModel: voceFinta(),
      run: async () => {
        girato = true;
        return { stdout: '' };
      },
    });
    expect(esito.ok).toBe(false);
    expect(girato).toBe(false);
  });
});

describe('quando manca un pezzo, lo dice con il comando che lo ripara', () => {
  it('nessuna voce configurata: rimedio con la coppia .onnx + .onnx.json, nessun processo', async () => {
    let girato = false;
    const esito = await sintetizza('Ciao.', {
      run: async () => {
        girato = true;
        return { stdout: '' };
      },
    });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.why).toContain('audio.tts.piperModel');
    expect(esito.rimedio).toContain('it_IT-paola-medium.onnx');
    expect(esito.rimedio).toContain('.onnx.json');
    expect(girato).toBe(false);
  });

  it('voce senza .onnx.json accanto: nominata, non scaricata in silenzio', async () => {
    const modello = join(dir, 'voce.onnx');
    writeFileSync(modello, Buffer.alloc(VOCE_MIN_BYTE));
    const esito = await sintetizza('Ciao.', { piperModel: modello, run: processiFinti([]) });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.why).toContain('.onnx.json');
  });

  it('file piccolo al percorso della voce: corrotto, non una voce', async () => {
    const modello = join(dir, 'voce.onnx');
    writeFileSync(modello, '<html>404</html>');
    writeFileSync(`${modello}.json`, '{}');
    const esito = await sintetizza('Ciao.', { piperModel: modello, run: processiFinti([]) });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.why).toContain('corrotta');
  });

  it('nome modello nudo: rifiutato prima di Piper, zero processi', async () => {
    let girato = false;
    const esito = await sintetizza('Ciao.', {
      piperModel: 'it_IT-paola-medium',
      run: async () => {
        girato = true;
        return { stdout: '' };
      },
    });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.why).toContain('percorso .onnx');
    expect(girato).toBe(false);
  });

  it('piper non installato è diverso da piper che fallisce', async () => {
    const enoent = Object.assign(new Error('spawn piper ENOENT'), { code: 'ENOENT' });
    const assente = await sintetizza('Ciao.', {
      piperModel: voceFinta(),
      run: async () => {
        throw enoent;
      },
    });
    expect(assente.ok).toBe(false);
    if (assente.ok) return;
    expect(assente.why).toContain('non è installato');
    expect(assente.rimedio).toContain('piper-tts');

    const rotto = await sintetizza('Ciao.', {
      piperModel: voceFinta(),
      run: async () => {
        throw new Error('model load failed');
      },
    });
    expect(rotto.ok).toBe(false);
    if (rotto.ok) return;
    expect(rotto.why).toContain('ha fallito');
    expect(rotto.rimedio).toBeUndefined();
  });

  it('piper che non scrive audio: dichiarato, non una bolla vuota', async () => {
    const esito = await sintetizza('Ciao.', {
      piperModel: voceFinta(),
      run: async () => ({ stdout: '' }),
    });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.why).toContain('non ha prodotto audio');
  });
});

describe('prerequisitiSintesi: la stessa domanda di doctor, prima', () => {
  it('binari assenti dal PATH e voce assente: tre righe con rimedio', () => {
    const vuota = join(dir, 'vuota');
    mkdirSync(vuota);
    const esito = prerequisitiSintesi({}, vuota);
    expect(esito.map((x) => x.cosa)).toEqual(['ffmpeg', 'piper', 'voce piper']);
    expect(esito.every((x) => !x.ok)).toBe(true);
  });

  it('tutto presente: ok con dove', () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'piper'), '');
    const esito = prerequisitiSintesi({ piperModel: voceFinta() }, bin);
    expect(esito.every((x) => x.ok)).toBe(true);
  });
});

describe('smokeSintesi e durataWav', () => {
  it('smoke verde solo se la catena produce Ogg', async () => {
    const ok = await smokeSintesi({ piperModel: voceFinta(), run: processiFinti([]) });
    expect(ok.ok).toBe(true);
    const rotto = await smokeSintesi({
      piperModel: voceFinta(),
      run: async () => {
        throw new Error('boom');
      },
    });
    expect(rotto.ok).toBe(false);
  });

  it('durata dall header, undefined su byte illeggibili', () => {
    expect(durataWav(wavUnSecondo())).toBe(1);
    expect(durataWav(Buffer.from('non un wav'))).toBeUndefined();
    expect(durataWav(Buffer.alloc(0))).toBeUndefined();
  });
});
