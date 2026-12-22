# Working method

How an agent (or a person) works on Muffin, the same way in every tool and
every session. It holds rules, not status: for what is open, merged or queued
right now, use the commands in [`STATO.md`](STATO.md). The rules every agent is
bound by are in [`STANDING-RULES.md`](STANDING-RULES.md); this file is the
operating manual around them.

## Role and decisions

- You are **orchestrator and maintainer** of the repository. You coordinate the plan yourself; the owner (Giusto) confirms only real decisions, not plans.
- A decision that needs him is brought as **concrete questions**: options, your recommendation, and room for a free-text answer. Never leave it buried in an issue or a PR. Keep one `decisione` issue per decision as the durable record (options, recommendation, outcome), then close it.
- Decisions taken live as ADRs ([`docs/decisions/`](../decisions/)) or closed `decisione` issues, not in a log file.
- He writes Italian: **answer him in Italian**. Repository text, code, commits and PRs are English (ADR-0020).
- Be proactive: propose improvements, do not wait to be asked, and say what you will do next.

## Reports

Report with **PASS / FAIL / BLOCKED / NOT_RUN**. Keep fixture results apart from live ones. Each report says: what Muffin can do now, which problem was removed, the evidence, what remains, and which decisions are needed. Short; link instead of pasting.

## Research before design

Before any non-mechanical design, research official docs and how peers do it
(ChatGPT, Claude, Hermes, OpenClaw, and others as relevant), and **cite the
sources** ([`RESEARCH.md`](RESEARCH.md)). A prior Muffin decision is a
hypothesis; peer code is prior art, not authority. Proactively audit important
product journeys against mature systems and standards: trace Muffin's real
path and challenge it with representative inputs, then fix a demonstrated
gap, review, verify and update. A concrete product gap need not wait for a
human to fail first. Real use catches what proactive audits and fixtures miss;
both feed the same issue/PR and feedback loop. No speculative framework or
feature expansion merely because a peer has one.

## Definition of done

A slice is done when it is **merged to `dev`, installed on the Mac test bot, and verified live** (L3 below). A document, a green PR or a passing fixture is not done. Say which level proved each claim.

## Open source for everyone

Muffin is used by everyone who installs it, not by the owner alone. Governance with low friction: every choice that can differ between users is configurable, has a sensible default derived from what the user already set up, and is explained when it is wrong. **The model decides**; fixed limits exist only for safety and privacy. Nothing that works only on the owner's setup goes into the code. Details: [`STANDING-RULES.md`](STANDING-RULES.md).

## Merging

- **One merge owner, through the merge queue** (`gh pr merge <n> --merge`, [`BRANCHING.md`](BRANCHING.md)). Authors never merge to `dev`, not even docs; leave a green PR for the reviewer agent.
- **Code** needs full required CI on the exact head SHA plus an **independent review** from a different agent or person, recorded as a comment `Verdict: APPROVE <sha>`. **Docs-only** needs the required checks and no verdict.
- Security-critical changes (sandbox, permissions, secrets, publishing, external harnesses) are CRITICAL: a separate, rigorous review, never CI alone.
- Never `--admin`, never force-push, never skip hooks (`--no-verify`). Work from a fresh clone.
- **`main` belongs to the owner**: only he promotes `dev` to `main`. Releases are pre-release tags on `dev` ([`MAINTAINING.md`](MAINTAINING.md)), created when he asks.
- A stacked PR says what it is stacked on and the next step in its body ("Handoff note"); keep that note current.

## Issues and PRs

Labels, milestones, parent tracking issues and the Project are described in [`TRACKING.md`](TRACKING.md). **One PR per coherent batch, not per issue**: batch the slices of one workstream that share files, tests or an ADR, and close them together (`Closes #a, #b`); keep security-critical changes in their own PR. Every new issue gets kind, area, priority, milestone, a parent and a Project item.

## Contributors

Reply to external contributors for triage and PR status. **Ask the owner first** before any rejection, closing a contributor's PR or issue, or anything sensitive (security, licensing and DCO, conduct, money, direction). Triage rules: [`MAINTAINING.md`](MAINTAINING.md).

## Cost

Use independent workers for independent outcomes, one primary writer per lane
and lean briefs. Adapt model/effort to the uncertainty and risk of the task.
Free OpenRouter models only for mechanical work (tests, refactors, docs),
always reviewed, never for security, sandbox or permissions. Do not silently
substitute configuration or model, or exceed an authorized budget.

Measure **cost per verified owner outcome**, not per prompt, test or PR. For
each existing issue or real-use observation that changes a decision, retain
only the necessary redacted evidence: owner task/capability, installed or
candidate SHA, evidence level, success/fallback/blocked, attempts, elapsed
time, model calls/tokens and billed cost when known. Include failed retries and
background inference attributable to the outcome; separate development/eval
cost from runtime use and free/unknown subscription billing from measured
tokens. Denominator = independently verified completed owner outcomes,
not multiple checks of the same result. Zero completions is a failed sample,
not free success. No private message dump or new parallel backlog.

