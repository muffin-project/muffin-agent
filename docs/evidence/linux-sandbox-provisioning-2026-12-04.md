# Hosted Linux sandbox provisioning, 2026-12-04

[#1062](https://github.com/muffin-project/muffin-agent/pull/1062) removed the
distro-package purge. [#1161](https://github.com/muffin-project/muffin-agent/pull/1161)
subsequently added download retries, pinned the Ubuntu release and seeded the npm
cache. Its November–December 1 audit reported an average of 33 s and a maximum
of 145 s for prerequisites. This follow-up for
[#965](https://github.com/muffin-project/muffin-agent/issues/965) measures the
residual spread on December 4 and checks it against a same-image comparison from
December 1.

## December 4 baseline

The eight most recent completed `pull_request` runs of `verifica` visible at the
19:53 UTC snapshot all used runner image `ubuntu-26.04` build `20261129.15.1`.
Every `verifica` job restored the same npm cache, fetched apt indexes and packages,
and built and installed the verified upstream bubblewrap 0.13.0. Prerequisites
took **15–37 s, median 17 s**. The AppArmor step completed within the same API
timestamp second as its start in each job. All eight passed the positive probe
and the Git-hook fail-closed check.

| `verifica` run and job | Prerequisites | Acceptance suite per shard |
| --- | ---: | --- |
| [47409893208 / 145310412000](https://github.com/muffin-project/muffin-agent/actions/runs/47409893208/job/145310412000) | 17 s | Skipped |
| [47408873625 / 145306899401](https://github.com/muffin-project/muffin-agent/actions/runs/47408873625/job/145306899401) | 16 s | 5m13s–7m33s |
| [47406127928 / 145297179272](https://github.com/muffin-project/muffin-agent/actions/runs/47406127928/job/145297179272) | 32 s | 4m18s–7m21s |
| [47405168472 / 145293822612](https://github.com/muffin-project/muffin-agent/actions/runs/47405168472/job/145293822612) | 16 s | Skipped |
| [47404847798 / 145292818546](https://github.com/muffin-project/muffin-agent/actions/runs/47404847798/job/145292818546) | 19 s | Skipped |
| [47400626648 / 145278068156](https://github.com/muffin-project/muffin-agent/actions/runs/47400626648/job/145278068156) | 37 s | 5m53s–10m51s |
| [47400452432 / 145277392235](https://github.com/muffin-project/muffin-agent/actions/runs/47400452432/job/145277392235) | 15 s | Skipped |
| [47399127622 / 145272781246](https://github.com/muffin-project/muffin-agent/actions/runs/47399127622/job/145272781246) | 17 s | 4m00s–7m17s |

The npm cache was warm while sandbox provisioning ran afresh in each job. The
workflow restores the npm cache only. The logs show fresh apt fetches and a
bubblewrap build each time. An npm hit, a fast mirror response or a GitHub retry
cannot establish a warm sandbox setup measurement.

## Historical comparison

On December 1, the three purge attempts on #1054 and both jobs on the #1062 PR
head used `ubuntu-26.04` build `20261122.9.1` and restored the same npm cache key.
The three purge runs failed in the Firefox snap prerequisite. With the package
retained, the acceptance job spent 57 s fetching apt indexes and 17 s fetching
packages. The same fetches each reported under one second in `verifica`. The
two jobs ran at different times and on different hosted runners, so the 85 s
setup spread is an observation, with no controlled estimate of the purge's
effect on successful-run time.

| Run, attempt and job | Prerequisites | Acceptance suite |
| --- | ---: | --- |
| [46721353620 / 1 / 142907572784](https://github.com/muffin-project/muffin-agent/actions/runs/46721353620/job/142907572784), purge | 1m28s, failed | Skipped |
| [46721353620 / 2 / 142909629172](https://github.com/muffin-project/muffin-agent/actions/runs/46721353620/job/142909629172), purge | 4m14s, failed | Skipped |
| [46721353620 / 3 / 142913468143](https://github.com/muffin-project/muffin-agent/actions/runs/46721353620/job/142913468143), purge | 10m38s, failed | Skipped |
| [46725502111 / 1 / 142922464674](https://github.com/muffin-project/muffin-agent/actions/runs/46725502111/job/142922464674), retained, `verifica` | 19 s | Separate job |
| [46725502111 / 1 / 142926600988](https://github.com/muffin-project/muffin-agent/actions/runs/46725502111/job/142926600988), retained, `accettazione` | 1m44s | 12m05s, passed |

The two #1062 logs show `muffin-bwrap` attached to `/usr/local/bin/bwrap` and a
passing positive probe. The `verifica` job also passed the Git-hook fail-closed
check. The attachment log gives the installed path. The probe runs `bwrap` via
the job PATH and does not emit the resolved executable path. The #1062 review
checked that `/usr/local/bin` precedes `/usr/bin` on that PATH.

The original #965 example, run `44797260467`, spent 6m09s in setup and 13m39s in
the acceptance step before cancellation in [attempt 1](https://github.com/muffin-project/muffin-agent/actions/runs/44797260467/job/136503496493).
[Attempt 2](https://github.com/muffin-project/muffin-agent/actions/runs/44797260467/job/136514998834)
spent 1m09s in setup and 10m16s in the passing suite. Both restored the same npm
key, but the hosted image changed from `20261111.196.1` to `20261116.202.1`.

## Reproduce from existing runs

For each run and attempt, read the public API endpoint
`https://api.github.com/repos/muffin-project/muffin-agent/actions/runs/<run>/attempts/<attempt>/jobs`.
In each listed job, subtract step `started_at` from `completed_at` for the Linux
prerequisites step and record its `conclusion`. Use the same fields for the
acceptance suite step. On December 4, take the range across the three shard
jobs when they run. The shard range measures suite steps only. The older runs
used one acceptance job. Check the job logs for runner image version, npm cache
restore, apt fetch timings, verified installation, profile attachment and probe
result. These observations use existing hosted runs and support treating #1062
as the purge fix. The current sample measures residual setup time and leaves the
warm sandbox cost unmeasured.
