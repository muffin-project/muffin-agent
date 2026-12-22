# Routines and what happened lately

A routine (a scheduled job) runs without a conversation, so the memory recall
that normally brings back relevant facts has only the routine's goal to go on.
Something important that happened yesterday would not reach it. To close that
gap, a routine that writes only to you receives a short, dated list of the
important things that happened lately, whatever the goal says. The model reads
the dates and decides what to do with it; Muffin applies no tone rule.

It is on by default and needs no setup. Everything below is optional.

## What it is

- Facts Muffin stored as important (importance 2: «heavy», or 1: «notable»)
  that came from you or from low-risk sources (trust tier 0 or 1). Facts
  that came from the web or other untrusted sources (tier 2 or 3) are never
  included.
- Only for scheduled routines whose destination is provably you: the terminal,
  or your own Telegram chat. A routine that posts to a group, a topic, another
  chat, or a connector Muffin cannot place gets nothing from your private
  memory, and its ordinary recall of your memory is skipped too.
- Interactive conversations are unchanged.

When a recurring routine runs privately for you, Muffin can also include its
creation date. A short excerpt of the verified opening text from the creation
turn is available when that turn's recorded private destination matches the
routine's current destination. This helps the model distinguish an explicit
reminder, which it should deliver, from an optional ritual, which can adapt to
the day. When the wording or the original destination cannot be verified,
Muffin uses the scheduled task and its creation date.

## One lesson per local day

For a lesson that expires at the end of the day, ask “Send one lesson each
day at 10:30 in Rome. Skip lessons from earlier days.” The recurring schedule
tool has an optional `once_per_local_day` setting. The equivalent command is

```sh
muffin jobs add --cron '30 10 * * *' --tz Europe/Rome --once-per-local-day "Send today's lesson"
```

Check the choice with `muffin jobs list`. It applies to this recurring goal
only. Existing jobs and ordinary reminders keep their usual catch-up.

- If Muffin restarts on Monday at 10:15, Sunday's missed lesson expires.
  Monday's lesson is still due at 10:30. A restart at 10:45 can still deliver
  Monday's lesson. The job's time zone defines the date, including on days
  when clocks change.
- If the schedule has several slots in a day, the first eligible slot uses
  that day. A job that already started can finish after a wait. A late
  successful answer gets a silent receipt when its date has passed.
  This policy does not suppress questions or faults.
- A daily answer on Telegram or Discord requires the same paired account
  that was active when the run started. If you change accounts, Muffin
  withholds the old answer. The next run uses the job's channel as usual.
- A message whose receipt was lost may already have arrived. Muffin keeps
  that uncertainty in its delivery record and avoids replaying the message.
  If only part of a Telegram message arrived, a same-day retry can send
  the remaining text to the same authorized chat. A remote service can
  still delay delivery.

## Size: `recentEvents`

How many facts enter the block. It is prompt size, not a judgment of what
matters.

```json
{
  "recentEvents": { "charged": 5, "notable": 5 }
}
```

| field | default | meaning |
| --- | --- | --- |
| `charged` | 5 | most recent heavy facts (importance 2) |
| `notable` | 5 | most recent notable facts (importance 1) |

Each field is optional, `0` switches that band off, the maximum is 50. Heavy
facts keep their place however many notable ones are newer.

## Typed signals: `judgment.eventSignals` (off by default)

With a `judgment` provider configured (System One, `judgment.provider`), Muffin
can also attach four estimates to each listed event: routine or singular,
emotional weight, delicate, open thread. They are hints for the model, never
decisions, and the block works without them.

They are **off unless you turn them on**, because this sends data out: for each
listed event, the redacted sentence of the fact and counts of similar earlier
facts go to the judgment provider, a different flow from the approval checks
that `judgment` already covers. Enable it only if you accept that.

```json
{
  "judgment": {
    "provider": "typesafe",
    "apiKeyRef": "secret://typesafe_api_key",
    "eventSignals": true
  }
}
```

Leave `eventSignals` out (or `false`) and nothing leaves the machine for this
feature. If the provider is slow or fails, the routine goes ahead without the
estimates; it is never delayed more than a few seconds.

See `docs/architecture/SECURITY.md` for the exact data flow.
