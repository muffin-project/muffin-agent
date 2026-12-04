/**
 * Embeddings.
 *
 * Local by default. An agent that reads everything you write is the last place
 * to ship every sentence to a third party for indexing, and a 0.6B embedding
 * model runs on anything — this is the one part of the stack where local-first
 * costs almost nothing and buys a real property.
 *
 * The interface exists so that is a configuration choice rather than an
 * architectural one, and so tests never need a model running.
 */

import { causaDiRete } from '../net/causa.js';

export interface EmbeddingBudget {
  readonly signal: AbortSignal;
  /** Check the monotonic deadline before starting more work. */
  checkDeadline(): void;
}

export interface Embedder {
  readonly id: string;
  readonly dimensions: number;
  embed(texts: string[], budget?: EmbeddingBudget): Promise<Float32Array[]>;
  /** Return the endpoint's actual vector length without imposing configured dimensions. */
  probeDimensions?(): Promise<number>;
}

/**
 * Node's `fetch` has no default timeout, and this call sits on the pre-loop path
 * of every turn: an embedder that hangs — Ollama loading a model, a machine in
 * swap — hangs the turn with no output and no trace. The previous system lost
 * its entire private intake to exactly this, a `fetch` with no timeout on the
 * message path, and the symptom was "it stopped letting me write to it".
 *
 * Generous rather than tight: a cold model load is slow but legitimate, and the
 * failure this guards against is unbounded, not slow.
 */
const EMBED_TIMEOUT_MS = 30_000;

function requestSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(EMBED_TIMEOUT_MS);
  return callerSignal === undefined ? timeout : AbortSignal.any([callerSignal, timeout]);
}

export class EmbedderUnavailable extends Error {
  constructor(
    readonly embedderId: string,
    /**
     * Perche' non e' disponibile, in una riga, e come **campo** e non solo
     * dentro il messaggio.
     *
     * Il campo esiste perche' chi legge a valle non deve rileggere una frase
     * per estrarne la parte che gli serve. `recall` stampa una lista di
     * etichette corte, non prosa: senza questo campo prendeva `error.name`,
     * che qui vale sempre `EmbedderUnavailable` — una costante, identica per
     * ollama giu', per il modello inesistente e per la rete caduta. Erano i
     * tre casi che chi legge deve poter separare, ed erano esattamente i tre
     * che quella stringa univa.
     */
    readonly causa: string,
  ) {
    super(`embedder "${embedderId}" non disponibile: ${causa}`);
    this.name = 'EmbedderUnavailable';
  }
}

/** Ollama, the local default. `ollama pull qwen3-embedding:0.6b` and nothing leaves the machine. */
export class OllamaEmbedder implements Embedder {
  readonly id: string;
  constructor(
    model: string = 'qwen3-embedding:0.6b',
    dimensions: number = 1024,
    baseUrl: string = process.env['OLLAMA_URL'] ?? 'http://127.0.0.1:11434',
  ) {
    this.model = model;
    this.dimensions = dimensions;
    this.baseUrl = baseUrl;
    this.id = `ollama:${model}`;
  }

  readonly model: string;
  readonly dimensions: number;
  private readonly baseUrl: string;

  async embed(texts: string[], budget?: EmbeddingBudget): Promise<Float32Array[]> {
    const out = await this.requestEmbeddings(texts, budget);
    for (const vector of out) {
      // Dimension mismatch is worth failing on: a table built for 1024 floats
      // silently accepting 768 is the kind of wrong that shows up as bad recall
      // months later, never as an error.
      if (vector.length !== this.dimensions) {
        throw new EmbedderUnavailable(
          this.id,
          `dimensione ${vector.length}, attesa ${this.dimensions}`,
        );
      }
    }
    return out;
  }

  async probeDimensions(): Promise<number> {
    const [vector] = await this.requestEmbeddings(['muffin']);
    if (vector === undefined || vector.length === 0) {
      throw new EmbedderUnavailable(this.id, 'risposta senza embedding');
    }
    return vector.length;
  }

