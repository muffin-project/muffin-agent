# Daily routine recovery after downtime

Scope of [#1091](https://github.com/muffin-project/muffin-agent/issues/1091)
on `92fc8bb4` (CRITICAL, restart and duplicate work). The broader personal
routine preview and live check remain open.

At 10:15 on Monday in Rome, `Scheduler.tick` selects Sunday's overdue 10:30
job. After delivery, `JobStore.markRan` schedules Monday at 10:30. Both runs
have valid, distinct `(job_id, scheduled_for)` keys. A better prompt cannot
prevent the first model call.

| Option | What it protects | What could go wrong |
| --- | --- | --- |
| Keep catch-up for all jobs | Overdue reminders reach their recipients. | Two runs on Monday despite the daily contract. |
| Skip every overdue fire or apply a fixed deadline | Limits stale work. | A late start can lose today's reminder. An elapsed interval cannot express the local date at both clock changes. |
| Opt in per recurring goal, expire unstarted slots before today's first instant | Keeps the current day's cron slot, existing work identities and default catch-up. | Skipping a bound fire would strand its Work or erase uncertainty. Advancing from the restart time would miss today's already due slot. |

Use the third policy. The job's zone determines the calendar window. Keep
cron-parser responsible for the schedule and the existing fire and delivery
journals responsible for recovery. Do not classify goal text, share state
between recipients, replay a possibly sent message or assume exactly-once
delivery by a remote service.

## Production path

The chat tool `schedule_recurring` and `muffin jobs add` persist the same
optional flag. The additive column defaults to zero on an existing Home.
The opt-in applies only to recurring goals. The job retains its cron, zone,
origin, audience and the normal occurrence key.

1. After ownership checks, `Scheduler.tick` calls `JobStore.prepareDue`.
   An immediate SQLite transaction checks the cursor and the fire binding.
   With no Work, it settles any interrupted claim, advances to today's
   first eligible cron slot or the next scheduled day, and leaves
   `last_run_at` untouched. Existing Work reaches normal recovery.
2. `markRan` consumes the scheduled date and checks the observed cursor.
   The civil-day window is shared with calendar agenda. The date in the
   routine's model context and the dates for recent events use the job's
   zone. The owner's configured zone stays unchanged.
3. A suspended Work has a settled occurrence and a pending answer. The
   scheduler and the turn lane both check the original bound slot before
   delivery in `connectSurfaces`. A recovered Telegram receipt takes
   precedence. A successful answer outside its date uses the existing
   `job_fires.silent` receipt, preserving its settlement time, the Work's
   `answered` outcome and its untouched `pending` delivery field. The
   pending-reply scan excludes such receipts. Owner questions and faults
   remain visible.

## Reproduction and checks

Run `npm run build` and then
`npm run test:acceptance -- evals/acceptance/scenarios/routine-local-day.accept.ts`.
Each case boots the real binary in a disposable `.muffin` Home. Only the
child's clock is offset. The provider and Telegram Bot API are local fakes.

| Fault or control | Observation |
| --- | --- |
| Chat creates a Rome 10:30 lesson, gateway offline on Sunday, boots Monday 10:15, 10:30, 10:45 | Before the change two identical Italian lessons reached the fake API. With the policy, only the ordinary overdue reminder starts at 10:15. At 10:30 the lesson and the regular reminder arrive. |
| Sunday Work calls `wait`, gateway restarts, then the Work resumes before or after Monday's slot | Before the delivery check, both orders sent an extra Sunday reply. The expired answer now stays silent in both orders. The control without the policy still sends both. Two bound IDs, one wait and three provider calls in each case. |
| Kill after binding, or after a finished answer before dispatch | The first case starts no expired Work. The second keeps the answer and records silence. Both preserve the binding and Monday's slot. |
| Kill after fake Bot API acceptance but before acknowledgement, directly and after `wait` | Reopening SQLite reconciles `attempting` to `possibly_sent` on the part and Work. No replay and no false silent receipt. |
| Rome on 28 March and 31 October 2027 | 10:30 local fires on the 23-hour and 25-hour days. |
| Late start, same UTC slot in Kiritimati and Los Angeles, host in Honolulu | The terminal gets the English Monday fixture and a second Telegram address gets the Italian Sunday fixture. Each request contains its own local date and time. |

The store test `core/scheduler/local-day.test.ts` also covers an existing
database, invalid opt-ins, midnight, weekly schedules and a half-hour
rollback. On 4 April 2027 in Lord Howe, cron-parser 5.10.0 reached its
iteration limit searching forward from midnight for `0 10,16 * * *`.
The daily cursor now uses the same parser in reverse from the end of
that date if the forward search hits this limit during a fractional
rollback. Both live advancement and late recovery retain 10:00 local.
Ordinary scheduling still follows the original parser path.

Four one-at-a-time changes to the compiled fixture each turned its check
red. Omitting `prepareDue` started a second Work at 10:15. Removing
`expiredAnswer` sent Sunday's resumed answer. Using the owner's zone lost
the Monday date for Kiritimati. Omitting the recovered Telegram journal
misclassified an uncertain send as silent. The original files were restored
after each check and the binary rebuilt.

This is L1 evidence. It checks the actual context, routing and persisted
outcomes. Scripted model responses cannot establish that a live model will
choose the option or phrase a lesson correctly. A send already on the wire
can arrive late. This change does not alter any live routine or close the
preview and live validation in #1091.

## Prior art

- [cron-parser](https://github.com/harrisiirak/cron-parser#timezone-support)
  supports zoned schedules. [RFC 5545 §3.8.5.3](https://datatracker.ietf.org/doc/html/rfc5545#section-3.8.5.3)
  explains preserving local wall time across zone changes.
- [Kubernetes CronJobs](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/#deadline-for-delayed-job-start)
  separate missed-start policy from schedule identity. A deadline in seconds
  would have different semantics here.
- [OpenClaw #10067](https://github.com/openclaw/openclaw/issues/10067)
  illustrates the cost of skipping the current day's late start.
  [Hermes scheduled tasks](https://hermesagent.com/docs/user-guide/features/cron)
  distinguish unfinished fires from unstarted slots and retain ambiguous sends.
