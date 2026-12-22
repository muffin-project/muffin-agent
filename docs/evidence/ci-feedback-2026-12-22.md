# CI and local feedback, 2026-12-22

Follow-up to the [December 4 measurements](linux-sandbox-provisioning-2026-12-04.md)
for [#965](https://github.com/muffin-project/muffin-agent/issues/965).
The three latest completed `ci.yml` runs at 16:18 UTC put the longest test
step on acceptance shard 3 each time. Its lead over the next longest shard
was 269, 543 and 461 seconds. The shard jobs run concurrently.

| Run | Wait | Sandbox | npm ci | Typecheck | Unit suite | Acceptance suites 1 / 2 / 3 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [51090417287](https://github.com/muffin-project/muffin-agent/actions/runs/51090417287) | 6 | 11 | 9 | 11 | 232 | 332 / 477 / 746 |
| [51094098704](https://github.com/muffin-project/muffin-agent/actions/runs/51094098704) | 18 | 31 | 10 | 13 | 237 | 505 / 473 / 1048 |
| [51099134072](https://github.com/muffin-project/muffin-agent/actions/runs/51099134072) | 6 | 17 | 13 | 15 | 298 | 517 / 372 / 978 |

Seconds from the Actions run jobs API. Wait is job creation to start for
`verifica`. Other columns use step completion minus start in that job except
for the last column, which uses each shard's suite step. Sandbox measures the
prerequisite step. The separate AppArmor step rounded to zero seconds.
All three `verifica` logs show Ubuntu 26.04 image `20261214.36.1` and an npm
cache hit matching the lockfile at `258e9dee` (key suffix begins `d741399976e3`).
Each job still installed dependencies and provisioned the sandbox.

In the corresponding time window, extended macOS jobs
[157758016087](https://github.com/muffin-project/muffin-agent/actions/runs/51090231158/job/157758016087),
[157788033038](https://github.com/muffin-project/muffin-agent/actions/runs/51098785346/job/157788033038)
and [157804311966](https://github.com/muffin-project/muffin-agent/actions/runs/51103406118/job/157804311966)
ended after 901, 900 and 902 seconds from creation. All had runner ID zero
and zero steps. Their check annotations report hosted macOS arm64 capacity
constraints and failed runner acquisition. No macOS test time was recorded.

## Local pre-push

Reported hook totals of 200–513 seconds exceed the 180-second local target.
Those reports lack per-step timings and CPU samples, so they cannot establish
local saturation or attribute the delay to any single step.

On a disposable copy of `258e9dee` (Linux, four CPU quota, Node 24.22.3,
TypeScript 5.9.3), add `export const count: number = 1;` in a new file under
`scripts/ci/`. Time `node_modules/.bin/tsc --noEmit`, then repeat twice with
`--incremental --tsBuildInfoFile feedback.tsbuildinfo` starting with no graph.
One sequential sample took **21.11 s full, 19.01 s cold and 3.98 s warm**.
Changing the value to a string yielded TS2322 and exit 2 with both checks
(5.13 s incremental, 18.70 s full). Removing the fixture restored exit 0
in 4.10 s. This measures the typecheck alone. Vitest still selects affected
tests on every changed push. Hosted jobs continue to use a clean typecheck.
