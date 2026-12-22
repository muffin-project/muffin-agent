# Bounded local MCP discovery · 2026-12-22

## Observation before implementation

Starting the gateway, a local REPL or a one-shot command calls `attachMcp`.
Registration waits for `buildMcpTools` to connect the approved stdio programs
in order and verify each tool definition before exposing any of them. The
registry belongs to the selected Home. An MCP process receives the arguments
and environment configured by the operator. It is trusted to run locally,
but protocol replies are untrusted (ADR-0048, ADR-0058 and ADR-0074).

At dev `bcaa09f4`, `connectServer` passes the registry entry alone. Its
credential lookup defaults to the ambient Home. It sets stderr to a pipe
with no consumer. If discovery throws after connecting, no connection object
is returned to the caller for cleanup. An MCP protocol error goes straight
to startup output or the terminal. The CLI ignores a name after
`mcp list --verify` and starts every registered program.

The installed TypeScript SDK 2.3.0 already aggregates pages (64 by default),
with a default request timeout of 60 seconds per request. A long discovery
can still stall later services. The SDK's stdio transport provides the close
sequence. Replacing it with independent process management would duplicate
ownership.

| Alternative | Benefit | Cost |
| --- | --- | --- |
| Keep the SDK per-request timeout | No local policy | A slow sequence of valid pages delays all later connections. A rejected list can leak a child. |
| Start everything concurrently | Low latency on a healthy machine | Bursts of processes. The same total wait until all settle. No fix for lost cleanup or untrusted errors. |
| Bound each startup through discovery, release on failure, and allow checking only one server | A caller gets a complete inventory or a local reason. Subsequent programs can still connect. | Very slow programs may need preparation outside the gateway. A full pass still scales with the number of registered servers. |

Choose the last option. Apply a single 30-second budget per program to
startup and discovery only. Keep the existing SDK shutdown grace period
separate. Explicitly pass the registry Home through the credential sink.
Discard stderr at the transport, and present fixed diagnostics for discovery
failures. Only complete, validated tool definitions may reach approval.
Tool execution, side-effect retries, remote MCP, grant scopes, approval rules
and Event Intelligence storage stay outside this change.

## Pagination and startup checks

A synthetic peer returned the same page twice with the same nonterminal
cursor. The SDK's aggregate `listTools()` (2.3.0, `_listAllPages`) stopped
early and removed `nextCursor`. The CLI approved a partial list and later
reported matching pins. Checking for duplicates in the aggregate was too
late. A matching prefix cannot establish what else the server offers.

Read each page through the SDK's typed `request` method and the negotiated
codec. Treat cursors as opaque, including the empty string. Fail on repeated
cursors, duplicate names, or a request for a 65th page. A peer that advertises
only events still has a valid empty tool inventory. Supplying the original
descriptor to `callTool` preserves SDK validation of structured output even
though the page requests bypass its aggregate cache. This is stdio only.

The registry uses a Zod record, which drops a key named `__proto__`. An
unchanged three-tool peer could get two pins and fail its next check.
Reject the entire inventory before printing or replacing an approval.
If processing a schema fails during verification, close just that connection
and continue. In particular, a malformed listing must never turn an Event
Intelligence legacy-store refusal into a warning and let the gateway start.

## Peer evidence

- [Hermes](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/features/mcp.md)
  (blob `2a2b945c07`) bounds the handshake separately and documents the
  failure cost of starting many child processes at once.
- [OpenClaw](https://github.com/openclaw/openclaw/blob/main/src/agents/mcp-client-lifecycle.ts)
  (blob `0afacc9c7f`) combines an external deadline with protocol cancellation
  and explicit shutdown. A rejected promise alone cannot stop a child.
- [Codex](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/rmcp_client.rs)
  (blob `9dfa90bb35`) separates the 30-second startup budget from tool calls.
- [Claude Code](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
  (blob `cbea44ba48`) records stale tools after a truncated list and calls
  hanging after an invalid reply. A partial listing cannot be reported as
  a successful audit.
- [MCP lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
  defines cancellation, a maximum time despite progress and orderly
  shutdown over stdio.

## Disproof

A fixture that fails discovery must release the transport and keep its error
text out of the report. A server that writes a large diagnostic before
initialization must still work. A silent or slowly paginating server must
time out without publishing partial tools. Inspecting one named server must
start only that server and resolve its credentials in the selected Home.
A model or an offline status query must never initiate these checks.
Exercise a cyclic listing against both a new registration and an existing
matching prefix. Verify that neither the tools nor an event session are
attached, the pins remain unchanged and a healthy sibling still works.
Use disposable Homes and local synthetic stdio peers only.
