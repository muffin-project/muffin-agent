# Start here: how to orient yourself

The entry point for a fresh session (Codex, Claude Code, Cursor, OpenCode or a
person). This file holds **nothing that goes stale**: no PR lists, no queue
order, no dated status. Current state lives where it updates itself (PRs,
issues, milestones, the Project board, labels) and this file tells you exactly
where to look. How to work is in [`WORKING-METHOD.md`](WORKING-METHOD.md).

## Read order

1. [`AGENTS.md`](../../AGENTS.md): the router.
2. This file, then [`WORKING-METHOD.md`](WORKING-METHOD.md): rules, definition of done, test ladder, deploy and verify.
3. [`PLAN.md`](PLAN.md): the one ordered plan; claim a slice on GitHub; **update the plan in the same PR as the work**.
4. [`STANDING-RULES.md`](STANDING-RULES.md): rules that bind every agent.
5. [`MAINTAINING.md`](MAINTAINING.md): triage, labels, milestones, releases, repository health.
6. The ADR or design note of the slice you take.

## Where to see the current state

Run these; do not trust a document for them. `R=muffin-project/muffin-agent`.

| Question | Command or place |
|---|---|
| Open PRs with base, review state and mergeability | `gh pr list -R $R --json number,title,baseRefName,milestone,reviewDecision,mergeStateStatus` |
| Open PRs of one workstream | `gh pr list -R $R --search 'milestone:"WS-D Agentic foundations"'` |
| Stacked PRs (base is not `dev`) | `gh pr list -R $R --json number,baseRefName --jq '.[]|select(.baseRefName!="dev")'`; each PR body ends with a "Handoff note" saying what it is stacked on and the next step |
| Review verdicts | `gh pr view <n> -R $R --comments` (look for `Verdict:` with a SHA) |
| The merge queue | `gh api graphql -f query='{repository(owner:"muffin-project",name:"muffin-agent"){mergeQueue(branch:"dev"){entries(first:50){nodes{position state pullRequest{number title}}}}}}'` |
| Open work per workstream | `gh issue list -R $R -m "WS-A Thread and context"` (milestones below) and `gh api repos/$R/milestones --jq '.[]|[.title,.open_issues,.closed_issues]|@tsv'` |
| How issues, labels, milestones, parents and the Project fit together | [`TRACKING.md`](TRACKING.md) |
| Slices and who claimed them | `gh issue list -R $R -l slice`, the assignee or linked PR; `node scripts/agent/repo-state.mjs` |
| Known follow-ups | `gh issue list -R $R -l follow-up` |
| Open decisions waiting for the owner | `gh issue list -R $R -l decisione --state open` |
| Decisions already taken | ADRs in [`docs/decisions/`](../decisions/) and `gh issue list -R $R -l decisione --state closed` |
| The board | [Muffin roadmap project](https://github.com/orgs/muffin-project/projects/2) |
| Rulesets, settings, Actions allowlist | `gh api repos/$R/rulesets`, `gh api repos/$R`, `gh api repos/$R/actions/permissions/selected-actions` |
| The release / promotion runbook | `gh issue list -R $R -m "OSS and maintenance" --search "Promote dev in:title"` (steps in `MAINTAINING.md`, Releases) |
| What a version includes | `docs/product/ROADMAP.md` and the version milestones (v0…v5, MVP, DAY-1) |

If a document and these disagree, they win and the document is fixed in the same PR.

## Where things live

| Question | Home |
|---|---|
| What is decided and why | [`docs/decisions/`](../decisions/) (ADRs) and closed `decisione` issues |
| In what order, and what each slice must prove | [`PLAN.md`](PLAN.md) |
| Research and design behind a workstream | [`docs/design/`](../design/) |
| How to work, done, test ladder, deploy | [`WORKING-METHOD.md`](WORKING-METHOD.md) |
| Triage, labels, releases, repository health | [`MAINTAINING.md`](MAINTAINING.md) |

## Workstreams and milestones (names stay stable)

Every workstream has a GitHub milestone with a goal. **Done criterion for all of
them: merged to `dev` and verified live on the test bot (L3).** A docs-only item
is done when it merges. Each milestone holds one issue per slice or open item,
labeled `slice`, `follow-up` or `decisione`, with its claim or PR linked.

| Milestone | Goal | Design |
|---|---|---|
| [WS-A Thread and context](https://github.com/muffin-project/muffin-agent/milestone/10) | One append-only thread per agent, summary compaction, configurable provider chain, governed embedder, topics as agents, reactions | ADR-0116, `context-adr-research.md` |
| [WS-B Latency and cache](https://github.com/muffin-project/muffin-agent/milestone/11) | Time moves from "preparing context" to real model/network time; stable prefix; bounded `memory_search` | `latency-audit.md` |
| [WS-C Proactivity and salience](https://github.com/muffin-project/muffin-agent/milestone/12) | The model decides whether to speak and what matters; rails are invariants | `proactivity-salience-design.md` |
| [WS-D Agentic foundations](https://github.com/muffin-project/muffin-agent/milestone/13) | Muffin lives in the computer: granted projects, checkpoints, exec lane, file tools v2, worktrees, publish, external harness | ADR-0117, `agentic-foundations-design.md` |
| [WS-E Homelab and voice](https://github.com/muffin-project/muffin-agent/milestone/14) | Voice satellites, Home Assistant bridge; code in a separate repository, only ADRs here | `homelab-architecture.md` |
| [Local inference and auxiliary models](https://github.com/muffin-project/muffin-agent/milestone/15) | Any OpenAI-compatible local endpoint, incl. a local System One; auxiliary models per task, `auto` from the user's setup | — |
| [Activity UX](https://github.com/muffin-project/muffin-agent/milestone/16) | The owner always knows whether Muffin is working, on what, and when background work ends | the activity-state ADR (0118) |
| [OSS and maintenance](https://github.com/muffin-project/muffin-agent/milestone/17) | Easy to contribute to, safe to maintain: triage, templates, security, release flow, handoff docs | `MAINTAINING.md` |

Legacy issues keep their version milestones. A slice issue takes the workstream
milestone; its version membership, if any, is in `ROADMAP.md`.

Every issue is labeled by kind (`slice`, `follow-up`, `decisione`, `research`,
`bug`, `enhancement`...) and an area, and every open PR carries a milestone.

## Why this structure

Chosen after reading how serious projects do it; each line says what we took.

- **One router file for agents.** [AGENTS.md](https://agents.md) is "a README for agents", a predictable place with no required fields; the closest file wins and chat prompts override. [Codex](https://developers.openai.com/codex/guides/agents-md) concatenates files root-down with a size cap (32 KiB default), and [Claude Code](https://docs.anthropic.com/en/docs/claude-code/memory) reads `AGENTS.md` too, re-reads the root file after compaction, and says instructions are context, not enforcement (use hooks or tests for that). So `AGENTS.md` stays short and routes; `CLAUDE.md` imports it; rules that must hold are tests. Peers do the same: [Hermes](https://github.com/NousResearch/hermes-agent/blob/main/AGENTS.md) makes its root file a hub with a character cap checked by a script, and [OpenClaw](https://github.com/openclaw/openclaw/blob/main/AGENTS.md) caps it at the size loaded whole and requires a new rule to cite an incident.
- **Decisions as ADRs, proposals as design notes.** [Nygard's ADRs](https://github.com/joelparkerhenderson/architecture-decision-record) record context, decision and consequences, immutable once accepted (a reversal is a new record). [Kubernetes KEPs](https://github.com/kubernetes/enhancements/blob/master/keps/README.md), [Rust RFCs](https://github.com/rust-lang/rfcs/blob/master/README.md) and [Python PEPs](https://peps.python.org/pep-0001/) add a pre-decision proposal with an owner and a status, required only for substantial change. Here: `docs/design/` is the proposal lineage, `docs/decisions/` the record, and closed decision issues record the owner’s answers.
- **Milestones for goals, issues for slices, labels for kind.** GitHub's [milestones](https://docs.github.com/en/issues/using-labels-and-milestones-to-track-work/about-milestones) give a description, due date and completion percentage per group of issues and PRs, which is exactly "goal plus done criterion". [Sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues) (up to 100 per parent) break a goal into tasks; [Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/learning-about-projects/about-projects) add table, board and roadmap views with custom fields on top of the same issues. The existing Muffin roadmap project stays the board; no second board is created.
- **State lives in the tracker, not in documents.** A status written into a file is stale at the next merge. The tracker already knows: [Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/learning-about-projects/about-projects) are "a current, customizable view" over issues and PRs, [milestones](https://docs.github.com/en/issues/using-labels-and-milestones-to-track-work/about-milestones) show progress, and [Kubernetes enhancements](https://github.com/kubernetes/enhancements/blob/master/keps/README.md) track each KEP's status in an issue while the KEP file keeps the durable design. Documents here therefore hold rules, designs and the commands that read the tracker.
- **Structured intake.** [Issue forms](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms) validate required fields and apply labels and projects, so triage starts from complete reports.
- **Plan in the same PR as the work.** `PLAN.md` is the single ordered plan, changed only by a merge, so Git is the audit trail; a parallel plan (session notes, a document outside the repo) is how a fresh agent ends up working from stale facts.
- **Repository health is measured.** [OpenSSF Scorecard](https://github.com/ossf/scorecard/blob/main/docs/checks.md) checks (Security-Policy, Branch-Protection, Code-Review, Dependency-Update-Tool, SAST, Token-Permissions, Pinned-Dependencies, Maintained) are the yardstick for the OSS milestone; see `MAINTAINING.md`.
