# ADR-0121 — One Telegram keyboard per simultaneously pending approval

2026-12-22 · Clarifies the single-message rule in ADR-0093 §4 for
overlapping questions. Preserves ADR-0111 and ADR-0120.

## Evidence

On `d297a9e5`, two short questions about different actions on the same
resource share one Telegram message. The last keyboard hides the first.
Answering B reveals A while the transcript is alive. In a compiled gateway
with an isolated Home, restarting before the callback left A pending with
no keyboard. Denying B, dropping the wake and interrupting a rate-limited
keyboard edit also left A inaccessible. The durable ledger held the right
decisions in both cases. Changing the model cannot restore lost UI state.

## Decision

Use the existing overflow mechanism when the current message still holds
another unanswered question. Preserve each action, its buttons, its approval
ID and the message ID recorded in the ledger. Resolving one step edits only
its message. Sequential questions still share the active message. Within a live
transcript, a re-ask of the same ID stays on the original segment. After a
restart, #784 still permits a fresh explicit request for a previously
acknowledged question. Do not retry an uncertain post.

When a button wakes a suspended Work during typing cleanup, the approval
barrier can still be present on a runnable Work. Keep the transcript alive
if any approval is still open. Stopping it here removes the remaining keyboard.

[Telegram edits the reply markup of an entire message](https://core.telegram.org/bots/api#editmessagereplymarkup).
[Hermes](https://github.com/NousResearch/hermes-agent/blob/main/plugins/platforms/telegram/adapter.py)
(blob `5ef80e72`) identifies each execution prompt in its buttons.
[OpenClaw](https://github.com/openclaw/openclaw/blob/main/docs/channels/telegram/rich-messages-and-media.md)
(blob `125eb9e4`) calls for complete button markup when editing text.
Rebuilding a single shared keyboard after restart would depend on a
successful edit and a durable mapping from each visible question to a row.
Stored resources alone do not preserve all prompt details. Serializing tool
execution changes behavior outside Telegram.

The cost is an extra message when two approvals overlap. This applies to
new questions. We cannot reconstruct historical shared messages or guarantee
that Telegram removes already answered buttons after a lost edit. Replaying a
button does not create another decision. If the owner cannot identify and
answer each remaining action in either order after restart, revisit this
choice. The live client remains untested.
