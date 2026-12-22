# Daily routine recovery after downtime

The restart defect in [#1091](https://github.com/muffin-project/muffin-agent/issues/1091)
was first reproduced on `92fc8bb4` (CRITICAL, restart and duplicate work).
The Discord follow-up uses `fde404bb` on dev `41eeeeeb`. The broader personal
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
   pending-reply scan excludes such receipts. The daily policy does not
   suppress questions or faults.
4. Telegram's owner chat, explicit chat and topic use the existing part
   journal. A daily answer uses one HTTP attempt per part claim. A retry or
   fallback goes through the journal again and checks the original date.
   For the terminal, Discord owner DM and explicit Discord channel, the
   surface claims the bound Work once before the first write. Discord
   resolves the DM and rechecks the binding before and after the claim.
   Each part checks the date and requires a message ID for the resolved
   channel.
   A missing acknowledgement stops the remaining parts. The Work stays
   `possibly_sent` until the whole answer is acknowledged. A crash
   between claim and output can leave no visible message. SQLite cannot
   commit atomically with stdout or HTTP.
   The answer remains recoverable without automatic replay.

## Reproduction and checks

Run `npm run build` and then
`npm run test:acceptance -- evals/acceptance/scenarios/routine-local-day.accept.ts`.
Each case boots the real binary in a disposable `.muffin` Home. Only the
child's clock is offset. The provider, Telegram Bot API and Discord REST transport are local fakes.

| Fault or control | Observation |
| --- | --- |
| Chat creates a Rome 10:30 lesson, gateway offline on Sunday, boots Monday 10:15, 10:30, 10:45 | Before the change two identical Italian lessons reached the fake API. With the policy, only the ordinary overdue reminder starts at 10:15. At 10:30 the lesson and the regular reminder arrive. |
| Sunday Work calls `wait`, gateway restarts, then the Work resumes before or after Monday's slot | Before the delivery check, both orders sent an extra Sunday reply. The expired answer now stays silent in both orders. The control without the policy still sends both. Two bound IDs, one wait and three provider calls in each case. |
| Kill after binding, or after a finished answer before dispatch | The first case starts no expired Work. The second keeps the answer and records silence. Both preserve the binding and Monday's slot. |
| Kill after fake Bot API acceptance but before acknowledgement, directly and after `wait` | Reopening SQLite reconciles `attempting` to `possibly_sent` on the part and Work. No replay and no false silent receipt. |
| Discord DM or explicit channel, connection lost after POST or process killed before acknowledgement | The previous build posted twice. The routine now attempts the message once and retains the uncertain answer after restart. The overdue ordinary reminder still retries a lost connection. |
| Discord reply without a message ID | The previous build reported success. The receipt now stays uncertain. |
| Discord Work resumes after `wait` | The previous build skipped the send. Recovery before the message claim can still send the answer. A restart after the POST cannot replay it. |
| Terminal interrupted before or after output | The same Work stays uncertain once claimed, including after a wait. A crash before the claim leaves the answer eligible. |
| Rome on 28 March and 31 October 2027 | 10:30 local fires on the 23-hour and 25-hour days. |
| Late start, same UTC slot in Kiritimati and Los Angeles, host in Honolulu | The terminal gets the English Monday fixture and a second Telegram address gets the Italian Sunday fixture. Each request contains its own local date and time. |

### Calendar regressions

On `604437ee`, the March 26, 2027 run at 23:30 in Nuuk skipped the next morning.
March 27 has no 23:30, so adding a day at that wall time already reached
March 28. The calendar window now advances from the first instant of the
date. Starting the cron search at the jump to midnight also keeps the
consumed day's missing final hour out of the next day's schedule. The
10:30 slot falls at 12:30 UTC on March 27 and 11:30 UTC on March 28.

On April 4, 2027 in Lord Howe, cron-parser 5.10.0 reached its iteration limit
searching for 10:00 local. The rollback is on the destination date, which
can be a week away for `0 10 * * 0`. After this error, an opted-in job
uses the same parsed fields on a fixed clock to locate the next wall
time. It accepts a future match only after verifying the fractional
rollback and the cron fields in the original zone. Ordinary reminders
keep their existing scheduling path.

The SQLite tests in `core/scheduler/local-day.test.ts` cover creation,
legacy jobs, invalid opt-ins, downtime and repeated or skipped midnight.
In `agent/scheduler-run.test.ts`,
three ticks on the old build all reported `not_recorded` for one settled
Work. The repaired cursor moves to April 3 at 23:30 UTC, the next tick
delivers the overdue ordinary reminder once, and the original receipt stays
unchanged. The compiled scenarios check both zones through the next two
fires with the host time zone set to Honolulu.

### Interrupted wait handoff

The two scheduler writes after a suspension have distinct failure windows.
On `fd0f3ee5`, a failure of `UPDATE OF settled_at ON job_fires` after the
Sunday wait leaves the oldest job due. A restart can then block Monday's
routine and an unrelated reminder until the original wait expires.

| Option | Evidence and risk |
| --- | --- |
| Treat any waiting row as a handoff | A binding and an arbitrary wait lack proof that the scheduler successfully suspended this job. |
| Couple every turn suspension to scheduler settlement | This would put scheduler writes inside the turn store. A failed settlement could then discard the wait, and an existing interrupted handoff would remain stuck. |
| Reconcile a verified wait under the existing cursor lock | The bound scheduler Work and its completed wait already survive the crash. The cursor and missing receipt can commit together while the lane retains the original Work. |

The third option follows the [turn suspension evidence](turno-sospendibile.md)
and ADR-0035 amendment 5. The checkpoint, occurrence and eventual delivery
have separate lifetimes. Recovery reconstructs a missing settlement only
for a released scheduler wait with a matching job, tenant and channel,
pending delivery, a successful wait receipt and no open tool intent.
Other barriers and unverified waits still use the turn lane.

The compiled test timed out waiting for Monday's two sends on `fd0f3ee5`.
After the repair, interrupting either write produced one wait, five distinct
Work IDs, six provider calls and four deliveries across Sunday to Tuesday.
The original Work stayed pending until its deadline, then answered silently.
The SQLite test also fails the cursor update during repair. The receipt
rolls back with it and the subsequent retry uses the suspension timestamp.

A separate boundary check advances Rome's clock by one millisecond between
binding and Work creation. The old runner called the provider on Monday
for Sunday's 23:59 slot. The runner now checks the local date again before
spending. At midnight the next tick expires the unstarted binding, while
one millisecond earlier the Sunday goal still runs.

### Midnight before Work insertion

A bound fire does not yet have a Work. On `29a5fcdb`, the scheduler
checked the day after binding, but another SQLite writer could hold
the lock until Monday. Starting a new Work for Sunday's lesson spent
a model call even though the message was later suppressed.

| Option | Protection and limit |
| --- | --- |
| Check after binding | Avoids some unnecessary work but leaves the wait for the writer outside the check. |
| Check after creating the Work | A running Work and lease already exist. Recovery would need a new cancellation policy. |
| Check inside the opening write transaction | SQLite [BEGIN IMMEDIATE](https://sqlite.org/lang_transaction.html) acquires the writer lock first. As with the existing continuation admission in `TurnStore`, a refusal must leave no new lease. |

Only opted-in goals use the third option. The initial check after binding
still avoids preparation for an already expired slot. The final check
runs after acquiring the writer and preparing the row, before inserting
either a normal Work or the record of a budget refusal. A closed window,
a competing Work or a writer timeout defers the fire. The next tick
recovers existing Work or expires an unstarted occurrence.

On the compiled path from `Scheduler.tick` to `connectSurfaces`, a second
WAL connection held the writer for 500 ms between binding and opening the
Work. The starting clock was 23:59:59.800 on Sunday in Rome. On `463376e0`
the Sunday INSERT ran at 00:00:00.436 and called the fake provider at
00:00:00.462, giving four calls and three messages. After the fix the
Sunday lesson opened no Work. The overdue ordinary reminder and both
Monday jobs produced three calls, three messages and zero remaining due
jobs. Starting at 23:59:55 instead still produced all four calls and
messages.

`agent/scheduler-run.test.ts` uses a competing WAL connection to confirm
the writer lock is held for the date check and available to the provider.
It also checks an in-time capped routine, an expired capped routine,
a timed-out lock and concurrent opens of the same bound Work.

A second lock experiment changed the spending cap to zero before
releasing the writer. With a time check alone the stale decision still
made one model call. The same opening guard now checks that the
occurrence and cap still match. A change defers the decision to the next
tick, which applies the new cap or skips a disabled job.

A separate test steps the clock back one second between Monday's midnight
binding and opening the Work. On `f9ee0d62`, checking only the end of the
day let the model run on Sunday. The opening guard now checks both bounds
of the same local date. The fire keeps its original binding until Monday,
then opens once. This test simulates a clock adjustment independently of
the timezone transitions above.

### Midnight between message attempts

The [scheduled Telegram delivery evidence](scheduled-telegram-delivery-2026-11-09.md)
distinguishes rejection from an unknown effect. A [Bot API rate limit](https://core.telegram.org/bots/api#responseparameters)
can require a delay before another attempt. The original slot may expire
in that delay, while selecting the fallback or while sending earlier parts.

| Option | Evidence and risk |
| --- | --- |
| Check once before the plan | A 23:59 rejection can lead to a new POST on Monday for Sunday. |
| Forbid retries and fallback entirely | A same-day rate limit or formatting rejection would lose a deliverable answer. |
| Apply the original date to every attempt | The existing part journal and guarded transport can retry a definitive rejection on the same day. Partial and ambiguous receipts must survive expiry. |

On `5ca8c56a` the compiled gateway sent Sunday's 23:59 Rome lesson
again on Monday after both a 429 rate limit and a 400 rich rejection.
The fixture moves the child clock forward one minute as the fake sends
the rejection. With the per-attempt check the same two runs each show a
rejected Sunday POST, a silent Sunday fire and one successful Monday
POST for Monday's own lesson.

`cli/surface-routine.test.ts` checks the same-day retry, a recovered
topic's legacy retry, an explicit private chat's partial delivery, a 502,
an unconfirmed 429 and a confirmation received after midnight. An ordinary
reminder can still retry after midnight. The expiry rule does not suppress
questions or faults. In the Discord and Telegram multipart checks, the earlier
build sent the next part after midnight. The fix leaves the partial result
`possibly_sent` with no automatic replay.

### Midnight during a delivery claim

SQLite can [wait for a competing writer](https://sqlite.org/c3ref/busy_timeout.html)
when claiming the Work or the current Telegram part. On `50060495`, a
claim started on Sunday and completed on Monday could therefore start a
new Sunday message on Monday. The first date check preceded a blocking
operation. This is separate from the remote transit time.

| Option | Protection and limit |
| --- | --- |
| Check only before the claim | Handles a retry after a long backoff but misses time spent acquiring the claim itself. |
| Keep the database locked across HTTP | Does not control the clock and can block unrelated jobs or recovery. |
| Check after the claim and before transport | Stops a late start. Only an unexposed claim still held by this attempt can be released. A crash or lost receipt must retain uncertainty. |

The third option rechecks the date after the claim. Telegram also checks
after reading the live private destination, before calling `fetch`. A
local refusal releases only the matching Telegram part by attempt ID.
The terminal and Discord restore their own unstarted Work claim and
record silence in one SQLite transaction. Losing the claim, interrupting
the release or already sending a prefix leaves delivery uncertain.

In `cli/surface-routine.test.ts`, temporary SQLite triggers advance the
clock while claiming a Telegram part, the terminal, a Discord DM or an
explicit Discord channel. All four started late on `50060495`, as did
the separate private destination lookup case. They now produce no message.
The same four claims still send one millisecond before midnight.

A separate run against the compiled surfaces held `BEGIN IMMEDIATE` on
a second connection for 480 ms, starting the Sunday attempt at 23:59:59.800
in Rome. The Telegram plan was already frozen. The calls took 541–573 ms
and all four recorded Sunday as silent. Each sent only the next day's
regular lesson. The check concerns the start of transport. It cannot
control when a remote service receives or displays an in-flight message.

### Revocation during a claim

On `0a284f3d`, a second SQLite connection held the writer for 500 ms.
After 300 ms it changed the owner or disabled the connector in a disposable
Home. Both Discord routes and a Telegram forum topic sent a routine answer
after the owner changed. Disabling the connector also let both Telegram
private destinations send. Private address validation alone could reject
a different owner but missed a disabled bot with the same owner.

The configured destination remains fixed under ADR-0021. Looking up
a different recipient after a change would expose an existing answer.
Checking only before the claim misses revocation while SQLite waits.
Instead, each routine answer checks the connector's effective owner,
enabled state and credential after the claim, then checks the date.
Telegram also checks the configured API endpoint. Repeated checks cannot
recall an in-flight request or make a file read atomic with HTTP.

The compiled rerun used Discord DM and explicit channel, Telegram owner,
another registered private chat and a forum topic. Across those five
routes there were zero message requests after revocation or disablement
and one per unchanged control. The Discord Work claim remains uncertain
on same-day revocation. Telegram can release an unstarted part by attempt
ID. The tests also cover token rotation, a changed endpoint before
fallback, an in-flight send and a confirmed prefix. Reconciliation keeps
these receipts even if the connector may no longer send.

### A new pairing before an existing answer is delivered

On `f9ee0d62`, a compiled gateway fixture created a daily Work with
`makeJobRunner`, settled the fire and restarted the runtime and surfaces
on the same temporary Home. With no Telegram plan yet, the resumed lane
sent the answer to the new account behind the alias. Discord opened the
new owner's DM. An explicit Telegram address for the former owner could
also be treated as a registered third party. An owner answer can contain
private events from `agent/loop/routine-context.ts`.

[ADR-0021](../decisions/0021-surface-model.md) addresses jobs by channel.
[ADR-0035](../decisions/0035-il-gateway-vive.md) binds a fire to one Work.
The [Telegram recovery study](scheduled-telegram-delivery-2026-11-09.md)
and [owner DM study](telegram-dm-owner-boundary-2026-09-14.md) describe
prior art for recording an effect and checking its audience.

| Decision point | Consequence |
| --- | --- |
| Rely solely on Telegram's frozen parts | No evidence before the first plan or for Discord. |
| Fix the owner on the job at registration | Would change which account future occurrences can reach. |
| Resolve the account per Work and check it before delivery | Keeps each generated answer bound to its original pairing. New occurrences still resolve their own channel. |
| Drop every interrupted answer after restart | Loses legitimate same-account recovery of a remaining suffix. |

Use the per-Work check. Both job creation paths retain the existing
channel. At opening, the connected surface supplies the public account ID
in the Work's existing `reply_to`. This field contains no credentials or
token fingerprints. A missing or changed authority blocks new effects for
a daily answer. A legacy row without the field can resume only a Telegram
plan already addressed to the still-paired private chat. A Work opened
without a connected account cannot acquire one retroactively.

`cli/surface-routine.test.ts` exercises the producer and the recovered
`pendingScheduledReply` lane. Rebinding before the first send produces
zero HTTP calls on both connectors. The next fresh occurrence uses the
new pairing. A fake HTTP 400 followed by one accepted Telegram chunk of
4096 characters and a disabled connector left a 404-character suffix.
On restart the original build recorded a failure and lost the warning
about partial delivery. Reconciliation now retains `possibly_sent` with
no further call when the account changed or the connector stayed offline.
Restoring the same account delivers only the remaining 404 characters.
Complete receipts and uncertain legacy attempts still take precedence.

### Two readers of one Telegram plan

Two compiled processes shared an answered Work and a fake Bot API that
rejected rich messages with HTTP 400. On `0a284f3d`, the first reader
paused after observing a pending rich part. The other process delivered
the fallback. The first reader then claimed the rejected rich part and
sent a second fallback. Pausing instead after observing an empty lease
left an extra pending rich part after the other process had already sent.

The journal now checks for an existing lease plan under the SQLite writer
lock before allocating part indices. A competing plan wins unchanged if
its destination agrees. A partial first plan rolls back. The SQL claim
accepts pending parts and rejected legacy parts. A rich rejection already
published its fallback in the same transaction, so it cannot be claimed
again. Neither operation holds the lock across HTTP. Both process orders
now leave one rejected rich part and one sent legacy part.

### A late Discord lookup after a competing receipt

On `21ea46d3` two compiled runtimes shared a temporary Home and an
answered daily Work. One runtime waited for the Discord DM address.
The other posted one message and recorded `sent` on HTTP 200 or
`possibly_sent` on HTTP 502. A late HTTP 403 for the first lookup
overwrote either receipt with a failure. A successful lookup after
midnight could do the same when the conditional silence write failed.
Both the scheduler and the resumed Work lane reproduced the loss.

Under [ADR-0042](../decisions/0042-un-turno-e-un-record.md), completing a
Work and recording delivery have separate outcomes. A fresh read before
the ordinary final write would still leave a race. Serializing the HTTP
calls would hold up unrelated database writers. Applying one transition
rule to all Work would also change ordinary replies and continuations.

The shared daily delivery path now records an unclaimed refusal only
while that answer remains pending on a non-silent fire. The successful
writer reports the failure once. A competing claim, silence or receipt
causes the other caller to defer without posting a failure or advancing
the cursor. A previously recorded silence is still readable after restart.
The SQLite writer covers the Telegram part check and conditional closure.
A sender with a stale plan checks that the Work remains pending after
claiming a part. All HTTP calls occur outside this transaction.

`cli/surface-routine.test.ts` runs two schedulers or two recovery lanes
with separate connections. It checks both response orders, a genuine
refusal before any send, and two lookups crossing midnight. The compiled
probe also delays the final POST response until after the competing 403.
The winning attempt keeps its receipt in both HTTP cases. When refusal
or expiry wins before the claim, there are zero message POSTs.

In the two-process Telegram check, the first reader paused either before
creating its plan or before claiming the first part. The other process
recorded a refusal with Telegram disabled. Even after re-enabling the
account, the stale reader sent zero requests. Controls with both processes
authorized still produced one rich rejection and one successful fallback.

### A Telegram suffix completed while another reader closes a prefix

On `b4f9e8b3`, a fake Bot API refused a rich answer with HTTP 400, accepted
the first 4,096 characters and refused the last 404 with HTTP 403. The
first reader paused after delivery returned, before recording the Work.
A second reader sent only the remaining 404 characters and recorded
`sent`. The first reader then overwrote that confirmation with
`possibly_sent`. The scheduler also announced the same run twice.
A reader started with Telegram disabled could overwrite a confirmation
the same way after the original account was re-enabled.

Closing the Work immediately on seeing a prefix would prevent the
authorized sender from completing the suffix. A conditional update of
pending Work alone would miss a confirmation already in the parts table
while the Work was still pending. Under ADR-0042 the daily Telegram
answer now checks the parts and writes the Work receipt under the same
SQLite writer lock, after the caller's final await. The lock covers no
HTTP calls. A reader that sees an active suffix defers. A reader that
lost the conditional write skips the announcement and cursor update.

`cli/surface-routine.test.ts` checks both the scheduler and the resumed
Work lane with two runtime connections. The cases include a confirmed
suffix with or without a Work receipt, a request in flight, a disabled
reader, HTTP 502 and a prefix left alone. All preserve the accepted
prefix. A complete journal yields one `sent` write. An unresolved
partial delivery yields one `possibly_sent` write and the scheduler
reports uncertainty once. A compiled check in separate Node processes
repeated both refusal and re-enablement, a lost acknowledgement and a
confirmed suffix before the Work write. Each competing sender attempted
only the last 404 characters.

### Mutation checks and limits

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
