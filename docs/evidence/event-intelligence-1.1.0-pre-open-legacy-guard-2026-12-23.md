# Event Intelligence 1.1.0 pre-open refusal for markerless leftovers

Question: after the 1.1.0 pin, does Muffin refuse every markerless
`event-intelligence/` directory **before** opening the store, including
cursor-only and empty-watch leftovers that do not trip the Pattern v2
signature guard?

Observed gap on `dev` `eec49437e8629b5c408400aae0d23b374ca1bcca`:
`attachEventIntelligence` opened the store first and diagnosed only after
`EVENT_INTELLIGENCE_PATTERN_V2_SIGNATURE_INCOMPATIBLE`. Published
`diagnoseUnsupportedLegacyStartup({ declaredVersion: '0.11.0' })` always
returns `status: 'refused'`. Cursor-only (`mcp-client-states.jsonl`) and
empty-watch files return `expectedV1StartupError: null`. A 1.1.0 open of
those directories succeeded and wrote `pattern-v2-signature-contract.json`.
That write is a mutation of the original store.

| | |
| --- | --- |
| Candidate A, chosen | If the directory is missing, treat the Home as fresh 1.1.0. If the v1 marker is present, treat it as a compatible restart. Otherwise diagnose declared 0.11.0 **before** `createMuffinEventIntelligence` and abort on any refusal, including a diagnosis throw. |
| Candidate B | Call diagnosis on every Home, including a missing directory. Rejected: a missing directory returns `NOT_A_DIRECTORY`, which would refuse first boot. |
| Candidate C | Wait for a later SDK whose signature guard covers cursor-only leftovers. Rejected: the pin is published 1.1.0, and the mutation is already possible. |

Production path: gateway, REPL and headless still enter through
`readMcpStartup` → `attachEventIntelligence`. The same pre-open assert also
runs inside `createMuffinEventIntelligence`.

Falsifier: a markerless cursor-only or empty-watch directory is opened, a
marker is written, or EI bytes change. Separately, a fresh Home with no
Event Intelligence directory fails to open, or a marked 1.1.0 Home fails to
restart.

This note does not certify L3 live Mac scenarios. Those remain owner-run
under `docs/user/EVENT-INTELLIGENCE-LEGACY-HOME.md`.
