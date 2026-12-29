import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assicuraModello,
  MODELLO_MAGIC_GGML,
  MODELLO_MANCANTE,
  MODELLO_MIN_BYTE,
  prerequisitiTrascrizione,
  RIMEDIO_FFMPEG,
  RIMEDIO_WHISPER,
  smokeTrascrizione,
  trascrivi,
  voiceTimeoutMs,
} from './trascrivi.js';

/**
 * La voce dell'owner trascritta in casa, e cosa succede quando non si può.
 *
 * Il ramo che gira oggi: `qwen/qwen3.8-27b` non accetta audio in ingresso —
 * misurato sull'elenco modelli di OpenRouter il 28/08/2026 — quindi una nota
 * vocale passa di qui e non esce di casa.
 *
 * Nessuno di questi test lancia whisper davvero: il seam `run` esiste per
 * questo. Ciò che viene provato è tutto il resto, che è dove stanno i difetti
 * veri — i rimedi, la pulizia del temporaneo, e la differenza fra «non
 * installato» e «ha fallito».
 */

let dir: string;
let audio: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'muffin-trascrivi-test-'));
  audio = join(dir, 'vocale.ogg');
  writeFileSync(audio, 'OggS finto');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Byte da modello plausibile: magic ggml e dimensione sopra la soglia. */
const modelloBytes = (extra = 0): Buffer => {
  const byte = Buffer.alloc(MODELLO_MIN_BYTE + extra);
  byte.writeUInt32LE(MODELLO_MAGIC_GGML, 0);
  return byte;
};

/** Un modello che c'è per davvero, perché `trascrivi` guarda che esista. */
const modelloFinto = (): string => {
  const m = join(dir, 'ggml-base.bin');
  writeFileSync(m, modelloBytes());
  return m;
};

describe('quando manca un pezzo, lo dice con il comando che lo ripara', () => {
  /**
   * Il difetto che questo chiude è quello riparato in #223 e #224: un rimedio
   * stampato che non funziona più. I comandi qui dentro sono stati verificati
   * il 28/08/2026 — la formula Homebrew `whisper-cpp` (1.9.2) installa
   * `whisper-cli`, lo chiama così il suo stesso test, e l'URL del modello
   * risponde 200.
   */
  it('nessun modello configurato: dice come scaricarlo, e non prova a girare', async () => {
    let girato = false;
    const esito = await trascrivi(audio, {
      run: async () => {
        girato = true;
        return { stdout: '' };
      },
    });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.rimedio).toContain('ggml-base.bin');
    expect(esito.rimedio).toContain('huggingface.co');
    // Non si converte niente per poi scoprire che non c'è chi lo legga.
    expect(girato).toBe(false);
  });

  it('modello configurato ma non sul disco: stesso rimedio, e lo nomina', async () => {
    const esito = await trascrivi(audio, {
      whisperModel: join(dir, 'mai-scaricato.bin'),
      run: async () => ({ stdout: '' }),
    });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.why).toContain('mai-scaricato.bin');
    expect(esito.rimedio).toContain('huggingface.co');
  });

  /**
   * `ENOENT` da `execFile` significa «quel comando non esiste». Confonderlo con
   * un errore del comando manderebbe l'owner a cercare un guasto in whisper
   * invece che a installarlo.
   */
  it('ffmpeg non installato è una cosa diversa da ffmpeg che fallisce', async () => {
    const enoent = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
    const assente = await trascrivi(audio, {
      whisperModel: modelloFinto(),
      run: async () => {
        throw enoent;
      },
    });
    expect(assente.ok).toBe(false);
    if (assente.ok) return;
    expect(assente.why).toContain('non è installato');
    expect(assente.rimedio).toContain('ffmpeg');

    const rotto = await trascrivi(audio, {
      whisperModel: modelloFinto(),
      run: async () => {
        throw new Error('Invalid data found when processing input');
      },
    });
    expect(rotto.ok).toBe(false);
    if (rotto.ok) return;
    expect(rotto.why).toContain('ha fallito');
    expect(rotto.rimedio).toBeUndefined();
  });

  it('e whisper non installato manda a installare whisper, non ffmpeg', async () => {
    const esito = await trascrivi(audio, {
      whisperModel: modelloFinto(),
      run: async (bin) => {
        if (bin === 'whisper-cli') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return { stdout: '' };
      },
    });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.rimedio).toContain('whisper-cpp');
  });
});

