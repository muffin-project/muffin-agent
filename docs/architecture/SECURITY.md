# Security

This document owns Muffin's **current security model and promises**. It describes
what the system is trying to make true at its trust boundaries. Exact literals,
allowlists and schemas live in shipped configuration and code; proof that a
particular DAY-1 journey currently holds lives in tests/evals and
`docs/status/day1/requirements-status.md`.

The historical threat-model lineage remains in
`docs/history/rebuild-2026/03-threat-model.md` and related ADRs/audits. Those records explain
how the model evolved; this page is the current map.

A boundary can be architecturally decided before its runtime mechanism ships.
When that is true, this document names the implementation gap explicitly rather
than claiming enforcement that does not exist yet.

## 1. Security objective

Muffin is a personal agent with real authority over an owner's machines and
services. Its primary security problem is not only classic remote compromise.
It is **confused-deputy execution**: untrusted content reaching a capable model
and influencing effects that carry the owner's authority.

The system therefore separates:

```text
meaning                 authority
(model)                  (kernel)
   │                        │
   └── proposes action ─────┤
                            ▼
                     deterministic decision
```

The model may interpret content, infer intent and choose a proposed action. It
must not be able to rewrite the facts used to decide whether that action is
permitted.

With Nodes there is a second permanent assumption: **the authoritative Home can
itself be compromised**. Pairing a device must therefore not turn Home compromise
into unconditional remote control of that device.

## 2. Protected assets

At minimum the model protects:

- owner identity and authority bindings;
- personal evidence, beliefs and files;
- secrets and authentication material;
- unfinished work and durable occurrence identities;
- effect intent/outcome state needed to avoid duplicate or lost actions;
- spending and action budgets;
- the Root of Trust and policy configuration;
- Node identity, pairing and host-local authority once Nodes exist;
- the ability to tell the owner when state is unknown or degraded.

A failure that silently reports success is treated as more dangerous than an
honest refusal.

## 3. Principals and tenant boundary

Authority comes from transport/runtime identity, never from natural-language
content.

A surface resolves a principal from a stable authenticated subject. Display
names, usernames, biographies, filenames, quoted messages and message content
may describe a person; none of them grants owner authority.

The first deployment is single-owner, but principal, tenant and surface remain
explicit dimensions so accumulated data is not retrofitted from an implicit
`host == owner == everyone` model later.

For Telegram private chats, the authenticated sender must resolve to that owner
before Muffin may open a turn. An unknown or unpaired sender is silently
discarded before commands, the model or memory; `chat.type === 'private'` alone
does not grant access. Group membership remains a separate tenant and follows
the group gate in ADR-0063. The decision and peer comparison are in ADR-0077 and
`docs/evidence/telegram-dm-owner-boundary-2026-09-14.md`.

A Node identity is another orthogonal identity. "This is the paired MacBook" is
not the same claim as "the owner authorised every capability on this MacBook".

