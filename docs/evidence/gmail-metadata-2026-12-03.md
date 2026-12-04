# Gmail metadata for one selected mailbox

CRITICAL under [ORCHESTRATION](../development/ORCHESTRATION.md). This slice
adds an owner grant, a credential sink and an egress path. Verified remote
`dev` at `8054b53ca90a8901529d8dd2b384f8b9c04dc9d3`. [#871](
https://github.com/muffin-project/muffin-agent/issues/871) was open and
unassigned, with no matching open PR found. Its thread reading and search
are outside this first pass.

On this base, `agent/runtime.ts` can attach a registered MCP server and
`core/mcp/connect.ts` starts a local stdio process, resolving only the secret
refs it was given. Per-tool review and discovery exist. The runtime has no
built-in Gmail capability and cannot connect to the [official remote Gmail
MCP server](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server).
The remote transport and authorization belong to [#673](
https://github.com/muffin-project/muffin-agent/issues/673).

| Approach | Evidence and decision |
| --- | --- |
| Official Gmail MCP | Google documents a remote connection with OAuth and tools for search, read and mutation. Using it requires a different transport. |
| Local stdio bridge | A third-party or custom process would still own OAuth, projection and account enforcement. stdio passes selected secrets to that process and does not impose an account on its provider calls. |
| Gmail REST v1, metadata only | Google accepts one scope on all three fixed API methods. Reuse Muffin’s secret store, egress policy, pinned HTTPS, owner runtime and fenced results. Keep bearer provisioning manual. |

Google classifies [`gmail.metadata`](
https://developers.google.com/workspace/gmail/api/auth/scopes) as restricted.
It permits metadata and excludes bodies and attachments. [`getProfile`](
https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile)
verifies the bearer’s mailbox address. Then only the granted address appears
in [`messages.list`](
https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)
and [`messages.get`](
https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get).
The former forbids `q` under this scope. The latter supports the metadata
[format](https://developers.google.com/workspace/gmail/api/reference/rest/v1/Format)
and explicit header selection. Its documented contract lists IDs, labels and
headers, so the adapter uses From and Date and does not depend on the
general Message resource's internal timestamp. Field projection, the page size and
any later local filters reduce exposure inside Muffin independently of OAuth.

To verify the boundary, enter through the compiled owner CLI and gateway with
a local synthetic provider. Check that authorization reaches the synthetic
service but is absent from the Node HTTPS constructor options used by its debug
logger. A wrong account, removed grant or disabled egress
must preclude mailbox requests. In-flight results must be discarded when the
grant changes. A missing capability, broader request, partial result presented
as complete or echoed bearer would falsify the claim. Provider consent, scope
issuance and production connectivity are outside the loopback proof.
