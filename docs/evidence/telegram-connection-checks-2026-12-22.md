# Checking a service from its private card · 2026-12-22

## Gap

On `9b94e539` the installed gateway can show a paired owner where to run
the terminal checks. `open_view` has no authority to perform them. Only
GitHub has an existing controller action for a repository check. It waits
for the network before answering a callback and provides no issued button
on the private card. The owner still needs the computer to tell whether a
configured Gmail profile, selected repository or calendar works.

The boundary is the existing grant plus the human action. The service and
scope come from the installed adapter. A prompt, callback text or fabricated
URL cannot supply the target. An account may change between rendering the
card and pressing it. A long provider response must not block other updates.

| Approach | Benefit | Failure cost |
| --- | --- | --- |
| Automatic check on open | One tap saved | A model can trigger an external request. Stdio starts local programs. |
| A reusable provider verb | Simple wiring | A stale card can check a replacement account. Duplicate callbacks repeat a check. |
| A single-use owner button on a confirmed message | Check only the current selection on a tap | After a restart or timeout the owner must reopen the card. |

Use the last approach. Keep the mapping from a button to an authorized
check in memory only. An incoming callback, including its opaque reference,
may be stored in the durable update inbox. That reference cannot start a
check after the in-memory mapping is consumed, expires or disappears.
Tie a short-lived check to the owner DM, Telegram message receipt and local
selection revision. Consume it before waiting for a provider. Return a
separate private result with a fixed description of exactly what was checked.
A result is a point-in-time observation. Never paint a saved credential green
or put service data into a model turn. Permit only the existing read-only
checks. Setup and removal stay in the CLI. Calendar may renew the existing
consent. Local MCP programs stay terminal-only.

## Evidence considered

The [service comparison](service-connections-2026-12-22.md) records the
sources and incidents. OpenClaw separates local status and live checks.
Hermes separates a card from consent. Claude Code documents the hazard of
showing a provider error page. Codex separates login, inspection and logout.
The [Telegram views review](2026-12-10-telegram-connection-views.md) explains
the private audience and fixed navigation. [Telegram's callback contract](https://core.telegram.org/bots/api#callbackquery)
requires answering queries promptly and warns that the message may have
no button carrying the received data. Use the actual issued reference and
confirmed receipt, never the displayed text.

## Dispatch and confirmation

An earlier adapter accepted reusable Telegram callback names for GitHub
verification and removal even though the built-in menu never issued them.
Those buttons now direct the owner back to the card. The trusted controller
remains available to an in-process host. Browser completion and cancellation
still require the pending request identifier.

The reply must carry a matching private message receipt, including the
original message id for an edit. A plain boolean, a different destination or
a “message is not modified” error cannot confirm a new button. Each service
compares the expected revision with the actual grant it opened before any
credential lookup, renewal or network request. This covers a concurrent CLI
selection between the card's initial check and adapter dispatch.

## Acceptance

Use a compiled gateway, temporary Home and loopback provider. Navigation,
a foreign user, a stale selection, an expired button, a different message
and a repeated tap must make no check. The paired owner's new tap can
return a matching profile, an explicit request to renew consent or a
service failure. The reported state must follow the actual operation and
remain private. No mailbox listing or model request. No live account claim.
