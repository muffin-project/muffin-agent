# Design lineage

Long-form research and design notes behind the workstreams in
[`PLAN.md`](../development/PLAN.md). They are **context, not authority**: an
accepted ADR in [`docs/decisions/`](../decisions/) and the shared plan win over
anything here, and code wins over both. Dated 2026-12-01 unless noted; written
mostly in Italian (ADR-0020: internal design material may be Italian). Examples
are synthetic fixtures; no personal data or owner state lives here.

| Note | Workstream | Feeds |
|---|---|---|
| [context-adr-research.md](context-adr-research.md) | A — thread and context | ADR-0116 |
| [latency-audit.md](latency-audit.md) | B — latency and cache | slices A11–A14, B3 |
| [proactivity-salience-design.md](proactivity-salience-design.md) | C — proactivity and salience | slices C1–C5, open decisions D6/D8/D9 |
| [agentic-foundations-design.md](agentic-foundations-design.md) | D — agentic foundations | ADR-0117, slices F0–F13 |
| [homelab-architecture.md](homelab-architecture.md) | E — homelab and voice | decisions H-D1…H-D9; separate repository |
| [live-eval-2026-12-01.md](live-eval-2026-12-01.md) | cross-cutting | L2/L3 evidence: what real models did on synthetic fixtures |

Add a note here only when it is research a later agent would otherwise have to
redo; when it turns into a decision, write the ADR and link it from the note.
