# Discord message retry identity · 2026-12-22

## Scope and observation

On dev `8ae9f2a6` both direct replies in `connectors/discord/connector.ts`
and addressed deliveries in `connectors/discord/surface.ts` reach
`DiscordApi.sendMessage`. The latter also has an explicit single-attempt
path. The API builds a body containing just the message content.
`DiscordApi.call` can retry a transport error or a 429/5xx response once.
The platform can accept the first POST and lose its response. A second POST
then has no identity linking it to the first one. Identical content is not
sufficient evidence of a retry. The owner might have asked twice.

The existing file upload path has no internal retry. Opening a DM, typing
and looking up the gateway do not create a visible message. This component
of [#916](https://github.com/muffin-project/muffin-agent/issues/916) concerns
the identity of one logical text send during the transport's existing retry.

## Comparison

- [Discord Create Message](https://docs.discord.com/developers/resources/message#create-message)
  (source `f06e995997`) defines a string or integer nonce of at most 25
  characters. With `enforce_nonce` enabled, a duplicate from the same
  author returns the existing message within the last few minutes.
- [OpenClaw](https://github.com/openclaw/openclaw/blob/main/extensions/discord/src/send.message-request.ts)
  (blob `57b501e15b`) generates 12 random bytes in hexadecimal. Its
  [outbound path](https://github.com/openclaw/openclaw/blob/main/extensions/discord/src/send.outbound.ts)
  (`94d70399a7`) distinguishes nonce-protected creates.
- [Hermes](https://github.com/NousResearch/hermes-agent/blob/main/pyproject.toml)
  (`2202bf0475`) pins discord.py for its Discord gateway. The current
  [discord.py send path](https://github.com/Rapptz/discord.py/blob/master/discord/abc.py)
  (`95ccfd67b6`) generates a nonce for a new send and its
  [HTTP layer](https://github.com/Rapptz/discord.py/blob/master/discord/http.py)
  (`eb58b785c2`) requests enforcement. We did not test a Hermes installation.
- [discord.js](https://github.com/discordjs/discord.js/blob/main/packages/discord.js/src/structures/MessagePayload.js)
  (`48f201b506`) also builds one message payload with optional automatic
  nonce generation and enforcement.

| Choice | Outcome | Limit |
| --- | --- | --- |
| Deduplicate by text or channel | Might suppress a repeat | Loses legitimate identical replies and identical parts of a long reply |
| Reuse one random identity for the same POST | Lets Discord return its prior receipt immediately after a lost response | The service window is short |
| Record a durable outbox and change the handling of uncertain delivery | Can govern recovery across restarts | Changes durable state and the owner's delivery policy |

Choose the second option. Generate a fresh identity for each logical text
message, outside the retry loop. Leave attempts, timing and terminal outcome
unchanged. No dependency, new credential, persistent identifier or message
content is needed to derive the nonce.

## Falsifier

Use the real Discord adapter against a disposable loopback HTTP peer. Have it
record one create and drop the socket before returning the receipt. A retry
must return the same message and create nothing new. A new send of identical
text must create a different message, including multipart deliveries. Exercise
rate limiting and the single-attempt path separately. Removing enforcement or
generating the nonce inside the retry loop must break the lost-response case.

This cannot establish live Discord behavior, deduplication after the provider
window or safety across process restarts. Terminal uncertainty and the
owner-visible recovery policy remain open under #916.
