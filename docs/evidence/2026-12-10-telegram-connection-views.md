# Open connection views in the paired Telegram DM

On dev `167d6669`, the Telegram command menu publishes the shared control list. The owner can already ask for reads through configured GitHub and Gmail adapters. There is no owner-facing connection view. The compiled fixture expects a native entry and a card reached from either the entry or a conversational request.

| Approach | Decision |
|---|---|
| Recognize connection phrases at ingress | Rejected. A phrase list cannot cover paraphrases and would create a second natural-language routing policy. |
| Reuse capability search or the work-message text tool | Use the existing tool loop and reply policy. Search only loads tool schemas, and a work message is model-written text. Neither can produce a fixed navigation target and native keyboard on its own. |
| Add a registered navigation tool with a fixed view and provider enum | Chosen. The surface resolves status on demand through the existing offline readers. Telegram command, button and tool share one renderer. There is no authentication route or external link to offer in this slice. |

[Telegram scopes native commands to a chat](https://core.telegram.org/bots/api#botcommandscopechat). [OpenClaw](https://docs.openclaw.ai/gateway/config-channels/commands) and [Hermes](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/messaging/telegram.md#command-menu-priority-and-cap-optional) separate native command publication from dispatch. [JSON Schema enum](https://json-schema.org/understanding-json-schema/reference/enum) bounds destinations. [MCP elicitation](https://ts.sdk.modelcontextprotocol.io/v2/servers/elicitation) separates choices collected by the host from URL interactions. The navigation tool has no arbitrary text or URL parameter and its result contains no account data.

The surface uses its live paired-owner binding to gate each card and the reply policy for model-initiated delivery. The connector lane retains ownership of consent, credential storage, account verification and revocation. This view reflects local readiness only. A configured read grant is not evidence of provider authorization.

The compiled fixture uses two enumerated services, fake inference, a fake Bot API, disposable Homes and no real accounts. A different owner or chat must receive no card even when the update carries a known navigation callback. Native clients and model interpretation with live inference remain separate checks.
