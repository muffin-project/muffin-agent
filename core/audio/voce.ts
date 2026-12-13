import type { AudioLoad } from '../../agent/audio.js';
import type { AudioBlock } from '../../agent/providers/types.js';
import { prerequisitiTrascrizione, type TrascriviDeps, trascrivi } from './trascrivi.js';

/**
 * Il bivio delle note vocali, in un posto solo.
 *
 * L'owner l'ha disegnato così il 28/08/2026: «se il modello supporta audio lo
 * mandiamo al modello direttamente, altrimenti usiamo whisper.cpp, quindi
 * facciamo entrambe le cose, ma scegliamo quale fare in base al modello a cui
 * stiamo mandando».
 *
 * Questo modulo è quel «scegliamo». Sta qui e non dentro il connettore
 * Telegram perché il connettore non ha nessuna ragione di sapere che esistono
 * i provider o whisper: riceve una funzione e la chiama. Il giorno che una
 * nota vocale arriva da un'altra superficie — o dalla CLI — la seconda porta
 * non riscrive la decisione, chiama la stessa funzione.
 */

export type Voce =
  /** Il modello ascolta: i byte vanno a lui. */
  | { modo: 'ascolta'; blocco: AudioBlock; privateHistoryExcerpt?: string }
  /** Il file è stato trascritto in casa. */
  | { modo: 'trascritto'; testo: string; fallbackReason?: string; destination?: string }
  /** Né l'uno né l'altro, e si dice perché. */
  | { modo: 'no'; why: string; rimedio?: string };

export type VoiceReader = (path: string, retainPrivateHistory?: boolean) => Promise<Voce>;

/** The surface supplies a capability check for the selected connection. */
export type MisuraAudio = () => Promise<boolean | undefined>;

export type VoceDeps = TrascriviDeps & {
  /** The caller verified the private source and the local model was explicitly configured. */
  retainPrivateHistory?: boolean;
  /** Unlike original bytes, a text fallback cannot be bound to one link on a failover. */
  directOnly?: boolean;
  /** The file loader and the capability check are supplied by the surface. */
  carica: (percorso: string) => AudioLoad;
  misuraAudio: MisuraAudio;
};

const PRIVATE_HISTORY_MAX_CHARS = 2048;
const PRIVATE_HISTORY_PROCESS_TIMEOUT_MS = 10_000;

async function localExcerpt(path: string, deps: TrascriviDeps): Promise<string | undefined> {
  if (prerequisitiTrascrizione(deps).some((requirement) => !requirement.ok)) return undefined;
  try {
    const result = await trascrivi(path, {
      ...deps,
      provisiona: false,
      timeoutMs: Math.min(
        deps.timeoutMs ?? PRIVATE_HISTORY_PROCESS_TIMEOUT_MS,
        PRIVATE_HISTORY_PROCESS_TIMEOUT_MS,
      ),
    });
    if (!result.ok) return undefined;
    if (result.testo.length <= PRIVATE_HISTORY_MAX_CHARS) return result.testo;
    const prefix = result.testo.slice(0, PRIVATE_HISTORY_MAX_CHARS - 1);
    return `${prefix.replace(/[\uD800-\uDBFF]$/u, '').trimEnd()}…`;
  } catch {
    // An optional local read must never prevent the originally admitted audio turn.
    return undefined;
  }
}

/**
 * Cosa fare di questo file audio.
 *
 * Non lancia mai, come `loadAudio` e `trascrivi`: ogni esito è una cosa da
 * raccontare, e il solo esito inaccettabile sarebbe il silenzio — una nota
 * vocale ricevuta di cui nessuno dice niente è un pezzo di conversazione perso
 * senza traccia.
 */
export async function decidiVoce(percorso: string, deps: VoceDeps): Promise<Voce> {
  const acceptsAudio = await deps.misuraAudio();
  if (acceptsAudio === undefined) {
    return {
      modo: 'no',
      why: 'capacità audio non verificata per la destinazione, vocale non inviato né trascritto',
      rimedio: 'Riprova con il vocale quando la destinazione è verificabile.',
    };
  }
  if (acceptsAudio) {
    const caricato = deps.carica(percorso);
    // Il modello ascolterebbe, ma questi byte non glieli possiamo dare — troppo
    // grossi, o non un formato che sappiamo nominare. Non è la fine: la
    // trascrizione locale non ha nessuno di quei due limiti, e provarla è
    // meglio che chiudere qui.
    if (caricato.ok) {
      const excerpt = deps.retainPrivateHistory ? await localExcerpt(percorso, deps) : undefined;
      return {
        modo: 'ascolta',
        blocco: caricato.block,
        ...(excerpt === undefined ? {} : { privateHistoryExcerpt: excerpt }),
      };
    }
  }
  const fallbackReason = acceptsAudio
    ? 'formato, codec o dimensione del file non compatibile con il ramo diretto'
    : 'il modello non accetta audio';
  if (deps.directOnly) {
    return {
      modo: 'no',
      why: `${fallbackReason}. Con più destinazioni non posso vincolare la trascrizione al modello selezionato`,
    };
  }
  const detto = await trascrivi(percorso, deps);
  if (detto.ok) return { modo: 'trascritto', testo: detto.testo, fallbackReason };
  return {
    modo: 'no',
    why: `${fallbackReason}; ${detto.why}`,
    ...(detto.rimedio === undefined ? {} : { rimedio: detto.rimedio }),
  };
}