describe('quando gira', () => {
  it('converte a 16 kHz mono PCM 16 e poi legge il file che whisper scrive', async () => {
    const visti: { bin: string; args: string[] }[] = [];
    const esito = await trascrivi(audio, {
      whisperModel: modelloFinto(),
      run: async (bin, args) => {
        visti.push({ bin, args });
        // whisper scrive `<-of>.txt`: lo simuliamo, perché è proprio quel file
        // che `trascrivi` deve preferire a stdout.
        if (bin === 'whisper-cli') {
          const of = args[args.indexOf('-of') + 1]!;
          writeFileSync(`${of}.txt`, '  ciao, ti mando una nota vocale  \n');
          return { stdout: 'whisper_print_progress: 100%' };
        }
        return { stdout: '' };
      },
    });
    expect(esito).toMatchObject({ ok: true, testo: 'ciao, ti mando una nota vocale' });

    // La forma che `whisper-cli` sa leggere, scritta com'è nel suo README.
    const ff = visti[0]!;
    expect(ff.bin).toBe('ffmpeg');
    expect(ff.args).toContain('16000');
    expect(ff.args).toContain('pcm_s16le');
    expect(ff.args).toContain(audio);
    // I byte dell'audio non diventano mai un argomento: viaggiano su disco.
    expect(ff.args.some((a) => a.includes('OggS'))).toBe(false);
  });

  it('e una nota muta è un fallimento detto, non una stringa vuota spacciata per risposta', async () => {
    const esito = await trascrivi(audio, {
      whisperModel: modelloFinto(),
      run: async () => ({ stdout: '   \n  ' }),
    });
    expect(esito.ok).toBe(false);
    if (esito.ok) return;
    expect(esito.why).toContain('silenziosa');
  });
});

describe('il WAV convertito non resta in giro', () => {
  /**
   * È la voce dell'owner in chiaro. `finally` la cancella anche quando whisper
   * fallisce — che è proprio il caso in cui qualcuno sarebbe tentato di
   * lasciarla lì «per guardarci».
   */
  it('nemmeno quando whisper fallisce', async () => {
    const primaDelle = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('muffin-audio-')));
    await trascrivi(audio, {
      whisperModel: modelloFinto(),
      run: async (bin, args) => {
        if (bin === 'whisper-cli') throw new Error('crash');
        writeFileSync(args[args.length - 1]!, 'wav finto');
        return { stdout: '' };
      },
    });
    const dopo = readdirSync(tmpdir()).filter(
      (n) => n.startsWith('muffin-audio-') && !primaDelle.has(n),
    );
    expect(dopo).toEqual([]);
  });

  it('né quando è andato tutto bene', async () => {
    let cartella = '';
    await trascrivi(audio, {
      whisperModel: modelloFinto(),
      run: async (bin, args) => {
        if (bin === 'whisper-cli') {
          const of = args[args.indexOf('-of') + 1]!;
          cartella = join(of, '..');
          writeFileSync(`${of}.txt`, 'detto');
          return { stdout: '' };
        }
        return { stdout: '' };
      },
    });
    expect(cartella).not.toBe('');
    expect(existsSync(cartella)).toBe(false);
  });
});

describe('i prerequisiti si possono chiedere prima che arrivi una nota vocale', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'muffin-prereq-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('con niente installato dice le tre cose che mancano, con gli stessi rimedi di trascrivi', () => {
    const esito = prerequisitiTrascrizione({ whisperModel: join(dir, 'ggml-base.bin') }, dir);
    expect(esito.map((x) => x.ok)).toEqual([false, false, false]);
    const rimedi = esito.map((x) => (x.ok ? '' : x.rimedio));
    expect(rimedi[0]).toBe(RIMEDIO_FFMPEG);
    expect(rimedi[1]).toBe(RIMEDIO_WHISPER);
    expect(rimedi[2]).toBe(MODELLO_MANCANTE);
    expect(esito[0]).toMatchObject({ why: 'ffmpeg non è installato (ffmpeg non è nel PATH)' });
  });

  it('trova i binari lungo il PATH che gli si dà, e il modello sul disco', () => {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'whisper-cli'), '');
    const modello = join(dir, 'ggml-base.bin');
    writeFileSync(modello, modelloBytes());
    const esito = prerequisitiTrascrizione(
      { whisperModel: modello },
      `${join(dir, 'vuota')}:${bin}`,
    );
    expect(esito).toEqual([
      { cosa: 'ffmpeg', ok: true, dove: join(bin, 'ffmpeg') },
      { cosa: 'whisper.cpp', ok: true, dove: join(bin, 'whisper-cli') },
      { cosa: 'modello whisper', ok: true, dove: modello },
    ]);
  });

  it('un binario dato per percorso si guarda lì, non nel PATH', () => {
    const mio = join(dir, 'whisper-mio');
    writeFileSync(mio, '');
    const esito = prerequisitiTrascrizione(
      { whisperBin: mio, whisperModel: join(dir, 'no.bin') },
      '',
    );
    expect(esito[1]).toEqual({ cosa: 'whisper.cpp', ok: true, dove: mio });
    expect(esito[0]).toMatchObject({ ok: false });
  });
});

