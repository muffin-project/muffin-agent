# Maintaining the repository

How issues, PRs, labels, milestones and releases are run so that a contributor
or a fresh agent can act without asking. Mechanics of branches and review stay in
[`BRANCHING.md`](BRANCHING.md), [`ORCHESTRATION.md`](ORCHESTRATION.md) and
[`JUDGE.md`](JUDGE.md); the current state and decisions are in
[`STATO.md`](STATO.md). Sources: GitHub's
[community profile](https://docs.github.com/en/communities/setting-up-your-project-for-healthy-contributions/about-community-profiles-for-public-repositories),
[rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets),
[automatic release notes](https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes),
[linking a PR to an issue](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue),
the [Open Source Guides for maintainers](https://opensource.guide/best-practices/)
(document processes, say no, use the community, automate) and
[OpenSSF Scorecard](https://github.com/ossf/scorecard/blob/main/docs/checks.md).

## Triage

Every new issue gets, within a few days: one **kind** label, one **area** label
and a **milestone** when it belongs to a workstream or version. An issue with no
label is untriaged; there should be none.

| Kind | Meaning |
|---|---|
| `bug`, `enhancement`, `documentation`, `question` | what the report is |
| `research` | audit or design spike; output is a finding or an ADR |
| `slice` | one slice of [`PLAN.md`](PLAN.md); body links claim, PR and source |
| `follow-up` | a known limit left by a slice |
| `decisione` | an owner decision; options and a recommendation in the body, the outcome recorded there, then closed and copied to the log in `STATO.md` |
| `status:blocker`, `tracking`, `good first issue`, `help wanted`, `duplicate`, `invalid`, `wontfix` | as GitHub uses them |

Areas are `area:A-lifecycle`, `area:B-runtime-continuity`,
`area:C-memory-acquisition`, `area:D-capability-security`,
`area:E-observability`. Workstream and version membership is the **milestone**;
see `STATO.md` for the list. Use issue forms (`.github/ISSUE_TEMPLATE/`) for
external reports; they apply the first label.

Close duplicates with a link to the survivor; close fixed issues with a link to
the merge. Do not run a stale bot over owner-authored design issues: it would
close real intent.

## Issues and PRs

- A PR states one claim (template), links its issue (`Closes #N` or `Refs #N`) and updates `PLAN.md` when it lands a slice.
- **Closing keywords act only on the default branch.** PRs here merge into `dev`, so after the merge close the issue by hand, with a link to the merge, until automation does it.
- A PR from an external contributor needs a DCO sign-off ([`CONTRIBUTING.md`](../../CONTRIBUTING.md)); answer it or say what blocks it. A draft with no activity for 30 days gets a status comment, not a silent close.
- Docs-only PRs need the required checks; code needs full CI and an independent review ending in `Verdict: APPROVE` for the merged SHA. **One merge owner, serial queue:** the independent reviewer agent is the only one that merges to `dev`, one PR at a time; authors leave green PRs alone. Never `--admin`, never force-push, delete a branch only after its PR merged.

## Branches

`main <- dev <- slice/<claim>` ([`BRANCHING.md`](BRANCHING.md)). Merge commits only
(the ruleset allows only that). The repository deletes the head branch on merge.
A branch that is an ancestor of `dev` and has no open PR is safe to delete; a
branch with unmerged commits is listed and asked about, never deleted.

## Releases

`main` is the promoted line and belongs to the owner; `dev` is where work lands
first (`muffin update` reads either channel). There are no tags or GitHub
releases yet and `package.json` is `0.0.0`, which matches the pre-alpha status in
[`docs/STATUS.md`](../STATUS.md). A release process (tagging, notes generated
from PR labels via `.github/release.yml`, a changelog) is an open proposal in the
OSS milestone; do not invent one in a slice.

## Repository health

Current practice: community profile with README, LICENSE (AGPL-3.0),
CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, SUPPORT, issue forms with a
`config.yml` that disables blank issues, a PR template, CODEOWNERS, FUNDING;
Dependabot security updates, secret scanning with push protection; rulesets
protecting `dev` and `main` (required checks `dco`, `verifica`, `accettazione`,
`install`, `collegamenti`, `strumenti`, merge commits only, no force-push, no
deletion) and tags. Settings changed 2026-12-01 by the owner's decision: squash and rebase merges
off (merge commits only), auto-merge allowed, Discussions on. Added by the
automation PR (#1146): Dependabot version updates, Scorecard, close-on-merge to
`dev`, release-notes categories. CodeQL runs through GitHub's default setup
(weekly, `main`); moving it to an advanced workflow that also scans `dev` means
disabling default setup first. The merge queue for `dev` is enabled after #1146
merges; this file is updated when it is. Settings and automation changes are the
owner's call and are proposed in the OSS milestone, not made by a slice.
