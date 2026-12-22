# ADR-0120 — Automatic execution within current grants

Accepted by the owner on 2026-12-22 for [#740](https://github.com/muffin-project/muffin-agent/issues/740).
Supersedes [ADR-0095](0095-la-delega-consuma-gli-ask-mai-i-divieti.md)
and extends the scheduled Work rule from #1231 to interactive Work.

## Decision

The owner should be able to ask Muffin to do a job without choosing an
approval mode. Remove `/manual`, `/auto` and `/yolo` from interactive controls
and help. Let the existing policy kernel evaluate each requested operation.

- On `allow`, proceed automatically. For example, read a file in a currently
  granted project without asking the owner to select a mode first.
- On `ask`, wait for the owner's decision. An approval applies once to its
  operation. Bound approvals must also match the invocation and live claim.
- On `deny`, stop the operation. Revoking a grant takes effect on the next
  check even when the owner resumes the same Work.

An old mode could answer a new question on the owner's behalf after a
restart. Keep the historical rows for audit. Delegated and unattributed
answers cannot authorize work. On resume, only recorded owner answers
count as replies from the owner. Shadow judgments remain observational.
The owner can still inspect, steer, pause, resume or stop ongoing work.

## Evidence

[The compiled gateway scenario](../../evals/acceptance/scenarios/interactive-work-740.accept.ts)
resumes a Work with a historical delegation, applies one explicit approval,
keeps the next question open across retired commands and checks revocation.
[The command tests](../../agent/comandi.test.ts) cover all three names.
Live verification on the test bot remains separate.
