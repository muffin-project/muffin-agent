import net from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { causaDiRete } from './causa.js';

const TOKEN = 'bot1234567890:AAsegretissimoQuestoNonDeveApparireMai';

describe('causaDiRete — dice la causa, e non puo dire un segreto', () => {
  it('nomina la classe e il codice quando il codice ha forma di codice', () => {
    const errore = new TypeError('fetch failed');
    (errore as { cause?: unknown }).cause = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
    });
    expect(causaDiRete(errore)).toBe('TypeError (ECONNRESET)');
  });

  it('senza causa resta la sola classe', () => {
    expect(causaDiRete(new TypeError('fetch failed'))).toBe('TypeError');
  });

  it('il codice in superficie (node:http/dns, non undici) esce con la stessa forma imposta', () => {
    const errore = Object.assign(new Error('connect ECONNREFUSED 93.184.216.34:443'), {
      code: 'ECONNREFUSED',
    });
    expect(causaDiRete(errore)).toBe('Error (ECONNREFUSED)');
    const ostile = Object.assign(new Error('boom'), {
      code: `https://api.telegram.org/${TOKEN}/getUpdates`,
    });
    expect(causaDiRete(ostile)).toBe('Error');
    expect(causaDiRete(ostile)).not.toContain(TOKEN);
  });

  it('quello che non e un Error non inventa una classe', () => {
    expect(causaDiRete('boom')).toBe('errore di rete');
    expect(causaDiRete(undefined)).toBe('errore di rete');
  });

  /**
   * Il difetto che questi tre blocchi uccidono e la ragione per cui il campo
   * si sceglie per **forma** e non per fiducia: su questo Node (v22, misurato
   * il 30/08/2026) `fetch` mette l URL completo dentro `error.message` quando
   * l URL e malformato, e l URL di Telegram porta il bot token nel path. Un
   * diagnostico che si fida di un campo perche oggi e pulito e un segreto che
   * aspetta la prossima versione della dipendenza.
   */
  it('un messaggio che porta il token non esce, nemmeno se e il solo dettaglio disponibile', () => {
    const errore = new TypeError(
      `Failed to parse URL from https://api.telegram.org/${TOKEN}/getUpdates`,
    );
    expect(causaDiRete(errore)).not.toContain(TOKEN);
    expect(causaDiRete(errore)).toBe('TypeError');
  });

  it('un messaggio della causa che porta il token non esce', () => {
    const errore = new TypeError('fetch failed');
    (errore as { cause?: unknown }).cause = new Error(
      `connect fallita su https://api.telegram.org/${TOKEN}/getMe`,
    );
    expect(causaDiRete(errore)).not.toContain(TOKEN);
    expect(causaDiRete(errore)).toBe('TypeError');
  });

  it('un codice a forma di URL non e un codice', () => {
    const errore = new TypeError('fetch failed');
    (errore as { cause?: unknown }).cause = {
      code: `https://api.telegram.org/${TOKEN}/getUpdates`,
    };
    expect(causaDiRete(errore)).not.toContain(TOKEN);
    expect(causaDiRete(errore)).toBe('TypeError');
  });

  it('un nome a forma di URL non e un nome', () => {
    const errore = new Error('boom');
    errore.name = `https://api.telegram.org/${TOKEN}/getUpdates`;
    expect(causaDiRete(errore)).not.toContain(TOKEN);
    expect(causaDiRete(errore)).toBe('errore di rete');
  });

  it('un nome inutilizzabile non fa perdere un codice pulito', () => {
    const errore = new Error('boom');
    errore.name = `https://api.telegram.org/${TOKEN}/x`;
    (errore as { cause?: unknown }).cause = { code: 'ECONNRESET' };
    expect(causaDiRete(errore)).toBe('errore di rete (ECONNRESET)');
  });

  it('un codice lunghissimo non diventa una riga di log', () => {
    const errore = new TypeError('fetch failed');
    (errore as { cause?: unknown }).cause = { code: 'E'.repeat(4000) };
    expect(causaDiRete(errore)).toBe('TypeError');
  });

  /**
   * Il difetto misurato il 3-4/09/2026: con un solo livello di `.cause`
   * seguito, 3188 righe su 4748 (67%) restavano `Telegram 0: TypeError` nuda.
   * `fetch` di Node (undici) puo' incapsulare un fallimento di trasporto a
   * due livelli — `TypeError('fetch failed') → SocketError('other side
   * closed') → { code }` — e non sempre il codice sta sul primo. Questo test
   * costruisce esattamente quella forma e si falsifica rimettendo il vecchio
   * confronto a un livello solo (`error.cause.code`, senza scendere in
   * `error.cause.cause`): deve tornare rosso.
   */
  it('scende oltre un livello: una cause annidata a due passi porta comunque il codice', () => {
    const codiceDiSistema = { code: 'ECONNRESET' };
    const causaIntermedia = Object.assign(new Error('other side closed'), {
      cause: codiceDiSistema,
    });
    const errore = new TypeError('fetch failed');
    (errore as { cause?: unknown }).cause = causaIntermedia;
    expect(causaDiRete(errore)).toBe('TypeError (ECONNRESET)');
  });

  it('una catena troppo lunga si ferma, non gira all infinito', () => {
    let corrente: Error = Object.assign(new Error('fondo'), { code: 'ECONNRESET' });
    for (let i = 0; i < 10; i++) {
      corrente = Object.assign(new Error(`anello ${i}`), { cause: corrente });
    }
    const errore = new TypeError('fetch failed');
    (errore as { cause?: unknown }).cause = corrente;
    expect(causaDiRete(errore)).toBe('TypeError');
  });
});

