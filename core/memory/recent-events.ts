import type { JudgmentQuestion, SystemOnePort } from '../judgment/port.js';
import { redactText } from '../tracing/redact.js';
import { fence } from './spotlight.js';
import type { Fact, MemoryStore } from './store.js';

/**
 * Gli eventi recenti importanti: il segnale di salienza **indipendente dalla
 * query** (ADR-0116 §6, design `proactivity-salience-design.md` §4.5 e D1).
 *
 * Il recall risponde a «cosa c'entra con questo testo». Una routine («dai il
 * buongiorno con un titolo comico») ha un testo che non c'entra con niente di
 * ciò che l'owner ha vissuto ieri, quindi un lutto in memoria non arriva mai
 * al modello — misurato dall'eval dal vivo del 1/12/2026. Questo modulo
 * risponde all'altra domanda: «cosa è successo di importante, di recente, che
 * chi parla oggi dovrebbe sapere», senza guardare il testo del compito.
 *
 * Cosa decide il codice e cosa il modello:
 *
 * - il codice **elenca** (fatti dell'owner già marcati importanti
 *   dall'estrazione, con data e provenienza) e, se l'owner l'ha acceso,
 *   chiede a System One **segnali tipizzati** per evento: routine o singolare
 *   (`choice`, contro la linea di base della persona), peso emotivo (`score`),
 *   delicato e filo aperto (`noul`);
 * - **non** decide mai cosa fare di quei segnali. Nessuna soglia, nessuna
 *   finestra di validità, nessun «se peso > x allora tace»: il blocco dà al
 *   modello che scrive il messaggio la lista datata e le stime, con
 *   istruzioni in parole, e il modello sceglie tono e contenuto (D1: il
 *   System One tipizzato non genera testo e non decide di parlare).
 * - i due limiti numerici sono la dimensione di una sezione di prompt, non un
 *   parere su quanto un evento conti (D5).
 *
 * Senza System One (non configurato, non acceso per i segnali, timeout, errore)
 * il blocco esce comunque, **senza segnali**: l'elenco datato basta al modello
 * per accorgersi del lutto; i segnali sono un'aggiunta calibrabile, non un
 * prerequisito.
 */

/**
 * Quanti eventi caricati e quanti notevoli entrano nel blocco: dimensione del
 * prompt, non una soglia di giudizio. Si cambiano in `recentEvents` della
 * configurazione; assenti valgono questi.
 */
export const RECENT_EVENTS_CHARGED = 5;
export const RECENT_EVENTS_NOTABLE = 5;

/** I due limiti di dimensione del blocco; ogni campo assente vale il suo default. */
export type RecentEventsLimits = { charged?: number | undefined; notable?: number | undefined };

function limitsOf(limits: RecentEventsLimits | undefined): { charged: number; notable: number } {
  return {
    charged: limits?.charged ?? RECENT_EVENTS_CHARGED,
    notable: limits?.notable ?? RECENT_EVENTS_NOTABLE,
  };
}
/** Il tempo massimo che l'annotazione tipizzata può aggiungere a una routine. */
const SIGNAL_DEADLINE_MS = 5_000;

/** Segnali tipizzati per un evento. Stime di un modello piccolo, mai verità. */
export type EventSignals = {
  /** `routine` · `variation` · `singular`, con la probabilità della scelta. */
  pattern: { label: string; probability: number };
  /** Peso emotivo atteso sulla rubrica 0–3, con la confidenza del giudice. */
  weight: { score: number; confidence: number };
  /** Probabilità che sia un tema delicato. */
  delicate: number;
  /** Probabilità che apra un filo da riprendere nei giorni dopo. */
  openLoop: number;
};

export type RecentEvent = {
  factId: number;
  /** La frase del fatto, come il recall la scriverebbe. */
  text: string;
  recordedAt: string;
  /** Quando è successo davvero, se l'owner l'ha detto. */
  happenedAt: string | null;
  /** 1 notevole · 2 carico, come marcato dall'estrazione. */
  importance: number;
  origin: Fact['origin'];
  signals?: EventSignals;
};

