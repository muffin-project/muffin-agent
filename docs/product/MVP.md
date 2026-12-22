# Muffin MVP (trusted alpha)

Status: 2026-10-21 proposal, direction reconciled with owner instructions
2026-12-22. No readiness or dogfood completion is asserted here. This
reconciliation makes Telegram-first use the immediate product outcome and
separates daily evidence from the formal sustained-use gate.

This document owns **what MVP means and what proves it**. Phase placement stays
in [ROADMAP.md](ROADMAP.md); DAY-1 requirement status stays in
[requirements-status.md](../status/day1/requirements-status.md); live work is
observed in Git/GitHub.

## Definition

> **Muffin MVP is the first version the owner can live with for fourteen
> consecutive days as the primary personal agent: one entity across surfaces,
> real work that survives restarts, and enough control that using it does not
> require trusting it blindly.**

It is a **product threshold, not a feature count**. A runtime that can be tried
is not an MVP; an agent that can be lived with is (owner directive,
2026-08-15: *«Non chiamerei ancora questo MVP»*). The MVP is earned by proof in
real use, not by shipping a list.

## The one falsifiable claim

For fourteen consecutive days the owner performs the in-scope jobs through
Muffin (Telegram and CLI) **without falling back to another general-purpose
agent**; every fallback is recorded and either fixed or explicitly accepted.
Supporting claim: every in-scope capability family has one acceptance journey on
the real binary, and removing its wiring makes that journey fail
([#874](https://github.com/muffin-project/muffin-agent/issues/874)).
The installed candidate and owner-side witness are tracked in
[#937](https://github.com/muffin-project/muffin-agent/issues/937), not in
another rollout ledger.

An unaccepted fallback on an in-scope job invalidates the sustained-use claim,
whatever the feature list says. Out-of-scope work and deliberate accepted
limitations are recorded as such; they cannot be silently relabelled to make a
day pass. Fallbacks are the metric, not a footnote.

## In scope (P0)

1. **Entity and character.** One Muffin, recognisable across surfaces and
   restarts; persona/voice applied live; no therapy, coaching or action-plan
   theatre.
2. **Continuity.** Sessions, memory, beliefs and unfinished work survive
   restarts; recall is provenance-aware; the owner can inspect and correct.
3. **Work and effects.** Real multi-step work through native capabilities
   (filesystem, shell, web, documents, media); effects are journaled, reversible
   where claimed, and their uncertainty is visible.
4. **Presence.** The input side stays alive while work runs: queue, steer, stop,
   pause/resume; long work can suspend, wake and report; the owner can always
   tell whether Muffin is working, waiting or asking.
5. **Surfaces and ordinary operation.** Telegram is the primary owner-facing
   path. CLI remains an equivalent interaction port and an operator/recovery
   interface, not a prerequisite for everyday use. One owner, one continuity,
   same Work and effects. A supported service can be connected, checked and
   disconnected from Telegram; the owner can inspect/update the installation
   through the normal owner interface with truthful status and safe recovery.
   A text, voice, file, image or multiple attachments belong to their actual
   request with provenance and modality-aware handling; later inputs can arrive
   while work runs. Discord parity is developed in parallel; it enters the
   supported path only on its independent security and journey exit.
6. **Self-knowledge.** Muffin can truthfully say what it can do now, what is
   disabled and why, and what the current turn can actually reach
   (`sys_inspect` / capability search), including catalogue truncation.
7. **Safety and control.** Owner-only by default; taint and policy enforced on
   the production path; secrets never leak; approvals show what will happen;
   backup and restore are proven; install/update/rollback are one path.
8. **Onboarding.** One install command reaches a verified, agent-led first run
   through the real runtime path (#507).
9. **One unattended goal.** A single durable goal can be armed once, wake
   without a new owner message, run through the existing loop/effects
   machinery, survive a continuable interruption, and finish or escalate (#598,
   owner priority 2026-09-19).

## Deliberately deferred from the MVP exit

- New vendor breadth as a reason to delay proof. Existing intended daily
  connections (GitHub, Gmail, Calendar, and available browser/MCP capabilities)
  must have honest, usable owner journeys where supported; no promise of every
  provider or permission for the first window. Missing ordinary paths are
  reconciled into the DAY-1 inventory by consequence, not assumed complete
  by a menu or declared out because implementation is difficult.
- Multi-user, groups beyond the shipped gate, and guest mode (#924).
- Node/mesh/remote execution and the Mac capability Node (ADR-0050). The
  project root is the declared boundary for now.
- Desktop/tray/dashboard as a normal owner command (#863). A read-only control
  projection may be built only if it shortens the dogfood loop; it is not MVP
  surface.
- Extension marketplace, plugin framework, portable Agent Plugins (#672).
- Model breadth, provider presets and new provider adapters (#524).
- New cognitive mechanisms, salience/decay/consolidation work, performance
  tuning. Frozen by default unless a real-use observation or a demonstrated
  comparative/production-path gap demands a change with a falsifier.
- Hardware, voice-first UX, public product alpha promises.
- Discord remains WIP until its safety and parity gates (#730/#731/#715);
  completing its parallel lane does not postpone evidence from Telegram.
- Agent-owned email, verified contact linking on additional channels,
  Instagram and federated agent cooperation are subsequent directions in
  [ROADMAP.md](ROADMAP.md), not new preconditions for the sustained-use gate.

**Rule:** work that neither moves a scorecard row nor closes a dogfood blocker
does not delay the MVP.

## Proof scorecard

*Journey exists* means an acceptance file drives the real binary.
*Mutation-proven* means the wiring-removal falsifier is recorded. A row is
closed only when both are true. The baseline below is historical.

| Family | Journey | Status | Falsifier / gap |
|---|---|---|---|
| Filesystem read/write/edit | `d-capability` D1–D3, `fs-edit-chirurgico` | journey exists | remove scope guard / undo wiring → journey must fail; mutation run not yet recorded |
| Shell | `d-capability` D4, `d-approved-shell` | mutation-proven on compiled `10ce2bbe` | The Telegram fixture verifies no effect before approval, a single consumed approval, actual file contents and a settled stdout record under native macOS containment. Replacing the executor with a successful reply fails on the missing file. See [#874](https://github.com/muffin-project/muffin-agent/issues/874). |
| Web search + fetch | `d-capability` D7/D9, `b-retry` | journey exists | key/endpoint resolution, SSRF/retry guards; no real-provider search+fetch turn |
| Memory search/propose/recall | `c-memory`, `c-memory-propose`, `c-consolidamento`, `c-tempo` | mutation-proven on compiled `10ce2bbe` | Remove prompt recall, consolidation wiring, historical or temporal routing, or the proposal tools. Misattributing a model-added value also fails. See [#874](https://github.com/muffin-project/muffin-agent/issues/874). Installed Telegram evidence remains part of #937. |
| Schedule / wait / todo / event | `job-fires`, `b-continuity`, `c-tempo` | partial | no single turn exercising schedule → occurrence → completion |
| Surfaces both ways | `b-telegram-journey` (B1/B13/B14/D12), `b-una-conversazione`, `b-parita-superfici` | journey exists; B14 re-proven 2026-10-21 | delivery/record removal → red |
| Input while working | `b-busy` + G3 slice 1 | partial | busy enqueue proven at work/router level; foreground/preemption not implemented |
| Capability self-knowledge | `e-cost` E7, `agent/capability-gaps.test.ts` | partial | E7 proves live model/root/exposed list; truncation/disabled truth is unit-proven, not yet on the real binary |
| Autonomy P0 | — | **missing here** | spine #912–#915 in `dev`; #598 gate open |
| Onboarding | `e2e-giro-owner`, `a-lifecycle` | partial | OAuth end-to-end + key persistence on the real `init` path still open (#507) |
| Safety / backup / restore | `a-lifecycle`, `d-capability`, `d15-registro-effetti` | partial | backup+restore proven; full public-alpha security claims out of scope |

The dated scorecard explains the acceptance shape, not live issue status. A
family that fails becomes a slice in the existing GitHub/requirements state;
a family that passes with its mutation is **proven at that evidence level**,
not assumed to be installed.

Baseline observed 2026-10-21 on `fix/reliability-remediation` + G2/G3.1/G4/G5:
eight family scenarios run, 28/28 green after B4 was corrected to the ADR-0104
contract (`d-capability`, `c-memory`, `job-fires`, `b-continuity`, `c-tempo`,
`b-busy`, `e-cost`, `fs-edit-chirurgico`). This is a **passing** baseline, not a
mutation proof: the wiring-removal treatment is still what closes a row.

## Sequencing

See [critical path](../status/day1/critical-path.md) for the actual dependencies
and [requirements status](../status/day1/requirements-status.md) for which
claims remain open. No static blocker or test count belongs here.

One continuous product cycle both improves and uses Muffin: compare mature
systems and relevant standards, trace the real product path, identify a
concrete gap, fix and test the complete journey, integrate and update, observe
what the owner actually needs next. A gap demonstrated in the real design or
a realistic end-to-end witness does not require the human to fail first.
Dogfood is an additional source of discovery, not a separate process.

Three distinct **evidence milestones** replace the ambiguous instruction to
wait for HEAD; they are not sequential development permission gates:

1. **Real use can and should happen now** on an independently verified, safe
   installation, within its known limits. Record actual observed tasks,
   fallbacks, failures and installed SHA. This is RETURN-to-owner evidence,
   even when formal DAY-1 is not yet ready. Do not exercise an unsafe or
   unverified capability to manufacture a success.
2. **Formal DAY-1 readiness** begins only after the installed candidate and
   other [readiness criteria](../status/day1/readiness-criteria.md) pass,
   with the owner knowing the scope and choosing to begin.
3. **Fourteen consecutive days of sustained evidence** are the MVP gate. Count
   only qualified owner-use days in the owner's local calendar. Each day needs
   actual evidence of ordinary owner use or active presence that genuinely
   did not need action, installed SHA, relevant outcomes and any fallback.
   A quiet day counts only with evidence of Muffin's usable continuity and
   the owner's confirmation that no in-scope need was handled elsewhere. Missing observations stay NOT_RUN/unknown, not success. Do not
   invent tasks or pretend a green CI run is a day of use.

The window belongs to the **owner's continuity and reviewed installed release
sequence**, not to the moving tip of dev. An unrelated dev merge is not a
reason to discard yesterday's verified experience. Substantive changes reach
the user in independently reviewed batches under the usual installation,
recovery and release gates; record old/new installed SHA and check the
affected journeys and continuity. Prior evidence is evidence of that dated
build, and can support unchanged claims; it never certifies new code that the
owner did not install. Recheck readiness when a material change invalidates a
readiness guarantee. Stop counting affected days on an unaccepted in-scope
fallback or a stop-the-line safety/continuity defect; begin a new consecutive
qualified streak only after the relevant failure is fixed and its installed
path re-proven. Preserve earlier evidence and failed attempts rather than
resetting the whole history. No high/critical or release gate is waived.

## Why this boundary

The risk is not a missing feature list but the difference between a runtime
with passing tests and an agent the owner can use. The dated
[independent review](../evidence/2026-10-18-independent-technical-review.md)
already found a growing code/test surface without sustained real use. The
[real file trial](../evidence/dogfood-first-file-2026-11-21.md) subsequently
found a wrong artifact location, repeated provider refusal, and a background
memory extraction consuming the trial's token cap; fixture restarts did not
close installed restart or Telegram proof. These are historical examples,
not today's measurements.

Use both comparative audits and real observations to select complete outcomes:
a connection that actually works after consent, an update that survives restart,
an attachment request correctly completed, or a suspended Work resumed once.
The [working method](../development/WORKING-METHOD.md#cost) owns how effort and
cost are measured per verified result. An unattended goal remains required by
the existing MVP definition; extending breadth does not remove it or its
evidence gate.
