# GitHub read capability, 2026-12-03

The clean `dev` base was `8054b53ca90a8901529d8dd2b384f8b9c04dc9d3`.
At that revision the runtime registers local stdio MCP tools, shell, HTTP,
configured search and model providers. It cannot show an owner a GitHub
connection and use it to read a single permitted repository. #1150 is an open
delivery slice for #665 with a separate publish grant and `gh` login. #673 owns
remote MCP authorization and Tasks. #872 owns today's agenda and event creation.

| Option | Evidence and failure mode |
| --- | --- |
| Configure GitHub's official stdio MCP | Muffin can pin and discover tools. GitHub's read-only flag bounds operations, while tool arguments still accept repositories. Muffin's generic bridge cannot enforce this grant or report service authorization. Local OAuth holds the token in memory and can return an authorization URL in tool output. |
| Wrap `gh issue view` and `gh pr view` | Both commands are official. A dedicated credential, controlled executable and process environment would avoid inheriting the account that #1150 uses. CLI exit and diagnostic text are weaker than structured HTTP status at this boundary. The browser login can fall back to plaintext storage. |
| Use the supported Octokit request adapter for fixed reads | GitHub supplies route expansion, API headers, response parsing and typed HTTP status errors. Muffin owns the explicit repository grant, projection and egress check. An in-process adapter avoids subprocess configuration and keeps the credential in the secret store and request sink. It adds an upstream dependency and does not establish owner account consent. |

OpenClaw, Hermes and Claude Code expose configured MCP servers and support
restrictions on tools or server configuration. Those restrictions are useful
for discovering provider tools. A permitted GitHub read still needs a resource
check for the repository. The narrower Octokit slice uses the existing policy
kernel and discovery and gives third-party text the existing tier-3 boundary.
The runtime must re-read the grant, deny before dispatch for an unauthorized
repository, reject redirects and project data without surfacing raw provider
errors. A compiled owner turn that bypasses any of those conditions falsifies
the slice. This is a CRITICAL claim about authority and secrets.

The repository name in GitHub's documented REST routes is mutable. A stable
ID check before and after reads catches a rename or replacement still visible
when read-back completes. A transient remap followed by a return to the
original ID between checks is outside what these routes prove. The supported
manual setup selects just the intended repository at the provider too.
Connect publishes its verified grant only if the local revision is unchanged.
Disconnect writes a new revision even when there is no grant, including when
another process is still verifying a connect.

Sources

- [GitHub MCP server](https://github.com/github/github-mcp-server)
- [GitHub MCP local OAuth](https://github.com/github/github-mcp-server/blob/main/docs/oauth-login.md)
- [GitHub repository rename behavior](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository)
- [GitHub CLI login](https://cli.github.com/manual/gh_auth_login)
- [GitHub CLI PR view](https://cli.github.com/manual/gh_pr_view)
- [Octokit request adapter](https://github.com/octokit/request.js)
- [Hermes MCP](https://hermes-agent.nousresearch.com/docs/user-guide/features/mcp)
- [OpenClaw MCP](https://docs.openclaw.ai/tools/mcp)
- [Claude Code MCP](https://code.claude.com/docs/en/mcp)

## Connector inventory at the base revision

| Service | Shipped | Manual setup | Missing proof or functionality |
| --- | --- | --- | --- |
| GitHub | No owner GitHub service connection. Generic shell and MCP exist. | An owner can install the official stdio MCP server, set a secret reference and approve its definitions. This supplies provider tools with generic MCP policy. | A permission-bounded read from a real owner connection. #1150 covers the separate publishing path at `39c00f77f141844004977d7ac1100efbd0eefee8` and was open at inspection. |
| Calendar | Local schedules and timezone handling. No provider agenda or event creation. | A compatible trusted stdio MCP adapter, if the owner configures and verifies one. | #872 needs one chosen provider and calendar, explicit local day boundaries and a policy-approved create with provider read-back. |
| Mail | No mailbox connection, read or send capability. | A compatible trusted stdio MCP adapter, with provider auth handled externally. | Prove a single selected mailbox read using owner consent. Sending would be a separate policy-gated effect. |
| MCP | `muffin mcp add/list --verify/remove`, stdio with secret references and definition pins, per-tool policy, turn discovery and fenced text results. | Trusted local server binary/config, provider credentials and declared egress. Verify pins with `muffin mcp list --verify`. | #673 covers remote Streamable HTTP, owner OAuth and durable Tasks. #725 covers richer tool results. |

For #872, establish one provider and one calendar first. The read slice
answers today's agenda in the owner's IANA time zone, including all-day
events and events spanning midnight, and returns source and observation time.
Once that path is verified, use a separate, policy-approved create with an
explicit title, start, end and time zone, and report the provider's event ID.
This needs no new MCP transport. [Calendar list](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)
[Calendar insert](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert)
