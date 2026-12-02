# Handoff: where we are and how we work

Start here when you open the repository in a fresh session (Codex, Claude Code,
Cursor, OpenCode or a person). It holds the **durable** facts that Git cannot
show: what the workstreams are for, which decisions were taken and when, where
the designs live, how work is tested and deployed. It does **not** copy live
state: open PRs, claims and checks are observed from GitHub
(`node scripts/agent/repo-state.mjs`), and the order of slices is
[`PLAN.md`](PLAN.md). If this file and Git disagree, Git wins and this file is
fixed in the same PR.

## Read order

1. [`AGENTS.md`](../../AGENTS.md) — the router.
2. This file.
3. [`PLAN.md`](PLAN.md) — one ordered plan; claim a slice on GitHub; **update the plan in the same PR as the work**.
4. [`STANDING-RULES.md`](STANDING-RULES.md) — rules that bind every agent (open source for all users, nothing hardcoded, research first, done = live-verified).
5. [`MAINTAINING.md`](MAINTAINING.md) — triage, labels, milestones, releases.
6. The ADR or note of the slice you take (table below).

## Where things live

| Question | Home |
|---|---|
| What is decided and why | [`docs/decisions/`](../decisions/) (ADR-0116 thread and context, ADR-0117 Muffin lives in the computer) |
| In what order, and what each slice must prove | [`PLAN.md`](PLAN.md) |
| Research and design behind a workstream | [`docs/design/`](../design/) |
| Who is working on a slice | the GitHub claim: issue or PR |
| What a version includes | `docs/product/ROADMAP.md` and the version milestones (v0…v5, MVP, DAY-1) |
| What is open, by workstream | the milestones below, and the [Muffin roadmap project](https://github.com/orgs/muffin-project/projects/2) |
| How we triage, label, release | [`MAINTAINING.md`](MAINTAINING.md) |

## Workstreams and milestones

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
| [Activity UX](https://github.com/muffin-project/muffin-agent/milestone/16) | The owner always knows whether Muffin is working, on what, and when background work ends | the activity-state ADR, number 0118 (PR #1070) |
| [OSS and maintenance](https://github.com/muffin-project/muffin-agent/milestone/17) | Easy to contribute to, safe to maintain: triage, templates, security, release flow, handoff docs | `MAINTAINING.md` |

Legacy issues keep their version milestones. A slice issue takes the workstream
milestone; its version membership, if any, is in `ROADMAP.md`.

## Issue index

One issue per slice or open item, linked to its milestone. The claim and PR are in each issue; the order is in `PLAN.md`. Existing issues that already are slices: F3 also #1018 and #1014, F10 is #665, F11 is #970, F12 is #668.

| Milestone | Issues |
|---|---|
| WS-A | A0 [#1073](https://github.com/muffin-project/muffin-agent/issues/1073), A1 [#1074](https://github.com/muffin-project/muffin-agent/issues/1074), A2 [#1075](https://github.com/muffin-project/muffin-agent/issues/1075), A3 [#1076](https://github.com/muffin-project/muffin-agent/issues/1076), A4 [#1077](https://github.com/muffin-project/muffin-agent/issues/1077), A5 [#1078](https://github.com/muffin-project/muffin-agent/issues/1078), A6 [#1079](https://github.com/muffin-project/muffin-agent/issues/1079), A8 [#1080](https://github.com/muffin-project/muffin-agent/issues/1080), A9 [#1081](https://github.com/muffin-project/muffin-agent/issues/1081), A10 [#1082](https://github.com/muffin-project/muffin-agent/issues/1082), FM [#1083](https://github.com/muffin-project/muffin-agent/issues/1083) |
| WS-B | A13 [#1084](https://github.com/muffin-project/muffin-agent/issues/1084), A11 [#1085](https://github.com/muffin-project/muffin-agent/issues/1085), A12 [#1086](https://github.com/muffin-project/muffin-agent/issues/1086), A14 [#1087](https://github.com/muffin-project/muffin-agent/issues/1087), B3 [#1088](https://github.com/muffin-project/muffin-agent/issues/1088), follow-up 3 [#1117](https://github.com/muffin-project/muffin-agent/issues/1117) |
| WS-C | C1 [#1089](https://github.com/muffin-project/muffin-agent/issues/1089), C2 [#1090](https://github.com/muffin-project/muffin-agent/issues/1090), C3 [#1091](https://github.com/muffin-project/muffin-agent/issues/1091), C4 [#1092](https://github.com/muffin-project/muffin-agent/issues/1092), C5 [#1093](https://github.com/muffin-project/muffin-agent/issues/1093), CEV [#1094](https://github.com/muffin-project/muffin-agent/issues/1094) |
| WS-D | F0 [#1095](https://github.com/muffin-project/muffin-agent/issues/1095), F1 [#1096](https://github.com/muffin-project/muffin-agent/issues/1096), F2 [#1097](https://github.com/muffin-project/muffin-agent/issues/1097), F3 [#1098](https://github.com/muffin-project/muffin-agent/issues/1098), F4 [#1099](https://github.com/muffin-project/muffin-agent/issues/1099), F5 [#1100](https://github.com/muffin-project/muffin-agent/issues/1100), F6 [#1101](https://github.com/muffin-project/muffin-agent/issues/1101), F7 [#1102](https://github.com/muffin-project/muffin-agent/issues/1102), F8 [#1103](https://github.com/muffin-project/muffin-agent/issues/1103), F9 [#1104](https://github.com/muffin-project/muffin-agent/issues/1104), F13 [#1105](https://github.com/muffin-project/muffin-agent/issues/1105), follow-up 6 [#1120](https://github.com/muffin-project/muffin-agent/issues/1120), follow-up 7 [#1121](https://github.com/muffin-project/muffin-agent/issues/1121), follow-up 8 [#1122](https://github.com/muffin-project/muffin-agent/issues/1122) |
| Local inference | A7 [#1107](https://github.com/muffin-project/muffin-agent/issues/1107), LI [#1108](https://github.com/muffin-project/muffin-agent/issues/1108), AUX [#1109](https://github.com/muffin-project/muffin-agent/issues/1109), follow-up 1 [#1115](https://github.com/muffin-project/muffin-agent/issues/1115), follow-up 2 [#1116](https://github.com/muffin-project/muffin-agent/issues/1116) |
| Activity UX | U1 [#1110](https://github.com/muffin-project/muffin-agent/issues/1110), U2 [#1111](https://github.com/muffin-project/muffin-agent/issues/1111), U3 [#1112](https://github.com/muffin-project/muffin-agent/issues/1112), U4 [#1113](https://github.com/muffin-project/muffin-agent/issues/1113), U5 [#1114](https://github.com/muffin-project/muffin-agent/issues/1114) |
| WS-A follow-ups | compaction resets the tool menu [#1118](https://github.com/muffin-project/muffin-agent/issues/1118), embedder fetch abort [#1119](https://github.com/muffin-project/muffin-agent/issues/1119) |
| WS-E | homelab ADRs [#1106](https://github.com/muffin-project/muffin-agent/issues/1106) |
| Open decisions (`decisione`) | D6 [#1123](https://github.com/muffin-project/muffin-agent/issues/1123), D9 [#1124](https://github.com/muffin-project/muffin-agent/issues/1124), D8 [#1125](https://github.com/muffin-project/muffin-agent/issues/1125), H-D1 [#1126](https://github.com/muffin-project/muffin-agent/issues/1126), H-D3 [#1127](https://github.com/muffin-project/muffin-agent/issues/1127), H-D5 [#1128](https://github.com/muffin-project/muffin-agent/issues/1128), H-D7 [#1129](https://github.com/muffin-project/muffin-agent/issues/1129), roadmap cuts [#972](https://github.com/muffin-project/muffin-agent/issues/972) |
| Answered decisions (closed) | foundations [#1130](https://github.com/muffin-project/muffin-agent/issues/1130), proactivity [#1131](https://github.com/muffin-project/muffin-agent/issues/1131), event signals off by default [#1132](https://github.com/muffin-project/muffin-agent/issues/1132), auxiliary models [#1133](https://github.com/muffin-project/muffin-agent/issues/1133) |
| OSS and maintenance (proposals for the owner) | close-on-merge to dev [#1134](https://github.com/muffin-project/muffin-agent/issues/1134), Dependabot/CodeQL/Scorecard [#1135](https://github.com/muffin-project/muffin-agent/issues/1135), release flow [#1136](https://github.com/muffin-project/muffin-agent/issues/1136), settings and rulesets [#1137](https://github.com/muffin-project/muffin-agent/issues/1137), merge queue for `dev` [#1144](https://github.com/muffin-project/muffin-agent/issues/1144), stale policy [#1138](https://github.com/muffin-project/muffin-agent/issues/1138), external contributors [#1139](https://github.com/muffin-project/muffin-agent/issues/1139) |

## Test ladder and the two Telegram bots

Each slice declares the level at which it is proved (ADR-0116 §12).

| Level | What | Where |
|---|---|---|
| **L0** | Unit tests and CI | any machine, required checks |
| **L1** | Acceptance with fixtures (fake Bot API and provider, temporary home) | CI `accettazione` |
| **L2** | Real-model eval on synthetic fixtures | a developer machine; fixtures only, results kept apart from live ones |
| **L3** | Live on the **test bot**, a human on Telegram | the owner's Mac, test bot token, test `MUFFIN_HOME` |
| **L4** | Release check on the **serious bot**: the SHA already green in L0–L3 installs and starts | the owner's Mac, by hand, serious token and home; never synthetic scenarios |

There are two Telegram bots: the **test bot** may be dirtied; the **serious bot**
starts empty and is used for real. Each has its own bot token, `MUFFIN_HOME` and
database. **No data crosses L3 to L4.** A failure at a level is fixed at that
level and below before climbing. Reports use PASS / FAIL / BLOCKED / NOT_RUN and
never mix fixture results with live ones.

## Deploying to and verifying on the test bot

1. Get the PR green (required checks; code also needs an independent review ending in `Verdict: APPROVE` with the reviewed SHA) and leave it: the merge owner (the independent reviewer agent) merges one PR at a time into `dev`.
2. On the test environment run `muffin update --channel dev`: it builds and smoke-tests the new commit in `.releases/<sha>`, takes a backup, then swings the launcher symlink; the running tree is never modified. `muffin update --rollback` is the inverse flip. See [`INSTALL.md`](../user/INSTALL.md). Make sure the gateway is running the new release afterwards.
3. Check `muffin status` and `muffin doctor` on that `MUFFIN_HOME`: version is the merged SHA, providers resolve, nothing is flagged.
4. Run the L3 scenario the slice named in `PLAN.md` from Telegram; record PASS/FAIL with evidence (turn trace, log line or message), in the PR or the slice issue.
5. Only then close the slice issue. The serious bot is touched only at L4, by the owner.

Batch deploys are fine: merge several slices, deploy once, verify each.

## Decisions log

Newest last. A decision is recorded here and, when it changes the product, in an
ADR (a reversal is a new ADR). Open decisions are issues labeled
[`decisione`](https://github.com/muffin-project/muffin-agent/issues?q=label%3Adecisione+is%3Aopen).

| Date | Decision | Where |
|---|---|---|
| 2026-09-26 | Discord is WIP and outside the supported path | `docs/STATUS.md` |
| 2026-12-01 | Muffin is open source for everyone: configurable with safe defaults derived from the user's setup; no hardcoded behavior, the model decides | `STANDING-RULES.md` |
| 2026-12-01 | Thread is an append-only log; `/new` is replaced by summary plus memory flush; `compaction.model` defaults to `main` with its fallback chain | ADR-0116 |
| 2026-12-01 | Two Telegram bots (test and serious), separate `MUFFIN_HOME`; test ladder L0–L4 | ADR-0116 §12, above |
| 2026-12-01 | One shared plan for all agents; claim on GitHub; update the plan in the PR that does the work | `PLAN.md` |
| 2026-12-01 | Docs-only PRs need only the required checks (no independent review); code needs full CI plus an independent review | `STANDING-RULES.md` §6 |
| 2026-12-01 | One merge owner, serial queue: authors never merge to `dev`, not even docs; the independent reviewer agent merges one PR at a time | `STANDING-RULES.md` §6 |
| 2026-12-01 | Done means merged to `dev`, installed on the test bot and verified live, not a document | this file |
| 2026-12-01 | Foundations: supersede ADR-0027 (own loop plus delegation of big jobs); read the home except secrets, write only in granted projects; auto-allow commands in sandbox with checkpoint; worktree by default; domains per project, card for push and PR; several external CLIs (Codex, Claude Code) behind replaceable adapters first, native subagents later | ADR-0117 |
| 2026-12-01 | Proactivity: free text with a verifiable anchor; no private context in routines toward groups or third parties; optional rituals may stay silent, requested reminders always fire (the model infers which); no numeric cap; notes visible and deletable | `proactivity-salience-design.md` §5 |
| 2026-12-01 | Event signals through the typed judge are **off by default**, switched on in config; the owner's test environment keeps it on | [#1132](https://github.com/muffin-project/muffin-agent/issues/1132) |
| 2026-12-01 | Auxiliary (light) models are a product-level choice: configurable per task, `auto` default from the user's providers, no model names in code | [#1133](https://github.com/muffin-project/muffin-agent/issues/1133), PR #1067 |
| 2026-12-01 | The owner's Mac runs no local embedders or LLMs; a local System One may be tried | [#1108](https://github.com/muffin-project/muffin-agent/issues/1108) |
| 2026-12-01 | ADR numbering clash: the activity-state ADR keeps 0118 (PR #1070); the auxiliary-models ADR becomes 0119 (PR #1067) | PRs #1067, #1070 |
| 2026-12-01 | Merge queue on `dev` (ruleset `dev merge queue`, merge method `merge`, concurrency 1) replaces the manual serial rule; merge owner unchanged; squash and rebase off, auto-merge and Discussions on | `BRANCHING.md`, [#1144](https://github.com/muffin-project/muffin-agent/issues/1144) |
| 2026-12-01 | Agents may reply to external contributors for triage and PR status; ask the owner before a rejection, closing a contributor's PR or anything sensitive | `STANDING-RULES.md` §6 |
| 2026-12-01 | Releases: pre-release tags `v0.x.y-alpha.N` on `dev` with generated notes; only the owner promotes `dev` to `main`; first tag only when the owner asks, after a verified deploy to the test bot; `package.json` baseline `0.1.0-alpha.0` | `MAINTAINING.md` Releases, #1136 |
| 2026-12-01 | Free OpenRouter models may do mechanical work (tests, refactors, docs) under review; never sandbox, permissions or security | this file |

## Releases in one paragraph

Tags are pre-releases on `dev`, `v0.x.y-alpha.N`, created by the owner after a
deploy is verified live on the test bot, with generated notes grouped by label.
`package.json` holds the last tag's version. `main` is promoted by the owner
alone. Details: [`MAINTAINING.md`](MAINTAINING.md#releases).

## Known pitfalls

- **Closing keywords:** GitHub only honors `Closes #N` on the default branch (`main`); the `close-on-dev-merge` workflow closes them on merge to `dev`. `Refs #N` never closes.
- **ADR numbers:** take the next number by looking at every remote branch (`node docs/decisions/prossimo-numero.mjs`). Two open PRs once both claimed 0118; the owner decided (2026-12-01) that the activity-state ADR (PR #1070) keeps 0118 and the auxiliary-models ADR (PR #1067) is 0119.
- **Actions allowlist:** the repository allows only `actions/checkout`, `actions/setup-node`, `github/codeql-action/*`, `ossf/scorecard-action` and `actions/upload-artifact` (selected actions, SHA pinning required). A workflow that uses any other action ends in `startup_failure` with no jobs. Adding an action means an owner-approved allowlist change first.
- `AGENTS.md` has a word budget enforced by a test; put detail in the files it routes to.
- Never commit personal data, tokens or owner state; fixtures are synthetic.

## Why this structure

Chosen after reading how serious projects do it; each line says what we took.

- **One router file for agents.** [AGENTS.md](https://agents.md) is "a README for agents", a predictable place with no required fields; the closest file wins and chat prompts override. [Codex](https://developers.openai.com/codex/guides/agents-md) concatenates files root-down with a size cap (32 KiB default), and [Claude Code](https://docs.anthropic.com/en/docs/claude-code/memory) reads `AGENTS.md` too, re-reads the root file after compaction, and says instructions are context, not enforcement (use hooks or tests for that). So `AGENTS.md` stays short and routes; `CLAUDE.md` imports it; rules that must hold are tests. Peers do the same: [Hermes](https://github.com/NousResearch/hermes-agent/blob/main/AGENTS.md) makes its root file a hub with a character cap checked by a script, and [OpenClaw](https://github.com/openclaw/openclaw/blob/main/AGENTS.md) caps it at the size loaded whole and requires a new rule to cite an incident.
- **Decisions as ADRs, proposals as design notes.** [Nygard's ADRs](https://github.com/joelparkerhenderson/architecture-decision-record) record context, decision and consequences, immutable once accepted (a reversal is a new record). [Kubernetes KEPs](https://github.com/kubernetes/enhancements/blob/master/keps/README.md), [Rust RFCs](https://github.com/rust-lang/rfcs/blob/master/README.md) and [Python PEPs](https://peps.python.org/pep-0001/) add a pre-decision proposal with an owner and a status, required only for substantial change. Here: `docs/design/` is the proposal lineage, `docs/decisions/` the record, and a decision is dated in the log above.
- **Milestones for goals, issues for slices, labels for kind.** GitHub's [milestones](https://docs.github.com/en/issues/using-labels-and-milestones-to-track-work/about-milestones) give a description, due date and completion percentage per group of issues and PRs, which is exactly "goal plus done criterion". [Sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues) (up to 100 per parent) break a goal into tasks; [Projects](https://docs.github.com/en/issues/planning-and-tracking-with-projects/learning-about-projects/about-projects) add table, board and roadmap views with custom fields on top of the same issues. The existing Muffin roadmap project stays the board; no second board is created.
- **Structured intake.** [Issue forms](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms) validate required fields and apply labels and projects, so triage starts from complete reports.
- **Plan in the same PR as the work.** `PLAN.md` is the single ordered plan, changed only by a merge, so Git is the audit trail; a parallel plan (session notes, a document outside the repo) is how a fresh agent ends up working from stale facts.
- **Repository health is measured.** [OpenSSF Scorecard](https://github.com/ossf/scorecard/blob/main/docs/checks.md) checks (Security-Policy, Branch-Protection, Code-Review, Dependency-Update-Tool, SAST, Token-Permissions, Pinned-Dependencies, Maintained) are the yardstick for the OSS milestone; see `MAINTAINING.md`.
