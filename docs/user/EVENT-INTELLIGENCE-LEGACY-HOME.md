# Event Intelligence 0.11 Home recovery

Muffin pins `mcp-event-intelligence@1.1.0`. A Home whose
`event-intelligence/` directory has no `pattern-v2-signature-contract.json` is
treated as declared 0.11.0 JSONL. Startup calls
`diagnoseUnsupportedLegacyStartup({ dataDir, declaredVersion: '0.11.0' })`
**before** the store is opened and aborts fail-closed. Cursor-only leftovers
(`mcp-client-states.jsonl`) and empty-watch files do not trip the Pattern v2
signature guard; opening them would write the 1.1.0 marker. A missing
directory is a fresh 1.1.0 Home. A directory that already carries the marker
is a compatible restart.

This page is the owner runbook. It is not a live migration.
`safeToResumeOrDeploy` stays false.

## Why `muffin backup` is not enough

`muffin backup` and `muffin update` snapshot `muffin.db` only (`VACUUM INTO`).
They do not copy `event-intelligence/`, WAL sidecars as a whole-Home tree, or
the rest of the Home. Muffin's SQLite schema can also advance before Event
Intelligence refuses startup. Keep a verified coeval whole-Home backup before
any upgrade attempt. Never reopen an upgraded database with older code.

`muffin ei-legacy backup` copies the whole Home, skips leftover Unix sockets
and FIFOs, writes `MANIFEST.json` with SHA-256 hashes, and runs SQLite
`quick_check`. The gateway must be stopped. The destination must sit outside
the live Home.

## Public EI exports and the host boundary

Published 1.1.0 `mcp-event-intelligence/host/recovery` owns:

- `diagnoseUnsupportedLegacyStartup` — read-only refusal
- `inspectLegacyJsonlStore` — read-only inventory
- `stageLegacyWatchesPaused` — lossy paused candidate in a **different**
  directory; receipts, cursors, deadlines and pattern history are not imported

The host owns everything those exports do not:

- whole-Home backup and verification
- receipt reconciliation against Muffin's `TurnStore`
- explicit owner activation
- rollback onto the verified coeval backup

Paused staging does not authorize resume. Historical delivered effects stay
in the archive. The host check only asks whether each delivered
`runtimeReceiptId` still exists in `turns`. It does not enqueue, replay, or
authorize resume. Activation stays refused if any delivered receipt is
missing from TurnStore.

## Recovery commands

Stop the gateway first. On macOS, launchd has no
`RestartPreventExitStatus` equivalent (`core/gateway/unit.ts`). A gateway
that exits `78` (`EXIT_PERMANENT`) is restarted. After a legacy-Home refusal,
run `muffin gateway stop` or `launchctl bootout` before backup or migration.
Do not leave the service looping on exit 78. A requested stop writes
`gateway.stopped` and KeepAlive stays down.

```sh
muffin gateway stop
muffin ei-legacy backup --out ~/muffin-home-backup
muffin ei-legacy verify-backup --backup ~/muffin-home-backup
muffin ei-legacy diagnose
muffin ei-legacy inspect
muffin ei-legacy reconcile
muffin ei-legacy stage --backup ~/muffin-home-backup --target ~/ei-paused-candidate --approval-id owner-YYYYMMDD --yes
muffin ei-legacy activate --backup ~/muffin-home-backup --staged ~/ei-paused-candidate --yes
```

`stage` writes a separate paused candidate. It does not replace the live
store. `activate` requires `--yes`, a stopped gateway, a verified backup,
complete receipt reconciliation, and a paused candidate. It archives the live
`event-intelligence/` directory, then copies the paused candidate into place.
Watches remain paused. Resume is a later owner action and is not authorized
by this package.

Rollback replaces the live Home with the verified coeval backup:

```sh
muffin gateway stop
muffin ei-legacy rollback --backup ~/muffin-home-backup --yes
```

The previous Home is renamed aside. Do not delete it until the restored Home
starts.

## L3 checklist — Scenario B1

Compatible 1.1.0 Home on the Telegram test bot. Live Mac only.

1. Confirm `~/.muffin/event-intelligence/pattern-v2-signature-contract.json`
   exists, or that the directory is absent on a fresh Home.
2. Start the gateway. Confirm Telegram ingress is up.
3. Create one watch. Trigger one matching event.
4. Record: one wake Turn, one Telegram message, the wake id, the receipt id.
5. Restart the gateway.
6. Record: zero duplicate wakes, zero duplicate messages, the same receipt
   still present.
7. Redact tokens, chat ids, and message text before storing evidence.

## L3 checklist — Scenario B2

Isolated copy of a populated 0.11 Home. Do not point the live Mac Home at
this copy.

1. Copy the populated 0.11 Home to an isolated directory. Record SHA-256 of
   every file under `event-intelligence/` and of `muffin.db` plus `-wal`/`-shm`
   if present.
2. Point a 1.1.0 binary at the copy (`MUFFIN_HOME` or equivalent). Start the
   gateway.
3. Record: startup refusal, process exit `78`, `safeToResumeOrDeploy` false,
   no Pattern marker written.
4. Record launchd behaviour: the service restarts on exit 78 until
   `muffin gateway stop` or `launchctl bootout`. Then confirm it stays down.
5. Record: zero Telegram/control ingress after refusal.
6. Recompute the SHA-256 hashes. They must match step 1.
7. Redact Home paths that contain personal names if the evidence leaves the
   machine. Keep hashes, exit codes, and refusal codes.

## Redacted evidence checklist

Store only:

- binary version / commit
- Home copy identity (not the live path if it names a person)
- SHA-256 before and after
- refusal code and `ABORT_AND_KEEP_OLD_RUNTIME`
- exit status
- launchd restart observed, then stopped
- ingress count
- wake count and message count for B1
- backup `quick_check` and manifest file count
- receipt reconciliation matched/missing counts

Do not store tokens, chat ids, owner ids, message bodies, or unredacted
session files.
