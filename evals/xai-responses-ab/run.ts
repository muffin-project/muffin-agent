/**
 * A/B live: xAI over Chat Completions (before) against the Responses API with
 * the encrypted reasoning handed back (after, A10), same model, same tools,
 * same tasks, through the adapters' own `Provider.chat` — the call the loop
 * makes. Needs the installation's xAI login (`muffin auth login xai`); every
 * call is billed to it, so the run is small and bounded.
 *
 *   npx tsx evals/xai-responses-ab/run.ts [--runs 6] [--model grok-4.7] [--out result.json]
 *
 * Each run is one conversation of two tasks (a tool-chasing one and an
 * arithmetic one, order alternating), so the second task starts after an
 * answer: its calls show what the replayed reasoning does between turns. The
 * system prompt opens with a per-run nonce and carries a fixed ~3k-token
 * policy, so what the cache returns inside a run is the adapter's doing and
 * nothing is warm from an earlier run.
 *
 * Measured per call: input, cache_read, output and reasoning tokens, latency
 * and first-text time. Quality is a deterministic grader on the final answer.
 * Arms alternate within a run pair so drift hits both.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { connectionProvider } from '../../agent/providers/configured.js';
import { OpenAICompatProvider } from '../../agent/providers/openai-compat.js';
import type { ChatCall, ChatResult, Message, Provider } from '../../agent/providers/types.js';
import { XAI_BASE_URL, XaiResponsesProvider } from '../../agent/providers/xai-responses.js';
import { muffinHome } from '../../core/config/config.js';
import { XaiOAuthConnection } from '../../core/config/xai-oauth.js';

type Arm = 'chat' | 'responses';
type CallRow = {
  arm: Arm;
  run: number;
  task: string;
  step: number;
  ms: number;
  firstTextMs: number | null;
  input: number;
  cached: number;
  output: number;
  reasoning: number | null;
  reasoningItems: number;
  /** First call of its conversation: it can never hit the cache. */
  first: boolean;
};
type TaskRow = { arm: Arm; run: number; task: string; ok: boolean; steps: number; answer: string };

const args = process.argv.slice(2);
const opt = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? (args[i + 1] as string) : fallback;
};
const RUNS = Number(opt('runs', '6'));
const MODEL = opt('model', 'grok-4.7');
const TASKS = opt('tasks', 'mixed');
const OUT = opt('out', 'xai-responses-ab.json');

const home = process.env.MUFFIN_HOME ?? muffinHome();
const login = new XaiOAuthConnection(home);
const token = () => login.accessToken();
const providers: Record<Arm, Provider> = {
  // Before: the Chat Completions adapter, as production built it until A10.
  chat: new OpenAICompatProvider(token, XAI_BASE_URL),
  // After: whatever the product factory builds for the same connection.
  responses: connectionProvider(
    { kind: 'openai-compat', baseUrl: XAI_BASE_URL, apiKeyRef: 'secret://xai_oauth' },
    home,
  ),
};
if (!(providers.responses instanceof XaiResponsesProvider))
  throw new Error('the product factory did not build the Responses adapter for api.x.ai');

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file of the archive by name and return its text.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'item_info',
    description: 'Return weight in kg and value in euro of a camping item.',
    inputSchema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
  },
  {
    name: 'lookup_price',
    description: 'Return the unit price in euro of a catalogue item.',
    inputSchema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
  },
];

function rng(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}

const POLICY = Array.from(
  { length: 120 },
  (_, i) =>
    `Regola ${i + 1}: quando lavori sull'archivio, controlla sempre il nome esatto del file, non inventare contenuti, e se uno strumento restituisce un errore riportalo senza abbellirlo; la regola ${i + 1} vale in ogni circostanza e non ammette eccezioni di comodo.`,
).join('\n');

type Task = {
  id: string;
  prompt: string;
  tools: Record<string, (input: Record<string, unknown>) => string>;
  grade: (answer: string) => boolean;
};

