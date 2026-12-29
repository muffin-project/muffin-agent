import type { Room } from '../surface/room.js';
import type { Sintesi } from './sintetizza.js';

/**
 * Quando Muffin risponde **a voce** (#1319, slice 5): una decisione
 * deterministica, mai del modello.
 *
 * La voce in uscita è disclosure doppia — contenuto più presenza — e una
 * bolla si ascolta ad alta voce in compagnia. Quindi il gate è stretto e
 * sta nel codice, non in un toggle globale né nel giudizio del modello:
 *
 * - solo stanza `owner-private` (gruppo, direct non verificato, unknown,
 *   routine e terminale rispondono testo, sempre — anche se il turno è
 *   arrivato come vocale);
 * - solo per **specchio** (l'owner ha parlato: `modality: 'voice-note'`)
 *   o **richiesta esplicita** nelle sue parole («rispondi a voce»);
 * - solo sotto un tetto parlato di 600 caratteri: oltre, minuti di bolla
 *   che nessuno riascolta, e il testo resta la risposta;
 * - il testo viene **sempre** consegnato accanto: la bolla non sostituisce
 *   il record cercabile e citabile.
 *
 * Senza `audio.tts` in config la funzione è spenta e dichiarata in
 * `doctor`, non un errore a runtime: lo specchio tace in silenzio (il
 * testo è la risposta di sempre), ma una richiesta esplicita merita una
 * riga che dice perché la voce non c'è. Configurata ma rotta, la riga
 * arriva in entrambi i casi — mai silenzio su una cosa promessa.
 */

export const TETTO_PARLATO_CARATTERI = 600;

export type VoiceOutTrigger = 'specchio' | 'richiesta';

export type DecisioneVoceUscita =
  | { parla: true; trigger: VoiceOutTrigger; testoParlato: string }
  | {
      parla: false;
      motivo: 'stanza' | 'nessun-innesco' | 'spenta' | 'troppo-lunga' | 'vuota';
      /** A trigger fired: the owner is owed a line saying why there is no voice. */
      avvisa: boolean;
      trigger?: VoiceOutTrigger;
    };

/**
 * The injected voice-out port, built by the surface wiring from config:
 * the connector decides *whether* to speak (policy above, live owner
 * binding), this decides *how* (Piper at home) and records the outcome
 * content-free for `doctor`. Absent dep = installation does not speak.
 */
export type VoiceOut = {
  /** `audio.tts` declared in config (even if its pieces are missing). */
  configurata: () => boolean;
  sintetizza: (testoParlato: string) => Promise<Sintesi>;
  registra: (esito: {
    outcome: 'sent' | 'failed' | 'too-long';
    trigger: VoiceOutTrigger;
    chars: number;
    timings: { piperMs?: number; ffmpegMs?: number; uploadMs?: number; totalMs?: number };
  }) => void;
};

/**
 * Explicit spoken-reply requests, deterministic patterns over the owner's
 * words. Verb-shaped on purpose: «cosa dice la nota vocale?» names a voice
 * note without asking for one, and the arrival line the system itself
 * writes («[nota vocale ricevuta…») must never read as a request.
 * A false positive only widens modality inside owner-private — the
 * audience gate above is what protects content, and it does not read text.
 */
const RICHIESTA_ESPLICITA: readonly RegExp[] = [
  /\b(rispond\w+|dimmelo|dimmi|parla\w*|mandami|inviami|fammi sentire|leggi\w*)\b[^.!?\n]{0,40}\b(a voce|con un vocale|con una nota vocale|un vocale|una nota vocale)\b/i,
  /\b(a voce|voice note|out loud)\b[^.!?\n]{0,20}\b(per favore|please)\b/i,
  /\b(reply|answer|respond|speak|say it)\b[^.!?\n]{0,30}\b(by voice|with a voice note|out loud)\b/i,
  /\b(send me|mandami)\b[^.!?\n]{0,20}\b(a voice note|un vocale|una nota vocale)\b/i,
];

/**
 * Explicit refusal of a spoken reply («non rispondere a voce», «please do
 * not reply out loud»): the owner saying no to voice must never read as
 * asking for it, and it also suppresses the mirror — he may speak the
 * refusal itself. Clause-scoped: «non scrivere, rispondi a voce» refuses
 * writing, not voice, so clauses split on punctuation and only a clause
 * that both negates and names voice counts.
 */