  private async requestEmbeddings(
    texts: string[],
    budget?: EmbeddingBudget,
  ): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (const text of texts) {
      budget?.checkDeadline();
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/api/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: this.model, prompt: text }),
          signal: requestSignal(budget?.signal),
        });
      } catch (error) {
        budget?.checkDeadline();
        // `causaDiRete` e non `.message`, e la ragione e' misurata: quando
        // ollama non gira, `fetch` alza `TypeError` con `message = "fetch
        // failed"` e mette la causa vera solo in `cause.code`
        // (`ECONNREFUSED`). Passare `.message` consegnava «fetch failed» a
        // `doctor` e al recall, cioe' buttava qui l'unica parola che separa
        // «ollama non e' avviato» da «la rete e' caduta» — e nessuno a valle
        // poteva piu' recuperarla.
        //
        // E' anche il campo giusto per la stessa ragione di
        // `connectors/telegram/api.ts`, benche' il rischio qui sia minore:
        // Telegram porta il bot token nel path dell'URL, mentre la chiave
        // `openai-compat` viaggia in un header e Ollama non ne ha nessuna.
        // Ma `baseUrl` lo scrive l'owner e lo schema (`z.string().url()`)
        // accetta anche `https://utente:chiave@host`, e su URL malformato
        // `fetch` mette l'URL intero dentro `.message`. `causaDiRete` accetta
        // un campo solo se ha una forma che un URL non puo' avere, quindi la
        // domanda «questo baseUrl porta un segreto?» smette di dover avere
        // una risposta.
        throw new EmbedderUnavailable(this.id, causaDiRete(error));
      }
      if (!response.ok) throw new EmbedderUnavailable(this.id, `HTTP ${response.status}`);
      const body = (await response.json()) as { embedding?: number[] };
      if (!body.embedding) throw new EmbedderUnavailable(this.id, 'risposta senza embedding');
      out.push(Float32Array.from(body.embedding));
    }
    return out;
  }
}

/** Cloud fallback through any OpenAI-compatible embeddings endpoint. */
export class OpenAICompatEmbedder implements Embedder {
  readonly id: string;
  constructor(
    private readonly apiKey: string,
    readonly model: string,
    readonly dimensions: number,
    private readonly baseUrl: string,
  ) {
    this.id = `openai-compat:${model}`;
  }

  async embed(texts: string[], budget?: EmbeddingBudget): Promise<Float32Array[]> {
    const vectors = await this.requestEmbeddings(texts, true, budget);
    for (const vector of vectors) {
      // Runtime vectors pin the configured dimension so they agree with vec0.
      if (vector.length !== this.dimensions) {
        throw new EmbedderUnavailable(
          this.id,
          `dimensione ${vector.length}, attesa ${this.dimensions}`,
        );
      }
    }
    return vectors;
  }

  async probeDimensions(): Promise<number> {
    const [vector] = await this.requestEmbeddings(['muffin'], false);
    if (vector === undefined || vector.length === 0) {
      throw new EmbedderUnavailable(this.id, 'risposta senza embedding');
    }
    return vector.length;
  }

  private async requestEmbeddings(
    texts: string[],
    includeDimensions: boolean,
    budget?: EmbeddingBudget,
  ): Promise<Float32Array[]> {
    budget?.checkDeadline();
    let response: Response;
    try {
      const body: { model: string; input: string[]; dimensions?: number } = {
        model: this.model,
        input: texts,
      };
      if (includeDimensions) body.dimensions = this.dimensions;
      response = await fetch(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        // Probe omits this optional provider parameter to discover the vector
        // length the endpoint returns by default. Normal embedding calls still
        // send the configured dimension explicitly.
        body: JSON.stringify(body),
        signal: requestSignal(budget?.signal),
      });
    } catch (error) {
      budget?.checkDeadline();
      // Stessa scelta e stesse ragioni di `OllamaEmbedder`, e qui la seconda
      // meta' pesa di piu': questo e' il caso in cui `baseUrl` punta davvero
      // fuori dalla macchina.
      throw new EmbedderUnavailable(this.id, causaDiRete(error));
    }
    if (!response.ok) throw new EmbedderUnavailable(this.id, `HTTP ${response.status}`);
    const body = (await response.json()) as { data?: { embedding: number[] }[] };
    if (!body.data) throw new EmbedderUnavailable(this.id, 'risposta senza data');
    return body.data.map((d) => Float32Array.from(d.embedding));
  }
}