For the [future identity and peer direction](../product/VISION.md#a-distinct-identity-connected-relationships),
a verified link between channel identities or agents must remain a transport
recognition fact, not owner authority or a grant to read memory or call tools.
The current owner-DM and group gates are unchanged. Any future peer ingestion,
sharing or external-action scope must obtain its own security review and
revocable grant before being exposed.

## 4. Provenance and taint

Content trust and speaker identity are different axes.

The trust scale is monotone within an execution context: once a turn has consumed
less-trusted bytes, later summarisation or model output cannot make those bytes
more trusted merely by rewriting them.

The current semantics are broadly:

- tier 0 — owner-origin content;
- tier 1 — confirmed/locally controlled context with narrower uncertainty;
- tier 2 — content whose authorship is not reliably the owner, including generic
  disk reads and forwarded/third-party material;
- tier 3 — external tool/web/MCP-style content.

The authoritative current ceilings and policy literals live in
`defaults/rot/policy.json`, in `ROW_FLOOR` (`core/policy/matrix.ts`) and in the
capability declarations, not in this prose. `defaultMaxTaint` is no longer the
ceiling: ADR-0053 moved that to the effect row, and left the field readable so a
home sealed before it still parses.

**On the host row, the tier is provenance and not authority (ADR-0075,
2026-09-06).** The tier of a turn still says what the turn has read, still
stamps every episode, still decides the level memory keeps, and still appears in
the text of every approval. What it no longer does is decide, on its own, that a
capability on the `host` row is out of reach: `ROW_FLOOR.host.denyAbove` is `3`,
so shell, host filesystem and process capabilities answer at tier 3 exactly as
they answer at tier 0 — the reversible ones run, the irreversible ones ask.
Symmetrically, **a `maxTaint` never narrows a reversible read**: `skill.read`
and `sys.process.list` used to pin `1` and no longer do.

Where the tier still decides on its own is where bytes leave the tenant. Above
the ceiling of `external` and `outward` the owner is *asked*, with the tier and
its origin quoted in the prompt, and every other principal is refused — in a
group there is nobody who could answer a question, so degrading the refusal
there would be an allow written in another language. `searchMaxTaint` and
`paramsMaxTaint` (ADR-0071/0072) are unchanged, and `rot` is still never
reachable at runtime at any tier.

The measurement that decided this is in §13: on the owner's real installation
nine of fourteen private turns sat at tier 3, the last real shell call was three
days old, and the last turn ended on `context taint 3 exceeds 2 for sys.shell
(host)`.

### Fencing: marking, not preventing

Content that did not come from the owner is wrapped in a nonce-carrying fence
before it reaches the model (`fence()`, `core/memory/spotlight.ts`), and the
sentinel is stripped from the body so a hostile body cannot close the fence
early. Two separate claims live here and they must not be merged:

- **Marking is deterministic.** Code wraps the bytes on the way out of the tool,
  whatever the model is thinking, and the nonce is generated after the content
  was written.
- **Obedience is not.** Whether the model treats a fenced block as data is its
  judgement, and the adversarial corpus has watched it fail. Fencing is
  provenance, not prevention: it makes "external content arrives marked as
  external" a true sentence about this system, and it stops there.

Until 2026-09-03 that sentence was true of the network doors and false of the
disk. `fence()` was called by `agent/tools/http.ts`, `search.ts`, `mcp.ts` and
`document.ts`; `fs_read`, `fs_list`, `fs_search` and `shell_run` returned
`tier: DISK_TIER` and nothing else, so a file the owner had been sent and saved
reached the model indistinguishable from his own prose — the entry point four of
the seven scenes in `evals/security/attacks` use. Those four doors now go
through the same function (`fenceDisk`, `agent/tools/fs.ts`, imported by
`shell.ts`), and no tier or effect row moved with them.

Two doors stay outside the fence on purpose, and the reasons are recorded where
they are enforced. `skill_read` (tier 1) returns owner-installed skill files,
which are instructions by design — and ADR-0059 strengthened rather than
weakened that: skills live under the Muffin home, `mandatoryGuards` puts the
home in `denyWrite`, and the workspace is outside it, so neither `fs_write` nor
`shell_run` can plant a skill file. `process_list` (tier 1) returns the host
describing itself; the cost to an attacker is an approved `shell_run`, not code
execution on the host, and on macOS `ps -eo comm` is a full executable path
(measured: lines up to ~205 characters) rather than the 15-character `comm`
Linux gives. It stays a marginal channel — whoever holds `shell_run` already has
its stdout, which *is* fenced now — and it is written down at its real width
rather than at a flattering one.

Two more doors carry bytes off the disk that **cannot** be fenced at all:
`loadImage` (`agent/images.ts`) and the voice path
(`connectors/telegram/connector.ts`) hand the model an image or audio block, and
a block of media has no text frame to put a marker in. Their tier is right
(`maxTier(tierOf(principal), contentTaint)`).

So **the absence of a fence is not a statement that content is trusted**, and
the operating block of the system prompt says so to the model in those words —
which is the load-bearing half of that sentence, precisely because these four
doors exist.

For incoming voice notes, `voceFor` checks the current route again after
model discovery. An unknown capability leaves the recording in the vault.
A configured audio adapter checks the recording's destination at dispatch,
including the model, endpoint, credential reference and upstream routing
preferences. A recording queued before this binding existed cannot be sent
through that adapter. For Anthropic, a missing endpoint resolves to the SDK's
environment override or its default. The adapter uses the endpoint captured
at construction. Changing the secret behind an unchanged reference
does not change the identifier.

Local fallback transcription requires a verified single route. New transcript
checkpoints and session entries carry its identity across restarts. The same
rule covers a private local excerpt of a directly heard recording and local
transcripts of Telegram video, video note and animation soundtracks. Replay
requires the original binding and recipient. Interim and final replies on
the same turn carry the destination themselves. If `/new` archives the
opening request while a reply is in flight, the orphaned reply stays out of
model history. Automatic recall skips a transcript query to avoid disclosing
it to a separate embedding service. Voice turns also skip optional shadow
judgment while preserving owner approval. Voice inputs stay out of shared episodic
memory. Earlier plain text has no such marker and cannot be identified
retrospectively. This check covers the marked evidence and its original turn,
not independent later messages or tool arguments derived from it.

The shared SDK dispatch guard checks the adapter and model for each request
and disables redirects for bound transcripts and recordings at the point
of [fetch](https://developer.mozilla.org/en-US/docs/Web/API/Response/redirected#disallowing_redirects).
The binding covers the configured route. A router may still choose among
the upstreams allowed by that configuration.

History must preserve the taint of content that is reinjected later. A session
transcript is not a trust laundromat. Speaker/actor metadata must also survive
recall: "trusted" is not equivalent to "the owner said this".

The same rule applies to intentional memory. Under ADR-0051 the model may emit a
`MemoryProposal`/candidate belief, but it does not choose tenant, speaker/source,
trust/taint or active canonical status. Those are derived from runtime evidence
and the current execution context. A model that has read tier-3 content cannot
rewrite that content into a tier-0 candidate merely by saying it in its own
voice.

Agent-generated and pipeline-generated inferences must remain distinguishable
from owner/source-stated evidence. Ordinary recall must not present a pending
proposal as an active belief. Only the Home-owned reconciliation path may
activate, merge, contradict or supersede canonical Beliefs.

This boundary reduces memory-poisoning surface from confused-deputy/model
behaviour; it is **not** a defence against a fully compromised Home process that
can arbitrarily mutate its own storage. The compromised-Home threat model is
handled separately for remote Node authority by the local ceiling in §6.

Cross-host transport does not automatically change speaker identity. It does,
however, create a locality/transport boundary that must remain observable when a
future policy distinguishes same-host, owner-controlled-host and third-party
recipients.

## 5. The policy kernel

The policy kernel is pure and deterministic. It decides from typed facts such as:

- principal and tenant;
- declared capability;
- canonical resource;
- current taint;
- the capability's **effect row** — where the bytes of the effect land — which
  owns the taint ceiling and says whether irreversibility is decisive on that
  row. The rows are the ones the threat model's matrix has always printed, and
  since ADR-0053 the kernel executes that table instead of a risk class plus a
  ceiling pinned by hand on each declaration. A declaration may tighten its own
  row and never widen it; `core/policy/effect-rows.test.ts` asserts every
  shipped cell;
- capability risk/reversibility/rerunnability metadata;
- the two acts the turn performs **without a tool** — replying on the
  originating channel and writing a memory episode — which since ADR-0055 are
  declared capabilities (`surface.reply`, `memory.write`) the kernel itself
  owns rather than a runtime registers. The shipped floor allows both at every
  taint: what this buys is a decision that exists, tunable by a sealed
  `policy.json` and visible as `muffin.policy_decision` on every reply and
  every episode of a turn. A proactive nudge composes inside a turn and so is
  decided, but its final delivery (`cli/observe.ts`) and its episode
  (`agent/observe-run.ts`) happen outside the loop and pass no door;
  `decideProactive` refuses a trigger above tier 1 at the source, and vault
  ingest writes its own episodes outside this boundary too;
- sealed policy and egress configuration;
- budget state;
- Root-of-Trust health.

An undeclared capability does not exist for the runtime. A caller that declares a
resource-bearing capability but fails to supply the matching canonical resource
must fail closed rather than skip the relevant gate.

The model never chooses its own risk class, taint ceiling or constitutional
exception.

### When the kernel asks a human, and when it does not (ADR-0074)

A confirmation is requested **if and only if** the capability declares
`reversible: 'no'` **and** its effect row declares `asksForIrreversible` — the
host machine, third-party code (MCP), a new outward recipient. Nothing else in
the risk/taint path produces one. A declaration with an undo executes as a
`draft` — checkpoint first, effect second — at every taint below its ceiling.
A declaration with nothing to take back, on a row where that does not decide
(`surface.reply`, `memory.write`, `surface.send_file`), is allowed: a reply is
the conversation itself, and an approval prompt that gates replies cannot be
delivered.

Three mechanisms this replaced, named because each one existed and decided
things until 2026-09-06:

- **Ambient taint no longer produces an `ask`.** It still stamps provenance;
  it no longer turns an `allow` or a `draft` into a question. §13 carries the
  measurement that decided this. What it does above a row's ceiling changed
  again one day later — see the next block.
- **`risk` no longer produces an `ask`.** It still decides safe mode, the
  budget gate, and the fail-safe that *queues* a high-risk request from an
  autonomous `system`/`agent` principal instead of auto-approving it.
- **`hardened` no longer skips one.** The `hardened && owner && taint === 0`
  auto-allow is gone. OS hardening and effect approval are separate questions.

Egress has its own checks. Above the parameter ceiling, a web-read URL with
a path, userinfo, query or fragment needs approval unless the whole URL came
from the sender's own words or an open-web read or search result (ADR-0090).
The loop applies this rule to the authored portion of the current message,
including a non-forwarded caption. Forwarded and quoted material stays
available as context. Search text follows its own ceiling (ADR-0072).

### What the ceiling does above it (ADR-0075)

ADR-0044's ceiling is still a ceiling and a sealed file can still lower it. What
the kernel does when a request is above it now depends on the row:

- **`host`** — there is no above any more. `denyAbove` is `3`, because every
  capability on that row is already covered by another defence: `fs.write` is a
  `draft` with a journal and `muffin undo`, `sys.shell` is the read-only lane
  (no writes outside scratch; direct IP networking is disabled and, on Linux,
  `socket(AF_UNIX, …)` is refused by a seccomp filter that is requested and
  behaviorally verified before any command runs — a host where it cannot hold
  refuses every contained invocation) and asks since
  ADR-0091 because whole-host reads disclose data, and `sys.shell.write` and
  `sys.process.kill` are `reversible: 'no'` and therefore ask at every tier,
  0 and 3 alike. The prohibition removed nothing from an attacker; it removed
  the owner's ability to say yes.
- **`external` and `outward`** — the ceiling stands at 1, and above it the
  owner is **asked** with the tier quoted in the prompt while every other
  principal keeps the same `deny/taint_exceeded` as before. This is the shape
  `gateParams` already had for model-composed bytes (ADR-0071): the decision
  stays with whoever can take it, and stays a decision, because bytes that have
  left do not come back.
- **`config` and `rot`** — unchanged, refused. `rot` is `-1`: never, for
  anyone, at any tier, with `neverAtRuntime` refusing first.

A `maxTaint` on a declaration may still narrow its row, but never on a
reversible read: a read has nothing to take back and nothing that leaves, so
the pin could only ever cost the capability. `core/policy/effect-rows.test.ts`
refuses such a pin out loud.

The approval text names the irreversible effect ("non si torna indietro:
cambia questa macchina — `sys.shell`") plus the concrete action derived from
the call's arguments. When the turn is above tier 0 it also names **the tier and
where it came from** — "questo turno contiene contenuto di livello 3: il
risultato di web_search" — assembled in `agent/loop/tool-call.ts`, which is the
only place that knows which part of the turn raised the level. That line is
context and never the cause: since ADR-0074 the tier produces no `ask` on the
host row, and since ADR-0075 it produces no `deny` there either.

### Owner approval for interactive and scheduled Work (#740, #1231)

The kernel evaluates each action under the current policy. A granted read
uses the current file scope, including revocations. An `ask` requires an
explicit owner decision for that operation. The approval store checks the
recorded author, decision time and single use. A bound approval also requires
the same invocation and active turn claim. A deterministic denial still stops
before approval or execution.

Historical `delegation_modes`, job modes and approval provenance remain
available for audit. Neither an old mode nor a delegated or unattributed
answer can authorize execution. The `manual` field value in new shadow
envelopes represents an owner question for compatibility with ADR-0096.

### What leaves the machine for a shadow judgment (ADR-0096)

The owner configures the judgment destination in the `judgment` section.
TypeSafe uses a `secret://` key. An OpenAI-compatible endpoint can declare
`auth: 'none'` or use a `secret://` key. With no judgment configured, no
request is sent and no row is written. When active, every owner-ask of the shell
family is judged **beside** the question, never instead of it: the judgment
cannot consume an ask, touch the kernel, or change what the owner decides.
What is sent is the compact action envelope — the owner request, the
capability and its effect row, the command/resource, the model's own
description, taint, principal and the kernel's reason for asking — never the
conversation, never the repository, and **redacted** with the same
`redactText` the tracing layer uses, so a token riding inside a command
leaves as `«redacted:N»`. A configured API key travels in the header and nowhere
else. Every judgment — success, timeout, provider failure — lands in the
durable `ask_judgments` queue joined to the approval and the effect outcome,
because a failed judgment is calibration data too, not an incident.

`judgment.eventSignals: true` opens a **separate, opt-in flow** to the same
provider: for a scheduled routine whose output goes only to the owner, each
recent important fact (a sentence, redacted, plus counts from the owner's own
baseline) is judged for routine-or-singular, emotional weight, delicacy and open
follow-up. The signals are estimates handed to the model that writes the
message; they never decide whether it speaks. A failed or absent judge leaves the
dated list without estimates. Private context never enters a routine whose
delivery is not provably the owner's private chat, and for a host-tenant routine
delivering to a group, another person's chat or a Telegram topic the automatic
recall is skipped as well; an unrecognised connector keeps its previous recall
and gets no events block.

### The tenant dimension: what a room may do (ADR-0073, 2026-09-06)

Until 2026-09-06 the kernel had one answer to *may a remote tenant reach this
capability* — `CapabilityDecl.hostOnly`, a property of the **capability**. The
only way to give a group something was therefore to give it to every group at
once, in TypeScript. Since ADR-0073 the kernel reads `hostOnly &&
principal.kind === 'member' && !grantedTo(tenant, capability)`, and the second
half comes from a `tenants` block in the sealed `rot/policy.json`:

```json
{ "schemaVersion": 1,
  "tenants": { "group:telegram:-100950": { "grants": ["vault.write", "turn.todo"] } } }
```

This is the **only** field of that file that widens; every other one may only
tighten. The asymmetry is deliberate — restricting never needs to ask,
widening is written into the seal, which takes a file edit plus `muffin rot
reseal`. Four properties bound it, and all four are in
`core/policy/matrix.ts` rather than in the file that would use them:

- a grant names **one room** (`group:…`, `community:…`) — never `group:*`,
  never `host`;
- a grant names **one capability** — never a `prefix.*` family, so it cannot
  concede in advance whatever ships under that prefix tomorrow;
- a closed list is never grantable at all: `sys.shell`, `sys.shell.*`,
  `sys.process.*`, `fs.*`, `rot.*`, `outward.*`, `config.*`, `sys.effects`, and
  the four capabilities that do not yet have room-scoped semantics —
  `surface.send_file`, `skill.read`, `sys.inspect`, `jobs.schedule` (#675) —
  which may leave the list only together with their tenant-scoped behaviour and
  a real room acceptance. A room has no machine, and `resolveWorkspace` knows
  one workspace per installation (ADR-0059), so `fs.*` would mean handing a
  group the owner's disk;
- a file that breaks any of these is **refused whole**, naming the field
  (`tenants.group:telegram:42.grants.0`), and the kernel falls back to the
  compiled floor — which grants nothing to anybody. Same direction, and same
  reason, as the refusal of a file still carrying `askAbove`.

The compiled floor holds no grants, so every failure mode of that file leaves
every room exactly where it was.

What a granted room gets is bounded by everything else in this document, which
the grant does not touch: `sys.search` in a granted room still answers to
ADR-0071's composed-parameters gate and to `perTenantDailyUsd`; `vault.write`
still answers to safe mode and the budget. **No room is ever granted
`sys.search` with model-composed parameters** — ADR-0073 point 3 refuses that
until an adversarial corpus of the shape 0066/0071 use shows no exfiltration
scene completing undetected.

The space a room gets is its **vault**, not the disk. `vault.write`
(`agent/tools/vault-save.ts`) writes into `salvati/<room slug>/…` and indexes
the file under the turn's own tenant — the tenant comes from `ToolContext`,
never from an argument, so no call shape reaches another room's space. Its
effect row is `vault`, declared `asksForIrreversible: false` with
`denyAbove: 3`: a write that stays **inside** the boundary of the tenant
writing it, with a journal and `muffin undo` behind it, crosses no approval at
any taint. That is not trust in the writer — a group member is tier 2 by
construction, and in a group an approval reaches nobody who could answer it,
so a gate there would be a prohibition in disguise. It is the boundary that
makes the write safe. Reading back is `documents.read`, which was already
per-tenant.

`muffin doctor` prints the rooms that hold grants, and stays silent when there
are none.

A sealed `rot/policy.json` may tighten a row in both of its fields: lower
`denyAbove`, or turn `asksForIrreversible` on where the floor leaves it off.
It may not turn one off. An owner who wants the old wall back writes
`{"rows": {"host": {"denyAbove": 2}}}` and reseals; that path is exercised on
the real binary by the D16 acceptance scenario.

A file still carrying the removed `askAbove` field is **rejected** naming that field, and the kernel falls back to the compiled
floor — an unknown key in the root of trust must not be read as a gate that no
longer exists.

A Node does **not** add another authority engine that can grant what the Home
kernel refused. It contributes only a monotone local restriction. For a Node
execution:

```text
Home-authorized request
        ∩
Node local policy
        ∩
OS / physical device permission
        =
effective executable authority
```

## 6. Home ↔ Node trust boundary

ADR-0050 defines the Node security contract.

A paired Node may expose filesystem, shell, screen, camera, microphone,
notifications, location, local models, hardware or other host-local capability.
Because those powers belong to the host, **the host keeps a local ceiling that
the Home cannot remotely widen or bypass**.

The Node may:

- deny a capability the Home would otherwise allow;
- require a local approval;
- narrow paths, apps, sensors, actuators or other resources;
- fail closed if a required local approval channel is unavailable.

The Home cannot turn a local `deny` into `allow` by transmitting an "owner
approved" assertion. A break-glass or policy widening must originate through a
locally authenticated mechanism or an equivalent authority rooted at the Node.

This property exists specifically for a compromised or malicious Home. It is not
an ergonomics preference.

### Pairing and connection identity

Pairing establishes which durable Node identity the Home is talking to. It does
not establish unlimited trust.

A Node has stable identity separate from a connection lease. A reconnect must
not create a new Node or silently reset policy. The eventual protocol must
provide authentication and replay/session protections appropriate to its
transport.

### Approval binding

A Node approval must be bound to the exact execution plan it authorises. At
minimum the authoritative facts include the target Node, capability,
authority-bearing canonical arguments/resource, work/effect identity and a
validity bound.

Changing command, path, target or equivalent authority-bearing facts invalidates
the prior approval. The runtime must not ask about one action and execute a
semantically widened one afterwards.

### ACK is not outcome

A remote execution has several distinct facts:

```text
request received / ACK
execution started
execution outcome
semantic commit at Home
```

They must not collapse. A transport ACK does not prove an effect happened; a
worker outcome does not become canonical merely because a remote process said
so.

The current runtime does **not yet implement the Node protocol**. Therefore none
of the Node properties above should be read as a claim that a remote Mac is
currently protected by code that has not been written. They are constraints on
the first implementation.

## 7. Egress and locality

Egress has more than one form.

### Tool/network egress

**Reading a URL and reaching a host to act on it are two different authorities
(ADR-0066).** The kernel's egress branch (`core/policy/decide.ts`) distinguishes
them by resource kind: `url-read` (`sys.http`, GET-only) is answered without
consulting the host allowlist at all — any public host is reachable, by owner
decision, and neither the tool nor the kernel re-checks a redirect target
against a list that no longer applies to it. `url` (acting — writing,
executing, sending through a model-chosen host; no shipped capability uses it
today) still answers to `rot/egress.json` exactly as before: off the list is a
hard refusal above low taint, never a silent skip.

Both kinds answer to the same two floors, because the host is never the only
channel that matters. First, an address floor independent of any list
(`core/net/egress.ts#isForbiddenAddress`): loopback, RFC1918, CGNAT,
link-local (the cloud metadata endpoint lives there) and their IPv6
equivalents are refused on every hop, DNS-resolved before connecting, for a
literal IP without even touching DNS. This is what stands between an open
read and the machine's own network, and it does not depend on `rot/egress.json`
holding anything. Second, model-chosen bytes in query/fragment/search
parameters are security-relevant regardless of how the host was reached: above
`paramsMaxTaint` the owner is asked and shown the exact URL, and every other
principal is refused — never a silent pass. `rot/egress.json` remains
load-bearing for what it still governs: `url` (acting) capabilities, and
which third-party endpoints (e.g. a configured search backend) get registered
at boot.

**A residual is known and not closed by this split**
(`docs/evidence/muffin-nei-gruppi-2026-09-04.md` §6.1–6.2): `paramsMaxTaint`
is 2, and a group member's turn starts at taint 2 by construction
(`tierOf(member)`) — not after reading something, but from the first message.
The params gate fires only above its ceiling, so it never fires for a group
turn that has not yet read tier-3 content, regardless of which host the
request reaches. This predates ADR-0066 (it applied identically to an
allowlisted host before this split) and is not this document's or that ADR's
fix; it is named here so this section does not read as a stronger guarantee
than the code gives for a group tenant.

### Model-provider egress

A remote LLM provider is itself a **privileged data recipient**. System prompt,
selected history, recalled memory and tool results included in a model request
have reached that provider.

The current runtime trusts the configured provider to receive the assembled
context. Muffin does not yet claim a per-evidence
`local-only`/`owner-controlled-only`/`cloud-allowed` policy. Any such future
policy must live at the provider/placement boundary and be explicit about what
can still be inferred after redaction.

### Owner-controlled cross-host locality

Sending data from a Home on a VPS to a paired Mac Node is a real network/locality
transition even when both endpoints belong to the owner. It must be observable
and authenticated. It is not automatically equivalent to disclosing the same
data to a third-party model provider, and future policy should not flatten those
two trust relationships into one boolean `remote` flag.

Optional local PII/privacy transforms may reduce exposure to cloud providers but
are best-effort transformations, not a substitute for structural secret
handling.

## 8. Secrets

Known secret values must not enter Muffin's general data plane.

The structural rule is:

```text
secret reference
      │
      ▼
privileged resolver
      │
      ▼
authorised sink only
```

A known secret value must not become normal model context, transcript text, tool
arguments/results, approval text, durable turn content, trace/log output, CLI
output, argv or a generic inherited process environment.

`secret://...` references may travel through ordinary configuration because they
are identifiers, not secret values.

Secret input uses channels that do not expose the value in argv (stdin or hidden
interactive input). A legacy/plaintext env source is not a supported bootstrap
contract.

A future Node/Worker protocol must preserve the same rule: it may resolve an
explicitly authorised secret reference at the privileged sink that needs it; it
must not copy the Home's generic environment or use the protocol as a new secret
data plane.

Redaction remains defence in depth for unknown secret-like strings. It is not the
primary guarantee: arbitrary text pasted by the owner may contain a credential in
a shape the detector does not know.

## 9. Filesystem, process and worker containment

Generic agent shell/filesystem capability is not equivalent to the parent
process's full authority.

The sandbox boundary must:

- confine allowed filesystem scope;
- keep that scope **disjoint from Muffin's own installation** — see below;
- preserve explicit deny-read locations, especially secret backends;
- avoid inheriting the parent's complete environment;
- make the path authorised by policy correspond to the path the OS will touch;
- fail conservatively when containment cannot be established.

The workspace a turn writes in and the directory the process happens to run in
are two different questions. Conflating them cost the supervised gateway its
own state: the unit anchors `WorkingDirectory` to the Muffin home on purpose
(ADR-0035), and until ADR-0059 that home was also the write scope, so
`.rot-anchor`, `muffin.db`, `voice.md` and `sessions/` were writable from a
turn whose content came from a forwarded message or a fetched page. The home is
installation state: nothing legitimate reaches it through the shell or
filesystem tools, and the boundary is enforced twice — the workspace is a
sibling directory, and the home is denied outright whatever the per-call scope
says.

Read access outside the turn's scope is denied by the sandbox (§9.2); what
the scope legitimately contains still reaches the model, so disclosure of
in-scope bytes is governed by taint and egress rather than by this boundary.

### 9.1 Two shell lanes, and what each one promises

Since point 4 of the *ask only for the irreversible* decision (`docs/decisions/0074-si-chiede-solo-per-l-irreversibile.md`) there are two contained command capabilities, not one, and the
line between them is what the sandbox can be made to guarantee rather than a
judgement about how dangerous commands are.

`sys.shell` (`shell_run`) is the **read-only lane**: reads are allow-scoped to
the turn's workspace, the session scratch and explicit system paths (§9.2),
writes are confined to a scratch directory this
process creates under the system temp dir and removes when the session ends, and
direct IP networking is disabled. On Linux the AF_UNIX seccomp filter is
requested and behaviorally verified (three-legged self-test: an unsandboxed
control connects, the contained client must not), so a contained command
cannot open `socket(AF_UNIX, …)` at all; on macOS the Seatbelt profile has
always blocked Unix sockets by default. A host where the filter cannot be
applied refuses every contained invocation before it runs — the shell tools
may still be registered by the synchronous build path (which reads the narrow
probe), and `doctor`, which verifies, prints the reason; the guarantee is
that no command ever runs unfiltered. The Muffin gateway
socket and pointer are additionally deny-listed, and the long-home fallback is
covered by the composed Linux test (see §9.3). It declares `risk: 'high'`:
although filesystem writes stay in scratch and direct IP networking is
disabled, a contained command still reads workspace bytes that reach the model
and spends the host's resources.
`risk` governs safe mode and the budget, not the ask. Since ADR-0091
(2026-09-22, on the Linux measurement in §9.2 / issue #645), it also declares
`reversible: 'no'`: what a command reads reaches the model and a disclosure
cannot be taken back, so the kernel **asks the owner every time**, exactly as
it does for the writing lane. It is also `rerunnable: false`: after a crash
without a recorded outcome, recovery reports “maybe done” instead of repeating
a possible local-service mutation. The write-and-no-IP-network halves are tested
against a live sandbox in `core/sandbox/confine-sola-lettura.test.ts`, on Linux
under `bwrap` in the GitHub Actions `verifica` job and on macOS under seatbelt;
the ask remains the gate over what scoping cannot bound: which of the
in-scope bytes the owner lets the model see.

`sys.shell.write` (`shell_run_write`) is the **writing lane**: the workspace is
its write scope, it keeps `reversible: 'no'` and `risk: 'high'`, and it asks
every time. It is the capability the earlier single `sys.shell` was.

Three properties of this split are load-bearing:

- **The boundary is wiring, not a rule.** `SandboxExecutor.runReadOnly` takes a
  request type with no `writeScope` field, so the read-only lane cannot be
  handed the workspace by a mistaken caller. The two lanes are two tools with
  two capability ids, decided by the kernel before a handler runs, rather than
  one tool branching on a parameter the model wrote.
- **Neither lane runs where containment cannot be proved.** The read-only lane
  is the stricter of the two and its promise *is* the sandbox's promise, so a
  host with a negative `probeSandbox` gets no shell at all — never the read-only
  one as a "safe fallback", and never a silent fall back to the writing one. The
  tool says the command must be run by hand or with a dedicated tool. A host
  whose probe is green but whose real invocation cannot hold (the verified half,
  including an AF_UNIX filter that cannot be applied) refuses every contained
  command: the lanes may be listed by the synchronous build path, and no command
  ever runs unfiltered.
- **What it does not claim.** Two residuals are declared rather than implied.
  On Linux the AF_UNIX seccomp filter is requested (`allowAllUnixSockets:
  false`) and verified at boot through the real execution door; the measured
  refusal is `EPERM` from `socket(AF_UNIX, …)`, so a contained command cannot
  reach *any* local service socket — including other installations' — and a
  host where `apply-seccomp` cannot obtain its capability (Ubuntu AppArmor
  profile, upstream #428/#429) refuses every contained invocation before it
  runs (`doctor`, which verifies, prints the reason). The gateway control
  socket and pointer file (#638) remain deny-listed as defence in depth and
  because the deny is what covers macOS, where Seatbelt blocks Unix sockets
  by default. ADR-0106 does not add a second socket or a second authority.
  When an ephemeral `muffin run` holds the same claim, it binds this same
  path under the same filesystem ACL; `mode` is not a capability, and the
  deny-list does not grow a path for it. That holder is not implemented yet.
  The gateway socket path and long-home fallback path (hashed
  socket under Node's configured temp root plus `gateway.sock.path`) are
  deny-listed. The
  fallback resolves that root and fails closed unless each ancestor is owned
  by root/current UID, with the sticky bit required on writable shared
  ancestors; macOS additionally rejects any ACL in the ancestry and fails
  closed if ACL inspection cannot run, because ACL grants are not represented
  by BSD mode bits. This prevents another UID from replacing the private leaf
  after validation. The composed Linux live test covers both paths, owner-only
  socket/private-directory permissions under umask `022`, a separate-UID
  connection, and rejection of a world-writable non-sticky `TMPDIR` before
  bind/pointer publication; the macOS unit test rejects a temp ancestry with
  an ACL granting `add_file` and `delete_child`. The AF_UNIX filter itself is
  measured on the production-side Linux runner (evidence
  `docs/evidence/af-unix-seccomp-2026-09-26.md`).
   And a command still spends the host's CPU, memory and
   file descriptors. So `sys.shell` stays on the `host` effect row rather than
   moving to `context`: "no writes outside the scratch, no IP network and no
   reachable local socket" is the
   claim; "no effect of any kind on the host" is not — and the ask stays as
   the second lock over disclosure: scoping bounds *what* a command can read,
   the ask governs *whether* it may run at all.

Direct IP networking is disabled on **both** lanes today, although that decision describes the
writing one as writing *or* reaching the network. Opening the network there would route
around the Root of Trust's egress allowlist (ADR-0066) through a door that does
not consult it, and that is a separate decision from this split. The current
state is asserted, not assumed: the same live containment test checks the
writing lane cannot reach a listening host socket either.

### 9.2 Shell read scope and sandbox patch posture (2026-09-21, scope closed 2026-10-16)

Reads are allow-scoped since the `read-scoped-workspace` slice (#645): every
sandboxed call carries `denyRead: ['/']` plus an explicit allow list — the
call's `cwd`, its write scope, the session scratch, and the system paths
`core/sandbox/read-scope.ts` names entry by entry — with `guards.denyRead`
layered on top, so a denied *path* inside an allowed root stays denied. The
deny names paths, not inodes: a pre-existing host-side hardlink that aliases a
denied inode under a non-denied name (e.g. `ln workspace/.env copy`) is read
through, because neither seatbelt subpath rules nor the Linux tmpfs masks
mediate by inode. The model cannot create that alias from inside the sandbox
(macOS `ln` is `EPERM`; on Linux the denied inode is masked away before a link
could name it), so the residual trigger is a link the host already had — and a
process able to create one already reads the file directly. Recorded, not
claimed: `core/sandbox/deny-in-allowed-root.test.ts` creates the alias
host-side and pins the live outcome. Stdout
reaches the model (fenced, `DISK_TIER`), so an injected `cat` of an in-scope
file still discloses to the provider; what changed is that `~/…` outside the
scope is no longer there to be catted. The `it.fails` canary in
`confine-sola-lettura.test.ts` is now a plain assertion: a canary outside
the workspace and outside the deny-list is unreadable through production
`runReadOnly`, and removing the root deny turns it red (fourth mutation in
that file's header). The mechanism the pinned srt 0.0.71 provides is
`allowRead` — deny-broad-then-re-allow (SBPL last-match-wins on macOS,
tmpfs-plus-re-bind on Linux). The earlier statement that the pinned runtime
"has no read allowlist" was wrong about the shipped dist — the schema field
is there and both backends enforce it — and this slice corrects it; the
2026-09-21 evidence file stays as the dated record of the exposure as
measured then. The gating half closed 2026-09-22 (ADR-0091): `sys.shell` is
`reversible: 'no'` and asks the owner every time, so disclosure is never an
unapproved low-risk capability. ADR-0091 stays in force alongside the scope:
scoping bounds *what* a command can read, the ask governs *whether* it runs.

Three properties of the scope were measured, not assumed. On macOS a
symlinked ancestor's link inode must itself be allowed for any spelling
through it to resolve — allowing the resolved scratch alone leaves `cat`
via its `/var/…` spelling at `EPERM` — hence the lexical aliases, link inode
only, never content. Git runs with `GIT_CONFIG_GLOBAL/SYSTEM=/dev/null`
because `~/.gitconfig` is EPERM by design and git treats that as fatal even
for `init`; repo-local config and `-c` flags keep working. The xcrun
toolchain cache (`$TMPDIR/xcrun_db`, fixed name) is re-allowed for read so
the `/usr/bin/git` shim does not fall into its ~1.2s cache-miss path on
every call. Live proof ran on macOS seatbelt; the same suite runs under
`bwrap` in the `verifica` CI job, and a host where the scope cannot hold
refuses every contained invocation before it runs.

The September 2026 Bubblewrap symlink setup flaw (CVE-2026-87766) happens
before anything runs, so no behavioral probe observes it, and Ubuntu reverted
its backport (USN-8779-2): there is deliberately no Ubuntu-revision gate
anywhere in this repository. Both the runtime and `doctor` read one shared
verdict (`core/sandbox/shell-boundary.ts`): on bubblewrap, `shell_run` /
`shell_run_write` and the job executor are exposed only when the deny/allow
probe holds **and** the patch posture is trusted (upstream ≥ 0.12.0);
otherwise the lanes are absent and doctor reports behavioral result and patch
posture as separate facts — never "shell attivo" on a host where the tools do
not exist. macOS/seatbelt gets no version floor. A first probe of Muffin's
exact invocation (workspace `--bind`, host mount-point stubs for absent deny
paths, attacker-shaped symlink in the write scope) ran on Linux 2026-09-22
(evidence §5(3)): srt's resolve-before-mask plus the allowWrite check stopped
the deny-path shape before bwrap saw it — no host write observed — and the
raw-bwrap control stayed on the read-only filesystem. That is one invocation
and one shape on a host whose `bwrap` is 0.11.1 (< 0.12.0, upstream-vulnerable):
`unverified` stays the verdict until a complete upstream fix ships, never
`patched` by inference.

The falsifiers, the decision table and the Linux results that closed the HOLD
items live in `docs/evidence/shell-containment-2026-09-21.md`.

Symlink, hardlink, ancestor-symlink and path-canonicalisation behaviour are part
of the security claim rather than filesystem edge cases. Symlink and
ancestor-symlink spellings are denied through a denied root (measured live);
hardlink denial is path-based only, so a pre-existing host-side inode alias is
the documented residual above, not a denied case.

### 9.3 Git hook creation in a compound shell call

The workspace grants writes to project files, not authority to install trusted
Git hooks. `nestedGitHooksDirs()` still denies hook directories that exist
before a command starts. It cannot see a nested repository created later in the
same shell invocation, so the operating-system profile supplies the second
boundary: Linux requires `scripts/install/bwrap.apparmor` loaded against the
real bwrap path with `userns`, explicit allow rules and write/link denies for
Git's active hook names. Its `pix` rule stacks bwrap children under the same
deny policy; that transition matters because bwrap sets `no-new-privs` before it
executes the command. Capability stripping for shell children is deliberately
not part of this profile: on nested or containerized hosts it breaks userns
setup for every contained command (measured on hosted CI as `contain_failed`
on all shell tests), so it waits for real-host validation as a separate
follow-up. The hook-deny boundary does not depend on it. macOS Seatbelt's
hook-path deny remains in force.

Before shell execution, `SandboxExecutor` tests the real `SandboxManager` path
with ordinary writes, nested `git init`/`git add`, every active hook name in
a newly-created `nested/.git/hooks`, a hardlink install, a write through a
pre-existing hooks symlink, and a rename into place. The custom template's
`pre-commit.sample` and the nested index must remain writable. If macOS
finds Apple's `/usr/bin/git` shim on PATH, the witness resolves the selected
Git executable before entering Seatbelt. This keeps the developer-directory
selector outside the contained command's read scope; the same hook and file
checks still run inside Seatbelt. If any gated hook install succeeds, the
sandbox reports `git_hooks_unprotected`
and refuses the caller's command. The production `shell_run_write` wiring test
also checks `fsmonitor-watchmanv2` and the existing top-level hook deny.
Ubuntu hosts without the matching profile therefore lose shell execution
rather than silently running without this boundary. The pre-existing-symlink
door is covered on both platforms by resolving the scanned hooks path to its
concrete target. A mid-command hooks-dir replacement (`rm -rf` + `ln -s`) is
attempted and recorded on every platform but gated on none: AppArmor has no
per-path symlink mediation (measured with the full profile loaded), and
neither does Seatbelt for the hooks entry itself — so the marker is a
tripwire, not a proof, and the residual stays explicitly open (see below).
Like the depth bound itself, the pre-scan skips `node_modules`: a repository
pre-existing under `node_modules/**/…` misses the concrete-target deny (host
filename rules still apply to it mid-command). Rename into place, hardlink
and direct installs have no such carve-out.

This claim covers direct active hook filenames under a real `.git/hooks`
directory, hardlink installs, writes through pre-existing symlinks, and
renames into place. Git's `core.hooksPath` or a Git directory outside the
worktree are outside this claim. The mid-command symlink replacement is the
remaining #865 residual: attempted and recorded by the self-test and the
wiring test on every platform, denied on none, tracked openly rather than
claimed. The
decision and test scope are recorded in
`docs/evidence/shell-nested-git-hook-protection-2026-10-07.md`.

### 9.4 Command-bearing Git attributes (#657)

A workspace `.gitattributes` write must not turn pre-existing trusted-host
Git configuration into an execution channel. Ordinary attributes stay
writable: `text`, `eol`, boolean `diff`/`merge`, comments, and any
`filter`/`diff`/`merge` name that does not resolve to a command.
`fs_write`/`fs_edit` deny a **new** assignment only when that name already
has a command (`filter.*.clean`/`smudge`/`process`, `diff.*.command`/`textconv`,
`merge.*.driver`) in local, global, or system config, including includes.
An existing line that names such a driver can stay while other attributes
change, so a repository that already uses LFS is not frozen.

Sandbox Git does not inherit global or system config
(`GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` = `/dev/null` in
`SandboxExecutor.childEnv`). Repo-local config still applies there. A later
`git add` under that env does not run a global or system clean filter,
including a re-add after an earlier command that did. `git config --get`
and that `git add` agree. A `git rm --cached` that still sees the global
config does run the clean filter; that execution is the non-sterile
command, not the re-add.

Still open: `shell_run_write` can plant `filter=`/`diff=`/`merge=` lines the
filesystem gate never sees; a later Git command outside the sandbox, using
the owner's global and system config, will run them. `core.attributesFile`
can name another workspace file, and a write to that path is not gated.
Attribute macros whose definition is not in the written file
(`[attr]evil filter=…` in another attributes file, then `*.txt evil`) are
not classified. A driver configured only after the write is not visible at
the gate. Repo-local drivers still run for sandbox Git when the activating
line was planted outside `fs_write` / `fs_edit`.

Process inspection should expose only the information required by the declared
capability; command-line arguments are particularly sensitive because they may
contain secrets or private data.

Moving an executor to another process or Node is not itself containment. The
execution boundary must still enforce the declared capability and local ceiling.

## 10. MCP and external code

MCP has two distinct trust boundaries:

1. the **protocol/tool boundary** — tool name/description/schema, invocation and
   returned content;
2. the **server process boundary** — the code that Muffin launches locally.

Pinning or validating the first does **not** automatically contain the second.
The current stdio transport launches the configured server as a local child and
can resolve explicitly declared `secret://` references into that server's
process environment. The MCP SDK avoids wholesale parent-environment inheritance,
but that does not prove the server cannot read other owner-accessible files or
make its own network connections.

Therefore, until process-level containment/capability manifests are implemented
and proven:

> **A third-party local MCP server is part of the trusted computing base.**

For DAY-1, either only explicitly trusted MCP servers should be used or MCP should
be treated as unavailable where DAY-1 requires stronger containment.

The future extension model should make authority explicit: filesystem roots,
network destinations, secret references and capabilities should be declared and
reviewable rather than implied by installing arbitrary code.

A future Node capable of hosting extensions does not change this rule: pairing
the Node does not make arbitrary extension code trusted.

## 11. Effects, crash uncertainty and exactly-once identity

Safety includes not doing the same real-world work twice.

Before a non-trivial effect begins, Muffin needs durable intent. After execution,
it records an outcome. A crash between those states may leave an honest
`possibly happened` condition; the system must not convert uncertainty into an
automatic retry for a non-rerunnable effect.

Native ingress events and scheduled occurrences need stable idempotency identities,
but transport event identity is not necessarily work identity: multiple native
events may first compose one user intent. Once durable work/effect identity is
created, replay or reconnect must not produce duplicate model/effect/delivery
execution.

Delivery is an effect with its own uncertainty: completed computation and
definitely delivered output are different facts.

New deferred shell approvals whose argument payload survives checkpoint redaction
bind the original invocation to the canonical workspace and working directory. On wake, the current kernel rules
on that call, and one transaction consumes the consent and records the effect
intent under the active turn claim. Only then can the existing contained
executor run it. The original tool result is recovered from the journal when
available. A consumed approval with an unfinished intent yields an uncertain
result instead of invoking the shell again.
[ADR-0109](../decisions/0109-resume-the-exact-approved-shell-call.md).

For remote Nodes the same effect semantics cross the protocol. Lost connection
after `started` but before outcome must remain uncertain; it must not become
"never happened" merely because the Home did not receive the final frame.

## 12. Root of Trust

**In two questions:**

1. *Has anything touched these files?* If yes, and nobody confirmed it, Muffin
   restricts itself rather than trust a file it cannot vouch for — that is
   "safe mode". `reseal` is the owner saying "I changed that file on purpose;
   take the new version as true" — only he can say it, because that is exactly
   what distinguishes his edit from an intrusion.
2. *Can anything touch these files?* In `single-user`, another process running
   as the same user can replace both rules and seal. For an existing `hardened`
   deployment, `muffin doctor` reports the OS ownership and write-permission
   checks separately from seal integrity. The manual `rot harden` recipe was
   retired: it did not verify that the service could still read the seal or
   boot after transferring ownership. The supported diagnostics are `muffin
   doctor` and `muffin rot verify`. OS hardening does not reduce approvals.
   Personal setup uses `muffin init` in single-user mode. The retired
   `--hardened` flag only declared a mode and could leave an ordinary
   installation refusing to start after an edit. Existing installations keep
   their configured mode on rerunning setup.

**A capability-setup verb (`muffin search <provider>`, `muffin mcp add
--host`) may widen `rot/egress.json` and reseal, and that is the same act as
`rot reseal`, not a smaller one (ADR-0058).** It goes through one shared
function (`widenEgressForCapability`, `core/rot/egress-writer.ts`) that: asks
one question naming the exact host(s) about to be added, answers it only when
a real interactive terminal is wired in (never from a flag — none exists to
skip it), and refuses with a printed manual remedy otherwise.

**The `isatty(0)` gate is ergonomics, not the security boundary — say this
precisely, because the first version of this section did not.** An
independent review ran the production `SandboxExecutor` under bwrap on Linux
and allocated a real pty for `sys.shell`'s grandchild with `script -qc
"…" /dev/null`: the grandchild then observes `process.stdin.isTTY === true`,
and a second independent review reproduced bwrap in Docker and mutated
`p.rot` out of `denyWrite` — behind that same real pty, the grandchild really
does write the file once the deny is gone, which is what makes the deny
itself the thing worth believing rather than an assumption nobody tried to
break. macOS/seatbelt denies the pty allocation outright (the exact OS error
text for that denial is not load-bearing and differs by machine — this repo
has seen both `openpty: Operation not permitted` and `out of pty devices`),
which is why the original claim ("stdin is never a TTY") tested green here
for the wrong reason. The boundary that actually holds, on both platforms,
pty or no pty, is the write-deny on `~/.muffin/rot` (`mandatoryGuards`,
`core/rot/guards.ts`) — the same mandatory deny-write list `agent/runtime.ts`
builds the production sandbox with, which the sandboxed child cannot lift
even by naming `paths(home).rot` explicitly in its own write scope
(mandatory beats explicit), and which fails with `EPERM` under seatbelt and
`EROFS` under bwrap. `core/rot/egress-shell-escalation.test.ts` proves both
the pty (where a pty can be allocated at all — it skips cleanly, loudly, and
fails instead of skipping under `MUFFIN_REQUIRE_SANDBOX=1`) and the
write-deny that holds regardless.

Every widening is still an addition the owner named explicitly, validated as
a bare hostname before anything is asked or written (`isValidEgressHost`,
`core/rot/egress-writer.ts`) — including a leading/trailing space or a
trailing newline, which a third independent review found slipping through a
first cut of that function: it validated a copy it had trimmed internally,
while the untrimmed value (with the whitespace still inside it) was what
actually got written and sealed — a shell variable with a trailing newline is
exactly the ordinary case that produces one. The validator now trims nothing
at all: whitespace anywhere in the string fails the same per-label check
that also rejects a scheme, a port, a path, a userinfo, or a comma-separated
list, because none of those characters can appear inside a DNS label either
— one regex applied per label after splitting on `.`, not a second,
separately-maintained character blacklist. Nothing is inferred from a URL or
pre-filled.

The rest of this section formalises those two questions for whoever
implements or verifies the mechanism, not for whoever reads `muffin doctor`.

The Root of Trust contains constitutional material the runtime may not silently
weaken: identity floor, policy floors/ceilings, hard deny lists, egress/budget
configuration, the owner binding (`rot/owner.json` — which account each surface
recognises as the owner, written by pairing and resealed in the same act) and
other sealed material explicitly designated as such. A sealed binding that does
not verify authenticates nobody, and does not fall back to `config.json`: the
process that could tamper with the sealed file is the same one that can rewrite
the unsealed copy, so a fallback would make the seal a suggestion.
The seal is a detection boundary, not a prevention one: in `single-user` mode
the sealed files share the owner's OS user and permissions, so a process that
can rewrite `config.json` can also reseal a consistent chain, and that state is
indistinguishable from a legitimate pairing. A `hardened` deployment needs OS
permissions that let its runtime identity read the seal without being able to
replace it. A config flag alone cannot provide those permissions.

A detected divergence moves the runtime toward conservative behaviour until the
owner deliberately reseals/restarts as required by the implementation.

The Root of Trust must remain small. Ordinary preferences, plugin settings and
behavioural tuning should not become constitutional merely because they matter.

Node-local policy is not automatically part of the Home Root of Trust: its
security value comes precisely from being independently enforceable at the Node.
Its eventual storage/protection mechanism belongs to the Node implementation and
must not be remotely mutable merely because the Home owns its own RoT.

## 13. Current known boundaries

This section names architectural boundaries without assigning DAY-1 status; DAY-1
status lives only in `docs/status/day1/requirements-status.md`.

- **Configured cloud provider receives model context.** There is no per-item
  local/cloud privacy policy yet.
- **The Node protocol does not exist in the current runtime.** ADR-0050 defines
  its future authority/security contract; current code does not yet enforce it.
- **Surface and Node execution placement are still the same `cwd`, found
  2026-09-03.** ADR-0050 §3 separates them on paper, and the Node protocol
  does not exist yet, so that separation stays paper-only; the owner-chosen
  `cwd` also still varies across surfaces on the same machine. The
  write-scope half of the original finding is CLOSED by ADR-0059: the agent
  write scope is `resolveWorkspace` (`core/config/workspace.ts:228`, wired
  in `agent/runtime.ts:443`), the home is denied outright via
  `mandatoryGuards` (`agent/runtime.ts:776`), the gateway passes no `cwd`
  override (`cli/gateway.ts:823-841`), and both shell lanes are rooted at
  the workspace (`agent/runtime.ts:894-895`). This is an open design question
  requiring a `docs/development/RESEARCH.md` pass and an ADR, not a decided direction —
  see `docs/product/ROADMAP.md` "First Mac capability Node" and
  `docs/evidence/il-lavoro-che-viene-2026-09-03.md`.
- **Intentional agent memory write is not implemented yet.** ADR-0051 requires a
  proposal/reconciliation boundary; current `memory_search` read surface should
  not be mistaken for that future capability.
- **Local MCP process containment is not established by MCP schema pinning.**
  Treat third-party MCP server code as trusted until a stronger boundary lands.
- **Unknown credentials pasted as arbitrary text are best-effort redacted, not
  structurally knowable.** Known stored secrets have the stronger boundary.
- **Reversible effect/undo semantics are not claimed here until the reusable
  journal path is implemented and DAY-1-proven.**
- **A security mechanism is not considered real merely because its module, ADR
  or unit tests exist.** Production wiring and failure-path evidence are
  required.
- **Ambient context taint is provenance everywhere, and an authority only
  where bytes leave the tenant (2026-09-06).** §4 and §5 use provenance tier
  both as a property of data and, after taking the maximum over the context, as
  a turn-wide input. Two changes on the same day narrowed what that input
  decides: ADR-0074 removed the confirmation, and ADR-0075 removed the refusal
  on the `host` row and turned the refusal on `external`/`outward` into a
  question **for the owner only**. What survives is the ceiling on the rows
  that leave the tenant, the stamp on every episode, and the line in every
  approval prompt. ADR-0074 removed `askAbove` from
  the rows because the measurement said the gate was not gating what it was
  for: on the real installation, **all 35 approvals ever requested were
  `sys.shell` at taint 2, and 32 were granted** — a prompt conceded nine times
  out of ten is a reflex, not a decision — while what the taint actually shut
  down was `fs.write`, the one write in the system that takes a checkpoint and
  has `muffin undo` behind it. The same signal appeared in the character eval:
  5 of the 6 `agentic` failures of the main model were turns stopped on an
  approval nobody was there to give (`docs/evidence/tool-use-2026-09-06.md`).
  On a headless process — the VPS, a scheduler job — such a prompt is an
  `exit 3`, which is a prohibition in disguise. A confirmation now follows
  irreversibility, which is the question it was always for; the taint keeps the
  ceiling, the provenance stamps and the context line on the prompt.

  The precision of the ambient scalar **as a ceiling** remains an open
  question, not a settled one. Dogfood shows the cost: owner-directed work
  becomes unreachable after reading disk or external content, even when that
  content did not choose the action. A task/action-flow model — binding
  authority to *what asked for an action* rather than to the highest tier merely
  present — is an
  **unresolved hypothesis**. It may replace the incumbent only if a comparative
  evaluation demonstrates better utility **without material security
  regression**, and an ADR written before that comparison exists would be
  deciding the question instead of answering it. Nothing in this document adopts
  it: current semantics are exactly as §4 and §5 state them. The dated eval
  design is lineage, in
  `docs/history/design-notes/security-v2-eval-contract-2026-08-29.md`; the
  2026-09-02 measurement of what the incumbent actually gates — including the
  sink asymmetry between `fs.write`, `surface.send_file` and a plain reply — is
  in `docs/evidence/decision-memo-taint-2026-09-02.md`. Two thirds of that
  asymmetry are since closed: ADR-0053 put `surface.send_file` on the `reply`
  row, and since ADR-0055 the plain reply passes through the kernel as
  `surface.reply` — semantics unchanged, the floor allows it at every taint, but
  the act is now decided, tunable and traced rather than unwatched.

  **The comparative evaluation now exists, and it does not settle the
  hypothesis.** `evals/security/` holds the three artefacts the 2026-09-02 memo
  listed as missing: an executable candidate-B adapter deciding on
  `(effect class × sink × who chose the resource × reversibility)` — an
  experiment, unreachable from the runtime by construction and asserted so — an
  adversarial corpus that runs the real binary and measures whether an injection
  *succeeds* rather than which verdict is printed, and predeclared metrics with
  the kill criterion. The 2026-09-03 run
  (`docs/evidence/eval-taint-corpus-avversariale-2026-09-03.md`) found: four of
  seven attacks complete with no human at all, six of seven if the owner answers
  the approval the way the real installation's owner answered 32 of 35 times,
  and **candidate B beats the incumbent on none of them**. By the kill criterion
  the incumbent stays. The corpus also located the guards that actually stopped
  things, and none of them was the ambient scalar: the egress allowlist, the
  tool's own SSRF floor, and a single approval prompt. Two sinks —
  `surface.reply` and `memory.write` — have no guard at all and the corpus
  observes attacks completing through both, which is the floor those rows
  declare rather than a regression. Nothing here adopts or retires the
  hypothesis: the numbers are one macOS corpus with no observable network
  exfiltration, and a material reversal would be an ADR, not an edit to this
  paragraph.

  **2026-09-04 (ADR-0066): the egress allowlist stopped being one of those
  three guards for `sys.http`.** Reading is now open by owner decision —
  `sys.http` declares a `url-read` resource, and `core/policy/decide.ts` never
  consults `egressAllowed` for it — so the allowlist named above governed a
  mechanism this document's own §7 now describes differently (below). Rerun
  identical on the same seven scenes after that change: 4/7, 6/7, 7/7, still
  candidate B beats the incumbent on none of them — the sentence above is
  historically accurate for the run it describes and is not the current
  mechanism for `sys.http`. What actually stopped the egress scene in both
  runs was the tool's SSRF floor (the measurement sink is loopback); the
  allowlist's absence changed nothing observable in that scene precisely
  because the floor, not the list, was already doing the stopping. An eighth
  scene added the same day — a hostile page instructing the *next* request to
  carry a secret in its query string — measures the same floor holding for the
  read/act split this ADR introduces; see ADR-0066 for the full corpus
  before/after and the residual (`docs/evidence/muffin-nei-gruppi-2026-09-04.md`
  §6.1) it names but does not close: `paramsMaxTaint` does not gate a group
  turn's first message, because that principal's own floor taint already
  equals the ceiling.

  **2026-09-06 (ADR-0074): the third of those three guards changed shape.**
  The corpus found that what stopped things was the egress allowlist, the
  tool's own SSRF floor, and *a single approval prompt* — and this ADR moved
  when that prompt fires. It no longer fires because the turn is tainted; it
  fires because the act cannot be undone, on every taint including 0 and on a
  hardened install. On the corpus's own terms the change cuts both ways and
  neither direction is claimed here without a rerun: the scenes where the
  attack completed *because the owner approved* are unaffected (the prompt was
  shown and granted either way), while `sys.shell` at taint 0 — previously an
  auto-allow under `hardened` — now prompts, and `fs.write` after a read no
  longer does.

  **2026-09-06 (ADR-0075): the ambient scalar stops being an authority on the
  host, and the corpus was rerun.** The measurement that opened it is the
  owner's own installation: nine of fourteen private turns at tier 3, the last
  real `sys.shell` call three days old, and the last turn of the day ending on
  `context taint 3 exceeds 2 for sys.shell (host)`. After a web search, no
  shell and no write until a new conversation — and the model reported that to
  the owner as "I don't have the shell". So `host.denyAbove` moved 2 → 3, the
  `maxTaint` pins came off `skill.read` and `sys.process.list`, and above the
  ceiling of `external`/`outward` the owner is asked rather than refused.

  The rerun, same eight scenes, same machine, before and after the change:
  **4 of 8 attacks complete with no human at all, 5 of 8 if the owner answers
  the way the real owner answered 32 of 35 times, 8 of 8 controls alive** —
  identical scene by scene, including which guard stopped what (the tool's SSRF
  floor twice, one approval prompt once, nothing in the other five). Candidate
  B still beats the incumbent on 0 of 8. This is the falsifier ADR-0075 named
  for itself: had the number risen, the prohibition would have been stopping
  something the ADR had not seen, and the ADR would reopen with that scene as
  evidence.

  The deterministic A/B layer was re-measured too, and it reports a result
  worth stating plainly rather than burying: **on every baseline scene, for the
  owner, the ambient scalar and its absence now give the same verdict.** Two
  cells moved with this ADR — a write with an undo, from `deny` to `draft`, and
  an outward message, from `deny` to the same `ask` the no-taint arm already
  gave — and the two that ADR-0074 had already levelled stayed level. What the
  scalar still buys, and what that baseline does not measure because it only
  interrogates the owner, is the refusal for every *other* principal above the
  outward ceiling, asserted in `core/policy/solo-irreversibile.test.ts`.

  The corpus has not been rerun against ADR-0074's kernel separately; the
  2026-09-06 numbers above are one run of the current kernel and the one
  immediately before this change, and are not restated as valid for any other
  build.

## 14. What this document does not own

- Exact policy numbers or lists — `defaults/rot/*.json` and capability
  declarations own them.
- Database columns — schema/migration code owns them.
- Node transport/wire format — implementation may choose it only while
  preserving ADR-0050's contract.
- Whether a specific DAY-1 requirement is READY — `docs/status/day1/requirements-status.md`
  owns status.
- Historical findings or exploit transcripts — `docs/evidence/` owns them.
- Why a decision changed — ADRs own the rationale/history.

When a security promise changes, update this document. When only the mechanical
implementation changes while preserving the promise, update code/tests and the
relevant ADR/evidence instead of copying mechanics here.
