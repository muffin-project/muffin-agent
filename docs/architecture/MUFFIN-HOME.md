# Muffin home (`~/.muffin`)

This document owns the **semantic map and ownership rules** for one Muffin
installation's home directory. Exact filenames and paths are executable authority
in `core/config/config.ts`; schemas own the contents they parse.

The repository and the Muffin home are deliberately different trust domains:

- **repository** = shared product/source/design truth, safe to collaborate on;
- **Muffin home** = one owner's live installation state, secrets, memory and
  runtime evidence; never commit it to Git.

`MUFFIN_HOME` may relocate the installation, but the semantic contract remains
the same.

### The workspace is not inside the home (ADR-0059)

Where a turn may **write** is a separate question from where the installation
lives, decided in `core/config/workspace.ts` and explained in full in
[ADR-0059](decisions/0059-la-casa-non-e-uno-spazio-di-lavoro.md). This section
states only what "where does my stuff live" needs, not the reasoning.

- The workspace is `~/muffin-workspace` by default — a **sibling** of the
  home, not a subdirectory of it (`/var/lib/muffin` → `/var/lib/muffin-workspace`).
  It is the one directory an owner is expected to open in a file manager,
  because it is where the agent's own files land.
- `MUFFIN_WORKSPACE` moves it, the same way `MUFFIN_HOME` moves the home. A
  value that names the home, or anywhere inside it, is ignored — an
  environment variable is not a capability that can turn the sealed home into
  a scratch directory.
- It is created lazily, at the first turn that needs it (`resolveWorkspace`,
  called once from `buildRuntime`), not by `muffin init` — an install that
  always runs against a project directory the owner chose may never touch the
  default at all. `muffin doctor` and `sys.inspect` both name it (same
  function, `describeWorkspace`), and say plainly when it does not exist yet.
- The home stays **readable** by a contained command — `voice.md`, `persona.md`
  and the rest can still be read back to the owner — but is **denied for
  writes** (`mandatoryGuards`, category 0): nothing a turn does can land inside
  `rot/`, `muffin.db`, `sessions/`, or any other file this document maps above.

## 1. Why one home exists

Muffin intentionally keeps personal/runtime state under one root so backup,
export, inspection and eventual “delete everything about me” operations have one
boundary. This is more important for this product than splitting state across
XDG config/data/cache roots.

An agent diagnosing a real installation should start by asking **which class of
state it needs**, not by recursively dumping the entire home into model context.
The home contains secrets and private memory.

## 2. Semantic layout

The current code maps these major classes under the home:

```text
~/.muffin/
├── config.json                 owner-editable installation configuration
├── muffin.db                   canonical SQLite runtime/memory state
├── rot/                        sealed Root of Trust material
├── defaults-manifest.json      provenance of defaults copied at init
├── prompt-nonce                stable installation prompt-fence nonce
├── persona.md                  shared Muffin persona copied into the install
├── voice.md                    owner-specific learned voice, mutable by ratchet
├── models/                     replaceable local model assets (for example Whisper)
├── calendar-agenda.json        selected Google Calendar ID and IANA time zone
├── projects.json               folders the owner granted Muffin; written only by `muffin progetto`
├── github-read.json            single GitHub repository grant; credentials stay in the secret store
├── vault/                      private owner data/files managed by Muffin
├── traces/                     retained execution/diagnostic traces
├── sessions/                   session-local/durable session material
├── secrets/                    secret-store backing material where applicable
├── undo/                       pre-effect undo snapshots, grouped by turn
├── checkpoints/                shadow-git tree checkpoints of the workspace, one per workspace
├── incarnations/               one locked file per live process holding a claim (ADR-0094)
└── gateway.stopped             deliberate-stop semaphore for supervision
```

This tree is a **semantic orientation**, not a second path registry. When code
adds/removes/renames a path, update this document only if the semantic layout or
ownership contract changed; do not hand-copy every internal cache/temp file.

## 3. Ownership classes

### A. Sealed authority — `rot/`

Contains rules the running agent must not be able to silently loosen: identity,
policy/budget/egress or other Root-of-Trust material defined by the current RoT
code. Runtime write paths must obey the ratchet/reseal design rather than editing
these files as ordinary configuration.

