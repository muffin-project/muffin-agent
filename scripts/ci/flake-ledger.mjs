// Flake ledger: measure flakiness without ever hiding it.
//
// There is no blanket retry anywhere in this repository's gates (a retry turns
// a nondeterministic test green and erases the signal). The extended workflow
// instead runs each lane once, and ONLY when that run has failures re-runs the
// failing test files once, in isolation, to classify what it saw:
//
//   flaky   failed in the first run, passed in the isolated re-run
//   broken  failed in both (or did not run again)
//
// The lane fails on `broken`. `flaky` does not fail the lane, but it is
// written to the job summary and, on scheduled runs, appended to one tracking
// issue, so the count is visible and a flaky test gets fixed instead of retried.
//
//   node scripts/ci/flake-ledger.mjs failed-files <report.json>
//   node scripts/ci/flake-ledger.mjs classify <first.json> <rerun.json|-> <lane> <out.md>
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { pathToFileURL } from 'node:url';

// Vitest's JSON report omits runner-level unhandled errors. Record their
// count independently so an unrelated flaky assertion cannot mask one.
export default class LedgerRunReporter {
  onTestRunEnd(_testModules, unhandledErrors) {
    const report = process.env.MUFFIN_LEDGER_UNHANDLED_REPORT;
    if (report) writeFileSync(report, `${unhandledErrors.length}\n`);
  }
}

const rel = (file) => (file.startsWith('/') ? relative(process.cwd(), file) : file);

/** Failed tests as `file :: full name`; a file that failed to load counts as one entry. */
export function failures(report) {
  const out = [];
  for (const file of report?.testResults ?? []) {
    const name = rel(file.name ?? '(unknown file)');
    const failed = (file.assertionResults ?? []).filter((a) => a.status === 'failed');
    for (const a of failed)
      out.push({
        file: name,
        test: a.fullName ?? a.title ?? '(unnamed)',
        message: (a.failureMessages ?? [])[0] ?? '',
      });
    if (file.status === 'failed' && failed.length === 0)
      out.push({ file: name, test: '(file failed to load)', message: file.message ?? '' });
  }
  return out;
}

export function failedFiles(report) {
  return [...new Set(failures(report).map((f) => f.file))].sort();
}

const key = (f) => `${f.file} :: ${f.test}`;

/** @returns {{flaky: object[], broken: object[]}} */
export function classify(first, rerun) {
  const stillFailing = new Set(failures(rerun).map(key));
  const passed = new Set();
  for (const file of rerun?.testResults ?? [])
    for (const a of file.assertionResults ?? [])
      if (a.status === 'passed')
        passed.add(`${rel(file.name ?? '')} :: ${a.fullName ?? a.title ?? '(unnamed)'}`);
  const flaky = [];
  const broken = [];
  for (const f of failures(first)) {
    if (stillFailing.has(key(f)) || !passed.has(key(f))) broken.push(f);
    else flaky.push(f);
  }
  return { flaky, broken };
}

const clip = (s) => String(s).replace(/\s+/g, ' ').slice(0, 160);

export function render(lane, { flaky, broken }) {
  const rows = (list) =>
    list.map((f) => `| \`${f.file}\` | ${clip(f.test)} | ${clip(f.message)} |`).join('\n');
  const parts = [`### ${lane}`];
  if (broken.length)
    parts.push(
      `**Broken** (failed twice): ${broken.length}\n\n| file | test | first failure |\n|---|---|---|\n${rows(broken)}`,
    );
  if (flaky.length)
    parts.push(
      `**Flaky** (failed, then passed alone): ${flaky.length}\n\n| file | test | first failure |\n|---|---|---|\n${rows(flaky)}`,
    );
  if (!broken.length && !flaky.length) parts.push('No failures.');
  return `${parts.join('\n\n')}\n`;
}

function main(argv) {
  const [cmd, ...a] = argv;
  if (cmd === 'failed-files') {
    for (const f of failedFiles(JSON.parse(readFileSync(a[0], 'utf8')))) console.log(f);
    return 0;
  }
  if (cmd === 'classify') {
    const [firstPath, rerunPath, lane, out] = a;
    const first = JSON.parse(readFileSync(firstPath, 'utf8'));
    const rerun =
      rerunPath === '-' ? { testResults: [] } : JSON.parse(readFileSync(rerunPath, 'utf8'));
    const result = classify(first, rerun);
    const md = render(lane, result);
    writeFileSync(out, md);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
    console.log(`${lane}: ${result.broken.length} broken, ${result.flaky.length} flaky`);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `broken=${result.broken.length}\nflaky=${result.flaky.length}\n`,
      );
    return result.broken.length > 0 ? 1 : 0;
  }
  console.error(
    'usage: flake-ledger.mjs failed-files <report> | classify <first> <rerun|-> <lane> <out.md>',
  );
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
