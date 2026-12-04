# Keep turn failures in conversation history

On `dev@d446785a`, the REPL and paired Telegram DM already share a durable session. The synthetic failure scenario on that revision delivered the terminal HTTP 402 notice to Telegram. A later REPL process replayed the notice as an assistant message, even though the engine produced it. An error without an assistant row could leave only the original question in history.

| Option | Trade-off |
| --- | --- |
| Join retained requests to turn outcomes | The existing turn ID binds a transcript row to a fenced lifecycle record. A bounded read can return fixed labels for the same tenant and session without loading provider checkpoints. |
| Append a second outcome record | A self-contained transcript can make replay easier. Muffin already persists the delivery diagnostic separately, so another write would create a crash gap between the two stores. |
| Infer outcomes during model compaction | A summary can preserve long-range continuity, but the model cannot recover execution state that was absent from its input. Compaction can also discard details that only become important later. |

The first option implements the failure-evidence portion of A1. The original request stays in the stepped history window. A dated harness notice follows it when its durable record reports an error, cancellation, or interruption. The existing recovery record still carries the delivery notice. Existing transcript rows remain readable, including diagnostic rows written by older builds. The A1 time separators and turn-aligned cuts, A2 append-only model input, and A4 recall work remain prerequisites for A5.

The acceptance fixture pairs Telegram in a disposable home, induces a terminal failure, handles a group message, and opens a fresh REPL. It checks the provider's actual request and the transcript. The owner follow-up must see the original Telegram request and the dated outcome. The group must see neither. A different Telegram account using the same display name must produce no model turn. The store test also presents foreign IDs to the lookup directly so that leaving out either scope predicate is detectable.

The independent review identified that `host` and `owner` survive a pairing change. The source therefore records the effective owner binding at turn admission. The private Telegram route must agree with that binding, the authenticated principal, and the private reply address. A local-only scope and a paired scope stay distinct. Reading checks the binding again before selecting transcript rows and before sending any scoped checkpoint evidence. An outcome uses its own non-owner provenance so a new lease can retain it while discarding lease-local diagnostics. Earlier transcript rows without proof remain legacy history and cannot produce the new dated evidence. The regression rebinds the disposable bot to a different account and checks that the original request and outcome are absent there.

[OpenClaw compaction](https://docs.openclaw.ai/concepts/compaction) · [Hermes context compression](https://hermes-agent.nousresearch.com/docs/developer-guide/context-compression-and-caching) · [Anthropic context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)
