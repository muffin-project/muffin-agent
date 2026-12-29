import type { AudioLoad } from '../../agent/audio.js';
import type { AudioBlock } from '../../agent/providers/types.js';
import {
  prerequisitiTrascrizione,
  type TrascriviDeps,
  trascrivi,
  type VoiceStageTimings,
} from './trascrivi.js';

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
  (
    | { modo: 'ascolta'; blocco: AudioBlock; privateHistoryExcerpt?: string }
    /** Il file è stato trascritto in casa. */
    | { modo: 'trascritto'; testo: string; fallbackReason?: string; destination?: string }
    /** Né l'uno né l'altro, e si dice perché. */
    | { modo: 'no'; why: string; rimedio?: string }
  ) & {
    /** Stage timings, no content. Recorded by the surface for `doctor`. */
    timings?: VoiceStageTimings;
  };

/**
 * Owner-declared routing (`config.audio.mode`). `auto` is the measured
 * behaviour; `local` never sends audio bytes out and never waits on a
 * catalogue that may not exist (local endpoints without `architecture`);
 * `direct` never transcribes locally.
 */
export type VoiceMode = 'auto' | 'local' | 'direct';

export type VoiceReader = (
  path: string,
  retainPrivateHistory?: boolean,
  opts?: { durationSeconds?: number },
) => Promise<Voce>;

/** The surface supplies a capability check for the selected connection. */
export type MisuraAudio = () => Promise<boolean | undefined>;

export type VoceDeps = TrascriviDeps & {
  mode?: VoiceMode;
  /**
   * The surface verified the live destination this transcript (or audio
   * block) will be bound to. `false` refuses in every mode — including
   * `local`, which skips the catalogue question but not the binding: a model
   * switch between resolving the destination and checking it again must not
   * produce a transcript bound to a destination that is no longer live.
   * Absent means the caller has no destination to verify.
   */
  destinationVerified?: boolean;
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
  const started = Date.now();
  const timings: VoiceStageTimings = {};
  const done = (voce: Voce): Voce => ({
    ...voce,
    timings: { ...timings, ...(voce.timings ?? {}), totalMs: Date.now() - started },
  });
  const mode = deps.mode ?? 'auto';
  if (deps.destinationVerified === false) {
    return done({
      modo: 'no',
      why: 'destinazione non verificata per il vocale (cambiata o non risolvibile), vocale non inviato né trascritto',
      rimedio: 'Riprova con il vocale quando la destinazione è stabile e verificabile.',
    });
  }
  let acceptsAudio: boolean | undefined;
  if (mode === 'local') {
    acceptsAudio = false;
  } else {
    const probeStart = Date.now();
    acceptsAudio = await deps.misuraAudio();
    timings.probeMs = Date.now() - probeStart;
  }
  if (acceptsAudio === undefined) {
    return done({
      modo: 'no',
      why: 'capacità audio non verificata per la destinazione, vocale non inviato né trascritto',
      rimedio:
        'Riprova con il vocale quando la destinazione è verificabile, oppure dichiara audio.mode: "local" in config.json per trascrivere sempre in casa.',
    });
  }
  if (acceptsAudio) {
    const caricato = deps.carica(percorso);
    // Il modello ascolterebbe, ma questi byte non glieli possiamo dare — troppo
    // grossi, o non un formato che sappiamo nominare. Non è la fine: la
    // trascrizione locale non ha nessuno di quei due limiti, e provarla è
    // meglio che chiudere qui. In `direct` mode the owner said never local,
    // so the refusal is said instead.
    if (caricato.ok) {
      const excerpt = deps.retainPrivateHistory ? await localExcerpt(percorso, deps) : undefined;
      return done({
        modo: 'ascolta',
        blocco: caricato.block,
        ...(excerpt === undefined ? {} : { privateHistoryExcerpt: excerpt }),
      });
    }
    if (mode === 'direct') {
      return done({
        modo: 'no',
        why: `audio.mode è "direct" ma il file non è inviabile al modello: ${caricato.why}`,
        rimedio:
          'Dichiara audio.mode: "auto" o "local" in config.json per la trascrizione in casa.',
      });
    }
  } else if (mode === 'direct') {
    return done({
      modo: 'no',
      why: 'audio.mode è "direct" ma il modello non accetta audio: vocale non inviato né trascritto',
      rimedio: 'Dichiara audio.mode: "auto" o "local" in config.json per la trascrizione in casa.',
    });
  }
  const fallbackReason =
    mode === 'local'
      ? 'audio.mode è "local": trascrizione in casa'
      : acceptsAudio
        ? 'formato, codec o dimensione del file non compatibile con il ramo diretto'
        : 'il modello non accetta audio';
  if (deps.directOnly) {
    return done({
      modo: 'no',
      why: `${fallbackReason}. Con più destinazioni non posso vincolare la trascrizione al modello selezionato`,
    });
  }
  const detto = await trascrivi(percorso, deps);
  if (detto.ok)
    return done({
      modo: 'trascritto',
      testo: detto.testo,
      fallbackReason,
      ...(detto.timings === undefined ? {} : { timings: detto.timings }),
    });
  return done({
    modo: 'no',
    why: `${fallbackReason}; ${detto.why}`,
    ...(detto.rimedio === undefined ? {} : { rimedio: detto.rimedio }),
    ...(detto.timings === undefined ? {} : { timings: detto.timings }),
  });
}
