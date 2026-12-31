# Where Muffin works

A turn uses its **workspace** as the default directory for file operations. The
default is `~/muffin-workspace`, a sibling of `~/.muffin` and never a child of it.

The supervised gateway and `muffin run` cannot choose a workspace by standing in
one: launchd starts the gateway inside the home, and `muffin run` forwards the
turn to the gateway. Declare the project once instead:

```sh
muffin workspace set ~/dev/progetto
muffin gateway restart
```

`muffin workspace` shows the declaration, the directory actually in effect and
where that answer comes from. `muffin workspace clear` returns to the default.

## Precedence

1. The directory the REPL was opened in, when it is a real project.
2. `MUFFIN_WORKSPACE`, for one session.
3. `workspace` in `config.json`, written by `muffin workspace set`.
4. The default, `~/muffin-workspace`.

`muffin workspace set` refuses the install and anything inside it: `~/.muffin`
holds memory, sessions and the seal, and no turn may write there. The command
also refuses a path that does not exist or is not a directory.

## Additional project grants

The owner can grant file access to additional folders without changing the
workspace. The grant is read-only by default. Add `--scrittura` when Muffin
should also edit files in that project.

```sh
muffin progetto aggiungi ~/dev/example
muffin progetto lista
```

The list keeps the grant ID and original path when a folder is missing or its
path resolves elsewhere. It displays `non disponibile` until that path is
available again or you revoke the grant. After moving a project, grant its new
path explicitly and revoke the old grant with `muffin progetto revoca <id>`.
Grants and revocations apply from the next file tool call.

For a conversation about one granted project, use `muffin run --project <id> <goal>`
with the running gateway, or `/progetto <id> <goal>` in your private Telegram chat
with Muffin. The Work has its own conversation context and an empty tool menu.
If the task depends on `AGENTS.md` or `CLAUDE.md`, include the relevant excerpt
in the request. Local reference files stay on disk. Submitted project text
matching known credential shapes is omitted before model inference.
The existing grant must still match when the Work resumes. For Work started
before project context was isolated, open a fresh Work with the same project.
For a continuable project Work opened from the terminal, use
`muffin resume <turn-id> --note "text"` to add a note and continue it. The
note is saved in that Work when its first inference request is authorized
for dispatch. If that check refuses the request, the Work stays continuable
with its existing checkpoint. Use `muffin resume <turn-id>` to continue
without adding a note.

## Coding: commands in a granted root

Read, search and edit are the file tools. For tests, builds and lint there is
`coding_run`: a sandboxed command inside exactly one granted root — the
workspace, or a project/worktree granted write+commands
(`muffin progetto aggiungi <dir> --scrittura --comandi`; read, write and
commands are separate grants, and the whole home is never the default).
Writes stay inside the root, its `.git` is never writable, the network is
off, and a shadow-git checkpoint is taken first so `/annulla` can undo it.

In the workspace the first command of a session asks; your yes is a session
grant for that root (`/coding` shows it, `/coding revoca` removes it). In a
granted project the owner grant is the authority. The narrowest grant
covering a folder always binds: revoking or downgrading a worktree grant
inside the workspace stops commands there instead of letting the session
grant take over. A workspace that is your whole home refuses the coding
lane. Either way the command asks again — with every reason on the card —
when the checkpoint cannot cover the whole tree (for example
`node_modules` or a nested repo), on macOS (where the sandbox cannot yet
block local sockets), or in a turn carrying untrusted web content. The
checkpoint also records empty directories and file/directory modes, and
`/annulla` restores every root a turn touched, declaring any part it
could not undo.

Repositories: `repo_clone` clones a remote https repository into
`<workspace>/repos/` (local paths, `file:`, ssh, localhost in any spelling,
and URLs with credentials, a query string or a fragment are refused; a
local folder is granted with `muffin progetto aggiungi`). The card shows
the real destination, and a symlink inside the workspace cannot redirect
a clone or a worktree outside it. The clone host is resolved and refused
when it points at a non-public address; git resolves it again when it
connects, so DNS is not pinned against a rebinding answer — a declared
residual. `repo_worktree` creates one worktree per task under
`<workspace>/worktrees/`, on branch `muffin/<task>`, based on the repo's
real default branch detected from `origin/HEAD` and saved per repo —
never a hardcoded guess. The owner can configure a different base per
project with `muffin progetto base <dir> <branch>` (muffin-agent itself:
origin/HEAD is `main`, work bases on `dev` by that explicit choice), a
per-task `base` override wins over both, and a repo whose base cannot be
determined is refused until one is given. It grants exactly that worktree root; for a local repo the
checkout's write grant is re-verified every time, by path and by id. The
common gitdir never becomes writable as a whole, so committing and
pushing stay outside this lane for now. `repo_list` shows repos,
worktrees and grants.

The general `shell_run`/`shell_run_write` lanes still ask every time
(ADR-0091): they are not scoped to a granted coding root.

## GitHub reads

A GitHub repository grant is separate from local project access and the
account used for Git operations. In GitHub, select and verify a dedicated
fine-grained credential for the one repository you will grant to Muffin. Give
it read-only repository permissions for Issues, Pull requests and Commit
statuses. For private check runs, GitHub documents a fine-grained GitHub App
token with Checks read access. Use an installation token restricted to the
same repository if you need those checks. GitHub may also allow credentials
to read public resources. [GitHub token settings](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token) · [Check run permissions](https://docs.github.com/en/rest/checks/runs?apiVersion=2022-11-28#list-check-runs-for-a-git-reference)

Allow `api.github.com` in the Home's existing `rot/egress.json` policy.

```sh
muffin secret set github_read_token
muffin github connect OWNER/REPO
muffin github status --verify
```

Enter the credential at the masked prompt or supply it via stdin. Ask Muffin
to read a numbered issue or the state and checks of a numbered pull request
in that repository. The PR response includes its head commit, up to 20 recent
check runs and commit statuses for that SHA, and a separate diagnostic for an
unavailable check or status read. A head with zero status contexts has no
combined status to report. These reads only establish evidence for that SHA.
Overall PR CI, including workflows on the test-merge commit, is outside their
scope. `muffin github status` and `muffin doctor` inspect local
setup offline. `status --verify` checks repository metadata. The grant in
Muffin limits which repository the connector can read. Verify the separate
credential's repository selection and permissions in GitHub. GitHub checks
each read permission at use. Its REST reads address the repository by owner
and name. Muffin checks its saved repository ID before fetching and before
showing the result.

`muffin github disconnect` removes this Home's grant immediately. Revoke the
credential separately in GitHub. Browser account linking and automatic
credential renewal require a supported owner authorization flow.
