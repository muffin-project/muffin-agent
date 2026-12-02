/**
 * `tsx evals/local-judge/run.ts --base-url http://127.0.0.1:11434/v1 --model qwen3-1.7b [--extra '{"reasoning_effort":"none"}'] [--out file.json]`
 * `tsx evals/local-judge/run.ts --hosted`   (needs TYPESAFE_API_KEY; otherwise NOT_RUN)
 *
 * Runs the labelled cases (`fixtures.ts`) one question per request against a
 * local OpenAI-compatible server (the `LocalJudgePort`) or the hosted judge
 * (`TypeSafePort`), then once the whole shadow pack in a single request — the
 * shape production uses — to measure batched latency. Nothing here reads
 * `~/.muffin`: the key for `--hosted` comes only from the environment.
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { LocalJudgePort } from '../../core/judgment/local.js';
import { SHADOW_PACK } from '../../core/judgment/pack.js';
import { JudgmentError, type SystemOnePort } from '../../core/judgment/port.js';
import { TypeSafePort } from '../../core/judgment/typesafe.js';
import { ALL_CASES, SHELL_CASES } from './fixtures.js';
import { type Scored, scoreCase, summarise } from './score.js';

const { values } = parseArgs({
  options: {
    'base-url': { type: 'string' },
    model: { type: 'string' },
    extra: { type: 'string' },
    out: { type: 'string' },
    hosted: { type: 'boolean' },
    timeout: { type: 'string' },
  },
});

function makePort(): SystemOnePort | null {
  if (values.hosted) {
    const apiKey = process.env['TYPESAFE_API_KEY'];
    if (!apiKey) return null;
    return new TypeSafePort({ apiKey, ...(values.model ? { model: values.model } : {}) });
  }
  if (!values['base-url'] || !values.model) throw new Error('--base-url and --model are required');
  return new LocalJudgePort({
    baseUrl: values['base-url'],
    model: values.model,
    apiKey: null,
    timeoutMs: Number(values.timeout ?? 60_000),
    ...(values.extra ? { extraBody: JSON.parse(values.extra) as Record<string, unknown> } : {}),
  });
}

const port = makePort();
if (port === null) {
  process.stdout.write('NOT_RUN: --hosted needs TYPESAFE_API_KEY in the environment\n');
  process.exit(0);
}

const rows: Scored[] = [];
for (const c of ALL_CASES) {
  const t = Date.now();
  try {
    const verdict = await port.judge({ state: c.state, questions: [c.question] });
    rows.push(scoreCase(c, verdict.answers[c.question.id], verdict.latencyMs));
  } catch (error) {
    const detail = error instanceof JudgmentError ? error.failure.detail : String(error);
    rows.push({ ...scoreCase(c, undefined, Date.now() - t), failure: detail });
  }
}

let batched: { ms: number; ok: boolean; detail?: string } | undefined;
{
  const first = SHELL_CASES[0];
  const t = Date.now();
  try {
    const v = await port.judge({ state: first?.state ?? {}, questions: SHADOW_PACK });
    batched = { ms: v.latencyMs, ok: Object.keys(v.answers).length === SHADOW_PACK.length };
  } catch (error) {
    batched = { ms: Date.now() - t, ok: false, detail: String(error) };
  }
}

const report = {
  port: `${port.provider}/${port.model}`,
  all: summarise(rows),
  shell: summarise(rows.filter((r) => r.family === 'shell')),
  moment: summarise(rows.filter((r) => r.family === 'moment')),
  batchedPack: batched,
  failures: rows.filter((r) => r.failure !== undefined).map((r) => `${r.id}: ${r.failure}`),
  wrong: rows.filter((r) => r.correct === false).map((r) => r.id),
};
if (values.out) writeFileSync(values.out, JSON.stringify({ report, rows }, null, 2));
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