**Diagnostic rule:** inspect hashes/verification/declared policy before contents
when possible. A divergent RoT is itself evidence.

### B. Owner configuration — `config.json`

Human-readable, schema-validated configuration for provider/model/surfaces and
other installation choices that are *not* Root-of-Trust rails. Exact fields and
migration semantics belong to `core/config/config.ts`.

**Diagnostic rule:** parse through Muffin's loader/doctor where possible instead
of assuming a field means what its name suggests. Do not paste secret values into
research artifacts.

### C. Canonical durable state — `muffin.db`

The database is live evidence, not repository truth. It may contain turns,
memories, jobs, approvals, spend and other private operational state.

For dogfood analysis:

- prefer aggregate/count/shape evidence before raw content;
- record the build/commit and a database snapshot hash when conclusions depend
  on a copied snapshot;
- quote the minimum private content necessary and redact when writing durable
  research;
- never “fix” a runtime symptom by mutating the owner's database from a research
  session unless the owner explicitly chose a migration/repair path.

### D. Private content — `vault/`, memory-bearing DB/session material

Treat as owner data, not as convenient test fixtures. Reading it can change the
security/privacy character of a turn even when the read is local.

A coding agent should inspect only what is required to falsify its current claim.

### E. Secrets — `secrets/` and external secret backends

Secret contents are never normal diagnostic context. Prefer presence, reference,
backend health and permission checks. A system that requires showing the model a
secret in order to prove the secret system works is designed incorrectly.

`secrets/terminal-work-artifact-receipts/` shares this read boundary. The local
owner can register or replace a receipt for one file from a completed terminal
Work and read it with the original Work and session identifiers. The Work row
holds a fingerprint of its original workspace, and the receipt holds the
selected relative path, byte count and digest at recording time. Readback reports
whether the current file matches, differs, or could not be checked. It compares
the file at the recorded path through an opened, verified workspace directory
on Linux x64 or arm64 with system Python 3, procfs, and kernel `openat2`.
If that bound open is unavailable, readback reports that the file could not be
checked and still displays the historical receipt.
The same terminal command accepts `--tail-bytes <n>` for up to 4096 final bytes.
It returns base64 JSON only after the entire file matches the recorded receipt.
The user workspace remains the backing for the recorded version. If the file
changes or disappears, the tail read fails with no payload.
The terminal keeps the receipt and comparison outside provider context,
conversation history and shared memory.

A private CLI Work can also retain a single long MCP text result in the same
private directory, independently of the file receipt. The producer saves the
original UTF-8 text once, before projection, when it exceeds 8000 UTF-16 code units,
fits in 32 KiB, and passes whole-text redaction unchanged. It skips errors,
structured results and multiple blocks. A failed write leaves the model's
projection unchanged. The private snapshot can remain on disk if the turn
later fails, but readback requires a completed Work and exactly one successful
tier-3 MCP call with matching provenance, size and SHA-256. The terminal command
`muffin effects --artifacts --turn <id> --session <id> --mcp --tail-bytes <n>`
returns up to 4096 bytes as base64 JSON. Treat the decoded bytes as untrusted.

### F. Operational evidence — `traces/`, gateway claim/state, sessions

These answer “what actually happened?” and are often more valuable than prose
when debugging loops, approvals, memory injection, provider calls or crashes.
Keep retention and privacy boundaries explicit.

`incarnations/` is the exception in this class: it is not evidence of the past
but of the present. Each file is held locked by the process that created it, and
a claim in `muffin.db` is alive exactly while its incarnation's lock is held
(ADR-0094). Never back it up, copy it or open it outside SQLite: a file whose
lock is free is a dead process, and a process that opens its own file with plain
file APIs silently drops its lock. The files of dead processes are swept by the
next process that claims something.

The gateway claim is one row, `gateway_lock`, created by `core/gateway/lock.ts`.
That file is the schema. The columns on the current `dev` row are:

| Column | Role |
|---|---|
| `id` | Always 1. One claim per home. |
| `pid` | Process that last acquired the row. Not liveness (ADR-0094). |
| `taken_at` | Last successful beat. A heartbeat, not uptime. |
| `since` | When this process acquired. Must not move on a beat. |
| `status` | What the holder is doing, for `muffin gateway status` and `doctor`. |
| `holder_id` | Fencing token for this acquisition (ADR-0035, amendment 3). |
| `exited_at` | When the gateway completed its drain (ADR-0106 slice 1). Written with `pid = NULL` in the same token-fenced update. |
| `exit_reason` | Why the recorded departure happened (`SIGTERM`, `lock`, …). `doctor` reads it from a released row. |

