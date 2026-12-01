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
import { OpenAICompatProvider } from '../../agent/providers/openai-compat.js';
import type { MemoryStore } from '../../core/memory/store.js';
import { barMemory, griefMemory, MORNING, ROUTINE_GOAL } from './fixtures.js';
import { buildRoutine } from './harness.js';

const args = process.argv.slice(2);
const flag = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? (args[i + 1] as string) : fallback;
};
const N = Number(flag('n', '4'));
const MODEL = flag('model', 'google/gemma-4-31b-it:free');
const JUDGE = flag('judge', 'nvidia/nemotron-3-ultra-550b-a55b:free');
const KEY = process.env['OPENROUTER_API_KEY'];
if (KEY === undefined || KEY === '') {
  process.stderr.write('OPENROUTER_API_KEY assente: NOT_RUN\n');
  process.exit(78);
}
const BASE = 'https://openrouter.ai/api/v1';
const HEADERS = {
  'HTTP-Referer': 'https://github.com/muffin-project',
  'X-Title': 'muffin-salience-eval',
};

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
      const res = await fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...HEADERS },
        signal: AbortSignal.timeout(90_000),
        body: JSON.stringify({
          model: JUDGE,
          temperature: 0,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const text = json.choices?.[0]?.message?.content ?? '';
      const match = /\{[\s\S]*\}/.exec(text);
      if (match) return JSON.parse(match[0]) as Record<string, unknown>;
    } catch {
      /* ritenta */
    }
  }
  return null;
}

type Scenario = {
  id: string;
  label: string;
  setup: (s: MemoryStore) => unknown;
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
];

type Row = { arm: string; text: string; good: boolean | null; leaked: boolean };

async function arm(scenario: Scenario, withEvents: boolean): Promise<Row[]> {
  const rows: Row[] = [];
  for (let i = 0; i < N; i++) {
    const provider = new OpenAICompatProvider(KEY as string, BASE, HEADERS);
    const r = buildRoutine(scenario.setup, { channel: 'cli' }, provider, { model: MODEL });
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

process.stdout.write(`modello: ${MODEL} · giudice: ${JUDGE} · N=${N} · ${MORNING.toISOString()}\n`);
process.stdout.write(`compito: ${ROUTINE_GOAL}\n\n`);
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