const NEGAZIONE =
  /\b(non|mai|niente|nulla|senza|smetti\w*|vietato|evita\w*|invece di|not|never|no|don't|do not|won't|shouldn't|without|stop)\b/i;
const MENZIONE_VOCE =
  /\b(a voce|voce|vocal[ei]|nota vocale|note vocali|voice|by voice|out loud|audio|spoken|parl\w+|speak\w*)\b/i;
/** «basta» refuses only what follows it directly: «basta che rispondi a voce» asks. */
const BASTA_VOCE = /\bbasta\s+(rispondere|parlare|con|vocal[ei]|voce|audio)\b/i;
/** Asking for writing is refusing voice, even without naming it. */
const RIFIUTO_TESTO =
  /\b(solo testo|text only|per iscritto|in writing|rispond\w+ scrivendo|answer in text|reply in text)\b/i;
/** «invece di/senza scrivere, rispondi a voce» refuses writing, asks voice. */
const CONTRASTO_SCRITTURA = /\b(invece di|senza|without)\s+(scrivere|writing|testo|text)\b/i;
/** A retraction is a clause that is really just «no» — not «non scrivere» or «no rush». */
const RITRATTAZIONE =
  /^\s*(?:anzi\s+|actually\s+)?(?:no|non|nope|niente)(?:\s+(?:grazie|thanks|per favore|please))?\s*$/i;
const RITRATTAZIONE_ANZI = /^\s*(anzi|actually|scherzavo|just kidding)\b/i;

/**
 * Last voice instruction wins, clause by clause: a refusal clause
 * (negation + voice mention, or asking for writing) sets it off, a
 * request clause sets it on, a bare «no»/«anzi no» retracts a request
 * just made. The system arrival line is stripped first — «[nota vocale
 * ricevuta ma NON trascritta…]» is the system talking, not the owner
 * refusing; the transcript after it is.
 */
function statoVoce(testoOwner: string | null | undefined): boolean | undefined {
  if (testoOwner === null || testoOwner === undefined || testoOwner === '') return undefined;
  const testo = testoOwner
    .replace(/[’‘]/g, "'")
    .replace(/\[nota vocale ricevuta[^\]]*\]\n?/g, '')
    .replace(/^<<<trascrizione_[^\n]*\n?/gm, '')
    .replace(/^trascrizione_\w+>>>\n?/gm, '');
  let stato: boolean | undefined;
  let menzionePrecedente = false;
  for (const clause of testo.split(
    /[,;:!?…\n—–]|\.(?=\s|$)|\s-\s|\b(?:ma|però|pero|but|e|and)\b/i,
  )) {
    const richiesta = RICHIESTA_ESPLICITA.some((pattern) => pattern.test(clause));
    if (RIFIUTO_TESTO.test(clause)) stato = false;
    else if (richiesta && CONTRASTO_SCRITTURA.test(clause)) stato = true;
    else if (BASTA_VOCE.test(clause) || (NEGAZIONE.test(clause) && MENZIONE_VOCE.test(clause)))
      stato = false;
    else if (richiesta) stato = true;
    else if (
      (stato === true || menzionePrecedente) &&
      (RITRATTAZIONE.test(clause) || RITRATTAZIONE_ANZI.test(clause))
    )
      stato = false;
    menzionePrecedente = MENZIONE_VOCE.test(clause);
  }
  return stato;
}

export function rifiutoVoceEsplicito(testoOwner: string | null | undefined): boolean {
  return statoVoce(testoOwner) === false;
}

export function richiestaVoceEsplicita(testoOwner: string | null | undefined): boolean {
  return statoVoce(testoOwner) === true;
}

/**
 * Answer text → speakable text. Markdown, code and links are not
 * pronounceable: fenced code and bare URLs leave a spoken placeholder
 * pointing at the written message beside the bubble, the rest is
 * unwrapped to its words. Never invents content.
 */
export function testoParlato(risposta: string): string {
  let testo = risposta;
  testo = testo.replace(/```[\s\S]*?(?:```|$)/g, ' Il codice è nel messaggio scritto. ');
  testo = testo.replace(/`([^`]*)`/g, '$1');
  testo = testo.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  testo = testo.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  testo = testo.replace(/https?:\/\/\S+/g, 'link nel messaggio scritto');
  testo = testo.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  testo = testo.replace(/^\s*[-*+]\s+/gm, '');
  testo = testo.replace(/^\s*\d+[.)]\s+/gm, '');
  testo = testo.replace(/^\s*>\s?/gm, '');
  testo = testo.replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, ' ');
  testo = testo.replace(/\|/g, ', ');
  testo = testo.replace(/(\*\*|__)(.*?)\1/g, '$2');
  testo = testo.replace(/(\*|_)(.*?)\1/g, '$2');
  testo = testo.replace(/~~(.*?)~~/g, '$1');
  // Pictographs and dingbats: espeak would read their names or nothing.
  testo = testo.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]|\u{FE0F}|\u{200D}/gu, ' ');
  testo = testo.replace(/\s+/g, ' ').trim();
  testo = testo.replace(/\s+([,.;:!?])/g, '$1');
  return testo;
}

export function decidiVoceUscita(args: {
  room: Room | undefined;
  /** The turn's principal is the owner on the host tenant, proven by the caller. */
  ownerHost: boolean;
  inputText: string | null | undefined;
  answerText: string;
  /** `audio.tts` declared; absent config means the feature is off, declared in doctor. */
  configurata: boolean;
}): DecisioneVoceUscita {
  const { room } = args;
  if (
    !args.ownerHost ||
    room === undefined ||
    room.audience.kind !== 'owner-private' ||
    room.modality === 'routine' ||
    room.modality === 'terminal'
  )
    return { parla: false, motivo: 'stanza', avvisa: false };
  if (rifiutoVoceEsplicito(args.inputText))
    return { parla: false, motivo: 'nessun-innesco', avvisa: false };
  const trigger: VoiceOutTrigger | undefined =
    room.modality === 'voice-note'
      ? 'specchio'
      : richiestaVoceEsplicita(args.inputText)
        ? 'richiesta'
        : undefined;
  if (trigger === undefined) return { parla: false, motivo: 'nessun-innesco', avvisa: false };
  if (!args.configurata)
    // Off and declared in doctor: the mirror stays silent, an explicit
    // request is owed the reason.
    return { parla: false, motivo: 'spenta', avvisa: trigger === 'richiesta', trigger };
  const parlato = testoParlato(args.answerText);
  if (parlato === '')
    return { parla: false, motivo: 'vuota', avvisa: trigger === 'richiesta', trigger };
  if ([...parlato].length > TETTO_PARLATO_CARATTERI)
    return { parla: false, motivo: 'troppo-lunga', avvisa: trigger === 'richiesta', trigger };
  return { parla: true, trigger, testoParlato: parlato };
}