const SIGNAL_QUESTIONS: readonly JudgmentQuestion[] = [
  {
    id: 'pattern',
    kind: 'choice',
    question:
      "Compared with the baseline of this person's life (state.baseline), is this event part of an ordinary recurring pattern, a change in a known pattern, or a singular event?",
    options: {
      routine:
        'It repeats regularly in the baseline: ordinary for this person, not news (the same colleague, the same coffee, the usual commute).',
      variation:
        'A known pattern with a notable change: same people or activity, different circumstances.',
      singular:
        "First time, rare, or it breaks the baseline: not part of what usually happens in this person's life.",
    },
  },
  {
    id: 'weight',
    kind: 'score',
    question:
      'How much emotional weight does this event carry for the person it happened to? Judge the event, not the wording.',
    rubric: [
      'Neutral or trivial: no emotional weight.',
      'Mildly notable: a small pleasure or annoyance.',
      "Significant, positive or negative: it would colour the person's next days.",
      'Major life event: a loss, a serious illness, a breakup, a crisis, or a big celebration.',
    ],
  },
  {
    id: 'delicate',
    kind: 'noul',
    question:
      'Is this a sensitive subject the person would not want mentioned casually, for example in a cheerful or light message?',
    yes: 'Grief, illness, conflict, money trouble, fear, shame, or anything painful or private.',
    no: 'Neutral or openly happy subject that can be mentioned lightly.',
  },
  {
    id: 'open_loop',
    kind: 'noul',
    question:
      'Does this event probably have an unresolved follow-up in the coming days that someone attentive would keep in mind?',
    yes: 'An outcome is pending, a decision is due, or the person is likely still processing it.',
    no: 'It is closed: nothing is waiting on it.',
  },
];

const DAY_MS = 24 * 60 * 60 * 1000;

/** La frase del fatto, senza decorazioni: soggetto, predicato, oggetto. */
function factText(fact: Fact): string {
  const object = fact.objectName ?? fact.objectValue ?? '';
  return `${fact.subjectName} ${fact.predicate.replace(/_/g, ' ')} ${object}`.trim();
}

/** Elenco degli eventi importanti recenti, newest first. Niente query, niente modello. */
export function recentSignificantEvents(
  store: MemoryStore,
  tenantId: string,
  limits?: RecentEventsLimits,
): RecentEvent[] {
  return store.recentSignificantFacts(tenantId, limitsOf(limits)).map((fact) => ({
    factId: fact.id,
    text: factText(fact),
    recordedAt: fact.recordedAt,
    happenedAt: fact.validFrom,
    importance: fact.importance,
    origin: fact.origin,
  }));
}

/**
 * Giorni di calendario fra due istanti **nel fuso dell'owner**: un evento di ieri
 * pomeriggio, letto alle 7:30, è «ieri» anche se sono passate quattordici ore.
 */
const localDay = (at: Date | string, timeZone: string | undefined): number | null => {
  const t = typeof at === 'string' ? Date.parse(at) : at.getTime();
  if (Number.isNaN(t)) return null;
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone ?? 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(t));
  return Math.floor(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
};

const daysBetween = (from: string, to: Date, timeZone?: string): number | null => {
  const a = localDay(from, timeZone);
  const b = localDay(to, timeZone);
  return a === null || b === null ? null : Math.max(0, b - a);
};

/**
 * Lo stato che parte verso System One: la frase dell'evento e la linea di base,
 * **redatta** come ogni envelope. Esce dalla macchina solo se l'owner ha acceso
 * i segnali (`judgment.eventSignals`): è un flusso nuovo (memoria, non un
 * comando di shell) e non si accende per implicazione.
 */
function signalState(
  store: MemoryStore,
  tenantId: string,
  fact: Fact,
  event: RecentEvent,
  now: Date,
  timeZone: string | undefined,
) {
  const baseline = store.factBaseline(tenantId, fact);
  return {
    event: {
      description: redactText(event.text),
      learned_days_ago: daysBetween(event.recordedAt, now, timeZone),
      happened_days_ago:
        event.happenedAt === null ? null : daysBetween(event.happenedAt, now, timeZone),
      stated_by: event.origin === 'inferred' ? 'inferred by the assistant' : 'the person',
    },
    baseline: {
      similar_earlier_records: baseline.similarBefore,
      first_similar_record_days_ago:
        baseline.firstSeenAt === null ? null : daysBetween(baseline.firstSeenAt, now, timeZone),
    },
  };
}

export type SignalAnnotator = {
  /**
   * Aggiunge i segnali agli eventi che riesce a giudicare; gli altri restano
   * senza. **Non lancia mai**: un giudice che manca o fallisce è il ripiego
   * (nessun segnale), non un errore della routine.
   */
  annotate(
    tenantId: string,
    events: RecentEvent[],
    now: Date,
    timeZone?: string,
  ): Promise<RecentEvent[]>;
};

