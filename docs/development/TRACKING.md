# Tracking: labels, milestones, parent issues, the Project

How work is organised on GitHub so that every agent and person sees the same
plan and nothing lives only in a document or a chat. This file describes the
**model** and the **commands**; it never lists issues, PRs or counts. Current
state is read from GitHub ([`STATO.md`](STATO.md)). Choices follow GitHub's
documentation on
[milestones](https://docs.github.com/en/issues/using-labels-and-milestones-to-track-work/about-milestones),
[sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues),
[Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/learning-about-projects/about-projects),
[project views](https://docs.github.com/en/issues/planning-and-tracking-with-projects/customizing-views-in-your-project/about-customizing-views)
and [linking PRs to issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue).

## What each tool is for

| Tool | One job | Rule |
|---|---|---|
| **Milestone** | A goal with a done criterion: a workstream or a product version | Every issue has exactly one. Done = merged to `dev` and verified live on the test bot |
| **Parent tracking issue** | One per workstream (and one for the later versions): the place to see its progress | The slices are its **sub-issues**; GitHub shows the progress bar. Do not copy status into its text |
| **Sub-issue** | One slice, follow-up, decision or research item | Belongs to one parent; may have its own sub-issues when a slice splits |
| **Project "Muffin roadmap"** | The cross-cutting board: status, priority, workstream | Every issue has an item; fields are set by the person who triages |
| **Labels** | Kind, area, priority, status | Taxonomy below |
| **PR** | A coherent batch of work | Closes several issues; states what it is stacked on and the next step |

## Labels

Every open issue carries one of each of the first three rows.

| Group | Values | Meaning |
|---|---|---|
| Kind | `bug`, `enhancement`, `documentation`, `research`, `slice`, `follow-up`, `decisione`, `tracking` | what the item is. `slice`: a unit of [`PLAN.md`](PLAN.md). `follow-up`: a known limit left by a slice. `decisione`: waits for, or records, an owner decision. `tracking`: a parent or a gate |
| Area | `area:A-lifecycle`, `area:B-runtime-continuity`, `area:C-memory-acquisition`, `area:D-capability-security`, `area:E-observability` | the part of the product it touches |
| Priority | `priority:p0` blocks daily use or the alpha, do first; `priority:p1` current program, planned next; `priority:p2` valuable, not scheduled; `priority:p3` later or parked | default priorities come from the kind and milestone; the owner and the orchestrator change them freely |
| Status | `status:blocker`, `status:in-progress` | optional, short-lived; the Project `Status` field is the source |

## The Project "Muffin roadmap"

Fields: **Status** (Todo, In Progress, Done), **Priority** (p0-p3, mirrors the label), **Workstream** (one value per milestone family), **Horizon** (Now, Next, Later, Exploring). Views, each a saved filter on the same items:

| View | Layout | Definition |
|---|---|---|
| Board by status | Board, columns by Status | `is:open` |
| Roadmap by milestone | Roadmap | all items; group by Milestone |
| Decisions for the owner | Table | `label:decisione is:open` |
| Roadmap · Horizon, Stato del lavoro | Tables | older views, kept |

Views are created with the `createProjectV2View` GraphQL mutation; grouping and
sorting are set once in the Project's UI (the API sets only name, layout, filter
and visible fields).

## Batching: one PR per coherent batch

Issues are the plan; PRs are the delivery. **Do not open one PR per issue.**
Batch the slices of one workstream that share files, tests or an ADR into one
PR and close them together: `Closes #a, #b, #c` (`close-on-dev-merge` closes them
when the PR merges into `dev`). Split when the review profile differs: a
security-critical change (sandbox, permissions, secrets, publishing, external
harnesses) is never batched with others, and a batch stays small enough for one
independent review. A PR body also says what it is stacked on and the next step.

## Rules for new items

1. Search first; link the survivor instead of opening a duplicate.
2. Give it kind, area, priority, a milestone and a parent (a sub-issue of its workstream's tracking issue) and add it to the Project.
3. A question the owner must answer is a `decisione` issue: options, a recommendation, free-text room; the outcome is recorded in the issue before it is closed.
4. Legacy issues that a newer item supersedes are closed with a comment that links the successor. External contributors' issues are never closed without the owner's approval ([`WORKING-METHOD.md`](WORKING-METHOD.md)).

## Commands

`R=muffin-project/muffin-agent`

```bash
# the invariant: all of these print 0
gh issue list -R $R --state open --limit 500 --json labels,milestone,projectItems,parent \
  --jq '[.[]|select(.milestone==null)]|length'                       # no milestone
gh issue list -R $R --state open --limit 500 --json projectItems \
  --jq '[.[]|select(.projectItems|length==0)]|length'                # not on the Project
gh issue list -R $R --state open --limit 500 --json labels \
  --jq '[.[]|select(([.labels[].name|select(startswith("priority:"))]|length)==0)]|length'  # no priority
gh issue list -R $R --state open --limit 500 --json labels \
  --jq '[.[]|select(([.labels[].name|select(startswith("area:"))]|length)==0)]|length'      # no area

# work of one workstream: its parent shows the sub-issues and progress
gh issue list -R $R --label tracking --search 'in:title Tracking'
gh issue list -R $R -m "WS-D Agentic foundations" --state open
gh issue list -R $R -l priority:p0 --state open
gh issue list -R $R -l decisione --state open

# the Project
gh project item-list 2 --owner muffin-project --limit 500 --format json
gh project field-list 2 --owner muffin-project
```

Sub-issues are linked in the issue's sidebar, or with
`gh api -X POST repos/$R/issues/<parent>/sub_issues -F sub_issue_id=<id>` where
`<id>` is `gh api repos/$R/issues/<n> --jq .id` (not the issue number).
