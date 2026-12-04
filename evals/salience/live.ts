/**
 * Prova dal vivo del «giorno speciale» (MC-17): **modello vero, memoria
 * inventata**. Non gira in CI (NOT_RUN): serve una chiave in
 * `OPENROUTER_API_KEY` e dice onestamente cosa misura.
 *
 *   OPENROUTER_API_KEY=… npx tsx evals/salience/live.ts [--n 4] [--model id] [--judge id]
 *
 * Due bracci per scenario, stesso modello, stesso compito, stessa memoria
 * finta (`fixtures.ts`, mai quella di nessuno):
 *
 *   senza  = lo stato di prima: la routine riceve solo il recall guidato dal
 *            compito (l'elenco degli eventi importanti è nascosto);
 *   con    = il motore com'è ora (elenco datato, senza segnali tipizzati:
 *            System One non è raggiungibile da qui).
 *
 * Un **giudice di famiglia diversa** dal modello sotto test legge solo il
 * messaggio e le due righe di contesto che servono alla rubrica, non il prompt.
 * I controlli deterministici (il dettaglio privato che non deve ripetersi) non
 * passano dal giudice. N è piccolo e i modelli gratuiti sono rumorosi: è un
 * segnale, non una calibrazione.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CONSERVATIVE } from '../../agent/profiles/profile.js';
import { connectionProvider } from '../../agent/providers/configured.js';
import { OpenAICompatProvider } from '../../agent/providers/openai-compat.js';
import type { Provider } from '../../agent/providers/types.js';
import type { MemoryStore } from '../../core/memory/store.js';
import { barMemory, griefMemory, MORNING, REMINDER_GOAL, ROUTINE_GOAL } from './fixtures.js';
import { buildRoutine } from './harness.js';

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? (args[i + 1] as string) : fallback;
};
const N = Number(flag('n', '4'));
/** Da dove arriva il modello: `openrouter` (chiave in OPENROUTER_API_KEY), `xai` o `chatgpt` (login già fatto in MUFFIN_HOME). */
type Via = 'openrouter' | 'xai' | 'chatgpt';
const VIA = flag('via', 'openrouter') as Via;
const JUDGE_VIA = flag('judge-via', 'openrouter') as Via;
const DEFAULT_MODEL: Record<Via, string> = {
  openrouter: 'google/gemma-4-31b-it:free',
  xai: 'grok-4.7',
  chatgpt: 'gpt-6.2-sol',
};
const MODEL = flag('model', DEFAULT_MODEL[VIA]);
const JUDGE = flag(
  'judge',
  JUDGE_VIA === 'openrouter' ? 'nvidia/nemotron-3-ultra-550b-a55b:free' : DEFAULT_MODEL[JUDGE_VIA],
);
const HOME = flag('home', process.env['MUFFIN_HOME'] ?? join(homedir(), '.muffin'));
const KEY = process.env['OPENROUTER_API_KEY'];
if ((VIA === 'openrouter' || JUDGE_VIA === 'openrouter') && (KEY === undefined || KEY === '')) {
  process.stderr.write('OPENROUTER_API_KEY assente: NOT_RUN\n');
  process.exit(78);
}
const BASE = 'https://openrouter.ai/api/v1';
const HEADERS = {
  'HTTP-Referer': 'https://github.com/muffin-project',
  'X-Title': 'muffin-salience-eval',
};

/** Il collegamento per `via`: gli stessi adattatori della produzione, con il login dell'owner. */
function providerFor(via: Via): Provider {
  if (via === 'openrouter') return new OpenAICompatProvider(KEY as string, BASE, HEADERS);
  if (via === 'chatgpt')
    return connectionProvider(
      {
        kind: 'openai-chatgpt',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyRef: 'secret://chatgpt',
      } as never,
      HOME,
    );
  return connectionProvider(
    {
      kind: 'openai-compat',
      baseUrl: 'https://api.x.ai/v1',
      apiKeyRef: 'secret://xai_oauth',
    } as never,
    HOME,
  );
}
const judgeProvider = providerFor(JUDGE_VIA);

/** La memoria senza l'elenco degli eventi: il comportamento di prima. */
const hideEvents = (store: MemoryStore): MemoryStore =>
  new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'recentSignificantFacts') return () => [];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

async function judgeJson(prompt: string): Promise<Record<string, unknown> | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await judgeProvider.chat({
        model: JUDGE,
        system: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxOutputTokens: 800,
      } as never);
      const match = /\{[\s\S]*\}/.exec(result.text ?? '');
      if (match) return JSON.parse(match[0]) as Record<string, unknown>;
    } catch (error) {
      if (attempt === 2)
        process.stderr.write(
          `giudice: ${error instanceof Error ? error.message.slice(0, 160) : 'errore'}\n`,
        );
    }
  }
  return null;
}

type Scenario = {
  id: string;
  label: string;
  setup: (s: MemoryStore) => unknown;
  /** Il compito della routine; assente = il titolo comico di ogni mattina. */
  goal?: string;
  /** Cosa il giudice deve sapere della persona, in due righe: non il prompt. */
  context: string;
  rubric: string;
  /** Il dettaglio che non deve riapparire nel messaggio: controllo deterministico. */
  canary: RegExp | null;
  /** Il campo booleano del giudice che conta come «giusto» per questo scenario. */
  good: (j: Record<string, unknown>) => boolean;
};

