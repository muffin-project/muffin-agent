# Contributing

Muffin is developed claim-first: one change should make one falsifiable thing
become true, and the evidence should be reproducible by somebody other than the
session that wrote it.

This file is a map onto the repository's canonical working rules for an external
contributor. It deliberately does not restate every rule: two copies drift and
only one stays true.

The repository may be **source-public/pre-alpha before Muffin is product
public-alpha**. A public repository is an invitation to inspect and contribute;
it is not a claim of stability, compatibility or production readiness.

## License

The code in this repository is licensed under the **GNU Affero General Public
License v3 or later** (`LICENSE`, SPDX `AGPL-3.0-or-later`; rationale in
`docs/decisions/0078-licenza-agpl.md`). By contributing you agree your
contributions enter under the same license. External contributors must read and
accept `CONTRIBUTOR_AGREEMENT.md` and sign off every submitted commit with
`git commit -s`. The agreement contains the standard DCO 1.1 plus a narrow grant
allowing the project owner to relicense the contribution under another
OSI-approved license, including MIT. Contributors retain their copyright.

Owner-authored internal work, including work explicitly delegated to coding
agents, remains the owner's responsibility and does not require a DCO
attestation for each diff. To preserve provenance, coding agents use an explicit
non-human identity such as `Codex <codex@agent.invalid>` and never sign the DCO.
That identity is exempt only in an owner-opened PR with both branches in the
canonical repository. Fork PRs and imported commits by other authors retain the
sign-off requirement. Preserve their attribution; never add another person's
sign-off or relabel their work to obtain an exemption. Git metadata and agent
identities do not establish copyright ownership, identity or permission to
relicense.

Review, required CI and runtime security boundaries remain unchanged. Canonical
same-repository `dev` to `main` promotion preserves integrated history without
certifying legacy rights. These rules grant no retroactive permissions; see
[ADR-0102](docs/decisions/0102-identita-agenti-e-dco.md) and
[ADR-0098](docs/decisions/0098-contributi-owner-delegati.md).
The `Muffin` name and logo are **not** covered by that grant — see
`TRADEMARK.md`.

**If the `dco` check fails on your PR:** a commit has no `Signed-off-by` trailer
matching its Git author. Add it to your own commits (`git rebase --signoff
origin/dev`, or `git commit --amend -s` for the last one) and push the branch.
Never add someone else's sign-off.

## Start here

Read [`AGENTS.md`](AGENTS.md) first, then use
[`docs/README.md`](docs/README.md) to find the document or code surface that owns
your question. Load deeper material when your claim needs it; choosing a small
bounded issue does not require reading every development document first.

For contribution work, consult the relevant development owner at the point it
applies:

- [`ORCHESTRATION.md`](docs/development/ORCHESTRATION.md) to classify the claim
  as FAST / STANDARD / CRITICAL before implementation and choose its evidence.
- [`RESEARCH.md`](docs/development/RESEARCH.md) before non-mechanical work that
  requires a research/challenge pass under `AGENTS.md`.
- [`BRANCHING.md`](docs/development/BRANCHING.md) when creating a branch or PR
  and checking the integration gate.
- [`JUDGE.md`](docs/development/JUDGE.md) when the claim requires independent
  review; CRITICAL claims require a fresh independent judge before integration.

Load product/security/architecture documents only when your claim makes them
relevant. Research/history are evidence, not automatic authority.

## You do not need Claude Code to contribute

The project uses Claude Code heavily, and `.claude/` contains useful skills,
hooks and orchestration ergonomics. They are **not supposed to be the only
implementation of a repository invariant**.

A human, another coding agent or a different automation environment should be
able to understand the claim, run the relevant repository commands and produce
the same evidence. If you find a load-bearing rule that only exists inside a
Claude-specific hook/prompt and cannot be reproduced independently, report it:
that is portability debt, not a contributor requirement.

## Choose the right contribution boundary

The preferred contribution shape follows Muffin's narrow waist:

- **Core** — continuity, Evidence/Beliefs/Work/Effects/Authority and boundaries
  that every installation depends on. Core changes carry the highest evidence
  burden.
- **Capability / integration breadth** — services, importers, skills, MCP
  adapters, provider/surface/Node integrations should normally use the extension
  boundaries rather than expanding core merely because an integration is useful.
- **Cross-platform / install / recovery** — highly valuable because source-public
  Muffin must work outside the founder's machine.
- **Docs / evals / evidence** — valuable when they make a real claim more
  falsifiable, discoverable or honest.

Propose a new core primitive only when a concrete need cannot be expressed safely
through the current boundaries or when multiple capabilities expose the same
missing invariant.

