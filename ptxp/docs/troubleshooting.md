# Troubleshooting

> **Private beta**: enabled per organization by Platinum; ask an admin.

## First

```bash
ptxp doctor          # checks your computer and everything you moved; prints each fix
ptxp doctor --fix    # repairs what it can
ptxp verify --fix    # agents, logins and each moved repo's dev flow, until they work
```

## Common problems

- **Your computer is not answering** (a new window opens a local shell with `ptxp: your computer is not answering · ptxp restart`, `ptxp exec` fails, `ptxp status` says so). A new window never waits more than a few seconds for it: it opens a local shell and says why. In a window that is already open, the title says "not answering" and **Ctrl-C twice** leaves it (the session on the box is kept). Then either wait (Platinum restarts it by itself after a few minutes of silence; `ptxp status` says when, and afterwards "healed at …" with what was kept), or run `ptxp restart` now. A restart saves the disk from the host as it stands: everything written to disk is kept; running programs, and writes still only in its memory, are gone. `ptxp restart --elsewhere` starts it on another host. On an answering machine `ptxp restart` asks first (`--force` skips the question). `ptxp stop` and `ptxp up` work on it too: `up` restarts a machine that runs but does not answer.
- **A window does not open, or sits reconnecting.** `PT_LOCAL=1` gives you a local shell now. Then `ptxp status` (is your computer running?) and `ptxp link --status`. If `ptxp doctor` on a machine flags "Link clients", run `ptxp link --stop` there: only your laptop runs the link.
- **A port is not on `localhost`, or on another number.** `ptxp ports` shows each port, its local URL and why it is shifted. `ptxp ports --take 5432` moves yours to 5432 once what holds it here is gone.
- **The machine is slow.** `ptxp status -v` shows load per machine. Move heavy work to `ptxp fork`, or `ptxp resize --cpu 8 --ram 16g`.
- **The disk is full, or `disk not saving` shows.** Push your work first, then `ptxp doctor --fix`. Saving retries by itself, and stopping or restarting is safe: unsaved writes stay on the host and the machine starts again only once its disk has saved. When it says the machine is not answering, `ptxp restart`.
- **A git command threw work away.** On the machine, `ptxp recover` lists what git's safety net saved; `ptxp recover 1` puts it back.
- **A moved repository differs.** Compare `git rev-parse HEAD`, `git status` and `git stash list` on both sides (`ptxp exec -- 'cd /work/<repo> && git status'`). `ptxp verify --fix` re-checks every moved repository's dev flow.
- **The link runs here but the machine cannot reach this computer** (`ptxp local exec` on it says your computer is not connected). `ptxp link --status` says whether the machine's side is connected and, when not, why (for example "the link agent did not start on main") and for how long; `ptxp link --stop && ptxp link` prepares the link again. A link agent on the machine that stopped answering is replaced by the next one by itself.
- **Asked to sign in.** `ptxp whoami`; then `ptxp login` (`--org <org>` for the right org). On a machine, "this box is not signed in (credentials unreadable: … owned by root)" means its login files are not its own: the message prints the `sudo chown` that gives them back.
- **`ptxp update` or the installer answers 404, or `platinum.dev/ptxp/...` is "not found".** Your org does not have the private beta, you are signed out, or private downloads are not available to your account yet. With `gh` signed in, `ptxp update` gets the same release from GitHub by itself (checked against its SHA256SUMS); without it, the error prints the exact commands that install it by hand. Otherwise sign in on platinum.dev, then ask an admin.
- **A new ptxp misbehaves.** `ptxp update --rollback` puts back the one the last update replaced. An update never leaves a half-installed binary: every build is downloaded, checked (sum, build stamp, that it runs) and staged first, then swapped in at once.
- **Every failure is one line with its fix.** Offline, DNS, a Wi-Fi login page or proxy (`open http://neverssl.com`), this computer's clock, an expired key (`ptxp login`), Platinum busy or down: each says which, never "try again" for something retrying cannot fix.
- **A ptxp file was damaged** (`! ptxp: config.toml was damaged …: kept it as config.toml.corrupt-…`). ptxp kept the old file beside the new one and started from the defaults; your shell hook's folders are kept. Nothing to do unless you want something back from the copy.
- **The terminal looks wrong after ptxp was killed** (mouse clicks print `35;81;6M`, keys print `[27u`). It should not happen: ptxp puts the terminal back on every exit, signals and crashes included, and the shell hook restores it even after `kill -9`. If it does, `reset` fixes the window; please report it.

## What runs in the background after a move

Setup steps that `ptxp move` and setup start on the machine write logs:
`/tmp/ptxp-prepare.log` (local services) and `/tmp/ptxp-worktrees.log`
(worktree registration). Wait for them before running a repository's own
commands: `ptxp exec -- 'while [ -e /tmp/ptxp-prepare.running ] || [ -e /tmp/ptxp-worktrees.running ]; do sleep 5; done'`.