describe('il modello si assicura, non si presuppone', () => {
  const scarica = (byte: Buffer) =>
    (async () =>
      new Response(new Uint8Array(byte), { status: 200 })) as unknown as typeof globalThis.fetch;

  it('se c è non tocca la rete', async () => {
    let rete = 0;
    const presente = join(dir, 'ggml-presente.bin');
    writeFileSync(presente, modelloBytes());
    const esito = await assicuraModello(presente, {
      fetch: (async () => {
        rete++;
        return new Response('x', { status: 200 });
      }) as unknown as typeof globalThis.fetch,
    });
    expect(esito).toEqual({ esito: 'presente' });
    expect(rete).toBe(0);
  });

  it('se manca lo scarica, atomico e senza pezzi in giro', async () => {
    const dove = join(dir, 'models', 'ggml-base.bin');
    const esito = await assicuraModello(dove, {
      fetch: scarica(modelloBytes(7)),
    });
    expect(esito).toEqual({ esito: 'scaricato', byte: MODELLO_MIN_BYTE + 7 });
    expect(existsSync(dove)).toBe(true);
    expect(existsSync(`${dove}.part`)).toBe(false);
  });

  it('rete giù o risposta vuota: fallito con il perché, niente file, niente eccezioni', async () => {
    const giu = await assicuraModello(join(dir, 'a.bin'), {
      fetch: (async () => {
        throw new Error('ENOTFOUND');
      }) as unknown as typeof globalThis.fetch,
    });
    expect(giu.esito).toBe('fallito');
    expect(existsSync(join(dir, 'a.bin'))).toBe(false);

    const vuota = await assicuraModello(join(dir, 'b.bin'), { fetch: scarica(Buffer.alloc(0)) });
    expect(vuota).toEqual({
      esito: 'fallito',
      why: 'modello whisper non scaricato: risposta vuota',
    });
    expect(existsSync(join(dir, 'b.bin'))).toBe(false);
  });

  it('trascrivi con provisiona scarica e poi trascrive, senza cambiare il rimedio quando fallisce', async () => {
    const dove = join(dir, 'ggml-auto.bin');
    const girati: string[] = [];
    const esito = await trascrivi(audio, {
      whisperModel: dove,
      provisiona: true,
      fetch: scarica(modelloBytes()),
      run: async (bin, args) => {
        girati.push(bin);
        if (bin === 'whisper-cli') {
          const of = args[args.indexOf('-of') + 1]!;
          writeFileSync(`${of}.txt`, 'ciao mondo');
        }
        return { stdout: '' };
      },
    });
    // Il download è avvenuto (il file ora c'è) e poi ha girato davvero.
    expect(existsSync(dove)).toBe(true);
    expect(girati).toContain('whisper-cli');
    expect(esito).toMatchObject({ ok: true, testo: 'ciao mondo' });
    if (esito.ok) expect(esito.timings?.ffmpegMs).toBeTypeOf('number');
  });

  it('trascrivi con provisiona e rete giù: il rimedio è quello di sempre', async () => {
    const esito = await trascrivi(audio, {
      whisperModel: join(dir, 'mai.bin'),
      provisiona: true,
      fetch: (async () => {
        throw new Error('offline');
      }) as unknown as typeof globalThis.fetch,
      run: async () => ({ stdout: '' }),
    });
    expect(esito.ok).toBe(false);
    if (!esito.ok) expect(esito.rimedio).toBe(MODELLO_MANCANTE);
  });
});

