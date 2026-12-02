# Working on this repository

A **router**, not a manual. `docs/README.md` maps questions to authoritative
homes. Load deeper material only when relevant; history is not startup context.

## Observe before you read, read before you change

- Observe Git, worktrees, open PRs/checks and delegation first; nearby Markdown
  does not establish current work.
- Current work is observed from Git/GitHub and `scripts/agent/repo-state.mjs`.
- Verify load-bearing claims against code, config or runtime; docs do not prove
  HEAD implements them.
- Literal mechanics belong to code, schemas and config, never prose.

## Challenge the design before writing it

For a non-mechanical change to runtime, harness, security and authority, memory,
processes or durable schema, follow `docs/development/RESEARCH.md` **before** implementing.

A prior Muffin decision is a hypothesis, not binding fact; peer code is prior
art, not authority. Simplifying or removing a mechanism is valid.

A mechanical fix needs production tracing, not a literature review; an exposed
architectural assumption needs the full pass.

## Classify the claim before implementing it

Choose FAST / STANDARD / CRITICAL using `docs/development/ORCHESTRATION.md`.
Verification follows the claim and blast radius, not diff size.

A subagent's claim is not evidence; a module's existence does not prove production
uses it. Prefer falsifying evidence; prove wiring when wiring is the guarantee.

## One shared plan

Start at `docs/development/STATO.md` (where state lives),
`WORKING-METHOD.md` (how we work), `TRACKING.md` (issues, Project); read
`docs/development/PLAN.md` before choosing work. Claim slices on GitHub; update
the plan in the same PR as the work. No other plan has authority.

## Conventions that do not move

Follow ADR-0020 for language: code, identifiers, commits and outward technical
interfaces are English; internal design material may be Italian. No duplicate
bilingual copies.

Never commit personal data or owner state.

Muffin serves everyone: low-friction governance, defaults from the user's setup,
nothing hardcoded: `docs/development/STANDING-RULES.md`.

Do not reopen a recorded decision merely because another design is possible.
Bring new evidence; a material reversal is a new ADR, not a rewrite of the old.

## Engineering harness

Repository procedures live in `docs/development/` and the code/scripts that
enforce them. Assistant-specific skills and roles are optional local adapters.
`scripts/agent/repo-state.mjs` summarizes issues, claims and open PRs; the GitHub
issue/PR graph owns claims. There is no global `program/current` queue. Disjoint
scopes may proceed in parallel.

**One merge owner:** only the independent reviewer agent merges to `dev`, one PR
at a time; authors never, docs included.

## The failure pattern to remember

Muffin has repeatedly had mechanisms that existed and passed unit tests but were
not on the production path. Therefore:

> **A mechanism working is not the same claim as the outcome being right.**

For load-bearing claims, trace producer → consumer → failure path and ensure
evidence fails if the wiring is removed.