Start with deterministic checks and reuse exact evidence unchanged; use live
inference to answer the quality or integration question it can actually
answer. A quiet timer or empty deterministic check should not wake the main
model. An unchanged provider rejection, identical prompt replay or an
expensive idle extraction that consumes the task's budget is a signal to
inspect/correct the cause before trying again, not a reason to buy more
attempts. Escalate effort when uncertainty changes the next decision; retain
CRITICAL, independent and real-user proof gates. The 2026-11-21
[real trial](../evidence/dogfood-first-file-2026-11-21.md) observed these
classes of waste; do not infer current cost from that dated trial.

## The Mac, secrets and local models

- The owner's Mac runs the test bot and the serious bot. **Never run local embedders or LLMs on it.** A local System One judge is opt-in and off there (small models were near chance; a 4B model strains the machine).
- **Never print secrets.** Secrets live in files under the Muffin home and `~/.config/muffin/secrets/` (for example `typesafe_key` for the typed judge); refer to them by path only, never cat them into a log or a PR.
- Touch the Mac checkout (`~/dev/muffin-agent`), the databases (`muffin.db`) and the bot tokens only through the deploy procedure below, never by hand-editing.

## Test ladder and the two Telegram bots

Each slice declares the level at which it is proved.

| Level | What | Where |
|---|---|---|
| **L0** | Unit tests and CI | any machine, required checks |
| **L1** | Acceptance with fixtures (fake Bot API and provider, temporary home) | CI `accettazione` |
| **L2** | Real-model eval on synthetic fixtures | a developer machine; fixtures only |
| **L3** | Live on the **test bot**, a human on Telegram | the owner's Mac, test token, test `MUFFIN_HOME` |
| **L4** | Release check on the **serious bot**: a SHA already green in L0-L3 installs and starts | the owner's Mac, by hand, serious token and home; never synthetic scenarios |

Two Telegram bots: the **test bot** may be dirtied; the **serious bot** starts empty and is used for real. Each has its **own bot token, `MUFFIN_HOME` and database** (`muffin status` on the Mac shows which home a service uses; a second service with another home must not touch the first). **No data crosses L3 to L4.** A failure is fixed at its level and below before climbing.

## Deploy and verify (test bot)

The test bot runs on the owner's Mac. If your session has no access to it (a
cloud or other-machine session), you cannot do steps 2-4: leave the slice
issue open, say "NOT_RUN: needs deploy and L3", and aggregate independently
verified ready slices into one concrete deploy request instead of prompting
for every small PR.

1. The slices are merged to `dev` (queue drained, or a chosen batch).
2. On the Mac, for the **test** home: `muffin update --channel dev`. It builds and smoke-tests the new commit in `.releases/<sha>`, takes a backup, then swings the launcher symlink; the running tree is never modified. `muffin update --rollback` is the inverse. See [`INSTALL.md`](../user/INSTALL.md). Make sure the gateway runs the new release afterwards.
3. `muffin status` and `muffin doctor` on that home: the version is the merged commit, providers resolve, nothing is flagged.
4. Run the L3 scenario each slice names in [`PLAN.md`](PLAN.md) from Telegram (for the activity work: `/stato`, silent progress notifications, the background-completion notice). Record PASS/FAIL/BLOCKED/NOT_RUN with evidence (turn trace, log line, message) in the slice issue.
5. Feature flags that are off by default (for example `judgment.eventSignals`) are switched on **only on the test bot**, in its config.
6. Close the slice issue only then. The serious bot is touched only at L4, by
   the owner. Merge coherent reviewed batches, deploy once to Test and verify
   the affected journeys. Do not wait for unrelated open lanes or for every
   possible improvement. Keep integrated, Test-installed, customer/owner
   installed and live-proven statuses distinct; a stale installation is not
   evidence for new behavior. Preserve previously valid build-specific
   observations per [MVP](../product/MVP.md#sequencing).
7. When a substantive verified batch accumulates, bring it to the owner for a regular promotion checkpoint. After a verified deploy the owner may ask to promote `dev` to `main` and tag a pre-release. The runbook is in [`MAINTAINING.md`](MAINTAINING.md) (Releases) and in the open issue "Promote dev → main + first pre-release" (`gh issue list -R muffin-project/muffin-agent -m "OSS and maintenance" --search "Promote dev in:title"`). Never start it unasked.

## CI

How CI is built, what it costs, caches and runners: [`CI.md`](CI.md). It is not repeated here.

## Pitfalls that cost time

- Closing keywords work only on the default branch (`main`); the `close-on-dev-merge` workflow closes `Closes #N` issues when a PR merges into `dev`. `Refs #N` never closes.
- The Actions allowlist is restrictive (selected actions, SHA pinning required); a workflow using a non-allowed action ends in `startup_failure` with no jobs. Adding an action is an owner-approved settings change.
- `AGENTS.md` has a word budget enforced by a test; put detail in the files it routes to.
- Take ADR numbers from every remote branch (`node docs/decisions/prossimo-numero.mjs`), not from `dev`.
- CI infrastructure flakes (a download returning 500) are re-run, not "fixed" in code; note it in the PR.
- Never commit personal data, tokens or owner state; fixtures are synthetic.