describe('deadline from duration, integrity, smoke (#1316)', () => {
  it('derives the per-process deadline from the declared duration', () => {
    expect(voiceTimeoutMs(undefined)).toBe(600_000);
    expect(voiceTimeoutMs(5)).toBe(30_000);
    expect(voiceTimeoutMs(60)).toBe(240_000);
    expect(voiceTimeoutMs(3600)).toBe(600_000);
  });

  it('passes the derived deadline to both processes and records stage timings', async () => {
    const deadlines: number[] = [];
    const esito = await trascrivi(audio, {
      whisperModel: modelloFinto(),
      durationSeconds: 20,
      run: async (bin, args, ms) => {
        deadlines.push(ms);
        if (bin === 'whisper-cli') writeFileSync(`${args[args.indexOf('-of') + 1]!}.txt`, 'ciao');
        return { stdout: '' };
      },
    });
    expect(deadlines).toEqual([80_000, 80_000]);
    expect(esito.ok).toBe(true);
    if (esito.ok) {
      expect(esito.timings?.ffmpegMs).toBeTypeOf('number');
      expect(esito.timings?.whisperMs).toBeTypeOf('number');
    }
  });

  it('refuses to save an HTML error page as the model', async () => {
    const dove = join(dir, 'models', 'ggml-base.bin');
    const esito = await assicuraModello(dove, {
      fetch: (async () =>
        new Response(`<html>${'x'.repeat(MODELLO_MIN_BYTE)}</html>`, {
          status: 200,
        })) as unknown as typeof globalThis.fetch,
    });
    expect(esito.esito).toBe('fallito');
    expect(existsSync(dove)).toBe(false);
  });

  it('shares one download between concurrent callers', async () => {
    const dove = join(dir, 'models', 'ggml-base.bin');
    let rete = 0;
    const fetchFn = (async () => {
      rete++;
      await new Promise((r) => setTimeout(r, 10));
      return new Response(new Uint8Array(modelloBytes()), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const [a, b] = await Promise.all([
      assicuraModello(dove, { fetch: fetchFn }),
      assicuraModello(dove, { fetch: fetchFn }),
    ]);
    expect(rete).toBe(1);
    expect(a.esito).toBe('scaricato');
    expect(b.esito).toBe('scaricato');
  });

  it('declares an implausible model file corrupt in the prerequisites', () => {
    const modello = join(dir, 'ggml-base.bin');
    writeFileSync(modello, '<html>not a model</html>');
    const esito = prerequisitiTrascrizione({ whisperModel: modello }, dir);
    expect(esito[2]).toMatchObject({ ok: false });
    if (!esito[2]!.ok) expect(esito[2]!.why).toMatch(/corrotto o incompleto/);
  });

  it('smoke runs the real chain shape and fails on a broken binary', async () => {
    const modello = join(dir, 'ggml-base.bin');
    writeFileSync(modello, modelloBytes());
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ffmpeg'), '');
    writeFileSync(join(bin, 'whisper-cli'), '');
    const girati: string[] = [];
    const okSmoke = await smokeTrascrizione({
      whisperModel: modello,
      ffmpegBin: join(bin, 'ffmpeg'),
      whisperBin: join(bin, 'whisper-cli'),
      run: async (b) => {
        girati.push(b);
        return { stdout: '' };
      },
    });
    expect(okSmoke.ok).toBe(true);
    expect(girati).toEqual([join(bin, 'ffmpeg'), join(bin, 'whisper-cli')]);

    const rotto = await smokeTrascrizione({
      whisperModel: modello,
      ffmpegBin: join(bin, 'ffmpeg'),
      whisperBin: join(bin, 'whisper-cli'),
      run: async (b) => {
        if (b.endsWith('whisper-cli')) throw new Error('failed to load model');
        return { stdout: '' };
      },
    });
    expect(rotto.ok).toBe(false);
    if (!rotto.ok) {
      expect(rotto.why).toMatch(/whisper\.cpp ha fallito/);
      expect(rotto.stage).toBe('whisper');
      // A failed smoke always names a remedy, model replacement included.
      expect(rotto.rimedio).toContain(`rm ${modello}`);
      expect(rotto.rimedio).toContain('ggml-base.bin');
    }
  });

  it('zeros over 1 MiB are not a model: corrupt in prerequisites, refused, replaced with consent', async () => {
    const modello = join(dir, 'ggml-base.bin');
    writeFileSync(modello, Buffer.alloc(2 * 1024 * 1024));
    const prereq = prerequisitiTrascrizione({ whisperModel: modello }, dir);
    expect(prereq[2]).toMatchObject({ ok: false });
    if (!prereq[2]!.ok) expect(prereq[2]!.why).toMatch(/corrotto o incompleto/);

    // Without consent: named corrupt with the remedy, whisper never runs.
    let girato = false;
    const rifiuto = await trascrivi(audio, {
      whisperModel: modello,
      run: async () => {
        girato = true;
        return { stdout: '' };
      },
    });
    expect(rifiuto.ok).toBe(false);
    if (!rifiuto.ok) expect(rifiuto.rimedio).toContain(`rm ${modello}`);
    expect(girato).toBe(false);

    // With consent the zeros are replaced and the note transcribes.
    const esito = await trascrivi(audio, {
      whisperModel: modello,
      provisiona: true,
      fetch: (async () =>
        new Response(new Uint8Array(modelloBytes()), {
          status: 200,
        })) as unknown as typeof globalThis.fetch,
      run: async (bin, args) => {
        if (bin === 'whisper-cli')
          writeFileSync(`${args[args.indexOf('-of') + 1]!}.txt`, 'sostituito');
        return { stdout: '' };
      },
    });
    expect(esito).toMatchObject({ ok: true, testo: 'sostituito' });
  });

  it('a truncated ggml over 1 MiB is not a model, on disk or from the wire', async () => {
    const troncato = Buffer.alloc(2 * 1024 * 1024);
    troncato.writeUInt32LE(MODELLO_MAGIC_GGML, 0);
    const modello = join(dir, 'ggml-base.bin');
    writeFileSync(modello, troncato);
    expect(prerequisitiTrascrizione({ whisperModel: modello }, dir)[2]).toMatchObject({
      ok: false,
    });

    const dove = join(dir, 'models', 'ggml-base.bin');
    const esito = await assicuraModello(dove, {
      fetch: (async () =>
        new Response(new Uint8Array(troncato), {
          status: 200,
        })) as unknown as typeof globalThis.fetch,
    });
    expect(esito.esito).toBe('fallito');
    expect(existsSync(dove)).toBe(false);

    // Zeros from the wire, however large, are refused the same way.
    const zeri = await assicuraModello(dove, {
      fetch: (async () =>
        new Response(new Uint8Array(Buffer.alloc(MODELLO_MIN_BYTE)), {
          status: 200,
        })) as unknown as typeof globalThis.fetch,
    });
    expect(zeri.esito).toBe('fallito');
    expect(existsSync(dove)).toBe(false);
  });

  it('the .part file is unique to the process: a shared .part is never touched', async () => {
    const dove = join(dir, 'models', 'ggml-base.bin');
    mkdirSync(join(dir, 'models'), { recursive: true });
    // Another process provisioning concurrently owns this file; clobbering
    // or renaming it would corrupt its download.
    writeFileSync(`${dove}.part`, 'di un altro processo');
    const esito = await assicuraModello(dove, {
      fetch: (async () =>
        new Response(new Uint8Array(modelloBytes()), {
          status: 200,
        })) as unknown as typeof globalThis.fetch,
    });
    expect(esito.esito).toBe('scaricato');
    expect(existsSync(dove)).toBe(true);
    expect(existsSync(`${dove}.part`)).toBe(true);
    // No leftover part files of our own.
    expect(readdirSync(join(dir, 'models')).filter((n) => n.endsWith('.part'))).toEqual([
      'ggml-base.bin.part',
    ]);
  });

  it('sostituisci replaces even a plausible model, keeping the old one on failure', async () => {
    const modello = join(dir, 'ggml-base.bin');
    writeFileSync(modello, modelloBytes(1));
    const fallito = await assicuraModello(modello, {
      sostituisci: true,
      fetch: (async () => {
        throw new Error('offline');
      }) as unknown as typeof globalThis.fetch,
    });
    expect(fallito.esito).toBe('fallito');
    expect(existsSync(modello)).toBe(true);
    const esito = await assicuraModello(modello, {
      sostituisci: true,
      fetch: (async () =>
        new Response(new Uint8Array(modelloBytes(2)), {
          status: 200,
        })) as unknown as typeof globalThis.fetch,
    });
    expect(esito).toEqual({ esito: 'scaricato', byte: MODELLO_MIN_BYTE + 2 });
  });
});
