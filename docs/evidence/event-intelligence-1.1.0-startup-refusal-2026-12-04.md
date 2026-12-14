# Event Intelligence 1.1.0 startup refusal

Question: can Muffin pin published `mcp-event-intelligence@1.1.0` and keep
host-owned authority plus v3 receipts, without treating a populated 0.11 home
as a live upgrade?

Observed failure: `attachMcp` used to catch
`EVENT_INTELLIGENCE_PATTERN_V2_SIGNATURE_INCOMPATIBLE` and continue. On current
`dev`, `cli/gateway.ts`, `cli/repl.ts` and `cli/run.ts` also catch every
`attachMcp` rejection and keep serving. A populated 0.11 home then leaves chat
up while existing watches no longer wake. Maintainer reproduction:
[muffin-agent#962](https://github.com/muffin-project/muffin-agent/pull/962#issuecomment-7047403711).

This note is against upstream `dev` `e3d109c62fae1f7ea8674c76aab9c5001b6ec9e3`.
That commit adds pinned fetch plus GitHub read and Gmail metadata. Those paths
stay. The adapter change is only the Event Intelligence pin and the startup
refusal.

Current mechanism: optional EI behind `MUFFIN_EVENT_INTELLIGENCE=1`, owner
`control()`, and SQLite Turn receipts. EI owns correlation only. Published
1.1.0 adds `mcp-event-intelligence/host/recovery` as offline inventory,
snapshot-bound paused recreation, and `ABORT_AND_KEEP_OLD_RUNTIME`.
`safeToResumeOrDeploy` stays false. That export is not a lossless migration
and not an exactly-once claim. [#426](https://github.com/sarooo17/event-intelligence/issues/426)
stays open.

| | |
| --- | --- |
| Candidate A, chosen | Pin exact `1.1.0`. After the real store open throws the signature error, call `diagnoseUnsupportedLegacyStartup` read-only, then abort gateway, REPL and headless startup. Do not pause, resume, rewrite, or point the process at a staged directory. |
| Candidate B | Call `stageLegacyWatchesPaused` during startup and activate the new directory. Rejected: it needs a separate snapshot-bound approval, drops receipts and cursors, and the SDK forbids resume. Doing it automatically would look like the live upgrade this claim refuses. |
| Candidate C | Keep serving and log EI as unavailable. Rejected: that is the measured failure. Removing the guard does not preserve the watches. |

Paused recreation stays out of the product path. A test may call it only with
an explicit snapshot-bound `authorizeReset`, into a different directory, and
must not start Muffin against that directory.

Falsifier: a home created by source-pinned Muffin `dev` compiled against
published `0.11.0`, with a real SQLite Turn receipt, is copied; 1.1.0 startup
continues, mutates the EI directory, or activates a staged store. Separately,
a fresh 1.1.0 home fails to keep one receipt across restart, redelivers the
old event, or emits more than one wake for one new event.

npm `1.1.0` identity checked before install: integrity
`sha512-7NAREUI31on0Bdiiv5JgRTZgLAohEZdjo6kBVpFw2nWAQ8BCT21V/lLMm1Xazkp2vxXSVeoWOraxv8SReJSTYA==`,
shasum `9b62487836c6e341055ddd3dadf91a25b108f754`, from registry metadata after
publish run
[47236536472](https://github.com/sarooo17/event-intelligence/actions/runs/47236536472).
This note does not certify production deployment or a live 0.11 cutover.

## Upstream synchronization: ownership and host database boundary

Against `dev@145786038a3aa22169aa11e2b4734f3e841a6780`, Muffin's own SQLite
schema can advance before EI attachment is checked. The refusal preserves EI
files and rejects local work; it is not a guarantee that the entire Home is
byte-identical or that an older Muffin binary can reopen the upgraded database.
Keep the original runtime and a verified, coeval whole-Home backup before any
upgrade attempt. Never reopen an upgraded database with older code. No automatic
rollback, migration, or live deployment is authorized here.

The regression fixture retains the original Home, attempts startup on a separate
copy, compares EI hashes and Turn IDs, and reads the old receipt on a separate
copy using the actual pre-migration SQLite snapshot when the host schema advances.
Headless forwarding is exercised through a real protocol-2 synthetic control socket
without local runtime construction. Local headless startup still refuses an
incompatible store. The REPL test enables Telegram, releases a real gateway claim, and advances
the actual surface watcher and scheduler intervals. It checks that neither the
registered connector's run boundary (stubbed to avoid network access) nor the
job store is reached, and that both report the blocked state and remedy.
These are candidate assertions, not results until the exact-head CI passes.
