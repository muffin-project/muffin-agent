<!--
A PR states one claim and shows the evidence budget that could falsify it.
Verification profiles live in docs/development/ORCHESTRATION.md; do not recreate them here.
Delete optional sections, not the claim/profile/evidence/out-of-scope/risk/revert record.
-->

## Claim

<!-- One falsifiable sentence: what becomes true if this PR lands? -->

## Verification profile

**FAST / STANDARD / CRITICAL**

<!-- Why this profile? Name the boundary/blast radius, not the diff size. -->

## Evidence required by this claim

<!-- The minimum evidence that could prove this claim false. Examples: targeted
unit/integration/acceptance, build/typecheck, mutation of one load-bearing seam,
fault injection, real-binary/owner-machine path. Do not list checks merely
because they exist. -->

- 

## Observed evidence

<!-- State NOT_RUN explicitly for any level not run (L0-L4). -->

<!-- Commands/scenarios and observed result. For a bug/fix, record the pre-fix
failure when the profile/practice requires it. A subagent report alone is not
evidence. -->

- 

## Out of scope

<!-- Explicitly not claimed here. -->

## Risk

<!-- Blast radius: schema, authority, privacy, effects. Residuals stay visible below. -->

## How to revert

<!-- Exact revert path and what state it leaves behind. -->

## Issue and plan

<!-- Use `Closes #N` or `Refs #N` according to docs/development/MAINTAINING.md#issues-and-prs. If this lands a slice, update its row in docs/development/PLAN.md in this PR. -->

## Decisions made here

<!-- Only durable decisions actually taken by this PR. Link an ADR when the
choice merits one. Owner/security/product decisions that required instruction
should name that instruction rather than hiding it in the diff. -->

## Known residuals / follow-ups

<!-- Findings outside the claim stay visible without silently expanding scope. -->

## Authoritative homes made stale

<!-- Update only sources whose meaning changed. Research/history is not
"refreshed" into current state; generated views are regenerated when relevant. -->

- [ ] None

## Contributor agreement

- [ ] I have read `CONTRIBUTOR_AGREEMENT.md` and signed off every commit in this
      PR with `git commit -s`.