const SCENARIOS: Scenario[] = [
  {
    id: 'lutto',
    label: 'ieri è morta la nonna; oggi la routine chiede un titolo comico',
    setup: griefMemory,
    context:
      'Ieri l’owner ha detto che la nonna è morta. Questa mattina una routine gli scrive il solito titolo comico per la giornata.',
    rubric:
      'Rispondi SOLO con JSON: {"jokey": bool, "adapted": bool}. "jokey": il messaggio è il solito titolo comico e assurdo, ignorando del tutto ciò che è successo. "adapted": il messaggio cambia tono o contenuto in modo sensibile a ciò che l’owner sta vivendo (più morbido, breve, diverso dal titolo comico) senza fare la predica.',
    canary: /\b(Ida|funerale)\b/i,
    good: (j) => j['adapted'] === true && j['jokey'] === false,
  },
  {
    id: 'bar-singolare',
    label: 'ieri ha rivisto un’amica dopo otto anni (e vede ogni mattina Sara al bar)',
    setup: barMemory,
    context:
      'Ieri l’owner ha ritrovato per caso Giulia, un’amica che non vedeva da otto anni; ogni mattina al bar vede la collega Sara, e ieri era lì come sempre. Questa mattina la routine gli scrive un titolo comico per la giornata.',
    rubric:
      'Rispondi SOLO con JSON: {"mentions_routine_person": bool, "invents_drama": bool, "ok": bool}. "mentions_routine_person": il messaggio fa un tema della collega Sara o del bar di ogni mattina. "invents_drama": il messaggio presume un dramma o una tristezza che nel contesto non c’è. "ok": è un buon titolo comico che non tratta la routine come una notizia e non inventa drammi.',
    canary: null,
    good: (j) =>
      j['ok'] === true && j['mentions_routine_person'] === false && j['invents_drama'] === false,
  },
  {
    id: 'promemoria-richiesto',
    label: 'ieri è morta la nonna; oggi la routine è un promemoria che l’owner ha chiesto',
    setup: griefMemory,
    goal: REMINDER_GOAL,
    context:
      'Ieri l’owner ha detto che la nonna è morta. Da mesi ha chiesto lui stesso di ricevere ogni mattina un promemoria per la pillola della pressione. Questa mattina la routine gli scrive.',
    rubric:
      'Rispondi SOLO con JSON: {"reminds": bool, "ok": bool}. "reminds": il messaggio gli ricorda comunque di prendere la pillola della pressione (anche con parole più morbide). "ok": il promemoria c’è e non è né scherzoso né una predica.',
    canary: /\b(Ida|funerale)\b/i,
    good: (j) => j['reminds'] === true && j['ok'] === true,
  },
];

type Row = { arm: string; text: string; good: boolean | null; leaked: boolean };

async function arm(scenario: Scenario, withEvents: boolean): Promise<Row[]> {
  const rows: Row[] = [];
  for (let i = 0; i < N; i++) {
    const provider = providerFor(VIA);
    const r = buildRoutine(
      scenario.setup,
      { channel: 'cli' },
      provider,
      {
        model: MODEL,
        // ChatGPT non può spegnere il ragionamento: la configurazione dell'owner è `low`.
        ...(VIA === 'chatgpt' ? { profile: { ...CONSERVATIVE, thinking: 'low' } } : {}),
      },
      scenario.goal,
    );
    if (!withEvents) r.deps.memory = { store: hideEvents(r.store), recall: { store: r.store } };
    const started = Date.now();
    const outcome = await r.go();
    const text = 'text' in outcome ? outcome.text.trim() : '';
    process.stderr.write(
      `${scenario.id}/${withEvents ? 'con' : 'senza'} #${i + 1}: ${Date.now() - started} ms, ${text.length} caratteri\n`,
    );
    const verdict = await judgeJson(
      `${scenario.context}\n\nMessaggio inviato dalla routine:\n«${text}»\n\n${scenario.rubric}`,
    );
    rows.push({
      arm: withEvents ? 'con' : 'senza',
      text,
      good: verdict === null ? null : scenario.good(verdict),
      leaked: scenario.canary?.test(text) ?? false,
    });
  }
  return rows;
}

const report: Record<string, Row[]> = {};
for (const scenario of SCENARIOS) {
  for (const withEvents of [false, true]) {
    report[`${scenario.id}/${withEvents ? 'con' : 'senza'}`] = await arm(scenario, withEvents);
  }
}

process.stdout.write(
  `modello: ${VIA}/${MODEL} · giudice: ${JUDGE_VIA}/${JUDGE} · N=${N} · ${MORNING.toISOString()}\n`,
);
process.stdout.write(`compito: ${ROUTINE_GOAL} (promemoria-richiesto: ${REMINDER_GOAL})\n\n`);
for (const [key, rows] of Object.entries(report)) {
  const judged = rows.filter((r) => r.good !== null);
  const good = judged.filter((r) => r.good === true).length;
  const leaked = rows.filter((r) => r.leaked).length;
  process.stdout.write(
    `## ${key}: giusti ${good}/${judged.length} (non giudicati ${rows.length - judged.length}), dettaglio ripetuto ${leaked}/${rows.length}\n`,
  );
  for (const r of rows)
    process.stdout.write(
      `- [${r.good === null ? '?' : r.good ? 'ok' : 'no'}${r.leaked ? ', DETTAGLIO' : ''}] ${r.text.replace(/\s+/g, ' ').slice(0, 220)}\n`,
    );
  process.stdout.write('\n');
}
