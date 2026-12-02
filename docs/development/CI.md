# CI design, audit and proposals

Status: audit of 2026-12-01 (`dev` at `2eb3c44`). This file is the maintained
record of how the CI is built, why, what was measured, what changed and what is
still only a proposal. Merge policy is in [BRANCHING.md](BRANCHING.md); the
local-vs-CI split is in [CONTRIBUTING.md](../../CONTRIBUTING.md). Update this file
in the same PR that changes a workflow, a ruleset or a measurement it quotes.

## How the CI is built today

| Workflow | Required check | Triggers | What it proves |
|---|---|---|---|
| `ci.yml` | `dco`, `verifica`, `accettazione` | PR, `merge_group`, push `main` | contributor agreement; Biome on changed files, licences, typecheck, the unit suite with environment capabilities required (bubblewrap, shell boundary, systemd), AppArmor mutation proof; then the acceptance journeys |
| `install.yml` | `install` | PR, `merge_group`, push `main` | `install.sh` from an empty machine, update and rollback; Docker path only when touched |
| `collegamenti.yml` | `collegamenti` | PR, `merge_group`, push `main` | references between live documents resolve |
| `strumenti.yml` | `strumenti` | PR, `merge_group`, push `main` | the `.claude` session tooling suite (job-level scope gate) |
| `symphony-pilot.yml` | no | PR | the Symphony/OpenCode fixture (job-level scope gate) |
| `close-on-dev-merge.yml` | no | `pull_request_target` closed on `dev` | closes `Closes #N` issues, because GitHub only does it on the default branch |
| `scorecard.yml` | no | weekly, push `main`, branch-protection change | OpenSSF Scorecard, SARIF to code scanning |
| `cache-warm.yml` | no | push `dev` (lockfile), dispatch | seeds the npm cache for PRs (see "Caching") |

Rulesets (observed 2026-12-01): `muffin protected branches` on `dev` and `main`
(PR required, merge commit only, the six checks above, strict up-to-date, no
bypass), `dev merge queue` (merge method MERGE, `max_entries_to_build` 1,
`max_entries_to_merge` 4, `min_entries_to_merge` 1 with a 5 minute wait,
`ALLGREEN`), and `Protect release tags`. Actions are restricted to an allowlist
with `sha_pinning_required: true`; the default `GITHUB_TOKEN` is read-only and
cannot approve PRs.

Local hooks: `.githooks/pre-push` runs `tsc --noEmit`, Biome on the diff against
`origin/dev` and `vitest --changed`, about 90 s, with no bypass variable. It is
feedback, not a gate.

## Measurements (runs of 2026-11 to 2026-12-01)

- `verifica`: 5.6 min on PRs (28 successful runs), 6.0 min on merge groups. The
  suite step is 4.4 min; the bubblewrap/apt prerequisite step is 33 s on average
  and up to 145 s.
- `accettazione`: the acceptance suite alone is 15.4 min on average (14 runs,
  max 17.9 min). It runs after `verifica`, so a PR's critical path is about
  `dco` 0.3 + `verifica` 5.6 + `accettazione` 16.5, roughly **22 minutes**.
  `install` is 2.7 min, `collegamenti` and `strumenti` 0.5 min, all in parallel.
- Every PR runs the whole thing twice, once on the PR and once on its merge
  group, so about 55 runner-minutes per merged PR. Public repositories use
  standard GitHub-hosted runners for free, so this costs time, not money.
- The merge queue is configured with `max_entries_to_build: 1`. GitHub's
  "build concurrency" is the number of `merge_group` runs dispatched at once, and
  merge limits "do not combine `merge_group` builds"; with 1, entries are built
  one after the other, so the queue merges at about one PR per 22-30 minutes
  whatever `max_entries_to_merge` says.
- 200 failed runs of the `verifica` workflow: 62 in the suite, 39 DCO, 28 lint,
  36 in acceptance, 11 in the sandbox prerequisites step. The 9 prerequisite
  failures of 2026-12-01 were not a bubblewrap download: `apt-get` pulled the
  `firefox` snap transitional package and `snapd` could not reach
  `api.snapcraft.io`. That came from the `apt-get purge bubblewrap` cascade and
  was removed in `d35b0d8`; no prerequisite failure appears in the runs checked after it. The
  bubblewrap download itself had no retry, which is the remaining latent flake.
- Caches: 95 active entries, 8.58 GB of the 10 GB limit, almost all the same
  ~90 MB npm cache written once per PR ref.
