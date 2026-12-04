// Pure logic behind the `accettazione` aggregate job (ci.yml), so it can be
// tested without a runner. The ruleset requires a check named `accettazione`;
// that name is carried by an aggregate job that depends on a plan job, the
// shard jobs and `dco`, and reports success only when the plan's decision was
// honoured exactly.
//
//   node scripts/ci/acceptance-gate.mjs verdict            (env NEEDS = toJSON(needs))
//   node scripts/ci/acceptance-gate.mjs merge <out> <dir> <count>
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PLAN = 'accettazione-plan';
const SHARD = 'accettazione-shard';

/**
 * @param {Record<string, {result?: string, outputs?: Record<string, string>}>} needs `toJSON(needs)`
 * @returns {{ok: boolean, report: boolean, shards: number, reasons: string[]}}
 */
export function verdict(needs) {
  const reasons = [];
  const result = (name) => needs?.[name]?.result;
  if (result('dco') !== 'success')
    reasons.push(`dco: ${result('dco') ?? 'missing'} (needs success)`);
  if (result(PLAN) !== 'success')
    reasons.push(`${PLAN}: ${result(PLAN) ?? 'missing'} (needs success)`);
  const run = needs?.[PLAN]?.outputs?.run;
  const shards = JSON.parse(needs?.[PLAN]?.outputs?.shards || '[]').length;
  let report = false;
  if (run === 'true') {
    report = true;
    if (shards < 1) reasons.push(`${PLAN}: acceptance must run but planned no shards`);
    if (result(SHARD) !== 'success')
      reasons.push(`${SHARD}: ${result(SHARD) ?? 'missing'} (plan said run, needs success)`);
  } else if (run === 'false') {
    // Legitimate skip: draft PR, base other than dev/main, or a diff outside
    // every acceptance path. Anything but `skipped` means the plan was not obeyed.
    if (result(SHARD) !== 'skipped')
      reasons.push(`${SHARD}: ${result(SHARD) ?? 'missing'} (plan said skip, needs skipped)`);
  } else {
    reasons.push(`${PLAN}: unreadable decision ${JSON.stringify(run)}`);
  }
  return { ok: reasons.length === 0, report: report && reasons.length === 0, shards, reasons };
}

const SUMMED = /^num[A-Z]/;

/**
 * Concatenate vitest JSON reports (one per shard) into one the per-row report
 * reads. Counters are summed so the report's own cross-check still holds.
 * @param {any[]} reports
 */
export function mergeReports(reports) {
  if (reports.length === 0) throw new Error('no reports to merge');
  const merged = { testResults: [] };
  for (const r of reports) {
    if (!Array.isArray(r.testResults)) throw new Error('a shard report has no testResults');
    merged.testResults.push(...r.testResults);
    for (const [k, v] of Object.entries(r)) {
      if (k === 'testResults') continue;
      if (SUMMED.test(k) && typeof v === 'number') merged[k] = (merged[k] ?? 0) + v;
      else if (k === 'success') merged.success = (merged.success ?? true) && v === true;
      else if (k === 'startTime' && typeof v === 'number')
        merged.startTime = Math.min(merged.startTime ?? v, v);
      else if (!(k in merged)) merged[k] = v;
    }
  }
  return merged;
}

/**
 * One `<name>/accettazione.json` per downloaded artifact directory. With a
 * single artifact `gh run download` writes the file straight into `dir`.
 */
export function collectShardFiles(dir) {
  if (existsSync(join(dir, 'accettazione.json'))) return [join(dir, 'accettazione.json')];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(dir, e.name, 'accettazione.json'))
    .filter((p) => existsSync(p))
    .sort();
}

function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === 'verdict') {
    const v = verdict(JSON.parse(process.env.NEEDS ?? '{}'));
    for (const r of v.reasons) console.error(`::error::${r}`);
    console.log(
      v.ok ? `accettazione: ok (report=${v.report}, shards=${v.shards})` : 'accettazione: NOT ok',
    );
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `report=${v.report}\nshards=${v.shards}\n`);
    return v.ok ? 0 : 1;
  }
  if (cmd === 'merge') {
    const [out, dir, count] = args;
    const files = collectShardFiles(dir);
    if (files.length !== Number(count)) {
      console.error(`::error::expected ${count} shard reports in ${dir}, found ${files.length}`);
      return 1;
    }
    writeFileSync(
      out,
      JSON.stringify(mergeReports(files.map((f) => JSON.parse(readFileSync(f, 'utf8'))))),
    );
    console.log(`merged ${files.length} shard reports into ${out}`);
    return 0;
  }
  console.error('usage: acceptance-gate.mjs verdict | merge <out> <dir> <count>');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