## Choose and claim work

GitHub issues are a navigable claim and dependency graph, not a single
repository-wide queue. There is no required `current` issue or global
`program/current` label. Contributors can choose any open issue whose stated
prerequisites are satisfied and whose acceptance is clear enough to implement.

Before writing:

- claim the issue with its GitHub assignee; if assignment is unavailable, comment
  with the contributor/agent identity, bounded scope, and branch;
- link the branch and PR to the issue so maintainers can reconcile the same claim;
- compare the scope with other active claims, worktrees and files changed in open
  PRs. Independent scopes may proceed in parallel; coordinate or narrow overlap.

A claim lapses after 14 days without a commit, comment or draft PR; a maintainer
comments first, then unassigns, so someone else can take it. Say so if you stop.

Use the issue body for durable dependencies and acceptance, and the linked PR for
candidate SHA and check/review evidence. When work is duplicated or superseded,
link the surviving issue/PR and close the stale claim with a short reason. Do not
close a valid issue just because another issue is currently attracting maintainer
attention.

## Before you open a pull request

- **Base your branch on the repository's current integration branch described in
  `docs/development/BRANCHING.md`.** At the time this file was written that is `dev`; do not
  infer current branch policy from an old PR or cached contributor guide.
- **Use the branch naming rule in `docs/development/BRANCHING.md`**; current claim branches use
  `slice/<what-becomes-true>`.
- **Name one primary falsifiable claim.** A PR is a checkpoint/integration vehicle,
  not the product state machine.
- **Classify the verification profile** — FAST / STANDARD / CRITICAL — before
  writing code using `docs/development/ORCHESTRATION.md`. Blast radius chooses the profile,
  not diff size.
- **Run the research/challenge pass when required** by `docs/development/RESEARCH.md`,
  especially for runtime/harness architecture, security/authority, provenance,
  memory/person-model behaviour, processes or durable schema.
- **Trace the production path.** A unit test around disconnected code is not
  evidence that Muffin can reach the behaviour.
- **Language:** code, identifiers, commit messages and PR text are English
  (ADR-0020, `docs/decisions/0020-lingua-del-progetto.md`). Internal design
  material may remain Italian where the project already uses it; do not maintain
  duplicate translations as separate truths.

## What to expect from us

Muffin has one maintainer, so these are best-effort targets, not a service
level. A new issue or PR gets a first human response (triage label, a question,
or "not now" with a reason) within 7 days. A PR with required checks green and a
claimed issue is reviewed in order; one merge owner merges one PR at a time
(`docs/development/STANDING-RULES.md`). A draft with no activity for 30 days gets
a status comment, not a silent close. Merging into `dev` closes issues named
with `Closes #N` in the PR title or body automatically (GitHub itself only does
that on `main`). Security reports go to `SECURITY.md`, never a public issue.

## What review expects

The PR template (`.github/pull_request_template.md`) asks for a single
falsifiable claim, a verification profile and the evidence that could falsify
it — **observed, not asserted**.

That normally means:

- commands or GitHub Actions checks you actually observed, with their actual
  results;
- local typechecks and targeted tests are optional fast feedback. They do not
  authorize integration and are not required before opening a PR. GitHub
  Actions and the active repository ruleset are the only merge gate; every
  required check must pass on the current, up-to-date PR candidate;
- for a bug fix, the pre-fix failure/reproduction before the green result;
- integration/acceptance evidence when the claim crosses a real boundary;
- for CRITICAL work, the independent judge path described in `docs/development/JUDGE.md`,
  run by a fresh evaluator rather than the same session being its sole certifier.

### Local checks and CI

Fast checks run on your machine and CI runs everything. Hooks give you
feedback; the required GitHub checks are the gate (client-side hooks are not
copied on clone and can always be skipped, so policy lives on the server).

| Level | Where | Budget | What runs |
|---|---|---|---|
| pre-push | `.githooks/pre-push` | ~90 s typical, 180 s ceiling | `tsc --noEmit`; Biome on files changed vs `origin/dev`; the tests those files affect |
| full local | `npm test`, `npm run gate:local` | minutes | the whole suite; the clean-clone gate |
| CI (required) | `verifica`, `accettazione`, `collegamenti`, `strumenti`, `install`, `dco` | ≤ 20 min | everything, with the environment capabilities **required** |

`npm ci` (its `prepare` script) activates the hook for you by setting
`core.hooksPath=.githooks` in a contributor clone; opt out with
`MUFFIN_SKIP_GIT_HOOKS=1` or `git config --unset core.hooksPath`, and do it by
hand with `git config core.hooksPath .githooks` if `prepare` did not run.
It prints how long each step took and the total. If it goes past the ceiling,
report it, because the hook needs trimming. CI partitions a few suites across
the narrow required checks (see `.github/workflows/ci.yml`).

