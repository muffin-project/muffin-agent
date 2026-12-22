# Owner service connections · 2026-12-22

On dev `919c466a`, a paired owner asking how to connect to GitHub or Gmail
gets a local status and a dead end. Calendar already has a browser flow on
the Home. The CLI has separate readers and MCP has a distinct server list.
The owner cannot tell from one place which service needs setup or verification.
In #1276 only a synthetic host enrolls browser providers. Its tests do not
demonstrate enrollment in the installed gateway.

## Challenge before changing the interface (#968)

The path is a private command or a policy-checked `open_view` request, then
the paired-owner check, local readers on the gateway's Home, and a Telegram
card. A more capable model cannot add a missing entry or verify the stored
grant. Provider responses, registry contents and model text are untrusted.
A dashboard must not contact a provider, start a process, invoke a refresh
or grant anything. A configured credential alone cannot prove access.

| Option | Useful property | What can go wrong |
| --- | --- | --- |
| Test every service when opening the menu | Immediate feedback | Launching stdio tools, remote calls and token renewal would be side effects of navigation. An unavailable service could stall the menu. |
| Ask the model to explain the status and collect credentials | Conversational | Sends account data to a provider. The model cannot verify owner consent, control callback provenance or choose an authoritative grant. |
| Reuse the local readers and give each configured service an explicit check | One place to see the next step. Consent and account selection stay with the host. | A saved entry may be stale. Label it unverified until a check actually succeeds. Do not promise that a setup step in another system ran. |

Choose the last option. Let the owner inspect a service, find the actual
setup or repair command and return to check. Keep personal identifiers,
secrets, command lines from the registry and raw errors out of Telegram and
the model result. Local removal and provider revocation are different actions.

- [Hermes MCP management](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/user-guide/features/mcp.md)
  (blob `2a2b945c07`) separates status, setup cards and authorization. Key
  material stays outside chat. Hosted account removal belongs to its owner UI.
- [OpenClaw MCP](https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp.md)
  (blob `b7ce4ad2e6`) separates local status, an active probe and login.
- [Codex MCP commands](https://github.com/openai/codex/blob/main/codex-rs/cli/src/mcp_cmd.rs)
  (blob `157df07771`) separate listing, authenticating and removing credentials.
- [Claude Code changes](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md)
  (blob `cbea44ba48`) record raw registration error pages shown in the UI,
  re-authentication signing people out and failed upstream revocation.
- [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
  requires issuer-specific tokens. A generic connector is no reason to share
  Google, GitHub or MCP credentials or broaden OAuth scopes.

Falsifiers include showing a healthy state after local revocation, mistaking
a missing credential for success, disclosing a malformed registry or a raw
provider error, starting a server on menu open, or sending private status to
a group. A compiled gateway test must exercise the installed CLI entry point.
Only synthetic peers and disposable Homes, no live authorization or L3 claim.

## Credential changes during a check

Independent review on `22bd610d` found a stale successful Gmail result if
the Home's credential changed while waiting for the response. A selection
revision alone does not capture replacement of a static credential. Compare
the effective credential again in the existing adapter before each dispatch
and before reporting success. Discard stale results after a change. Calendar
also checks the selected OAuth session and a transition from a static
credential to a browser grant. No local check can retract a request the
provider has already received.