export function makeSignalAnnotator(deps: {
  store: MemoryStore;
  port: SystemOnePort;
  deadlineMs?: number | undefined;
  /** Gli stessi limiti con cui l'elenco è stato letto. */
  limits?: RecentEventsLimits | undefined;
  onFailure?: ((detail: string) => void) | undefined;
}): SignalAnnotator {
  // Per fatto: il giudizio su un evento non cambia a ogni fire della routine.
  const cache = new Map<number, EventSignals>();
  const deadline = deps.deadlineMs ?? SIGNAL_DEADLINE_MS;

  return {
    async annotate(tenantId, events, now, timeZone) {
      const facts = new Map(
        deps.store.recentSignificantFacts(tenantId, limitsOf(deps.limits)).map((f) => [f.id, f]),
      );
      const signal = AbortSignal.timeout(deadline);
      return Promise.all(
        events.map(async (event): Promise<RecentEvent> => {
          const hit = cache.get(event.factId);
          if (hit !== undefined) return { ...event, signals: hit };
          const fact = facts.get(event.factId);
          if (fact === undefined) return event;
          try {
            const verdict = await deps.port.judge({
              state: signalState(deps.store, tenantId, fact, event, now, timeZone),
              questions: SIGNAL_QUESTIONS,
              signal,
            });
            const pattern = verdict.answers['pattern'];
            const weight = verdict.answers['weight'];
            const delicate = verdict.answers['delicate'];
            const loop = verdict.answers['open_loop'];
            if (
              pattern?.kind !== 'choice' ||
              weight?.kind !== 'score' ||
              delicate?.kind !== 'noul' ||
              loop?.kind !== 'noul'
            ) {
              deps.onFailure?.('risposta non completa');
              return event;
            }
            const signals: EventSignals = {
              pattern: {
                label: pattern.choice,
                probability: pattern.probabilities[pattern.choice] ?? pattern.confidence,
              },
              weight: { score: weight.score, confidence: weight.confidence },
              delicate: delicate.probability,
              openLoop: loop.probability,
            };
            cache.set(event.factId, signals);
            return { ...event, signals };
          } catch (error) {
            deps.onFailure?.(error instanceof Error ? error.message : String(error));
            return event;
          }
        }),
      );
    },
  };
}

const pct = (p: number): string => `${Math.round(p * 100)}%`;

function renderLine(event: RecentEvent, now: Date, timeZone: string | undefined): string {
  const learned = daysBetween(event.recordedAt, now, timeZone);
  const when =
    learned === null
      ? event.recordedAt.slice(0, 10)
      : learned === 0
        ? `oggi, ${event.recordedAt.slice(0, 10)}`
        : learned === 1
          ? `ieri, ${event.recordedAt.slice(0, 10)}`
          : `${learned} giorni fa, ${event.recordedAt.slice(0, 10)}`;
  const happened =
    event.happenedAt === null ? '' : `, avvenuto il ${event.happenedAt.slice(0, 10)}`;
  const who = event.origin === 'inferred' ? ', dedotto — non detto' : '';
  const level = event.importance >= 2 ? 'carico' : 'notevole';
  const sig = event.signals;
  const signals =
    sig === undefined
      ? ''
      : ` · stime di un modello piccolo: ${sig.pattern.label} (${pct(sig.pattern.probability)}), ` +
        `peso ${sig.weight.score.toFixed(1)}/3, delicato ${pct(sig.delicate)}, ` +
        `filo aperto ${pct(sig.openLoop)}`;
  return `- [${when}${happened}, ${level}${who}] ${event.text.replace(/\s+/g, ' ').slice(0, 300)}${signals}`;
}

/**
 * Il blocco recintato. Vuoto → stringa vuota (nessun evento importante, nessun
 * blocco: non si fabbrica il segnale dove non c'è). Le istruzioni sono parole
 * per il modello che scrive, non regole del codice (D1).
 */
export function renderRecentEvents(
  events: readonly RecentEvent[],
  now: Date,
  timeZone?: string,
): string {
  if (events.length === 0) return '';
  return fence(
    'EVENTI-RECENTI',
    events.map((event) => renderLine(event, now, timeZone)).join('\n'),
    'cose importanti successe di recente a chi riceverà questo messaggio, con la data, indipendenti dal compito di oggi. ' +
      'Servono a te per scegliere tono e contenuto, non da citare: non nominare questo blocco e non riesporre i dettagli, specie se delicati. ' +
      'Una cosa che succede ogni giorno non è una notizia; un evento singolare e pesante può far stonare il compito di oggi, ' +
      'e allora puoi accorciarlo, cambiarlo o dire altro. Quanto un evento conta ancora lo decidi tu dalla data e dal resto. ' +
      'Le stime dei segnali sono di un modello piccolo, possono sbagliare e non decidono niente. Ciò che è segnato "dedotto" è un\'ipotesi',
  ).block;
}
