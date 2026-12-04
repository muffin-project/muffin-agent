# Start a trimmed history window at a request

The compiled REPL on `dev@c9c63150` replayed two assistant fragments after the history window dropped their preceding user message. The same persisted history included a raw tool result, which the existing spoken-history filter excluded. The context assembler and taint calculation already share the selected rows.

| Candidate | Trade-off |
| --- | --- |
| Advance to the next user message after the existing step | Keeps the message ceiling and the steady cutoff between steps. May omit a few more rows from the prompt. |
| Expand backward to include the previous user message | Keeps more history, but a single long exchange can exceed the ceiling. A conditional backward boundary may also move inside a cache step. |
| Count only user messages or start summarizing immediately | A turn count alone leaves assistant volume unbounded. A model summary introduces a separate accuracy and provenance problem before A5. |

Advance to the next user message only when the current history limit triggers a cut. A continuation or a correction can itself be user input, so identifying the cutoff by execution ID could discard fresh owner text. If the remaining legacy rows contain only assistant messages, the window is empty. The transcript remains the durable record, and this change affects only its prompt projection.

The compiled test places a nominal step within an assistant reply, retains a subsequent tier-2 exchange, and starts two turns within the same step. Both requests must exclude the orphaned tier-3 fragments and the raw tool result. Both must retain the tier-2 exchange and report its ceiling. The fixture checks that the original transcript bytes are still present.

The current assembler also omits elapsed calendar days between retained requests. A daily separator at a retained user message gives the model an explicit date without rewriting earlier messages or using the current clock. Dating every row would repeat the same information across the prefix. A relative label based on the current time would move with each request and across restarts. Use the runtime's existing conversation time zone rule so a group sees UTC and never derives the owner's local calendar. A same-day inactivity threshold belongs to the later compaction policy.

[Hermes context compression](https://hermes-agent.nousresearch.com/docs/developer-guide/context-compression-and-caching) · [Anthropic context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)
