# Installing Muffin

> **One command.** On a fresh Linux or macOS machine with a user account and
> the normal command-line tools needed to fetch this script, this is the public
> installation path:
>
> ```bash
> curl -fsSL https://raw.githubusercontent.com/muffin-project/muffin-agent/dev/bootstrap.sh | sh
> ```
>
> `bootstrap.sh` is intentionally tiny: it stages the canonical `install.sh`
> first and gives that installer the terminal back on stdin. That distinction
> matters because a shell reading `curl | sh` has a pipe on stdin; without the
> shim, the setup cannot safely ask for a hidden model credential or consent and
> the supposedly one-command path stops at “run `muffin init`”. The bootstrap
> never reads a secret itself.
>
> **Personal install:** run it from your normal, unprivileged account.
>
> **Provider gives you root SSH:** on Ubuntu, the bootstrap creates a locked,
> non-login `muffin` account, then runs the build, setup and gateway as that
> account. Code, Node and private data live under `/var/lib/muffin`; operate it
> with `muffin ...` from the root login, or `sudo muffin ...` from an admin
> account (`muffin-agent` is used if `muffin` would conflict with a host
> command). The installer asks systemd to keep the account's
> user manager available after logout and at boot (“linger”). A disposable
> Ubuntu 24.04 VM confirmed that the gateway runs as `muffin`, returns after a
> reboot, updates and rolls back, and can be removed while preserving the
> account and data. This path is still not release-verified: it used an invalid
> test key and did not exercise Telegram. See the evidence report for the exact
> limits.
>
> **Immutable root code.** The bootstrap does not execute a mutable branch as
> root: it resolves one **commit SHA** (GitHub over HTTPS is the transport/trust
> provider), fetches `install.sh` from
> `raw.githubusercontent.com/<repo>/<sha>/install.sh`, prints it, and passes it
> down so the build checks out that same commit (`MUFFIN_REF` overrides it for
> pinned runs; anything that is not a 40-hex commit is refused).
> Signing/attestation is later hardening, not a prerequisite. The *public
> unauthenticated* bootstrap (`curl …/dev/bootstrap.sh | sh`) cannot be
> truthfully verified while the repository is private: it is the one check
> deferred to publication, with no simulated evidence standing in for it.
>
> **Containment stays fail-closed.** On Ubuntu 24.04+ the kernel restricts
> unprivileged user namespaces, which bubblewrap needs. The installer detects
> it and offers Muffin's packaged, versioned AppArmor profile
> (`scripts/install/bwrap.apparmor`); it is applied only with explicit consent
> (`MUFFIN_APPLY_SANDBOX_PROFILE=1`, or an interactive yes). With no consent, or
> if the application fails, the installation still completes but **shell and job
> execution stay disabled** — never an unsandboxed fallback, never a silent host
> policy change. `muffin doctor` names the missing capability and the remedy.
> See `docs/architecture/SECURITY.md` §9.
>
> A personal install stores data in `~/.muffin`. A root-managed install stores
> it in `/var/lib/muffin/.muffin`. Where the local supervisor supports it, the
> gateway runs in the background.

The install mechanics live in `install.sh` itself. `bootstrap.sh` owns the
pipe-to-controlling-TTY handoff; `install.sh` checks the privilege boundary and
selects the personal or root-managed path. This page says what the command is
for, what it will do to your machine, and how to undo it.