/** vec0 stores raw little-endian float32; better-sqlite3 wants a Buffer. */
export function toVectorBlob(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/**
 * Il primario, e dove si va quando non risponde.
 *
 * Nasce da una condizione osservata sulla macchina dell'owner e rimasta per
 * giorni: ollama non gira, `EmbedderUnavailable` a ogni giro, **niente viene
 * indicizzato** e il recall resta solo testuale. Da #149 `doctor` lo dice, il
 * che ha reso il guasto visibile senza renderlo recuperabile: se il locale è
 * giù e c'è una chiave API, non c'è ragione per cui la memoria smetta di
 * indicizzarsi.
 *
 * Tre proprietà, e ognuna è un guasto che questo oggetto rifiuta di avere.
 *
 * **1. Stessa dimensione, imposta alla costruzione.** La dimensione è cotta nel
 * DDL della tabella vec0 (`core/memory/vectors.ts`): due embedder di dimensione
 * diversa farebbero ricostruire l'indice **a ogni scambio**. Rifiutare qui, con
 * i due numeri nel messaggio, è l'unica versione di questo che non produce una
 * macchina che si rifà l'indice per sempre.
 *
 * **2. `id` è quello di chi ha davvero prodotto il vettore, non un id composto.**
 * Questa è la proprietà che conta, ed è controintuitiva: sarebbe comodo che
 * l'insieme si presentasse con un nome solo e stabile. Sarebbe anche sbagliato.
 * Due modelli diversi sono due **spazi vettoriali diversi**, e mescolarne le
 * righe in un indice solo dà distanze calcolate contro il vettore di query di
 * un altro modello — misurato in `vectors.ts` §"Stessa dimensione, altro
 * modello", che proprio su quella firma dell'id sa quali righe buttare.
 * Restituendo l'id attivo, uno scambio fa rifare l'indice una volta, che è il
 * prezzo giusto e non un difetto.
 *
 * **3. Lo scambio è appiccicoso, e in una direzione sola.** Conseguenza diretta
 * della 2: alternare fra i due riembedderebbe il corpus a ogni oscillazione.
 * Quindi non è un bilanciatore, è una **modalità degradata in cui si entra e ci
 * si resta** per la vita del processo. Si torna al locale riavviando — che è
 * esplicito, costa niente, e lascia al local-first l'ultima parola invece di
 * togliergliela in silenzio.
 *
 * E si passa al secondo **solo** per `EmbedderUnavailable`. Un 400 su un nome
 * di modello sbagliato non è "non disponibile": è un errore di configurazione,
 * e nasconderlo dietro un fallback che funziona è come non averlo mai avuto.
 */
export class FallbackEmbedder implements Embedder {
  readonly dimensions: number;
  private attivo: Embedder;
  private scambiato = false;

  constructor(
    private readonly primario: Embedder,
    private readonly secondario: Embedder,
    /** Chiamata una volta sola, quando si entra in modalità degradata. Il chiamante decide se stamparla. */
    private readonly onFallback?: (motivo: EmbedderUnavailable) => void,
  ) {
    if (primario.dimensions !== secondario.dimensions) {
      throw new Error(
        `fallback embedder: le dimensioni non coincidono — ${primario.id} ne ha ${primario.dimensions}, ` +
          `${secondario.id} ne ha ${secondario.dimensions}. La dimensione è cotta nella tabella vettoriale, ` +
          `quindi due valori diversi farebbero rifare l'indice a ogni scambio. Allineale in config.json.`,
      );
    }
    this.dimensions = primario.dimensions;
    this.attivo = primario;
  }

  /** Chi ha prodotto i vettori **adesso** — vedi §2 nell'intestazione: non è un nome composto. */
  get id(): string {
    return this.attivo.id;
  }

  /** Se stiamo girando sul secondo. Letto da `doctor` e da `sys_inspect`: una modalità degradata silenziosa è il guasto di partenza. */
  get degradato(): boolean {
    return this.scambiato;
  }

  async embed(texts: string[], budget?: EmbeddingBudget): Promise<Float32Array[]> {
    budget?.checkDeadline();
    if (this.scambiato) return this.secondario.embed(texts, budget);
    try {
      return await this.primario.embed(texts, budget);
    } catch (error) {
      // A search's deadline says nothing about the primary endpoint's health.
      budget?.checkDeadline();
      if (!(error instanceof EmbedderUnavailable)) throw error;
      this.scambiato = true;
      this.attivo = this.secondario;
      this.onFallback?.(error);
      return this.secondario.embed(texts, budget);
    }
  }

  async probeDimensions(): Promise<number> {
    const probe = this.primario.probeDimensions;
    if (probe !== undefined) return probe.call(this.primario);
    const [vector] = await this.primario.embed(['muffin']);
    if (vector === undefined || vector.length === 0) {
      throw new EmbedderUnavailable(this.primario.id, 'risposta senza embedding');
    }
    return vector.length;
  }
}

/**
 * L'embedder che questa installazione ha scelto.
 *
 * Una sola funzione, e non un `new OllamaEmbedder()` sparso: `buildRuntime` e
 * `doctor` devono parlare dello **stesso** embedder, o il check di salute
 * misura una cosa e il runtime ne usa un'altra — che è precisamente il modo in
 * cui `doctor` diventa verde su una macchina dove la memoria non si indicizza.
 *
 * `openai-compat` pretende chiave, modello e dimensioni: la dimensione è cotta
 * nel DDL della tabella vettoriale, quindi un default inventato qui
 * significherebbe un indice che si rifà da solo al primo boot in cui qualcuno
 * scopre il numero vero.
 */
export type SceltaEmbedder = {
  kind: 'ollama' | 'openai-compat';
  model?: string | undefined;
  dimensions?: number | undefined;
  baseUrl?: string | undefined;
  apiKeyRef?: string | undefined;
};

export function makeEmbedder(
  scelta: (SceltaEmbedder & { fallback?: SceltaEmbedder | undefined }) | undefined,
  leggiSegreto: (ref: string) => string,
  onFallback?: (motivo: EmbedderUnavailable) => void,
): Embedder {
  const primario = unEmbedder(scelta, leggiSegreto);
  if (scelta?.fallback === undefined) return primario;
  // Il secondo si costruisce **subito**, non al primo guasto: una chiave che
  // manca o un `dimensions` assente devono fallire all'avvio, dove l'owner sta
  // guardando, non fra due giorni durante il primo consolidamento in cui il
  // locale non risponde — cioè esattamente quando il fallback serviva.
  return new FallbackEmbedder(primario, unEmbedder(scelta.fallback, leggiSegreto), onFallback);
}

function unEmbedder(
  scelta: SceltaEmbedder | undefined,
  leggiSegreto: (ref: string) => string,
): Embedder {
  if (scelta === undefined || scelta.kind === 'ollama') {
    // Il default di sempre, e i suoi default: assenza di configurazione non
    // deve mai voler dire un comportamento nuovo.
    return new OllamaEmbedder(
      scelta?.model ?? undefined,
      scelta?.dimensions ?? undefined,
      scelta?.baseUrl ?? undefined,
    );
  }
  const mancanti = (['model', 'dimensions', 'apiKeyRef'] as const).filter(
    (k) => scelta[k] === undefined,
  );
  if (mancanti.length > 0) {
    throw new Error(
      `embedder openai-compat: mancano ${mancanti.join(', ')} in config.json. ` +
        `La dimensione in particolare non ha un default sensato: è cotta nella tabella vettoriale.`,
    );
  }
  return new OpenAICompatEmbedder(
    leggiSegreto(scelta.apiKeyRef!),
    scelta.model!,
    scelta.dimensions!,
    scelta.baseUrl ?? 'https://api.openai.com/v1',
  );
}
