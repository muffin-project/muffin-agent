/**
 * Cosa accetta in ingresso il modello a cui stiamo parlando.
 *
 * Nasce da una decisione dell'owner sulle note vocali, il 28/08/2026: «se il
 * modello supporta audio lo mandiamo al modello direttamente, altrimenti
 * usiamo whisper.cpp». Il bivio e' giusto e ha una trappola sola — sapere *se*
 * lo supporta. Una lista di nomi scritta a mano sarebbe sbagliata il giorno
 * dopo averla scritta: su OpenRouter i modelli con audio in ingresso erano 41
 * su 387 il 28/08/2026, e quell'insieme cambia da solo.
 *
 * Quindi la domanda si fa al provider. `GET {baseUrl}/models` risponde, per
 * ogni modello, `architecture.input_modalities` — misurato quel giorno, e
 * senza chiave: il nostro `qwen/qwen3.8-27b` dice `["text","image","video"]`,
 * cioe' oggi la voce dell'owner va trascritta in casa, e il ramo diretto si
 * accende da solo il giorno in cui il modello cambia.
 *
 * Il catalogo dichiara anche le immagini. Quando il catalogo non permette di
 * verificare una modalità, la risposta è `undefined`. Un vocale attende una
 * capacità verificata, mentre la vista mantiene il comportamento storico.
 */

/** Cio' che ci serve leggere della risposta, non cio' che contiene. */
type ModelsPayload = {
  data?: { id?: unknown; architecture?: { input_modalities?: unknown } }[];
};

export type ModalitaDeps = {
  fetch?: typeof globalThis.fetch;
  /**
   * Mandata quando c'e'. L'elenco di OpenRouter e' pubblico — misurato: senza
   * chiave risponde uguale — ma un endpoint compatibile dietro autenticazione
   * potrebbe non esserlo, e una chiave che non serve non fa danno.
   */
  apiKey?: string | undefined;
};

/**
 * Le modalità dichiarate da un modello, una sola risposta valida per
 * `(baseUrl, modello)`, per la vita del processo.
 *
 * Si memoizza la **promessa**, non il valore: due note vocali che arrivano
 * insieme — cosa normalissima su Telegram — devono fare una richiesta sola,
 * non due che si rincorrono. Vale per qualunque domanda si faccia
 * all'elenco: audio e vista leggono la stessa risposta memoizzata. Un gateway
 * vive a lungo e le modalita' di un modello non cambiano in un pomeriggio; un
 * riavvio ridomanda, che e' la scadenza piu' semplice che esista e non lascia
 * in giro un formato su disco da mantenere.
 */
const risposte = new Map<string, Promise<readonly unknown[] | null>>();

/** Solo per i test: nessun processo vero ha ragione di dimenticare. */
export function dimenticaModalita(): void {
  risposte.clear();
}

/**
 * `false` richiede una dichiarazione esplicita; senza un catalogo leggibile o
 * una voce valida per il modello la capacità resta sconosciuta.
 */
export async function audioAccettato(
  baseUrl: string | undefined,
  model: string,
  deps: ModalitaDeps = {},
): Promise<boolean | undefined> {
  if (!baseUrl) return undefined;
  const declaration = await modalitaMisurate(baseUrl, model, deps);
  if (!verifiedDeclaration(declaration)) return undefined;
  return declaration.includes('audio');
}

/**
 * Il modello vede le immagini? Tre esiti, non due: `true` misurato, `false`
 * misurato, `undefined` quando non si può misurare (baseUrl assente, endpoint
 * che non elenca `architecture`, modello assente dall'elenco, rete giù).
 * Chi chiama decide cosa fare dell'incertezza — per le immagini è "manda come
 * sempre", vedi il commento in testa.
 */
export async function immagineAccettata(
  baseUrl: string | undefined,
  model: string,
  deps: ModalitaDeps = {},
): Promise<boolean | undefined> {
  if (baseUrl === undefined || baseUrl === '') return undefined;
  const modalita = await modalitaMisurate(baseUrl, model, deps);
  if (modalita === null) return undefined;
  return modalita.includes('image');
}

function verifiedDeclaration(value: readonly unknown[] | null): value is readonly string[] {
  return (
    value !== null &&
    // The local fallback needs a verified text input when audio is absent.
    (value.includes('audio') || value.includes('text')) &&
    value.every((entry) => typeof entry === 'string' && /^[a-z][a-z0-9_-]*$/.test(entry))
  );
}

async function modalitaMisurate(
  baseUrl: string,
  model: string,
  deps: ModalitaDeps,
): Promise<readonly unknown[] | null> {
  const chiave = `${baseUrl} ${model} ${deps.apiKey === undefined ? 'anon' : 'auth'}`;
  const gia = risposte.get(chiave);
  if (gia !== undefined) return gia;
  const domanda = chiedi(baseUrl, model, deps);
  risposte.set(chiave, domanda);
  const result = await domanda;
  // Concurrent requests share the probe. A failed probe cannot pin the gateway
  // to an unknown capability after the provider's catalogue recovers.
  if (!verifiedDeclaration(result) && risposte.get(chiave) === domanda) risposte.delete(chiave);
  return result;
}

async function chiedi(
  baseUrl: string,
  model: string,
  deps: ModalitaDeps,
): Promise<readonly unknown[] | null> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  try {
    const res = await doFetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      signal: AbortSignal.timeout(5_000),
      redirect: 'error',
      headers: deps.apiKey === undefined ? {} : { Authorization: `Bearer ${deps.apiKey}` },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as ModelsPayload;
    const voce = body.data?.find((m) => m.id === model);
    const modalita = voce?.architecture?.input_modalities;
    return Array.isArray(modalita) ? modalita : null;
  } catch {
    return null;
  }
}