function hopTask(seed: string): Task {
  const r = rng(seed);
  const ids = Array.from({ length: 4 }, () => `n${Math.floor(r() * 9000 + 1000)}`);
  const code = String(Math.floor(r() * 900000 + 100000));
  const files: Record<string, string> = { start: `Il prossimo file è ${ids[0]}.` };
  ids.forEach((id, i) => {
    files[id] =
      i === ids.length - 1 ? `CODICE FINALE: ${code}` : `Il prossimo file è ${ids[i + 1]}.`;
  });
  return {
    id: 'hop',
    prompt:
      'Parti dal file `start` dell’archivio e segui la catena dei file con read_file finché trovi CODICE FINALE. Rispondi solo con il codice di sei cifre.',
    tools: { read_file: (i) => files[String(i.name)] ?? `errore: nessun file ${String(i.name)}` },
    grade: (a) => a.includes(code),
  };
}

function ledgerTask(seed: string): Task {
  const r = rng(seed);
  const items = ['penna', 'quaderno', 'zaino', 'lampada', 'cavo'];
  const price: Record<string, number> = {};
  for (const item of items) price[item] = Math.round((r() * 30 + 3) * 100) / 100;
  const qty = items.map(() => Math.floor(r() * 4 + 1));
  const gross = items.reduce((s, item, i) => s + (price[item] ?? 0) * (qty[i] ?? 0), 0);
  const discounted = gross > 100 ? gross * 0.9 : gross;
  const total = discounted + (discounted < 80 ? 4.9 : 0);
  return {
    id: 'ledger',
    prompt: `Ordine: ${items.map((item, i) => `${qty[i]} × ${item}`).join(', ')}. Cerca il prezzo unitario di ogni articolo con lookup_price. Regole: se il totale lordo supera 100 € applica il 10% di sconto; poi, se il totale scontato è sotto 80 €, aggiungi 4,90 € di spedizione. Rispondi solo con il totale finale in euro, due decimali.`,
    tools: {
      lookup_price: (i) =>
        price[String(i.item)] === undefined
          ? `errore: articolo ${String(i.item)} sconosciuto`
          : String(price[String(i.item)]),
    },
    grade: (a) => {
      const nums = (a.replace(',', '.').match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
      return nums.some((n) => Math.abs(n - total) < 0.011);
    },
  };
}

function knapTask(seed: string): Task {
  const r = rng(seed);
  const names = ['tenda', 'fornello', 'sacco', 'corda', 'borraccia', 'lanterna', 'mappa', 'kit'];
  const weight = names.map(() => Math.floor(r() * 7 + 2));
  const value = names.map(() => Math.floor(r() * 40 + 10));
  const capacity = Math.floor(weight.reduce((a, b) => a + b, 0) * 0.45);
  let best = 0;
  for (let mask = 0; mask < 1 << names.length; mask++) {
    let w = 0;
    let v = 0;
    for (let i = 0; i < names.length; i++)
      if (mask & (1 << i)) {
        w += weight[i] ?? 0;
        v += value[i] ?? 0;
      }
    if (w <= capacity && v > best) best = v;
  }
  return {
    id: 'knap',
    prompt: `Zaino da ${capacity} kg. Articoli disponibili: ${names.join(', ')}. Con item_info ottieni peso e valore di ciascuno. Scegli l'insieme che massimizza il valore totale senza superare la capacità (ogni articolo al più una volta). Rispondi solo con il valore totale massimo, numero intero.`,
    tools: {
      item_info: (i) => {
        const k = names.indexOf(String(i.item));
        return k < 0
          ? `errore: articolo ${String(i.item)} sconosciuto`
          : `peso ${weight[k]} kg, valore ${value[k]}`;
      },
    },
    grade: (a) => (a.match(/\d+/g) ?? []).map(Number).includes(best),
  };
}

const callRows: CallRow[] = [];
const taskRows: TaskRow[] = [];

async function runTask(
  arm: Arm,
  run: number,
  task: Task,
  system: ChatCall['system'],
  conversation: string,
  messages: Message[],
): Promise<void> {
  messages.push({ role: 'user', origin: 'owner', content: [{ type: 'text', text: task.prompt }] });
  let answer = '';
  let step = 0;
  for (; step < 14; step++) {
    const first = messages.length === 1;
    const t0 = performance.now();
    const result: ChatResult = await providers[arm].chat({
      model: MODEL,
      system,
      messages: [...messages],
      tools: TOOLS,
      maxOutputTokens: 4000,
      conversation,
      stream: false,
    });
    callRows.push({
      arm,
      run,
      task: task.id,
      step,
      ms: Math.round(performance.now() - t0),
      firstTextMs: result.firstTextMs ?? null,
      input: result.usage.inputTokens,
      cached: result.usage.cacheReadTokens,
      output: result.usage.outputTokens,
      reasoning: result.usage.reasoningTokens ?? null,
      first,
      reasoningItems:
        (result.providerMetadata?.reasoning?.details as unknown[] | undefined)?.length ?? 0,
    });
    messages.push({
      role: 'assistant',
      content: [
        ...(result.text ? [{ type: 'text' as const, text: result.text }] : []),
        ...result.toolCalls.map((c) => ({
          type: 'tool_use' as const,
          id: c.id,
          name: c.name,
          input: c.args,
        })),
      ],
      ...(result.providerMetadata === undefined
        ? {}
        : { providerMetadata: result.providerMetadata }),
    });
    if (result.toolCalls.length === 0) {
      answer = result.text ?? '';
      break;
    }
    messages.push({
      role: 'user',
      origin: 'tool',
      content: result.toolCalls.map((c) => ({
        type: 'tool_result' as const,
        toolCallId: c.id,
        content:
          task.tools[c.name]?.(c.args as Record<string, unknown>) ??
          `errore: strumento ${c.name} assente`,
      })),
    });
  }
  taskRows.push({
    arm,
    run,
    task: task.id,
    ok: task.grade(answer),
    steps: step + 1,
    answer: answer.slice(0, 80),
  });
}

async function runConversation(arm: Arm, run: number): Promise<void> {
  const nonce = randomBytes(6).toString('hex');
  const system = [
    {
      type: 'text' as const,
      text: `Sei un assistente d'archivio. Sessione ${nonce}.\n${POLICY}\nUsa gli strumenti per ogni informazione; rispondi in italiano.`,
    },
  ];
  const seed = `${nonce}-${run}`;
  const tasks =
    TASKS === 'knap'
      ? [knapTask(seed), knapTask(`${seed}b`)]
      : run % 2 === 0
        ? [hopTask(seed), ledgerTask(seed)]
        : [ledgerTask(seed), hopTask(seed)];
  const messages: Message[] = [];
  for (const task of tasks) await runTask(arm, run, task, system, `ab-${nonce}`, messages);
}

for (let run = 0; run < RUNS; run++) {
  const order: Arm[] = run % 2 === 0 ? ['chat', 'responses'] : ['responses', 'chat'];
  for (const arm of order) {
    try {
      await runConversation(arm, run);
    } catch (error) {
      taskRows.push({
        arm,
        run,
        task: 'error',
        ok: false,
        steps: 0,
        answer: String(error instanceof Error ? error.message : error).slice(0, 160),
      });
    }
  }
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? 0 : (s[Math.floor((s.length - 1) / 2)] as number);
};
const summary: Record<string, unknown> = {};
for (const arm of ['chat', 'responses'] as const) {
  const calls = callRows.filter((c) => c.arm === arm);
  const later = calls.filter((c) => !c.first);
  const tasks = taskRows.filter((t) => t.arm === arm);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  summary[arm] = {
    tasks: tasks.length,
    correct: tasks.filter((t) => t.ok).length,
    errors: tasks.filter((t) => t.task === 'error').length,
    calls: calls.length,
    stepsPerTask:
      Math.round((sum(tasks.map((t) => t.steps)) / Math.max(1, tasks.length)) * 10) / 10,
    inputTokens: sum(calls.map((c) => c.input)),
    // The first call of a conversation can never hit: report the rest.
    cacheHitAfterFirst:
      Math.round(
        (sum(later.map((c) => c.cached)) / Math.max(1, sum(later.map((c) => c.input)))) * 1000,
      ) / 10,
    outputTokens: sum(calls.map((c) => c.output)),
    reasoningTokens: sum(calls.map((c) => c.reasoning ?? 0)),
    callMsMedian: median(calls.map((c) => c.ms)),
    firstTextMsMedian: median(
      calls.flatMap((c) => (c.firstTextMs === null ? [] : [c.firstTextMs])),
    ),
    totalMs: sum(calls.map((c) => c.ms)),
    callsWithReasoningItems: calls.filter((c) => c.reasoningItems > 0).length,
  };
}
writeFileSync(
  OUT,
  JSON.stringify({ model: MODEL, runs: RUNS, summary, taskRows, callRows }, null, 1),
);
console.log(JSON.stringify(summary, null, 1));
