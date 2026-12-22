# CI design

How the CI is built, the rules that keep it correct, and how to change it
without breaking the merge gate. Merge policy is in [BRANCHING.md](BRANCHING.md);
the local-versus-CI split is in [CONTRIBUTING.md](../../CONTRIBUTING.md). Update
this file in the same PR that changes a workflow, a ruleset or a rule below.
It records decisions and mechanisms, not measurements: numbers go stale, so the
last section says how to re-measure instead of quoting them.

## The model

Three layers, from cheapest to widest:

1. **Local** (`.githooks/pre-push`): typecheck, Biome on the diff, the tests the
   diff affects. Feedback only, never a gate. It installs itself (see "Local
   hook").
2. **Required checks** (PR and merge queue): `dco`, `verifica`, `accettazione`,
   `install`, `collegamenti`, `strumenti`. They are the only integration gate,
   they run on every PR and again on the merge-queue group, and they require the
   environment capabilities (bubblewrap, shell boundary, systemd, and a
   trusted temporary directory for the Unix socket fallback).
3. **Extended** (not required): the slow and wide lanes, nightly, after every
   push to `dev`, and on demand. They find what the gate does not pay for, and
   the release gate demands them green.

## Workflow map

| Workflow | Role | Triggers |
|---|---|---|
| `ci.yml` | `dco`, `verifica`, and the `accettazione` family (plan, shards, aggregate) | PR, `merge_group`, push `main` |
| `install.yml` | `install`: `install.sh` from an empty machine, update, rollback; Docker path only when touched | PR, `merge_group`, push `main` |
| `collegamenti.yml` | `collegamenti`: references between live documents resolve | PR, `merge_group`, push `main` |
| `strumenti.yml` | `strumenti`: the `.claude` tooling suite, scope-gated at job level | PR, `merge_group`, push `main` |
| `symphony-pilot.yml` | Symphony/OpenCode fixture, scope-gated at job level | PR |
| `zizmor.yml` | static analysis of the workflows, not required | PR, push `dev` |
| `extended.yml` | Node matrix, macOS, compiled-CLI e2e, flake classification | nightly, push `dev`, manual |
| `release-gate.yml` | gate a commit on `dev`, optionally cut a pre-release | manual |
| `cache-warm.yml` | seeds the npm cache for PRs | push `dev` (lockfile), manual |
| `close-on-dev-merge.yml` | closes `Closes #N` issues on merge to `dev` | `pull_request_target` closed |
| `scorecard.yml`, `codeql.yml` | OpenSSF Scorecard, code scanning | schedule, push |

## Rules that must keep holding

**Required checks never disappear and never rename.** A required check is
matched by its job name. Therefore:

- no trigger-level `paths` / `paths-ignore` on a required workflow: a workflow
  skipped that way leaves its check pending forever, while a job skipped by
  `if:` reports success ([GitHub: skipping workflow runs][skip]). Scope gates
  are job-level and fail safe toward "run";
- every required workflow has a `merge_group` trigger, or the queue waits for
  checks that never report ([merge queue][mq]);
- a required check that becomes a matrix or several jobs keeps its name through
  an **aggregate job**: the only job carrying the name, `needs` all the others,
  `if: always()`, failing unless every needed result is acceptable. Without
  `always()` a skipped aggregate counts as passing. `accettazione` is built
  this way; `scripts/workflow-public-gate.test.ts` fails if its shape changes.
  Single-job required checks (`verifica`, `install`, `collegamenti`,
  `strumenti`) stay plain jobs with no `name:` override; add an aggregate the
  day one of them gets a matrix.

**Acceptance shards** (`ci.yml`). `accettazione-plan` decides once whether
acceptance runs (scope gate, draft PR, base branch) and how many shards exist;
`accettazione-shard` is the matrix, running next to `verifica`;
`accettazione` merges the shard reports, runs the per-row report
(`evals/acceptance/report.ts`) on the whole, and passes only if the plan was
obeyed exactly (`scripts/ci/acceptance-gate.mjs`, unit-tested). To change the
shard count, change `ACCEPTANCE_SHARDS` in the plan job and nothing else.
`fileParallelism: false` stays: shards spread files across runners, each runner
still runs one file at a time. Shard reports travel as artifacts and are read
back with `gh run download`, because `download-artifact` is not on the Actions
allowlist.

**No blanket retry, anywhere.** A retry turns a nondeterministic test green and
erases the signal. Network steps may retry because they are not tests
(`curl --retry`, `Acquire::Retries`, always bounded, always followed by the same
integrity check). Tests are measured instead: see "Flake ledger".

**Security baseline** (GitHub [secure use][secure], OpenSSF
[Scorecard checks][scorecard]):

- top-level `permissions: contents: read`; a job adds only what it needs, with a
  comment saying why;
- every `actions/checkout` sets `persist-credentials: false`;
- third-party actions are pinned by SHA and listed in the repository's Actions
  allowlist (`sha_pinning_required` is on); adding an action is a repository
  setting and needs the owner, so prefer a plain step when one will do;
- `runs-on` names an image (`ubuntu-26.04`), never `ubuntu-latest`: the sandbox
  and AppArmor set-up are image specific, and a floating label already broke
  this CI once. Bump the label on purpose, in a PR;
- `pull_request_target` only where no PR code is checked out or executed
  (`close-on-dev-merge.yml`), with a `zizmor: ignore` that says why;
- `zizmor.yml` lints the workflows, installed from `scripts/ci/zizmor-requirements.txt`
  with `--require-hashes`; Dependabot (`pip`, `/scripts/ci`) refreshes it.

**Caching.** A cache written by a PR run belongs to `refs/pull/N/merge` and no
other PR can read it; a PR reads its own ref, its base branch and the default
branch ([dependency caching][cache]). So the shared npm cache must live in the
`dev` scope: `cache-warm.yml` writes it when the lockfile changes, and required
jobs only hit it. If PRs ever start saving their own copies again, the warm
entry was evicted: dispatch `cache-warm`. Unverified, check after a change: that
`merge_group` runs restore the `dev`-scope entry (look for `Cache restored from
key` in a queue run); if they do not, give the queue its own restore step.

**Default-branch-only features.** `schedule`, `workflow_dispatch` listing,
`branch_protection_rule` and Dependabot's `dependabot.yml` are read from the
default branch (`main`). Workflows that rely on them (`extended` nightly,
`release-gate`, `scorecard`, Dependabot) start working at the first `dev` to
`main` promotion; scheduled runs check out `dev` explicitly.

## Merge queue

The queue merges in order and tests each group on the merged tree with the same
required checks. Two settings decide throughput, and they are in the ruleset,
not in the repository: *build concurrency* (`max_entries_to_build`) is how many
groups are tested at once, and the merge limits only decide how many tested
entries land together; they do not combine builds ([merge queue][mq]). With
build concurrency 1 the queue is strictly serial whatever the merge limit says.
Rulesets are changed by the owner, never from a workflow or a PR.

## Extended lanes and the flake ledger

`extended.yml` runs: the whole suite on every supported Node (`engines`
decides; Node versions below it are not tested), the whole suite plus the
acceptance journeys on macOS (where Seatbelt and launchd code actually run),
and the compiled CLI in an isolated home with no secrets
(`evals/e2e/real-agent.mjs` preflight; live-provider runs stay a local
maintainer action). It reads no credential.

**Unix socket fallback.** `verifica` and both extended unit lanes fail
at setup when the temporary path fails the same ancestry check as the
gateway. The `verifica` report also requires one executed
`socket-temp-root` test. On a local host that lacks the capability, the
positive bind and pointer test skips with the probe's reason. The tests for
rejection of unsafe paths run independently on their supported platforms.

**Flake ledger** (`scripts/ci/run-with-ledger.sh`, `flake-ledger.mjs`). A lane
runs once. Only if it fails are the failing files re-run once, alone. A test
that failed and then passed alone is *flaky*; one that failed twice is
*broken*. Broken fails the lane. Flaky does not, but it is written to the job
summary and, on scheduled and manual runs, appended to one `ci-flake` tracking
issue. The answer to a flaky test is to fix it; the ledger exists so the count
is visible, never so the test can be retried into green.

## Release gate

Releases are pre-releases `v0.x.y-alpha.N` tagged on `dev` with GitHub-generated
notes; promoting `dev` to `main` is the owner's act and is not automated.
`release-gate.yml` accepts a commit only if it is on `dev`, every check the
`dev` ruleset requires concluded success (or skipped, the way a scope gate
reports a no-op) on exactly that commit, and `extended` succeeded for the
matching push to `dev`. Rerun that push's workflow if needed. Manual and nightly
runs can test a different ref and do not satisfy the gate. The required names
and check sources come from the ruleset. With `publish`, a second job holding
the only `contents: write` creates a new `v0.<minor>.<patch>-alpha.<n>` tag and
its pre-release. If release creation fails after tagging, the owner can verify
the existing tag points to the gated SHA and create the release for that tag.
The decision logic is `scripts/ci/release-gate.mjs`, unit-tested.

## Local hook

The pre-push typecheck uses TypeScript's incremental project graph in
`node_modules/.cache/muffin-pre-push-<checkout-key>.tsbuildinfo`. The key is
the SHA-256 of the physical checkout path, so linked checkouts can share
`node_modules` without overwriting each other’s graph; aliases of the same
checkout reuse its graph. Each push still checks the project with `--noEmit`.
Reinstalling with `npm ci` clears the graph. The hosted
typecheck starts from scratch.

`npm run prepare` runs `scripts/install-git-hooks.mjs`, which sets
`core.hooksPath=.githooks` in a contributor clone so the pre-push hook needs no
setup. It skips CI, `MUFFIN_SKIP_GIT_HOOKS`, release worktrees under `.releases/`,
linked worktrees, checkouts without the shipped hook, and checkouts with
existing default-path hooks or a configured `core.hooksPath`. It never fails
the install. Opt out with `git config --unset core.hooksPath`.
The hook has no bypass variable and is never skipped with `--no-verify`.

## How to change the CI safely

1. Does it touch a required check's name, trigger or `merge_group` behaviour?
   Then run the invariants: `npx vitest run scripts/workflow-public-gate.test.ts`.
2. Lint the workflows: `pipx run zizmor==<version in zizmor-requirements.txt> .github/workflows`.
3. New third-party action? That is an allowlist change: ask the owner, or use a
   plain step.
4. Anything that needs a ruleset change (required list, queue settings) is a
   proposal to the owner with the exact change, never part of the PR.
5. A workflow that only runs from the default branch cannot be tested from a PR;
   say so in the PR and keep its pure logic in `scripts/ci/` with unit tests.

## How to re-measure

Do not copy numbers into this file. Re-derive them:

- job and step durations: `gh api repos/<owner>/<repo>/actions/runs/<id>/jobs`
  (`started_at`/`completed_at` per job and step);
- failure causes: `gh run list --status failure --json databaseId,workflowName`
  then `gh run view <id> --log-failed`, grouping by failing step;
- cache pressure: `gh api repos/<owner>/<repo>/actions/cache/usage` and
  `gh cache list --sort size_in_bytes`;
- queue behaviour: the ruleset (`gh api repos/<owner>/<repo>/rulesets/<id>`) and
  the queue entries' time from enqueue to merge.

Revisit the shard count when one shard clearly outlasts the others, and the
acceptance split when `verifica` stops being the shorter of the two.

## Decisions not taken

- no Windows runner (the product targets macOS and Linux);
- no paid larger runners or third-party caching services at this volume;
- no Vitest `retry` option, no `continue-on-error` on a required lane;
- the strict up-to-date rule stays on `main`; on `dev` the queue makes it
  redundant, revisit with the promotion flow.

## Sources

GitHub: [secure use][secure], [dependency caching][cache], [merge queue][mq],
[skipping workflow runs][skip], [concurrency](https://docs.github.com/en/actions/using-jobs/using-concurrency),
[runner images and labels](https://github.com/actions/runner-images).
OpenSSF [Scorecard checks][scorecard] (Token-Permissions, Dangerous-Workflow,
Pinned-Dependencies, Dependency-Update-Tool). Tools: [curl `--retry`](https://curl.se/docs/manpage.html),
[zizmor](https://docs.zizmor.sh/).
Workflows read for the design (their `.github/workflows/`):
[openai/codex](https://github.com/openai/codex) (`blocking-ci.yml` aggregate
`required` job, `postmerge-ci.yml`),
[NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)
(`ci.yaml` change classifier and `all-checks-pass`, `tests.yml` shards,
`canary-e2e.yml`),
[All-Hands-AI/OpenHands](https://github.com/All-Hands-AI/OpenHands) (`ci.yml`),
[openclaw/openclaw](https://github.com/openclaw/openclaw) (`ci.yml` preflight
and trusted cache writes),
[vitejs/vite](https://github.com/vitejs/vite) (`ci.yml` Node matrix and
`VITEST_SEGFAULT_RETRY`, `zizmor.yml`),
[nodejs/node](https://github.com/nodejs/node) (`test-linux.yml`, daily and
per-platform workflows),
[anthropics/claude-code-action](https://github.com/anthropics/claude-code-action)
(`workflow-hardening.yml`).

[skip]: https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs
[mq]: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
[secure]: https://docs.github.com/en/actions/reference/security/secure-use
[cache]: https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching
[scorecard]: https://github.com/ossf/scorecard/blob/main/docs/checks.md
