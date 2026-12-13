# F7 Worktree authority and isolation evidence

Scope [#1102](https://github.com/muffin-project/muffin-agent/issues/1102).
Baseline `dev` at `d446785a6476d9e8fa43d9fafbb928c34535552f`, with
[#1208](https://github.com/muffin-project/muffin-agent/pull/1208) and
[#1213](https://github.com/muffin-project/muffin-agent/pull/1213) integrated.
Work-scoped Git mutation would require CRITICAL verification. This slice
adds a compiled acceptance check for the existing conversational boundary.

## Observed boundary

- `ProjectRegistry.select` persists the grant ID, canonical checkout path
  and a version derived from the grant and root directory identity. The
  selection carries no Git directory, common directory, base commit or
  authority over repository metadata. Replacing the grant invalidates saved
  Work on the same path. `--git local` is recorded in the grant and unused by
  this path.
- The gateway resolves the project ID and persists the selection in the Work.
  The loop revalidates it before a provider call and drives the Work with
  an empty tool list. CLI and Telegram can select an already granted checkout.
  A recognized standalone Git store is refused by the conversational selector.
- In a self-contained ordinary repository, adding a detached worktree with
  checkout deferred registers it under the source repository's common
  metadata immediately. Materializing the pinned commit fills the scratch
  checkout. Clean removal of that exact scratch restores the original
  registration list. Shared configuration, branch refs and existing dirty
  checkout files can stay intact throughout. This tests standard Git
  behavior with Git 2.56.1, no remote, and hooks disabled. Git documents
  the shared directory and the checkout hook. [Git worktree](https://git-scm.com/docs/git-worktree#_details), [Git repository layout](https://git-scm.com/docs/gitrepository-layout), [Git hooks](https://git-scm.com/docs/githooks#_post_checkout)

## Options considered

| Option | Evidence and decision |
| --- | --- |
| Create a linked checkout on Work start using the existing selection | Deferred checkout avoids materializing files at registration time, but already writes into the common Git directory. An imported linked checkout can have a common directory outside its grant. A grant hash can identify the selected checkout root without identifying that common directory. Defer creation until the mutation has its own host-authorized boundary and lifecycle. [Git worktree](https://git-scm.com/docs/git-worktree#_details) |
| Add an explicit owner-managed scratch lifecycle | Codex documents explicit worktree selection and lifecycle management. Hermes documents hook and filter isolation for checkout, plus retention of dirty or unpushed work. OpenClaw documents independently configured workspace access and execution isolation. These are separate controls Muffin would need to verify for its own Work. A detached clean status alone cannot prove it is safe to remove a scratch that may contain new commits. [Codex worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees), [Hermes Git worktrees](https://hermes-agent.nousresearch.com/docs/user-guide/git-worktrees), [OpenClaw sandboxing](https://docs.openclaw.ai/gateway/sandboxing) |
| Select a preexisting, separately granted checkout for conversational Work | This is already wired on `dev`. Add regression coverage that two checkouts sharing one Git store have independent Work and grant identities across restart. The fixture owns its whole lifecycle and removes only the new, clean detached checkout. |

## Handoff

The next provisioning slice needs a host-validated repository identity
scoped to the exact existing grant, with the commit and the destinations
visible to the owner before the effect. Creation and removal need durable
evidence of which checkout the Work created, no repository-controlled
programs during materialization, and clean removal that preserves existing
registrations and any new unpreserved work. Establish this first on a
characterized ordinary checkout whose metadata is inside the authorized root.
An imported linked checkout or standalone Git store requires a separate
authority decision if its common metadata lies outside that root.

Making a scratch writable for model commands also requires the final
[#1068](https://github.com/muffin-project/muffin-agent/pull/1068) boundary.
The selected Work must supply the only writable root for project execution
and the checkpoint used by `/annulla`. Revocation and deferred consent
need to revalidate that same Work, grant and scratch identity before spawn.
The existing F3 change set owns the executor, loop, approval and checkpoint
paths. [#1221](https://github.com/muffin-project/muffin-agent/pull/1221)
owns shell approval binding. This evidence does not require either draft to
change.

The compiled fixture checks two Work records against the same Git store,
restarts the gateway, replaces only the scratch grant, then exercises resume
on both. It checks that the stale Work makes no provider call, the sibling
resumes, the replacement has a new version, the provider receives no tools,
and Git registrations, refs, config and dirty source files are preserved.
It uses a synthetic provider and repositories. No native Muffin sandbox or
live test bot is exercised by this fixture.