For your first conversation with a model on your own machine, follow
[Connect a local server](LOCAL-INFERENCE.md#connect-a-local-server).
For hosted providers, see [Provider and model selection](PROVIDERS.md).

## Install modes: personal (default) and checkout

`install.sh` never guesses the mode from where the script happens to sit.

- **personal** — the default, and what the public command uses. Code and Node
  go under `~/.local/share/muffin`, releases under
  `~/.local/share/muffin/src/.releases`, and the launcher in `~/.local/bin`.
  Running `./install.sh` from a clone is a personal install: your command and
  updater state are not bound to that checkout, and no `.releases/` is written
  there.
- **checkout** — development only, and explicit: `--checkout` or
  `MUFFIN_MODE=checkout`. The launcher points at *this* checkout's `dist/`, and
  `muffin update` stores releases under its `.releases/`. It refuses to run
  outside a `muffin-agent` checkout, and it warns that the launcher follows that
  checkout.

`install.sh --paths` prints the resolved source, releases, Node, launcher and
runtime data home and changes nothing on the machine — useful before an install
and for scripts that need to know where things will land.

## Receiving the result of background work

A result of background work goes back to the conversation that asked. A request
from the terminal (`muffin`, or `muffin run` forwarded to the gateway) cannot
receive messages after it exits, so its result goes to your primary messaging
surface (`surfaces.default`, set with `muffin surface default`), in your own
paired chat there and nowhere else. If the primary surface is the terminal or
none is connected, Muffin reports that no job was created.

## What it does, in order

| Step | What ends up where |
|---|---|
| Bootstrap | stages the canonical installer and restores the controlling TTY when one exists |
| OS packages | `git`, `curl`, `xz-utils` if missing; Linux sandbox dependencies when needed |
| Node 22 | `~/.local/share/muffin/node` — the official tarball, only if the machine has no Node ≥ 22 already |
| Source | `~/.local/share/muffin/src` — a real git checkout, cloned from the channel you asked for |
| Build | `npm ci` in that checkout, producing `dist/` |
| Command | `~/.local/bin/muffin` → a symlink into that build |
| Setup | `muffin init` — creates `~/.muffin`, connects OpenRouter (OAuth or a key) or another API key `0600`, seals the root of trust |
| Supervisor | `muffin gateway install --write --start` — writes the user unit, loads it, enables linger where applicable |

For a personal install, Muffin's files stay in your home except for optional
OS packages. For a root-managed install, root also installs required OS
packages and the command shim in `/usr/local/bin`; the service account and
program are under `/var/lib/muffin`. If passwordless `sudo` is not available on
Linux the personal installer prints the one package-manager line it cannot
perform and continues where it safely can.

Text setup for Telegram and Discord can finish before the local voice model is
present. Muffin never downloads the whisper model (~142 MiB) without recorded
consent: pass `--download-voice-model` to `muffin surface enable telegram` to record
that consent, download the model then, and smoke-test the real transcription
chain. Voice notes are listened to on Telegram only; on Discord the flag
records no consent and downloads nothing. Without the flag, enable and `muffin doctor`
declare exactly which pieces are missing (`ffmpeg`, `whisper-cli`, model)
before the first voice note arrives. With consent recorded, a failed download
is retried on the first voice note that needs local transcription.
`audio.mode` in `config.json` can declare routing: `auto` (default, measured
on the provider catalogue), `local` (always transcribe at home, no catalogue
question), or `direct` (never transcribe locally). `muffin doctor` also
reports the last voice note's branch and stage timings (no content).

Spoken replies are off unless you declare them: set `audio.tts.piperModel`
in `config.json` to a local [Piper](https://github.com/OHF-Voice/piper1-gpl)
voice (`.onnx` with its `.onnx.json` beside it; `pip install piper-tts`
provides the `piper` command, voices live at `rhasspy/piper-voices` on
Hugging Face — Muffin downloads neither). Synthesis is local only: the
spoken text never leaves the house, there is no cloud TTS and no voice
cloning. Muffin speaks only in your own paired Telegram DM, only when you
sent a voice note or explicitly asked for a spoken reply, and only for
answers up to 600 spoken characters; the written answer is always
delivered beside the voice bubble, and a synthesis failure says why next
to the text. `muffin doctor` declares the feature off, names any missing
piece with its remedy, smoke-tests the real synthesis chain when ready,
and reports the last spoken reply's timings (no content).

## Capability plugins and `muffin doctor` in plain words

Some abilities are optional pieces Muffin can install into its own home —
never silently, and never by handing you a list of technical chores.
`muffin capability list` says what exists and how it stands, in plain
words; `muffin capability status` groups it as **ready**, **I can fix it**
(after your explicit yes), or **needs you** (a real decision only you can
make). `muffin doctor` ends with the same plain summary whenever something
needs attention.

Installing is a proposal you approve exactly as shown: what you get, how
much is downloaded and from where, and what it will be allowed to do.
`muffin capability install <id>` only shows the proposal;
`muffin capability install <id> --yes` is your yes, bound to that exact
proposal — if the download, size, or permissions change, Muffin asks
again. Downloads are verified against a pinned checksum, installed
atomically inside `~/.muffin/capabilities/`, smoke-tested before they
count as ready, and recorded in a content-free receipt log. You can turn
a capability off (`disable`), back on (`enable`), or remove it entirely
(`remove`) at any time.

The local voice (Piper) is the first declared capability, and it is
currently **blocked on a license decision**: the Piper engine is GPL-3.0
and the Italian voice carries its own license, so Muffin will not fetch
it until that is decided and the package for your machine is verified.
Until then the manual setup above keeps working, and `muffin doctor`
says exactly that instead of pretending.

## Updating an existing installation

`muffin update` installs newly shipped defaults that are missing from your
installation. Run `muffin migrate` to see which existing defaults are eligible
for adoption, which budget fields can be added, and whether your previous
identity needs a decision. The overview is read-only and omits the text of
your preferences.

Run `muffin migrate --apply` to apply the eligible changes in one command. It
keeps existing budget values and the configured timezone. A rewritten identity
stays active until you choose which preferences to carry forward. The command
reports the files it updated and any failures. If an operation fails after
another has succeeded, review `muffin migrate` again before retrying.

For a narrower change, `muffin adopt` takes an explicit file or `--tutto`.
`muffin rot migrate` shows the personal preferences eligible for `user.md`
and asks for confirmation on a terminal.

## Linux shell containment

Linux shell commands run only when Muffin's runtime checks confirm both that
bubblewrap works and that active Git hooks cannot be created inside a new
nested repository. On AppArmor-enabled Linux, load the shared profile against
the exact host `bwrap` binary. Without an effective policy, shell calls are
refused before their requested commands run. The installer does not
change system AppArmor policy.

From the installed source checkout (the default personal install is under
`~/.local/share/muffin/src`), run:

```sh
cd ~/.local/share/muffin/src
bwrap_path="$(command -v bwrap)"
test -n "$bwrap_path" || { echo 'bwrap not found in PATH' >&2; exit 1; }
sed "s|<BWRAP_BINARY>|${bwrap_path}|" scripts/install/bwrap.apparmor \
  | sudo tee /etc/apparmor.d/muffin-bwrap > /dev/null
sudo apparmor_parser -r /etc/apparmor.d/muffin-bwrap
sudo aa-status | grep muffin-bwrap
muffin doctor
```

This is an opt-in system policy change. On Linux without AppArmor, the current
runtime has no shipped policy for this nested-hook boundary. Any Linux host
without an effective policy keeps rejecting shell calls rather than running
them without the guard. The Docker Compose path is experimental and has not
passed this hook-protection acceptance.

## Why a bootstrap shim exists

The canonical installer needs to distinguish an interactive terminal from a
headless/scripted run. That is how `muffin init` knows whether it may ask a
masked question or must remain non-interactive.

The literal public shape `curl ... | sh` changes only fd 0: the shell still has a
controlling terminal, but stdin is now the downloaded script. Calling
`install.sh` directly through that pipe therefore made the documented happy path
non-interactive. `bootstrap.sh` fixes the transport rather than teaching every
setup prompt a second input mechanism:

```text
curl | sh bootstrap.sh
        ↓ stages install.sh
        ↓ /dev/tty exists? yes → install.sh stdin = controlling terminal
        ↓ no controlling tty   → keep the normal headless path
```

The property is exercised by `evals/install/pipe-tty.sh` with the same shape: a
shell whose stdin is a pipe while `/dev/tty` is still a real PTY. A fake
canonical installer must observe `stdin` as a TTY or the eval fails.

## Why a git checkout and not a package

Because `muffin update` needs one. An update never modifies the tree a live
gateway is running from: it checks the new commit out as a `git worktree` under
`.releases/<sha>`, builds and smoke-tests *that* directory, takes a backup, and
only then swings the launcher symlink over. A rollback is the inverse flip.
Both are one command:

```bash
muffin update                 # to dev, the active pre-alpha channel (default)
muffin update --channel main  # to the owner-promoted line
muffin update --rollback      # back to the previous release
```

`muffin update` always tells you how far ahead the other channel is, so
"nothing new" and "plenty, nobody promoted it" never print the same line.

## Why Node comes from a tarball

Ubuntu 24.04 ships Node 18 and the runtime needs 22. Neither `nvm` nor `fnm`
would do: both are shell-profile machinery whose value is *switching* versions
interactively, and a systemd unit does not source a shell profile — it needs one
absolute interpreter directory that still exists next month. So the installer
puts the official build at `~/.local/share/muffin/node` and the generated unit
names that directory in its `Environment=PATH`.

Your own shells need it too: the `muffin` command is a symlink whose shebang
resolves `node` through `PATH`. So the installer also appends one marked
`export PATH=…` line — the launcher directory plus that Node directory — to
`~/.profile` (and to `~/.bash_profile` or `~/.zprofile` where those are the
files your login shell reads). New login shells find `muffin`; for the shell you
ran the installer in, it checks whether that shell can actually run what was
installed and, if not, prints one final copy-pasteable block with the exact
export line — no `. ~/.profile` archaeology required. Measured on a fresh VPS
on 2026-09-08, where the previous «add it yourself» hint had left `muffin`
failing with `/usr/bin/env: 'node': No such file or directory`, and again on
2026-10-01, where the first command typed after a green install failed with
`command not found` because the mid-install hint scrolled by unseen (#808).

If your machine already has Node ≥ 22, that one is used and nothing is
downloaded.

## Why the code is not under `~/.muffin`

`~/.muffin` is the **data** home — config, keys, memory, the root of trust —
and `muffin uninstall` deletes it whole. Putting the checkout or the Node
runtime in there would mean a command whose stated job is "remove my data"
also removes the program and the interpreter its own service unit points at.
So code lives under `~/.local/share/muffin` and data under `~/.muffin`. See
[`MUFFIN-HOME.md`](MUFFIN-HOME.md) for what the data home contains.

## Your API key never travels through argv or the environment

`muffin init` reads a pasted key from **stdin** and refuses both `--api-key <value>`
and `MUFFIN_API_KEY` by name: a value in `argv` is in your shell history and in
every `ps` on the box, and one in the environment is readable from `/proc` and
inherited by every child process. On a terminal the bootstrap restores the
controlling terminal to `install.sh`. Init then recommends OpenRouter OAuth
(browser, or a pasted code on SSH). Pasting a key is the fallback, and an
empty Enter must be confirmed. Anthropic stays a Console API key. Scripted/headless,
point the canonical installer at a file:

```bash
MUFFIN_API_KEY_FILE=/run/secrets/muffin-key sh install.sh
```

That is a *path* in the environment, not a secret. See ADR-0048.
For a root-launched install, the file must be a regular file in directories
owned by root or the account that invoked `sudo`; shared writable directories
and symbolic-link paths are refused. This stops another local account from
swapping the file while root copies it. To keep a key file in your own private
home when installing as root, pass its path through `sudo`:

```bash
sudo MUFFIN_API_KEY_FILE="$HOME/.config/muffin/key" sh bootstrap.sh
```

The Alpha onboarding plan adds a lower-friction recommended path — OpenRouter
OAuth PKCE — without weakening this invariant. Until that slice lands, the
masked-stdin key path remains the supported credential path.

## Native first; Docker is not a second installer yet

The supported personal Home path is native: it is the only path exercised by
the Ubuntu acceptance, including the generated user service, update/rollback
and the actual launcher. A Docker/Compose Home would still need an explicit
answer for persistent owner data, a supervisor and updates; adding an unproved
second path would duplicate those boundaries while not replacing Muffin's
separate tool-execution sandbox. Do not infer that a container makes model tool
execution contained, and do not use privileged containers, broad host mounts or
the Docker socket as a shortcut.

For a VPS, Docker remains a candidate only when a composed path can prove a
smaller owner journey end-to-end than this native one. That evidence does not
exist at this commit, so no official Docker path is advertised.

## Overrides

The bootstrap itself accepts only one transport override, primarily for tests or
mirrors:

| Variable | Default | What it changes |
|---|---|---|
| `MUFFIN_INSTALL_URL` | raw `dev/install.sh` (channel SHA) | canonical installer staged by `bootstrap.sh` |

The canonical installer keeps the existing operational overrides:

| Variable | Default | What it changes |
|---|---|---|
| `MUFFIN_PREFIX` | `~/.local/share/muffin` | where the checkout and Node live |
| `MUFFIN_BINDIR` | `~/.local/bin` | where the launcher symlink goes |
| `MUFFIN_CMD` | `muffin` | the command name (see below) |
| `MUFFIN_REPO` | the GitHub URL | where to clone from |
| `MUFFIN_CHANNEL` | `dev` | which branch to install |
| `MUFFIN_API_KEY_FILE` | — | unattended setup: the file holding the key |
| `MUFFIN_NO_APT` | — | `1` never calls `apt-get` |
| `MUFFIN_NO_GATEWAY` | — | `1` installs the command but not the service |

Exit codes from `install.sh`: `0` done · `1` something failed · `3` installed
and working, but the gateway could not be activated on this machine (no user
systemd instance — a container, or a shell that never logged in). `3` and not
`1` so a script can tell "nothing works" from "everything works except the part
this machine cannot do". `bootstrap.sh` preserves that exit code.

### The name collision

Linux Mint ships `/usr/bin/muffin`: the Cinnamon window manager. The installer
checks whether the `muffin` already on your `PATH` resolves to *this* build; if
it does not, it installs as `muffin-agent` rather than shadowing your desktop.
`MUFFIN_CMD=muffin` takes the name anyway. See ADR-0012.

## From a clone instead

Running a plain `./install.sh` from a clone is still a **personal** install: it
does not build the clone, it fetches into `~/.local/share/muffin`. To build and
bind to the checkout itself, ask for it explicitly:

```bash
git clone https://github.com/muffin-project/muffin-agent.git
cd muffin-agent
./install.sh --checkout
```

The remaining steps are identical. The bootstrap is unnecessary in this shape
because `./install.sh` already owns the terminal directly. `--paths` shows where
each mode will put the source, releases, Node, launcher and data home before
anything is written.

## Removing it

```bash
muffin uninstall          # ~/.muffin: config, keys, memory
./install.sh --uninstall  # the launcher symlink
rm -rf ~/.local/share/muffin   # the checkout and the bundled Node
```

For a root-managed install, remove the program and gateway while keeping the
locked service account and its data (see the root evals for the exact
guarantees):

```bash
curl -fsSL https://raw.githubusercontent.com/muffin-project/muffin-agent/dev/bootstrap.sh | sudo sh -s -- --uninstall
```

New values entered through an owner-facing capability setup are stored in the
persistent secret location; the old `--persist` spelling remains a compatibility
no-op. `muffin uninstall` names a persistent key it leaves behind so it is never
surprising.

## When a lock is dated in the future

A clock that steps forward and then back can leave a lock stamp ahead of the
wall clock. `heldBy` does not treat that stamp as expired, and there is no
tolerance on it. While the holder still reads as alive, the claim does not
time out.

`muffin doctor` warns when that happens on the gateway lock, the send lock,
the memory-ingest lock, or a running turn. The line names the holder, how far
ahead the stamp is, that a clock step is the likely cause, and what to do.

`muffin gateway unlock` prints the gateway claim it would release and writes
nothing. `muffin gateway unlock --confirm` releases that claim only when the
holder's incarnation is not locked by a live process. It refuses a live
holder. Stop that process with `muffin gateway stop`. The command logs the
pid, holder id and stamp it removed. It does not clear a turn or a send lock;
those are reclaimed once the holder is no longer alive.

A `gateway_lock` that has no `holder_id` column is not cleared, not even from
the pid. Unlock refuses and names the reason. Starting a current build adds
the column when the gateway opens the database; the clear then matches that
holder id, so a claim taken between the check and the write is left in place.

## How this page stays true

Two install evals own two different claims:

- `evals/install/pipe-tty.sh` proves the public transport shape: the bootstrap
  itself is read from a pipe while the staged canonical installer sees the real
  controlling terminal on stdin;
- `evals/install/ubuntu.sh` starts from an Ubuntu 24.04 machine with `PATH`
  stripped of every Node, a throwaway `HOME` and a local git origin pinned to
  the commit under test, then asserts that `install.sh` finishes on its own,
  that `muffin doctor` reports no red lines, that the generated unit is accepted
  by `systemd-analyze verify` and produces a live gateway, and that
  `muffin update` and `muffin update --rollback` move the launcher and move it
  back.

The Ubuntu eval also declares what a container cannot prove: there is no user
systemd instance inside one, so `systemctl --user is-active` is only asserted
when a real one is reachable. Everywhere else the unit is proved by systemd's
parser plus a foreground run of its own `ExecStart`.
