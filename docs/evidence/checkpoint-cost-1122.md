# Checkpoint cost on synthetic workspaces

[Issue #1122](https://github.com/muffin-project/muffin-agent/issues/1122) asks for
elapsed time and disk use on large workspaces. This Cloud run measures the
existing checkpoint implementation with its default limits.

## Reproduce

From the repository root with Node 22 or newer, Git, and dependencies installed
via `npm ci`, run:

```sh
npm exec -- tsx scripts/benchmark-checkpoint.ts > /tmp/checkpoint-cost.jsonl
```

The harness creates its own temporary directory under the OS temp directory. It
has three fixed cases and three sequential repetitions per case. Each repetition
starts with a newly generated workspace and a fresh sibling checkpoint store.
The largest fixture contains 256 MiB of input. The harness removes each fixture
and its shadow store in `finally`, removes the parent scratch directory and
reports `scratchRemoved: true` after verifying its removal. An abrupt process
termination can leave a `muffin-checkpoint-cost-*` scratch directory.

- **Empty workspace** provides the initialization and fixed overhead baseline.
- **Many files** has 50,000 regular files of 1 KiB each in 200 directories.
- **More bytes** has 256 regular files of 1 MiB each in two directories.

Each payload comes from SHAKE256 seeded by case and file number for deterministic,
unique, poorly compressible content. The one-file edit uses a different seed
and preserves the file size. Timings depend on file layout and compressibility.

## Measurement boundary

The agent's `takeCheckpoint` in [`tool-call.ts`](../../agent/loop/tool-call.ts)
invokes `Checkpointer.before`, which the runtime wires to `makeCheckpointer` and a
`CheckpointStore` in [`runtime.ts`](../../agent/runtime.ts). The harness invokes
that same adapter for `fs.edit`. The timed `before` call includes the SQLite lock
and, when applicable, the workspace scan, real Git staging, tree and snapshot ref,
and manifest update. Fixture setup, edits, inspection and cleanup are untimed.
The phases are:

1. First snapshot with an empty shadow store. This includes store initialization.
2. A second `fs.edit` in the same turn, which reuses the first snapshot.
3. First `fs.edit` in the next turn, with the same files. This stages the workspace
   again and reuses the existing commit for the identical tree.
4. First `fs.edit` in a later turn after rewriting one file. This applies to the
   two non-empty fixtures and creates a new commit.

The harness verifies the fixture file and byte counts, the checkpoint outcome,
commit reuse or creation, the skipped-file count and the number of paths in each
snapshot tree. The JSONL records elapsed wall-clock milliseconds and the shadow
store's file count, logical file bytes, and allocated bytes after each phase.
Allocated bytes sum `lstat.blocks × 512` over files and directories. Each delta
is relative to the preceding phase, starting from zero for the absent store.
These are file-level allocation observations after return. Peak usage, filesystem
metadata outside the store, and durable write latency are outside the measurement.

Fixtures are freshly written, so the page cache may already be warm. Later
samples also follow the tree and disk probes from earlier samples. The reported
cost excludes end-to-end request handling, command execution, undo, retention and
GC. Default coverage limits in this run are 100,000 files, 5 MiB per file and 1 GiB
of eligible content. Cases stay below those limits.

## Cloud run

Measured on 2026-12-04 UTC with `dev` at
`aabe6b69e8386225a3516774268c826b12d932f9`. The machine reported Linux 6.18.64
x86-64, Intel Xeon Platinum 8573C, four available logical CPUs and a cgroup CPU
quota equivalent to four CPUs. The memory limit was 16 GiB. The fixture and
shadow store shared the `/tmp` overlay filesystem (4 KiB blocks, about 29.4 GiB
available at the start). Node was v24.22.3 and Git was 2.56.1.

[Raw run data](checkpoint-cost-1122.jsonl) starts with machine and fixture
metadata and ends with the cleanup check.

Each cell shows the median and range of three observations. Disk growth is the
additional allocated space since the previous phase.

| Fixture | Phase | Wall time, ms (min–max) | Disk growth, KiB (min–max) |
|---|---|---:|---:|
| empty | first | 25.98 (25.85–61.35) | 164 (164–164) |
| empty | same-turn | 0.39 (0.37–0.70) | 0 (0–0) |
| empty | unchanged-next-turn | 17.78 (17.41–19.83) | 8 (8–8) |
| many-files | first | 19,638.30 (6,864.07–21,043.62) | 210,960 (210,952–210,968) |
| many-files | same-turn | 1.18 (0.45–1.61) | 0 (0–0) |
| many-files | unchanged-next-turn | 298.76 (294.73–330.71) | 8 (8–8) |
| many-files | one-file-edited | 363.64 (315.04–382.23) | 32 (32–32) |
| more-bytes | first | 9,967.34 (9,467.51–11,207.20) | 263,992 (263,992–263,996) |
| more-bytes | same-turn | 0.85 (0.51–1.41) | 0 (0–0) |
| more-bytes | unchanged-next-turn | 24.32 (20.32–29.21) | 8 (8–8) |
| more-bytes | one-file-edited | 74.47 (62.05–97.51) | 1,060 (1,060–1,064) |

The first snapshot took 6.86–21.04 s for the 50,000-file fixture and
9.47–11.21 s for the 256 MiB fixture. The 50,000-file snapshot occupied about
206 MiB for 48.8 MiB of input file contents. Allocation rounds many small loose
Git objects to filesystem blocks. The 256 MiB fixture's first snapshot occupied
about 258 MiB. Same-turn reuse added zero measured space. An unchanged new turn
reused the same commit and added 8 KiB for each fixture, but still took about
295–331 ms for the 50,000-file case.

All 33 observations matched their fixture and snapshot expectations. Cleanup
removed all nine trial directories and their parent. These measurements apply to
the disclosed Cloud environment and fixtures. L3 on the test bot was not run.
