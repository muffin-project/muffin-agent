# Independent review criteria

This file lives on the base branch (`dev`). A pull request cannot change the
rules it is judged by: changes to this file are reviewed against the version
already on `dev`, and take effect for later PRs.

## Who reviews

- The reviewer is never the author. Fresh context, read-only on the PR.
- One merge owner merges to `dev`, one PR at a time, through the merge queue.
  Authors never merge their own PR, docs included.
- Maximum 3 review rounds. After that the coordinator or the owner decides;
  review does not loop forever.

## What APPROVE requires

1. **Claim restated and falsifiable.** The PR states one claim, its profile
   (FAST / STANDARD / CRITICAL), the evidence required, and what is out of
   scope. "It compiles" is not evidence. "Inconclusive" is a valid verdict.
2. **Wiring proven, not just mechanism.** Producer → consumer → failure path
   traced in code. For load-bearing claims, evidence must fail if the wiring
   is removed (mutation/falsification check named in the PR).
3. **Evidence at the declared level.** L0 unit/CI, L1 acceptance on the real
   binary with fake provider/Bot API, L2 real-model eval on synthetic
   fixtures, L3 live on the test bot, L4 release check on the serious bot.
   Fixture results are never presented as live results. `NOT_RUN` is stated
   plainly when a level was not run.
4. **CI green on the exact head SHA**, required checks, no skipped required
   job unexplained. Flakes are re-run and noted, not "fixed" in code.
5. **PLAN updated in the same PR** when a slice closes or changes order,
   scope, or dependencies. If docs and Git/GitHub diverge, Git wins and the
   row is corrected in the same PR.
6. **No personal data, owner state, tokens, or secrets** in diff, fixtures,
   or PR body. Fixtures are synthetic.
7. **Authority and privacy boundaries** (CRITICAL): no widened permissions,
   no silent egress, taint/provenance preserved, fail-closed defaults.
   Security-critical changes get a separate rigorous review, never CI alone.

## Verdict format

Recorded as a PR comment, bound to the exact head:

```
Verdict: APPROVE <sha>
```

or `Verdict: REQUEST_CHANGES <sha>` with numbered, evidence-backed findings.
Each finding cites file/line or a reproduced command result. Taste without
evidence is a comment, not a blocker.

## PR body template

- **Claim** — one falsifiable sentence.
- **Profile / level** — FAST|STANDARD|CRITICAL, L0–L3 evidence declared.
- **Evidence** — commands/scenarios, results, falsification check.
- **Risk** — blast radius, schema/authority/privacy impact, residuals.
- **How to revert** — exact revert path and what state it leaves behind.
- **Handoff note** (stacked PRs) — what it is stacked on, next step.

## Guardrails

Track revert rate, review rounds, and human time spent. Volume of PRs is not
a metric. A rule in `AGENTS.md` that matters has deterministic enforcement
(type, lint, CI, test, hook) or it is deleted; agent-facing prose must pass
ablation: removing it must make outcomes worse, or it was slop.