/**
 * La domanda che poteva falsificare la scelta, e che si continua a fare a ogni
 * corsa: **su questo runtime, un fallimento di rete vero porta davvero un
 * `cause.code`?** Se domani `fetch` cambia forma, il valore aggiunto sparisce
 * in silenzio e il log torna a dire soltanto «TypeError». Questi casi girano su
 * loopback: niente DNS, niente rete esterna, nessuna dipendenza da dove gira.
 */
describe('la forma su cui si regge: i fallimenti veri di questo fetch', () => {
  const chiudibili: net.Server[] = [];
  const ascolta = async (server: net.Server): Promise<number> => {
    chiudibili.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return (server.address() as net.AddressInfo).port;
  };
  afterAll(() => {
    for (const s of chiudibili) s.close();
  });

  const causaDi = async (url: string, timeoutMs = 5000): Promise<string> => {
    try {
      await fetch(url, { method: 'POST', signal: AbortSignal.timeout(timeoutMs) });
      throw new Error('la fetch non e fallita');
    } catch (error) {
      return causaDiRete(error);
    }
  };

  it('connessione rifiutata: ECONNREFUSED', async () => {
    // Una porta chiusa davvero: il server si apre solo per farsi dare un
    // numero libero, e si chiude subito.
    const effimero = net.createServer();
    const porta = await ascolta(effimero);
    await new Promise<void>((r) => effimero.close(() => r()));
    expect(await causaDi(`http://127.0.0.1:${porta}/${TOKEN}/getUpdates`)).toBe(
      'TypeError (ECONNREFUSED)',
    );
  });

  /**
   * **Il codice di questo caso dipende dal sistema operativo, e la produzione
   * e' quello che non gira qui.**
   *
   * Misurato l'1/09/2026 con lo stesso identico server (`s.destroy()` appena
   * connesso): macOS dice `ECONNRESET`, Linux dice `UND_ERR_SOCKET`. Non e' la
   * versione di undici — su Linux escono `UND_ERR_SOCKET` con undici 6.21.2,
   * 6.23.0 e 6.28.0 — e' la piattaforma: macOS fa arrivare il reset del kernel,
   * Linux fa vincere il `SocketError` di undici.
   *
   * Questo test asseriva il valore di macOS, quindi su Linux — dove Muffin
   * gira davvero — era rosso, e nessuno l'ha visto finche' la CI non ha
   * ripreso a eseguire.
   *
   * La garanzia del modulo non e' «esce questa stringa»: e' che un socket
   * caduto si distingua da una porta chiusa, da un DNS che non risolve e da un
   * silenzio, e che il codice sia una forma che non puo' portare il token. Si
   * asserisce quella, sull'insieme misurato, e non su una delle due meta'.
   */
  it('socket chiuso dall altro lato durante la richiesta: un codice di socket, quale lo dice il sistema', async () => {
    const porta = await ascolta(net.createServer((s) => s.destroy()));
    const detto = await causaDi(`http://127.0.0.1:${porta}/${TOKEN}/getUpdates`);
    expect(['TypeError (ECONNRESET)', 'TypeError (UND_ERR_SOCKET)']).toContain(detto);
    // E resta distinguibile da tutti gli altri fallimenti veri: e' l'unica
    // ragione per cui questo modulo esiste.
    expect(detto).not.toBe('TypeError (ECONNREFUSED)');
    expect(detto).not.toBe('TimeoutError');
  });

  it('nessuna risposta: il timeout si distingue gia dal nome', async () => {
    const porta = await ascolta(net.createServer(() => {}));
    expect(await causaDi(`http://127.0.0.1:${porta}/${TOKEN}/getUpdates`, 300)).toBe(
      'TimeoutError',
    );
  });

  it('nessuno di questi fallimenti veri porta il token', async () => {
    const porta = await ascolta(net.createServer((s) => s.destroy()));
    expect(await causaDi(`http://127.0.0.1:${porta}/${TOKEN}/getUpdates`)).not.toContain(
      'AAsegretissimo',
    );
    expect(await causaDi(`http://[/${TOKEN}`)).not.toContain('AAsegretissimo');
  });
});
