# Standing rules for every agent

These rules bind any agent or contributor working in this repository, whatever
assistant or tool they use. `AGENTS.md` routes here; `PRACTICES.md`,
`BRANCHING.md`, `ORCHESTRATION.md` and `JUDGE.md` own the mechanics each rule
points to. The owner's words that set these rules are product direction, not
local preference: they stay in the repo so the next agent does not have to be
told again.

## 1. Muffin is open source and used by everyone

The owner's own setup is one setup. Anything that works only because of a
particular key, provider, machine, language or habit is a bug in the product.

- **Governance with low friction.** Every choice that could differ between users
  is configurable, has a safe default, and is explained when it is wrong
  (`muffin doctor`, config validation messages) — never a silent constant.
- **Defaults come from what the user already set up.** Derive them from their
  configured providers, models, embedder, channels and home; do not bake in a
  vendor, a model name or a free tier as "the" default. A convenience that
  exists only for the owner's environment is a setting, not code.
- Follow common standards (OpenAI-compatible APIs, MCP, existing config
  conventions) so users can plug in their own provider or a local model.

## 2. No hardcoded behavior: the model decides

Judgement belongs to the model: when to be curious, what matters, whether to
speak, which tool to use. Do not replace it with keyword lists, classifiers,
thresholds on text or scripted replies.

Fixed limits are allowed for **safety and privacy only** (permissions, taint,
secrets, spend and time ceilings, quiet hours the user set). A limit that exists
for performance or taste is a configurable default with a reason, not a rule.

## 3. Research before design

Before any non-mechanical design, read the official documentation and look at
how comparable systems solve it, then **cite the sources in the PR** (links and
what each one settled). Follow `RESEARCH.md` and the upstream rule in
`PRACTICES.md`. A recorded Muffin decision is a hypothesis; a peer's code is
prior art, not authority.

## 4. Done means merged to `dev` and verified live

Work is not done when it compiles or when its tests pass. It is done when it is
merged to `dev` **and** observed working on a test bot. Verification climbs the
test ladder (ADR-0116, "Livelli di test e istanze"):

| Level | What it proves | Where |
|---|---|---|
| L0 | unit/CI logic and wiring | CI, pre-push |
| L1 | compiled binary on fixed scenarios (acceptance) | CI, fake provider and Bot API |
| L2 | quality with a real model on synthetic fixtures | local, budgeted, temporary home |
| L3 | live gateway and channel with a human | **test bot + its own `MUFFIN_HOME`** (may be dirtied) |
| L4 | the verified SHA installs and starts | **real bot + its own `MUFFIN_HOME`**, never synthetic scenarios |

Each bot has its own `MUFFIN_HOME`, token and database; nothing crosses from L3
to L4. Report fixture results (L0–L2) separately from live ones (L3–L4) and say
PASS, FAIL, BLOCKED or NOT_RUN for each.

## 5. Checks and hooks

Run the local checks that fit the change (typecheck, lint, the targeted tests)
and leave CI-only suites to CI; say which ran. Never skip hooks (`--no-verify`)
or bypass a gate; if one fails, fix the cause.

## 6. Review and merge

- **Code** merges only with the full required CI green on the exact head SHA and
  an independent review: a different agent or person, after a separate, rigorous
  pass, recorded as a comment with the verdict and the SHA. The author does not
  approve their own code. When in doubt, do not merge.
- **Docs-only** changes need the required checks green and no independent
  review, but the same single merge owner as code.
- **One merge owner, merge queue (owner decisions 2026-12-01).** No author
  merges to `dev`, not even docs. When a PR is green, leave it. The independent
  reviewer agent is the only one that merges, one PR at a time, by adding the PR
  to the `dev` merge queue (`gh pr merge <number> --merge`, see `BRANCHING.md`).
  The queue rebuilds on the latest `dev`, re-runs the required checks and
  merges; nobody updates branches by hand or races for the up-to-date rule.
  Verified live the same day: PR #1154 went through it.

- **External contributors (owner decision 2026-12-01).** Agents may reply to
  external contributors on GitHub for triage and PR status (what blocks a PR,
  how to update a branch, whether a claim is still live). They ask the owner
  first before any rejection, closing a contributor's PR or issue, or anything
  sensitive (security, licensing or DCO questions, conduct, money, a promise
  about direction). Replies are polite, in English, and say what happens next.

## 7. Git hygiene

- Work from a fresh standalone clone, not a shared or reused worktree; unset
  inherited `GIT_*` environment variables.
- Never force-push; never rewrite history another agent may have fetched.
- The merge owner merges with `gh pr merge --merge --delete-branch`. Never
  `--admin`, never squash (see `BRANCHING.md`).
- Small PRs, one theme each; claim the slice on GitHub first.

## 8. One shared plan

There is a single `docs/development/PLAN.md` for every agent. Read it before
choosing work, claim slices on GitHub, and update the row in the PR that lands
the slice. No private or per-agent plan has authority.