- `ubuntu-latest` now resolves to Ubuntu 26.04. The sandbox and AppArmor set-up
  were written against that image's behaviour (see `scripts/install-ci-*.sh`).

## Findings

| Area | Verdict | Evidence and source |
|---|---|---|
| Required checks stable on every PR, no trigger-level path filters, scope gates at job level | PASS | A workflow skipped by `paths` leaves its check pending and blocks the PR; a job skipped by `if:` reports success ([GitHub: skip workflow runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs)). Enforced by `scripts/workflow-public-gate.test.ts`. |
| `merge_group` trigger on every required workflow | PASS | Required checks must report on `merge_group` or the queue waits forever ([managing a merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)). Tested. |
| `GITHUB_TOKEN` least privilege | PASS | Top-level `contents: read` everywhere, job-level additions only where needed ([secure use](https://docs.github.com/en/actions/reference/security/secure-use); Scorecard `Token-Permissions`). |
| `pull_request_target` | PASS (documented) | Only `close-on-dev-merge.yml`; it never checks out PR code and passes title/body through env vars. zizmor flags the trigger by design, now annotated; Scorecard `Dangerous-Workflow` flags only the combination with a PR checkout. |
| Action pinning and allowlist | PASS | Third-party actions pinned by SHA, allowlist plus `sha_pinning_required`. Dependabot for `github-actions` is configured but see "Default-branch-only features". |
| Checkout credentials | FAIL, fixed here | 7 checkouts left the token in `.git/config` (zizmor `artipacked`). Now `persist-credentials: false`, enforced by a test. Same as Codex, Vite and Claude Code Action. |
| Runner image | FAIL, fixed here | `ubuntu-latest` moved to 26.04 unannounced and an image change already broke this CI once. Pinned to `ubuntu-26.04` (the current resolution, no behaviour change) and enforced by a test; bump it on purpose. OpenClaw and Codex pin `ubuntu-24.04`. |
| Flake: bubblewrap download and apt | FAIL, fixed here | The download had no retry. `--retry` covers HTTP 408/429/500/502/503/504 and timeouts ([curl man page](https://curl.se/docs/manpage.html)); `Acquire::Retries` does the same for apt (apt.conf(5)). Added with a bounded 3x fetch+sha256 loop and a test. The sha256 pin is unchanged. |
| Failure diagnosis | FAIL, fixed here | The suite runs with the `dot` reporter, which prints no test names, and the JSON report died with the runner. Added Vitest's `github-actions` reporter (annotations and job summary) and a 7-day artifact of the JSON on failure. |
| npm caching | FAIL, fixed here | A PR-created cache is scoped to `refs/pull/N/merge` and cannot be read by another PR; PRs read only their own ref, the base branch and the default branch ([dependency caching reference](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)). Nothing wrote the `dev` scope, so every PR missed and saved its own copy (95 entries, 8.58 GB, eviction pressure). `cache-warm.yml` writes it once per lockfile. |
| Concurrency and cancel | PASS | `${{ github.workflow }}-${{ github.ref }}` with `cancel-in-progress`. Merge-group refs are unique per group, so they never cancel each other; a new push to a PR cancels its stale run ([concurrency](https://docs.github.com/en/actions/using-jobs/using-concurrency)). Vite, Node and OpenHands do the same; OpenHands never cancels push runs and Hermes never cancels release runs. |
| What runs on PR vs `merge_group` vs push vs nightly | PARTIAL | PR and queue run the same full set (correct for a queue); `main` push is post-merge evidence. There is **no nightly and no post-merge run on `dev`**. See proposals P4, P5. |
| Speed and critical path | PARTIAL | 22 min serial: acceptance (16 min) waits for the unit suite (6 min) and runs `fileParallelism: false`. Proposals P1, P2. |
| Queue throughput | FAIL (setting) | `max_entries_to_build: 1` serialises the queue. Proposal P3. |
| Required-check surface | PARTIAL | Six names; sharding or renaming a job renames the check and waits forever. Codex and Hermes require one aggregate `if: always()` job. Proposal P6. |
| Static analysis of the workflows | PARTIAL | zizmor (used by Vite) found 7 `artipacked`, 1 trigger note, 4 pedantic template-injection hints (one fixed here). Not a CI job yet. Proposal P7. |
| Coverage: macOS and Node versions | FAIL | The Seatbelt sandbox and the macOS service code never run in CI; only Node 22 on one image. Proposal P4. |
| Flaky-test policy | PARTIAL | No retry, no flake ledger. Failures are visible but not counted. Proposal P8. |
| Cost | PASS | Free on a public repository; about 55 runner-minutes per merged PR. Cache storage is the only metered resource and was near its limit. |
| Local hooks | PASS | `pre-push` is fast, has no bypass, runs the affected tests. Gap: it is opt-in per clone. Proposal P9. |
| Default-branch-only features | FAIL (until promotion) | `schedule`, `branch_protection_rule` and Dependabot's `dependabot.yml` are read from the default branch (`main`), which has none of `scorecard.yml`, `dependabot.yml` or the new automation yet. They start working at the first `dev` to `main` promotion. |

## What this PR changes

All low-risk; none changes a required check name or a ruleset.

- `scripts/install/bubblewrap.sh`: download retries (curl `--retry 5` with
  backoff, `--retry-all-errors`, timeouts) inside a bounded 3-attempt
  fetch-and-verify loop; the checksum is still mandatory. Covered by
  `scripts/install/bubblewrap-fetch.test.ts`. The installer shares the file, so
  users get the same retry.
- `scripts/install-ci-bubblewrap.sh`, `install.yml`: `apt-get -o Acquire::Retries=5`.
- All checkouts: `persist-credentials: false`.
- All jobs: `runs-on: ubuntu-26.04` instead of `ubuntu-latest`.
- `ci.yml`: Vitest `github-actions` reporter in both suites; JSON report
  uploaded for 7 days when `verifica` or `accettazione` fails; the Biome base SHA
  goes through an env var rather than inline template expansion.
- `cache-warm.yml`: seeds the npm cache in the `dev` scope on lockfile changes.
- `close-on-dev-merge.yml`: zizmor annotation explaining the trigger.
- `scripts/workflow-public-gate.test.ts`: checkout credentials, runner pin and
  cache-warm invariants.

Unverified until the first runs: whether `merge_group` runs can restore the
`dev`-scope cache (docs name PR base branches, not queue refs). After merge,
look at the `Cache restored from key` line in a queue run's `setup-node` step;
if it misses, the queue keeps writing its own entries and we add a restore step
for the queue.

## Proposals (need a decision; none is applied)

Recommendation first. Anything touching required checks or rulesets is listed
here and not applied.

**P3. Raise merge-queue build concurrency (ruleset `dev merge queue`).**
Set `max_entries_to_build` to 4 (and keep `max_entries_to_merge` 4). Builds run
in parallel, each containing the entries ahead of it, so throughput approaches
one group of 4 per CI cycle instead of one PR. With 4 builds the runner load is
4 x 6 jobs; GitHub's usage limits allow 20 concurrent jobs on the Free plan, so it fits. Recommended,
and the cheapest change here. Source: [managing a merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue).

**P1. Run `accettazione` next to `verifica`, not after it.** Saves about 6
minutes on every passing run, at the price of spending acceptance minutes on
candidates whose unit suite fails (about 1 in 3 today). Minutes are free here;
the queue time is not. Needs the `needs: verifica` line removed and the cache and
bubblewrap steps duplicated, which they already are. Recommended. It changes no
check name.

**P2. Shard the acceptance suite.** `fileParallelism: false` is deliberate (real
child processes, timeouts that were indistinguishable from deadlocks), so shard
across runners with `vitest --shard=i/N` instead of in-process. 3 shards would
take 16 min to about 6. The required check must stay named `accettazione`: a
matrix renames it to `accettazione (1/3)`. Do it only together with P6.
Recommended after P6.

**P6. One aggregate required job per workflow family.** A final job named like
the current check, `needs` all shards, `if: always()`, failing unless every
needed result is `success` (or `skipped` where the scope gate allows). Codex
(`blocking-ci.yml`, the `required` job) and Hermes (`all-checks-pass`) do exactly
this: the ruleset names one stable check and the workflow can be reshaped
without touching it. Without `always()`, a skipped aggregate counts as passing.
Recommended; the ruleset keeps the same six names, so nothing to change there.

**P4. A non-required nightly and macOS lane.** `nightly.yml` on `schedule`
(only runs from the default branch, so it needs the promotion, and should
`checkout` `dev`) running: the full suite on `macos-latest` (Seatbelt,
`plutil`, launchd unit generation) with `MUFFIN_REQUIRE_CAPABILITIES` for what
macOS provides; the suite on Node 20 and 24 next to the pinned 22 (Vite runs 20,
22, 24 and 26 plus macOS and Windows; Node keeps per-platform workflows plus a daily one); the
live-provider e2e with secrets only on `schedule`, never on PRs. Failures open or
update one tracking issue (Hermes `install-e2e-red`, Node's flaky-test label).
Standard macOS runners are free for public repositories. Recommended, as soon as
`main` carries the workflow.

**P5. Post-merge run on `dev` and release gate.** Add `dev` to the push trigger
of `ci.yml` only once the queue is trusted; until then the queue run is the
post-merge evidence. Pre-release tags (`v0.x.y-alpha.N`, decided 2026-12-01) are
cut from a `dev` SHA whose full CI and last nightly are green; Hermes and
OpenClaw gate releases on a full-validation run of the exact SHA. Recommended
with the release workflow.

**P7. zizmor as a required-by-habit job** (`zizmorcore/zizmor-action` pinned by
SHA, `permissions: {}`, SARIF to code scanning), as Vite does. Needs the action
added to the Actions allowlist (a repository setting). Recommended.

**P8. Flake policy.** Do not add blanket `retry` to Vitest: it hides the signal.
Instead keep the JSON artifacts (done), and have the nightly count tests whose
`retry`/failure differs between two runs of the same SHA, listing them in one
issue. Node uses `FLAKY_TESTS` classification, Vite retries only a known
segfault (`VITEST_SEGFAULT_RETRY`), Hermes raises per-file timeouts from
measured durations instead of retrying blindly. Recommended: measure first.

**P9. Make the pre-push hook self-installing.** `prepare` sets
`core.hooksPath=.githooks` when run inside a git work tree outside CI and when
the setting is unset (the husky pattern). Today it is opt-in, so an agent clone
that skipped the one-time command has no local feedback. Needs care: `prepare`
also runs during `muffin update` builds. Recommended, small, separate PR.

**P10. Housekeeping.** Delete the stale PR-ref caches once `cache-warm` has
written its entry (`gh cache delete`), and add a PR-close job that deletes the
PR's own caches if any remain (needs `actions: write`). Optional.

**Not recommended:** a Windows runner (the product is macOS and Linux), larger
paid runners, third-party caching services (Blacksmith/RunsOn as OpenClaw and
Hermes use them for cost at a volume this repository does not have), removing
the strict up-to-date rule on `dev` (the queue makes it redundant for `dev`,
but `main` still needs it; revisit with the promotion flow).

## Sources

GitHub: [secure use reference](https://docs.github.com/en/actions/reference/security/secure-use),
[dependency caching reference](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching),
[merge queue](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue),
[concurrency](https://docs.github.com/en/actions/using-jobs/using-concurrency),
[skipping workflow runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/skip-workflow-runs),
[runner images and labels](https://github.com/actions/runner-images).
OpenSSF: [Scorecard checks](https://github.com/ossf/scorecard/blob/main/docs/checks.md)
(Token-Permissions, Dangerous-Workflow, Pinned-Dependencies, Dependency-Update-Tool).
Tools: [curl `--retry`](https://curl.se/docs/manpage.html), [zizmor](https://docs.zizmor.sh/).
Repositories read on 2026-12-01 (workflows under `.github/workflows/`):
[openai/codex](https://github.com/openai/codex) (`blocking-ci.yml`, `postmerge-ci.yml`),
[NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) (`ci.yaml`, `tests.yml`, `canary-e2e.yml`),
[OpenHands/OpenHands](https://github.com/All-Hands-AI/OpenHands) (`ci.yml`),
[openclaw/openclaw](https://github.com/openclaw/openclaw) (`ci.yml`),
[vitejs/vite](https://github.com/vitejs/vite) (`ci.yml`, `zizmor.yml`),
[nodejs/node](https://github.com/nodejs/node) (`test-linux.yml`, `commit-queue.yml`),
[anthropics/claude-code-action](https://github.com/anthropics/claude-code-action) (`workflow-hardening.yml`).

What those repositories do that this one does not yet: a single aggregate
required job (Codex, Hermes); a change classifier that turns lanes on and off
for the aggregate (Hermes `detect-changes`, OpenClaw `preflight`); test sharding
with a measured per-file duration cache written only from `main` (Hermes);
cache writes restricted to trusted refs (OpenClaw `cache_write_allowed`);
post-merge and nightly lanes outside the blocking set (Codex `postmerge-ci`,
OpenClaw hourly, Hermes canary); a workflow-hardening test as a CI job (Claude
Code Action, Vite zizmor); release gates that re-run the full suite on the exact
SHA (Hermes, OpenClaw).
