# Maintaining the repository

How issues, PRs, labels, milestones and releases are run so that a contributor
or a fresh agent can act without asking. Mechanics of branches and review stay in
[`BRANCHING.md`](BRANCHING.md), [`ORCHESTRATION.md`](ORCHESTRATION.md) and
[`JUDGE.md`](JUDGE.md); where to see current state is in
[`STATO.md`](STATO.md) and how we work in [`WORKING-METHOD.md`](WORKING-METHOD.md). Sources: GitHub's
[community profile](https://docs.github.com/en/communities/setting-up-your-project-for-healthy-contributions/about-community-profiles-for-public-repositories),
[rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets),
[automatic release notes](https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes),
[linking a PR to an issue](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue),
the [Open Source Guides for maintainers](https://opensource.guide/best-practices/)
(document processes, say no, use the community, automate) and
[OpenSSF Scorecard](https://github.com/ossf/scorecard/blob/main/docs/checks.md).

## Triage

Every issue gets, within a few days: one **kind** label, one **area** label, one
**priority** label, a **milestone**, a parent tracking issue and a Project item.
The model and the checks are in [`TRACKING.md`](TRACKING.md); an issue missing
any of them is untriaged and there should be none.

| Kind | Meaning |
|---|---|
| `bug`, `enhancement`, `documentation`, `question` | what the report is |
| `research` | audit or design spike; output is a finding or an ADR |
| `slice` | one slice of [`PLAN.md`](PLAN.md); body links claim, PR and source |
| `follow-up` | a known limit left by a slice |
| `decisione` | an owner decision; options and a recommendation in the body, the outcome recorded there, then closed; closed `decisione` issues and ADRs are the record |
| `priority:p0` to `priority:p3` | how soon, see `TRACKING.md` |
| `status:blocker`, `tracking`, `good first issue`, `help wanted`, `duplicate`, `invalid`, `wontfix` | as GitHub uses them |

Areas are `area:A-lifecycle`, `area:B-runtime-continuity`,
`area:C-memory-acquisition`, `area:D-capability-security`,
`area:E-observability`. Workstream and version membership is the **milestone**;
list them with `gh api repos/muffin-project/muffin-agent/milestones` (names and goals in `STATO.md`). Use issue forms (`.github/ISSUE_TEMPLATE/`) for
external reports; they apply the first label.

Close duplicates with a link to the survivor; close fixed issues with a link to
the merge. Do not run a stale bot over owner-authored design issues: it would
close real intent.

## Issues and PRs

- A PR states one claim (template), links its issue (`Closes #N` or `Refs #N`) and updates `PLAN.md` when it lands a slice.
- **Closing keywords act only on the default branch**, so the `close-on-dev-merge` workflow closes issues named with `Closes #N` (title or body) when a PR merges into `dev`, with a comment linking the PR. `Refs #N` does not close.
- Agents may answer external contributors for triage and PR status; ask the owner before a rejection, closing a contributor's PR or anything sensitive ([`STANDING-RULES.md`](STANDING-RULES.md) §6).
- A PR from an external contributor needs a DCO sign-off ([`CONTRIBUTING.md`](../../CONTRIBUTING.md)); answer it or say what blocks it. A draft with no activity for 30 days gets a status comment, not a silent close.
- Docs-only PRs need the required checks; code needs full CI and an independent review ending in `Verdict: APPROVE` for the merged SHA. **One merge owner, merge queue:** the independent reviewer agent enqueues eligible PRs for `dev`. GitHub groups queue entries according to the active ruleset ([`BRANCHING.md`](BRANCHING.md)). Authors leave green PRs alone. Never `--admin`, never force-push, delete a branch only after its PR merged.

## Branches

`main <- dev <- slice/<claim>` ([`BRANCHING.md`](BRANCHING.md)). Merge commits only
(the ruleset allows only that). The repository deletes the head branch on merge.
A branch that is an ancestor of `dev` and has no open PR is safe to delete; a
branch with unmerged commits is listed and asked about, never deleted.

## Releases

`main` is the promoted line; **only the owner promotes `dev` to `main`**. `dev`
is where work lands first (`muffin update` reads either channel).

- **Scheme:** pre-release tags on `dev` named `v0.x.y-alpha.N` (SemVer
  pre-release; the product is pre-alpha, see [`docs/STATUS.md`](../STATUS.md)).
  `package.json` carries the version of the **last tag** (baseline
  `0.1.0-alpha.0`, so the first tag is `v0.1.0-alpha.1`); `muffin --version`
  prints it with the commit.
- **When:** the owner asks for a tag after a deploy has been verified live on the
  test bot ([`WORKING-METHOD.md`](WORKING-METHOD.md)). Agents never tag on their own.
- **How:** a small PR bumps `package.json` and the lockfile root to the new
  version; after the reviewer agent merges it, the owner creates the tag on that
  merge commit and a **pre-release** GitHub release with *Generate release
  notes*. Notes are grouped by PR label through `.github/release.yml`
  (features/slices, fixes, security, docs/research/decisions, dependencies).
  Tags are protected by a ruleset, so a wrong tag is fixed by a new one.
- **Promotion runbook** (the open issue titled "Promote dev → main + first
  pre-release" in the OSS milestone carries the current one; find it with the
  command in [`STATO.md`](STATO.md)). Preconditions: queue drained, a batched
  deploy to the test bot verified live, a PASS/FAIL report. Then: PR `dev` to
  `main` with generated notes; the owner approves and merges; the tag and the
  pre-release go on the merged commit on `main`; confirm the Scorecard and
  CodeQL runs on the default branch; triage the open Dependabot alerts on
  `main` into issues (critical first).
- **Changelog:** the generated release notes are the changelog; no separate file.
- **Promotion to `main`:** owner only, after an independent review of the whole
  boundary ([`BRANCHING.md`](BRANCHING.md)); a tag is not a promotion.

Source: GitHub's automatic release notes and `release.yml` categories.

## Repository health

Current practice: community profile with README, LICENSE (AGPL-3.0),
CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, SUPPORT, issue forms with a
`config.yml` that disables blank issues, a PR template, CODEOWNERS, FUNDING;
Dependabot security updates, secret scanning with push protection; rulesets
protecting `dev` and `main` (required checks `dco`, `verifica`, `accettazione`,
`install`, `collegamenti`, `strumenti`, merge commits only, no force-push, no
deletion) and tags. Squash and rebase merges are off (merge commits only),
auto-merge is allowed and Discussions are on. A second ruleset, `dev merge
queue`, puts `dev` behind a merge queue (merge method `merge`, grouped builds
of several PRs, all-green; the queue settings are the source of truth:
`gh api repos/muffin-project/muffin-agent/rulesets`). Automation in
`.github/`: Dependabot version updates (npm and github-actions, weekly,
grouped, targeting `dev`), OpenSSF Scorecard, `close-on-dev-merge`, release-note
categories, and **CodeQL** as an advanced workflow (`codeql.yml`: JS/TS, actions
and Python on `dev` and `main` plus weekly). GitHub's CodeQL default setup must
stay off, because the two cannot coexist. The Actions allowlist is *selected
actions* with SHA pinning required: list it with
`gh api repos/muffin-project/muffin-agent/actions/permissions/selected-actions`;
adding an action is an owner-approved settings change. Settings and automation changes are the owner's call and are proposed in the
OSS milestone, not made by a slice.
