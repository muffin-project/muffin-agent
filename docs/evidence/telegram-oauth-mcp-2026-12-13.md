# Telegram consent and a useful read, 2026-12-13

**CRITICAL**, synthetic composition on dev `258e9dee132c9695532798c5c7d18e49e10f6c2a`.
The original synthetic acceptance ran on `cdf3fefec69716454fcbe74ba6422a05f862f79a`.
The original experiment `070dbc00d8f91e03e151d5e4a112b9264798c1f6` was
based on `695aac41b9e9e113342f4ebf2a157293d74daf24`. Its patch applied cleanly
to an isolated checkout of the pinned dev commit. The lockfile is unchanged.

The paired DM can show a card through `open_view`. Even with a trusted
browser provider in the controller, the original keyboard only returned
to Connections and the callback parser had no way to begin consent.
`cli/surface.ts` supplies no browser provider. Production GitHub reads use
a dedicated Octokit credential. Configured access does not prove consent.

| Option | Useful property | Falsifier or reason to limit it |
| --- | --- | --- |
| Keep the manual credentials and show their status | Preserves the existing CLI grants | A new owner still cannot connect from the chat. |
| Let the model drive a generic MCP server or run a login command | Reuses discovery | A tool name or a text reply cannot attest an owner grant. The current stdio adapter starts a process and cannot restrict a repository by itself. |
| Keep a single owner action on each registered service card and use the SDK's OAuth transport for one scoped read | The host chooses the resource, the authorization server handles consent, and service data returns through the existing read tools | Reject this design if opening a view starts authorization, a callback can choose a resource, provider failure hangs, or a late success survives disconnect. |

The last option is the experiment. Only the synthetic host supplies the
browser and MCP service fixtures. OAuth material stays in memory. The
temporary Telegram token is a local placeholder, and all peers are synthetic.
No environment flag in the installed gateway can select a fake
issuer. Closing a session withdraws local access. It cannot attest upstream
revocation. The regular manual readers remain independent.

## Evidence reused before implementation

- [Telegram views](2026-12-10-telegram-connection-views.md) compares Hermes
  and OpenClaw navigation with MCP elicitation. A navigation destination is
  an enum, a consent action belongs to the paired owner.
- [GitHub reads](github-read-2026-12-03.md) compares the official GitHub MCP
  server, CLI and Octokit. Repository identity, the exact PR head and a
  source link matter even when a tool advertises read-only behavior.
- [Gmail metadata](gmail-metadata-2026-12-03.md) records the #871 scope
  boundary. A bounded sample can identify a thread by sender and ID. It
  cannot support unrestricted search, subject or body access.
- [Calendar consent](calendar-oauth-2026-12-03.md) records the limitations of
  same-host browser callbacks. A Telegram tap alone supplies no proof from
  Google. Each service needs its own enrollment and scope.
- The #968 failure mode is a refused or stuck MCP operation. Bound the wait
  even if a provider ignores cancellation. Leave the stdio verification
  work and the separate #871 implementation intact.
