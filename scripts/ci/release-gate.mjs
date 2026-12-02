// Release gate: a commit may be tagged as a pre-release only if the gate that
// merged it AND the wide lanes passed on exactly that commit.
//
// Pure decision logic (tested); release-gate.yml collects the facts with `gh`:
//   required  the contexts the `dev` ruleset requires (read from the ruleset,
//             never copied here, so the two cannot drift)
//   checkRuns the check runs of the commit
//   extended  workflow runs of extended.yml whose head_sha is the commit
//
//   node scripts/ci/release-gate.mjs <facts.json>
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// `skipped` passes: it is how a job-level scope gate reports a legitimate no-op,
// and GitHub itself counts it as satisfying a required check.
const PASSING = new Set(['success', 'skipped', 'neutral']);

/**
 * @param {{required: Array<{context: string, integration_id?: number|null}>, checkRuns: Array<{id: number, name: string, integration_id: number|null, status: string, conclusion: string|null}>, extended: Array<{event: string, status: string, conclusion: string|null, created_at?: string}>}} facts
 */
export function evaluate(facts) {
  const reasons = [];
  if (!Array.isArray(facts.required) || facts.required.length === 0)
    reasons.push('the ruleset reports no required checks: refusing to guess which ones to trust');
  // Queued reruns have no completion timestamp. Order by check-run ID so
  // that their existence takes precedence over an earlier success.
  const newestFirst = [...(facts.checkRuns ?? [])].sort((a, b) => b.id - a.id);
  for (const { context: name, integration_id: integration } of facts.required ?? []) {
    const run = newestFirst.find(
      (candidate) =>
        candidate.name === name &&
        (integration == null || candidate.integration_id === integration),
    );
    if (!run) reasons.push(`required check "${name}" has no run on this commit`);
    else if (run.status !== 'completed') reasons.push(`required check "${name}" is ${run.status}`);
    else if (!PASSING.has(run.conclusion ?? ''))
      reasons.push(`required check "${name}" concluded ${run.conclusion}`);
  }
  // Scheduled and manual runs can check out a different tree than their
  // Actions head SHA. Only the push run uses the event SHA for every lane.
  const ext = (facts.extended ?? [])
    .filter((run) => run.event === 'push')
    .sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))[0];
  if (!ext) reasons.push('no `extended` run exists for the push of this commit to dev');
  else if (ext.status !== 'completed') reasons.push(`the latest \`extended\` run is ${ext.status}`);
  else if (ext.conclusion !== 'success')
    reasons.push(`the latest \`extended\` run concluded ${ext.conclusion}`);
  return { ok: reasons.length === 0, reasons };
}

export const PRERELEASE_TAG = /^v0\.\d+\.\d+-alpha\.\d+$/;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const verdict = evaluate(JSON.parse(readFileSync(process.argv[2], 'utf8')));
  for (const r of verdict.reasons) console.error(`::error::${r}`);
  console.log(verdict.ok ? 'release gate: PASS' : 'release gate: FAIL');
  process.exitCode = verdict.ok ? 0 : 1;
}