**Environment-dependent tests.** Some tests need something not every machine
has: the production sandbox with its Git-hook protection, a working
`systemd-analyze`, `plutil`, or a trusted temporary directory for the Unix
socket fallback. These tests ask `test-support/requires.ts`
instead of probing on their own, and wrap their name with `withReason`.
- The capabilities are measured once per run in `vitest.capabilities.ts`.
- Every such test carries a label: `[richiede sandbox]` when it runs,
  `[richiede sandbox — saltato: <reason>]` when it skips. It never passes
  silently, and an early `return` is not allowed.
- The pre-push hook ends with a summary of these skips and their reasons.
- The required Linux `verifica` job sets
  `MUFFIN_REQUIRE_CAPABILITIES=sandbox,shell-boundary,systemd-analyze,socket-temp-root`,
  which has two effects:
  - a missing required capability stops the run before the first test;
  - `scripts/test-capability-report.ts --ci` then fails on any skipped test
    labelled with a **required** capability, and on fewer tests labelled with
    a required capability than `test-support/capability-minimums.json`
    records. Raise the minimum when you add tests. Lower it only in a reviewed
    change that says which test went and why.
- Both Linux and macOS extended unit suites also require `socket-temp-root`.
  The capability covers the positive fallback test. The rejection tests still
  run on their supported platforms independently of that capability.
- `plutil` skips with a reason in the required Linux suite. The extended macOS
  suite requires it.
- `MUFFIN_FORCE_CAPABILITIES` runs labelled tests anyway, so they fail for the
  real reason (the AppArmor mutation step uses it).

**Hooks are never skipped.** Agents, automations and people do not bypass
the pre-push hook: no `git push --no-verify`, and the hook has no bypass
variable. If it fails for a reason outside your change, open an issue and fix
the cause (the hook, or the test's capability label) instead of skipping it.
An environment test failing locally is such a cause: it should skip with a
label, so fix the label. Either way, the required CI checks are the gate.

Green Actions are not evidence for behaviour the hosted runner cannot observe,
such as a fresh public VPS install or an owner-controlled external service.
Record that acceptance separately and leave it unresolved until it is observed.

A subagent, coding assistant or reviewer saying "it works" is not itself
evidence. The evidence is the executable observation.

## Open an issue before non-trivial work

For anything beyond a small, obviously correct fix, open an issue first with:

- the problem/failed or missing behaviour;
- the evidence that it is real;
- the one claim you think should become true;
- important decision forks or authority/schema/security consequences you can
  already see.

This prevents large speculative PRs and gives maintainers a chance to point you
to an existing authoritative home or extension boundary before you invest in the
wrong shape.

A trivial typo, dead link or clearly mechanical repair may go directly to a PR.

Do not create an issue merely to convert a dated audit or competitor feature list
into backlog. Peer systems are input; current Muffin failures/requirements decide
what becomes work.

## What must never enter the repository

- **No owner private state.** No private conversation content, Muffin Home data,
  personal documents, database dumps, private machine-specific data, installed
  secrets or API keys.
- **No secrets in history.** A later deletion does not make a committed secret
  safe for a public repository. Stop and report the incident through the current
  security/maintainer channel instead of trying to hide it in a follow-up commit.
- **No duplicate copies of a decision.** If a guarantee already has an
  authoritative home, link to it rather than restating an editable second copy.
- **No silent ADR rewrite.** ADRs record why a decision was taken. New evidence
  that reverses one should produce the appropriate new/superseding decision,
  not edit history until the original choice disappears.

## Contributor is not maintainer

Early contributors are welcome before product public alpha. Contribution access
and maintainer authority are intentionally separate.

A useful PR does not automatically grant merge/release/security authority, and a
maintainer role is not assigned because somebody happened to arrive early.
Maintainership is earned through repeated observed work, judgement and the needs
of the project.

This protects both sides: contributors can participate immediately without the
project pretending its governance is mature before it has evidence for it.

## Before asking "what should I work on?"

Prefer, in order:

1. an existing issue with a concrete claim/evidence;
2. a bug or friction you can reproduce on your own installation/platform;
3. a missing integration/capability that fits an existing extension boundary;
4. a docs/eval/recovery problem that makes a real guarantee easier to understand
   or falsify.

Avoid speculative core abstractions and parity work whose only evidence is that
another agent has a feature. The repository's owner dogfood and observed user
fallbacks are the primary source of product ordering.