- The [official TypeScript client](https://github.com/modelcontextprotocol/typescript-sdk)
  is the project's locked `@modelcontextprotocol/client` 2.3.0. The compiled
  `core/connections/mcp-oauth.ts` uses its Client and Streamable HTTP transport
  for challenge, PKCE exchange, discovery and calls. It requires a host-supplied
  fetch function and OAuth provider. The host keeps the grant in memory. No
  additional credential store, registration, SDK alias or package is needed.

## Compiled gateway evidence

The existing acceptance install starts the compiled CLI for initialization,
secret setup and pairing. For the thirteen cases with a synthetic host it spawns the test host
`evals/acceptance/fixtures/telegram-mcp-host.mjs` as the gateway child. This
host supplies the three fixture readers to the compiled `cmdGatewayRun` in
`dist/cli/gateway.js`. The ordinary CLI entry point does not supply these
readers. The two existing acceptance cases exercise that default path.
There is no production enrollment switch. Telegram and the scripted model
use the existing loopback HTTP peers. The issuer, browser decision, GitHub
App installation, Google project, service schemas and MCP replies are
synthetic. No live OAuth service, account, bot or shell tool participates.

The owner sends a private request. Each scenario checks the delivered card,
uses its real keyboard payloads, records a pending verification without browser
approval, then grants approval separately. The fixtures record only event names
and service IDs. SQLite receipts show `open_view` at tier 0 and only the
requested typed read at tier 3 on success, apart from possible discovery.
The answer comes from the tool response returned to the model over HTTP.
For PR #42 the expected order is

1. No service requests on card open.
2. Challenge and browser request on **Collega**. Another Telegram tap alone
   leaves the trace unchanged.
3. PKCE, tool listing, owner ID, independent App installation evidence and
   repository identity after the separate browser decision.
4. Check access from the configured card. Only the private keyboard receipt
   enables this single-use check. Replaying it produces no service request.
5. Repeat verification, read PR, commit statuses and PR again, repeat verification.
6. Deliver the observed status, exact head and source to the owner.

A rejected code exchange or a wrong account, App or repository stops before any PR read. Local disconnect
leads to zero more service calls. A simulated remote 401 produces refusal
and close, without another browser prompt. Each blocked tool receipt has
tier 0 and an error. Gmail and Calendar have separate grants and scopes on
one synthetic Google registration. Each service gets its own fresh install
in the compiled cases. The unit cases also test switching in the same chat.

A negative control in an isolated copy removed only the `serviceReads` argument
from the emitted gateway's call to `buildRuntime`. The unchanged PR #42 case
failed on the first card. The ordinary disconnected card appeared in place
of the selected repository.

A verbose run exposed two SDK diagnostics. The host now keeps the SDK's
discovery state beside the verifier for the lifetime of the attempt. Losing
it before the callback prevents the exchange. Also, the SDK reported a
synthetic code reflected by a rejected token POST in its warning to stderr.
A compiled rejection test reproduced this even though the owner received a
generic error. The adapter now discards non-success bodies for authorization
POSTs outside the MCP endpoint and fails closed. The same test checks child
stderr and passes. No console hook or log suppression is installed.

## Additional source-level evidence

The baseline failed the owner-action assertion. The same private
`open_view` request showed only **Connettori**. The patched path goes through
`buildRuntime`, `bindServiceReads`, `connectSurfaces`, the Telegram inbox and
connector, the policy kernel and the registered read tools. The fixture
replaces polling and delivery I/O, the model and the sandbox availability
probe. It never invokes a Telegram endpoint. Updates enter the actual inbox,
including replies to policy prompts. A suspended call resumes through
`makeLaneRunner` with the same turn ID. The answer is derived from the
current tool result and checked against its SQLite receipt and delivery.

A host selects one resource and supplies tool hashes for that service.
Opening the card reads local state. **Collega** starts the SDK request.
The separate synthetic browser decision controls whether the host gets an
authorization code. **Verifica accesso** alone stays pending. The simulated
issuer checks state, resource, scope, redirect, client and the S256 verifier.
An exact pinned read-only catalogue and a service-specific identity check
are required before granting access and on both sides of a read. Raw MCP
tools and OAuth secrets are absent from the model interface. The normal
Home has no automatic enrollment or synthetic provider switch.

| Owner request | Observed response in the synthetic DM | Limit |
| --- | --- | --- |
| Why is PR #42 stuck? | `github_read` resolves the selected `fixture-owner/fixture-repo`. It reports `integration = failure` for head `6fa8d4ba6c83d25c0b4d793f14cef2b94358b20e` and the PR source ending in `/pull/42`. | Read the PR, then commit statuses, then the PR again. A changed head invalidates the observation. Check runs, required checks, logs and merge eligibility are unknown. No change or merge. |
| And #17? | Draft, no observed statuses. | No inference of a passing build. |
| Locate Ada's Gmail thread. | Sender and date identify one candidate with source ending in `#all/b300`. The response states the sample is partial. | At most five metadata records for the selected mailbox. No search parameter, subject, body or thread contents. |
| Today's agenda | `Revisione prototipo` at 10:30 UTC, event `e102`. | One fixture calendar on 2026-12-13. Gmail consent supplies no Calendar access. |

The first external result has trust tier 3. In the same chat, the next
external read can need a separate policy decision. Refusing it produced
zero additional service calls. Approving a later request resumed only that
invocation. With no prior service mention, the runtime discovered
`github_read` through `capability_search`. No shell tool was exposed or used.

## Binding and revalidation on integrated dev

The owner menu and card use the same offline status projection. An injected
reader uses its own grant even if a manual credential exists. The browser
completion refers to one pending request. A later access check uses the
existing private-message ticket and captures the current offer revision.
Disconnecting and reconnecting the same resource invalidates that revision.

The HTTP adapter now uses the same bounded page walk as stdio. Repeated
nonterminal cursors and a changed catalogue concealed by a positive SDK cache
TTL previously let a read through. The new probes expect zero PR calls in
both cases. Each check owns the fresh tool descriptors used for SDK result
validation. Raw pages bypass the SDK aggregate header filter, so invalid
header declarations invalidate the inventory before dispatch.

A host must invalidate its binding signal on withdrawal or resource change.
The synthetic peer can also refuse access or change the installation after
the last PR call. The final proof then blocks release to the model, and
the error receipt and DM contain no PR head. This cannot establish what
happens if authority changes after release to the model and before delivery.

## Failure evidence

- A foreign actor, group, topic, stale binding, scheduler job, different
  reply channel, forged resource, or cross-service callback cannot use a
  grant. Navigating with a model-supplied action is rejected.
- Denial, wrong state, wrong audience, expanded scope, failed exchange,
  reflected credentials, changed tools, a 403, MCP tool error and a stalled
  server fail closed. The stall fixture ignores cancellation. An independent
  deadline still releases the caller.
- Local disconnect prevents the next read without another provider call.
  A simulated upstream 401 closes the session without another browser prompt.
  Cancellation during verification, a late read, an identity or repository
  change, and a head or status mismatch cannot release stale evidence.
- Restarting on the same temporary Home invalidates pending and verified
  sessions and old buttons. A replacement session survives an earlier
  operation's late failure. The normal manual status path still works.
- The fixture scans model requests, Telegram records, logs, transcripts,
  traces and the relevant database rows for the randomly generated OAuth
  material. No callback URL, code, verifier or token appeared in those sinks.

## Reproduction and gate

Use Node 24 with the public dependencies from the unchanged lockfile and
a working native better-sqlite3. The local run used Node 24.22.3, npm ci
with lifecycle scripts disabled, then npm rebuild better-sqlite3.

```sh
npm run build
npm run typecheck
npm test -- evals/connections
npm run test:acceptance -- telegram-mcp telegram-connection-views d-github-connection
```

The original SDK 2.3.0 run passed the 33 connection cases and all eleven compiled gateway
cases. The nine synthetic cases check the tool receipts in the gateway
child. A wider targeted run including the 33 connection cases passed 155 tests
and skipped the runtime shell hook test in `agent/runtime-wiring.test.ts`.
On this Linux host bubblewrap could not establish containment, so shell tools
were disabled. This provides no evidence about shell isolation. The tests
do not establish production provider compatibility, correctness of public
OAuth registration or reliability of an actual model.

Before integration, reconfirm the current claim and dev tip, review the
existing GitHub App installation and Google project constraints, then run
the full integrated gate and obtain the independent CRITICAL verdict. Follow
[branching](../development/BRANCHING.md) for the required checks and merge
queue. Live enrollment still needs the trusted browser return path,
provider-specific scope and schema verification, approved egress, and
decisions about session lifetime and upstream revocation.
