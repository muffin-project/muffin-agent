# ADR-0122 — Group intervention judge on addressed turns only; move-private to a fixed owner DM

2026-12-29 · Claim #1315, slices 4a–4c. Builds on ADR-0063 (deterministic
group gate, passive observation off) and the room resolution of #1308.
Slice 4d (spontaneous intervention on unaddressed conversation) is
explicitly **not** decided here.

## Evidence

Before this slice the silence default already existed and was stronger
than the claim: an unaddressed group message opened no turn, called no
model, wrote nothing durable, and its body was sealed away. What did
not exist was any judgment on the exceptions. An addressed message
always produced a full group reply; there was no verdict, no cooldown,
no authorized group → owner-DM path, and no denominator or feedback to
measure intervention by. The proactive gate (`decideProactive`) could
not be reused: it denies tier-2 evidence by construction because it
protects the owner DM from planted content, while a group judge
decides whether to speak in the room starting from third-party
content. Reusing it would either deny everything or weaken the rail.

## Decision

The judge runs only inside an already-addressed group turn (command,
reply to Muffin, or mention — the ADR-0063 gate is unchanged, passive
observation stays off, unaddressed content is never read or retained;
only an aggregate per-room/day ignored counter is kept).

- **Rails are code.** Command and reply are never met with silence.
  Silence is honoured only on a mention, only for an incidental
  mention or an already-answered question. Move-private is honoured
  only for a private topic. Cooldown and hourly caps bound room
  presence; daily caps bound private moves.
- **The model declares, code disposes.** The turn's final reply starts
  with `GROUP_DECISION: speak|silence|move_private <reason>` from a
  closed set. The contract is injected only into an addressed,
  non-job group turn (a routine landing in a group never declares;
  its text still strips the machinery). The verdict settles and
  replaces the text **before** any durable append — session
  transcript, memory episode, checkpoint — so a silence/move body
  persists nowhere. Missing/invalid defaults to speak-brief:
  addressed is consent to answer.
- **Move-private has a fixed destination.** The group receives only
  the ordinary light deflection («quella è roba sua, chiedi a lui») —
  never an announcement of the move. The owner DM chat is
  snapshotted into the journal at verdict time and re-verified at
  send; a pairing changed before the first attempt refuses
  terminally rather than re-aiming the quote at a new owner. A 429
  defers (provably unsent, drained later), a deterministic refusal
  fails terminally, and only ambiguity is `possibly_sent`. The move is journaled with the verdict before any send,
  idempotent per turn, drained after a crash, and carries the room,
  who raised it, and a minimal quote fenced as tier-2 group content.
  The model's body on a move verdict is discarded whole.
- **Every verdict is recorded without content**, with ingress
  denominator counts, reply-length and rate metrics, and owner
  feedback (`group_feedback`, owner-private only) so the threshold is
  measured rather than asserted.

Spontaneous intervention on unaddressed conversation remains a
separate authority and third-party-data decision: per-group opt-in,
declared platform facts, in-memory burst window with zero retention,
shadow mode first. Nothing here pre-authorizes it.

## Consequences

A group turn emits no durable interim preamble and shows no live
text at all until the verdict settles: streaming the forming body
would void silence and move-private. The ingress denominator counts
only after the update's marking, and the bind-lost loser never
counts — the winner's pass owns the count, a crash-after-bind
recovery counts at its own marking. An approval message
already opened in the room remains visible — that residue is named,
not hidden. Thresholds (cooldown, caps) are starting values to be
calibrated against the recorded verdicts and owner feedback, not
findings.
