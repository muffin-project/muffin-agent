# Independent review

This file lives on the base branch (`dev`). A pull request cannot change the
rules it is judged by: changes here are reviewed against the version already
on `dev` and take effect for later PRs.

It does not replace the authoritative homes; it routes to them:
[`WORKING-METHOD.md`](docs/development/WORKING-METHOD.md) (merging, done,
test ladder), [`ORCHESTRATION.md`](docs/development/ORCHESTRATION.md)
(FAST/STANDARD/CRITICAL profiles), [`JUDGE.md`](docs/development/JUDGE.md)
(fresh review for CRITICAL claims), [`BRANCHING.md`](docs/development/BRANCHING.md)
(merge queue), [`STANDING-RULES.md`](docs/development/STANDING-RULES.md).

## Scope, aligned with the homes

- **CRITICAL**: fresh independent judge per `JUDGE.md`; verdict vocabulary is
  `JUDGE.md`'s (`MERGE / ADJUST / SPLIT / REJECT / BLOCKED`). The judge only
  verdicts: no commits, pushes, or merges. `APPROVE` in a coordinator report
  means the judge verdict was `MERGE` on that head.
- **STANDARD code**: independent reviewer, never the author, records
  `Verdict: APPROVE <sha>` or `Verdict: REQUEST_CHANGES <sha>`. This is not
  the fresh CRITICAL judge; the orchestrator may review only if not author.
- **FAST code**: diff review by a non-author. **Docs-only**: required checks,
  no verdict required.
- Roles are separate: judge/reviewer verdicts (read-only on code, verdict
  comment allowed); merge owner, never the author, enqueues to the merge
  queue after the required verdict and green CI.
- **Maximum 3 review rounds.** After that the coordinator or owner decides.

## Merge evidence vs done evidence

A verdict judges merge evidence at the declared level. L3 (test bot) happens
after merge to `dev` and L4 is the owner's; `NOT_RUN` L3 does not block merge
but blocks closing the slice. Fixture results are never live results.
"Inconclusive" is a valid outcome, recorded as `Verdict: BLOCKED <sha>` (CRITICAL lane; STANDARD uses REQUEST_CHANGES) with what
evidence is missing. Taste without evidence is a comment, not a blocker.

## Checklist (reminders; homes stay authoritative)

- Claim falsifiable, profile named, out of scope explicit, evidence required
  vs observed separated, `NOT_RUN` explicit — in the single PR template
  (`.github/pull_request_template.md`), including Risk and How to revert.
- Wiring falsification named for load-bearing claims: which check goes red
  if the seam is removed.
- CI green on the exact head SHA; a skipped required check never allows
  approval, explained or not.
- PLAN row updated in the PR that lands the slice; Git wins over docs.
- No personal data, owner state, tokens, or secrets in diff or PR body.

## Rule → enforcement

| Rule | Enforcement |
|---|---|
| Required CI on exact head | branch protection / merge queue |
| Verdict bound to head SHA | comment format `Verdict: <word> <sha>` |
| Reviewer ≠ author, cap 3 rounds | coordinator process; guardrail metrics below |
| Template completeness | `.github/pull_request_template.md` (enables, does not enforce) |
| No secrets/personal data | secret scanning + review checklist |

Guardrails: track revert rate, review rounds, human time spent. PR volume is
not a metric. Agent-facing prose must pass ablation: removing it must make
outcomes worse, or it is deleted.