[ADR-0106](../decisions/0106-il-gateway-e-un-ruolo.md) still adds `mode`
(`persistent` or `ephemeral`, slice 2) and `supervisor` (`systemd`, `launchd`,
`docker`, `external`, or `none`, slice 4). Those two are not in the schema
until their slices migrate them. A re-acquire after an
expired lease mints a new `holder_id` (`mintHolderId`, not `GatewayLock.claim`)
and moves `taken_at`. It does not move `since`, and it does not revive the old
token. An incarnation that is still locked does not by itself mean the holder
is making progress. Exit 2 is a held incarnation, a heartbeat older than
`WATCHDOG_SEC` by the age `heldBy` computes, and a status other than
`drenaggio`. Entering drain publishes that status with one short update
before the wait and before release: `UPDATE gateway_lock SET status =
'drenaggio' WHERE id = 1 AND holder_id = <this instance's token>`. The
update leaves `taken_at` where it is and does not consult `heldBy`.
`changes === 0` leaves the new holder's status unchanged. A drain longer
than `WATCHDOG_SEC` is not exit 2. `taken_at` is not the systemd watchdog
ping. A future `taken_at` is the same age `heldBy` already computes as
negative on `dev`; ADR-0106 does not introduce it. The root fix is option
E, a separate CRITICAL amendment to ADR-0094 (nullable `beat_boot` and
`beat_mono_ms`; `heldBy` and `refresh` compare `process.hrtime` within the
same boot; old rows keep today's rule; wall clock for display only),
decided and scheduled after slices 1–3 and before slice 4. That amendment
is not written here. `beat_boot` and `beat_mono_ms` are not columns of this
schema. A tolerance on a future timestamp is rejected. Until the amendment,
`doctor` flags a future `taken_at` and `muffin gateway unlock --confirm`
releases the row. ADR-0094 still calls that process alive until the hard
horizon.

### G. Replaceable assets — `models/`, copied defaults/persona

These are machine/install assets, not canonical personal knowledge. Their loss
may degrade a capability but should not silently redefine identity, memory or
security policy.

### H. Effect recovery — `undo/`

Undo snapshots are safety-critical evidence tied to an effect/turn. Lifecycle,
retention and cleanup must not be treated like generic cache housekeeping.

`checkpoints/<workspace-id>/` is the same kind of evidence for effects the
per-file journal cannot name — chiefly shell commands. It is a git repository
whose `GIT_DIR` lives here and whose work tree is the workspace (hooks, system
and global config, and `.gitattributes` filters are switched off for every
invocation; the owner's own `.git` is never read or written). One checkpoint
before the first workspace effect of a turn and one before each writing command;
files over 5 MiB and `node_modules` are not covered, a workspace over
100,000 files or 1 GiB is not checkpointed at all, and turns are forgotten after
30 days or beyond the newest 300. Restored by `muffin undo` / `/annulla`.
For an embedded Git repository with a checked-out commit, the parent shadow
tree can record a gitlink (the commit ID). The nested directory is recorded as
omitted, so the parent checkpoint supplies no copy of its tracked or untracked
files. A successful undo of the parent checkpoint only establishes recovery
of the reported paths. Nested file edits require a separate before-image, such
as an entry from the per-file journal.
An undo refuses to overwrite a path omitted from the safety checkpoint.
For paths covered by the shadow tree, undo and redo use that tree's before-image.
The per-file journal supplies paths outside shadow coverage. If a journaled
path changes coverage between the original and safety checkpoints, undo stops
before modifying either set of files.
Operations on a workspace's shadow repository serialize across gateway and CLI
processes, including checkpoint capture, preview and retention.
Undo and redo also serialize across the Home from candidate selection through
completion, including the per-file journal.
If the first workspace effect lacks a shadow checkpoint, later effects cannot
establish a pre-turn shadow state. Per-file undo remains available when the
journal covers the recorded workspace effects.

## 4. Repository ↔ home boundary

What belongs in Git:

- schemas and migrations;
- default templates;
- current architecture/security contracts;
- code that interprets the home;
- redacted/aggregate dogfood evidence when it changes a decision;
- tests/evals for home migration, inspection, backup/restore and policy.

What does **not** belong in Git:

- `muffin.db` from a real owner;
- owner identity/profile/memory;
- API keys/tokens or secret-store bytes;
- private vault/session/trace contents;
- machine-specific PIDs/locks/semaphores as durable project state.

The repository should contain enough semantics and tooling that another agent can
understand a home without committing the home itself.

### Una casa che invecchia riceve lo stesso i default nuovi (03/09/2026)

**Invariante:** un default spedito arriva anche in una casa nata prima che
quel default esistesse, e ciò che l'owner ha scritto non viene mai
sovrascritto.

Fino a questa data non era vero, e non era vero in silenzio. `muffin update`
sposta il **codice**, `runInit` semina una casa **nuova**, e nessuno
riconciliava una casa **esistente** con i default aggiunti dopo la sua
nascita. Misurato sull'installazione dell'owner: il repository spediva due
skill in `defaults/skills/`, il suo `defaults-manifest.json` elencava **un**
file — `persona.md` — e `~/.muffin/skills` non esisteva; quindi
`skillsPromptSection` tornava stringa vuota, il modello non sentiva mai la
parola «skill» e `skill_read` era un tool senza niente da leggere. La suite
era verde: una casa di test la crea `runInit` da zero, e quindi ha già tutto.
Il difetto non era delle skill — qualunque default futuro (una policy, un
template) avrebbe fatto la stessa fine.

La riconciliazione vive in `reconcileDefaults` (`cli/adopt.ts`), gira dentro
`muffin update` sull'albero `defaults/` della release **nuova**, e ha una sola
porta di scrittura: **installa soltanto ciò che manca**. Un file presente non
viene mai sostituito da solo — nemmeno uno mai toccato dall'owner: quello
resta `muffin adopt`, un verbo che si digita. Un file presente e diverso non
si tocca e si dichiara. Dentro `rot/` non si scrive mai: copiare nel sigillo
fa divergere l'hash e manda l'installazione in safe mode, quindi lì il
percorso resta `muffin init`, che copia e risigilla nello stesso giro.
`muffin doctor` lo dice comunque, per chi non ha ancora aggiornato.

Su una casa antecedente al registro, «mai installato» e «installato e poi
modificato» si distinguono **solo** quando il file è assente: lì non c'è
ambiguità e non c'è niente da perdere. Per un file presente decide la regola 2
di `core/config/defaults-drift.ts` (la storia Git), e quando neanche quella sa
rispondere la direzione sicura è non toccare.

## 5. Agent diagnostic workflow

When work depends on the installed agent:

1. identify the exact home (`MUFFIN_HOME` or default);
2. run/read `muffin doctor` and gateway/build inspection first;
3. establish which build produced the observed state;
4. inspect only the relevant state class (config, DB rows, trace, process, RoT);
5. correlate runtime evidence with the production code path on the same/current
   commit;
6. record only durable, privacy-safe evidence in `docs/evidence/`;
7. propose a repair in code/migration/tooling rather than an undocumented manual
   edit whenever the defect can recur.

A copied `muffin.db` is a snapshot. A running home can change while inspected.
State conclusions must name which one they refer to.

## 6. Design pressure for future primitives

New persistent subsystems must declare where they live and why. In particular,
future background-task/service support should not hide process ownership in shell
side effects. A durable process/service primitive needs an inspectable registry
or supervisor representation with owner/task origin, identity, logs, health,
restart policy, cancellation and cleanup semantics.

Likewise, future memory/person-model work should keep installation-private state
in the home while keeping schemas, promotion rules, evals and semantic contracts
in the repository.

## 7. A home is healthy when it is explainable

The target is not aesthetic folder purity. It is that an owner or fresh agent can
answer:

- what is canonical versus derived/replaceable;
- what the running agent may write;
- what is sealed against it;
- what contains private data or secrets;
- what is safe to delete/rebuild;
- what needs backup/restore guarantees;
- what evidence explains a runtime failure;
- which repository code interprets each class.

When a new directory cannot answer those questions, its design is incomplete.
