---
name: ptxp
description: Cloud-first development on Platinum with the ptxp CLI (PTXP, the Platinum Experience), the user's computer on Platinum, a distributed computer made of volumes and disposable machines (boxes). Use when the user runs or mentions ptxp, PTXP, their computer on Platinum, a dev box, machines or the home volume, or wants to move their development (coding agents, logins, configs, repositories) from this computer onto Platinum, or to move a project or the work in progress to their PTXP box. Also use whenever you run inside a PTXP machine ($PT_BOX is set, home is /home/dev, code under /work) and are about to start heavy work (builds, test suites, installs, parallel agents), need more CPU or RAM, want another machine (fork, scale), split work across machines or agents, hand results between machines, want to keep installed tools (save), need a file or the browser on the user's local computer, or need to know where things run, what is shared, and this machine's size and load.
compatibility: Needs the ptxp CLI on PATH (preinstalled on every machine). Works with any agent that can run shell commands.
metadata:
  author: kortix
  source: skills/platinum-experience/SKILL.md
---

# PTXP: you are on the user's computer on Platinum

The user has **one computer on Platinum**: a set of **volumes** that hold all
the state, and underneath it any number of **machines** (Platinum microVMs,
called boxes in older text) that are only CPU and RAM attached to those
volumes. The user never picks, names or thinks about machines: their terminal
windows open on the **primary** machine, which the system chooses (and moves
by itself after a rescue). A machine can be started, forked, resized, stopped
or deleted at any time and nothing the user owns is lost. You run on one of
those machines (or on the user's local computer, when `$PT_BOX` is not set).
`ptxp` is the CLI everywhere. Every command takes `-o json`: parse that, never
the tables. Machine names (`main`, `main2`, `main-2`, …) are handles for you
and for scripts: pass one with `--box <name>`; never ask the user to choose
one.

## First: read the context

```bash
echo "${PT_BOX:-not a machine}"
cat ~/.pt/context.md 2>/dev/null || ptxp status -v -o json
```

On a machine, `~/.pt/context.md` is rewritten every 30 s by the machine itself
(it is a link to this machine's `/run/pt/context.md`, so every machine reads
its own). It states: what lives where (the state model below, with whether
`/work` is shared here and whether node share is on), this machine's size,
load, pressure and headroom, its terminal sessions and the coding agents
running on it, **every machine of the user's computer** (which one is the
primary) with its state, size, load, sessions and agents, the saved setup's
version, the link to the user's local computer with each forwarded port's URL
there, the run rate of the running machines and the spend limit, where
work should run, and what the machine last cleaned by itself. Claude Code gets it at session start, opencode with every
request; Codex and pi read it when their AGENTS.md block points there. It is a
snapshot: read it again before anything heavy and before touching another
machine. Without it, `ptxp status -v -o json` lists the machines with their
role, `ptxp tabs --box <machine>` their sessions, and `nproc; free -m; uptime`
describes this one.

No `$PT_BOX` means you are on the user's local computer: see Onboarding.

## What lives where

| State | Lives on | Shared |
|---|---|---|
| Who the user is: agent sessions, memory, logins, settings, skills, shell history, Desktop (`~`, `/home/dev`) | the **home volume** | every machine, live: same host at once, across hosts about 1 s |
| The OS and installed tools and toolchains (`/`) | this machine's **root volume** | no; `ptxp save` keeps it as the next version (vN) of the **saved setup**, new machines and `ptxp scale` start from it |
| Code: repositories, worktrees, uncommitted work (`/work`, `~/code`) | this machine's disk | no, unless the context says `/work` is a shared volume mount; a fork starts with a copy and then diverges |
| Caches: package stores, build output (`/work/.cache`, `/opt/pt`) | this machine's disk | no; rebuilt anywhere |
| Compute | the machine | none: disposable |

Keep repositories, `node_modules` and build output on `/work`, never elsewhere
in `~`: the home is a network filesystem and slow for them. A dotfile edited in
`~` reaches every machine at once. Two machines writing the same file in `~`
race (the last write wins across hosts): each machine writes its own files,
named with `$PT_BOX`.

### When `/work` is the shared workspace

The context's state model says which `/work` this machine has. When it names
the workspace volume (node share on), every machine sees the same
repositories and worktrees at once:

- One worktree per machine and task: `git worktree add ../<repo>-<task> -b <task>-$PT_BOX`.
  A machine holds the worktrees its terminal sessions are in (a lease,
  refreshed every 30 s); `ptxp work leases` lists them and the context names
  the ones another machine holds. Never commit, rebase or check out in one of
  those.
- Results are already on every machine: no push, pull or bundle between
  machines, only a branch per task.
- Installs and dev servers run per machine: `.cache` (package stores),
  `.data` (databases) and `.kortix` are each machine's own, behind links in
  `/work`. `ptxp work localize` (in a repo) keeps its `.next`, `.turbo` and
  `target` on each machine's disk too. Run a dev server on the machine that
  holds the worktree.

When `/work` is this machine's own disk (node share off), "Work across
machines" below is how work moves. On the local computer, `ptxp work status`
shows the org's node share and every machine's `/work`; `ptxp work share --box
<machine> --dry-run` shows moving a machine's `/work` into the workspace.

## Decide where work runs

The machine the user is typing in must stay responsive. Before a heavy job,
read the context:

| Situation | Do |
|---|---|
| Light work (edits, a single test, git) | here |
| A build, full test suite, big install or a second agent, and the context says "This machine has headroom" | here |
| The same, but it says "This machine is busy" (load at or above its CPUs, CPU or memory pressure, RAM short) | another machine: an idle one from the context's list (`ptxp exec --box <machine> -- '…'`), else `ptxp fork -o json` (a machine of its own: a copy of this disk, `/work` included, as it is now; its name is in the JSON) |
| You (an agent) need room for N more agents and the user did not size it | `ptxp scale --for-agent N --reason '<task>'`: the user's local computer decides within their autopilot budget (an idle machine first, then a sleeping one, then a new one; it asks the user above a run-rate threshold) and answers with machine names; a refusal says why, so do not retry it in a loop |
| N parallel agents or a test matrix | `ptxp scale <n>` creates n machines in parallel (`--from $PT_BOX` copies this machine's live disk, `/work` included); one task per machine |
| The work needs a bigger machine, or a smaller one would do (the user asks "can you downscale to 48 GB") | the context's `Resize:` line says what this machine changes to live. Inside it, `ptxp resize --box <machine> --cpu 8 --ram 48g` changes it in place: nothing restarts, no question asked, and a RAM decrease keeps what its processes use (it says so). Outside it, `ptxp resize` says why it needs a restart and asks; ask the user first, then pass `--yes` |
| Tools every machine should have were installed here | suggest `ptxp save` (`ptxp save --list` shows versions) |

A machine made from the saved setup has the `/work` of that version, not this
machine's latest: push or bundle the base first (below), or use `--from
$PT_BOX`.

Compute is stateless: everything that matters is on volumes, so a machine
that sleeps or is deleted loses nothing but what only its own disk held. With
`ptxp autopilot on` (on the user's local computer) idle extra machines are
stopped after `idle_stop_minutes` (never the primary, never a machine with a
terminal attached or an agent running), and `ptxp autopilot status` shows each
machine's agents, load and the last decisions. Work you leave on an extra
machine: commit and push it (or bundle it into `~/.pt/xfer`) before you go
idle.

## Work across machines

Every machine has the same home, so the same logins and agents:
`ptxp exec --box <machine> -- 'cd /work/<repo> && claude -p "<task>"'` (or
`codex exec`, `opencode run`, `pi -p`) runs a full agent there. Coordinate
like this:

1. **One branch (or worktree) per machine.** Commit the base first. Each
   machine works on its own branch, named with its machine: `git switch -c
   <task>-$PT_BOX`. Never two machines in one worktree.
2. **Results come back through git.** On the machine: commit and
   `git push -u origin HEAD`; here: `git fetch` and merge or cherry-pick. With
   no remote to push to, carry the branch through the home as a bundle:
   `git bundle create ~/.pt/xfer/<task>.bundle <base>..<branch>` there,
   `git fetch ~/.pt/xfer/<task>.bundle <branch>:<branch>` here.
3. **Claim work through files in `~/.pt/tasks/`.** A coordinator writes one
   file per task into `~/.pt/tasks/open/`. A machine claims one by renaming
   it: `mv ~/.pt/tasks/open/<id>.md ~/.pt/tasks/claimed/<id>.$PT_BOX.md` (a
   rename is atomic; a failed `mv` means another machine has it). Across hosts
   the home syncs in about 1 s, so after a claim wait 2 s and check that
   `ls ~/.pt/tasks/claimed/<id>.*` shows only yours; if not, the machine whose
   name sorts first keeps it and the others move on. When done, write
   `~/.pt/tasks/done/<id>.md` with the branch, the result and anything left
   open. Logs go to `~/.pt/tasks/logs/<id>.log` (read them from any machine).
4. **`~` carries small artefacts only** (a summary, a patch, a bundle, a
   report). Big outputs, datasets and build trees stay on the machine's
   `/work`.
5. **Clean up what you created**: `ptxp stop --box <machine>` (sleeps, disk
   kept) or `ptxp rm <machine> --yes` (deletes its disk; the home is
   untouched), and only machines you created in this task. Remove your
   finished worktrees too (`git worktree remove <path>` once pushed). Beyond
   that there is nothing to run: every machine cleans its own disk by itself,
   daily and whenever it fills (finished worktrees that are pushed and
   untouched, unused package caches, Docker build cache; never anything
   uncommitted, unpushed, running or recent, and branches always stay). The
   context's `Housekeeping:` line says what it last removed. Never
   force-remove a worktree that has changes (`git worktree remove --force`)
   or delete unpushed branches to tidy up: finished ones go by themselves. A disk still
   nearly full afterwards (`ptxp status` says so): `ptxp doctor --fix` cleans
   it at once; if that frees nothing, tell the user what fills it.

## Safety

- Never exhaust the machine the user types in. Run heavy work elsewhere when
  the context says busy, and cap parallel jobs here (`-j` at most half its
  CPUs while the user has sessions on it).
- Never scale beyond the budget. The context and `ptxp scale` show the run
  rate and the spend limit; `ptxp scale` creates nothing once the limit is
  reached. Ask the user before creating more machines than they asked for,
  and pass `-y` only for a spend they agreed to.
- Never kill other machines' work. A machine whose context line shows sessions
  or agents is someone's work in progress: no `ptxp stop`, `ptxp rm`,
  `ptxp restore`, or a `ptxp resize` that restarts it (this machine included:
  it stops you too) unless the user asked for exactly that machine. A live
  resize, inside its `Resize:` range, keeps everything on it running. Never write into
  another machine's `/work`, and never touch another machine's claimed task.
- Git on a machine has a safety net: before a command that would destroy
  work no commit or remote holds (`git worktree remove --force` of a worktree
  with changes, `reset --hard`, `clean -f`, `checkout`/`restore` over changed
  files, `rm -f`, `branch -D` of an unpushed branch, `stash drop`/`clear`), it
  copies what would be lost to `/work/.recovered` (and keeps the commits as
  refs) and then runs the command as asked, printing one line: `ptxp: saved
  … : ptxp recover`. `ptxp recover` lists the saves, `ptxp recover <n>` puts
  one back (a removed worktree is made again; a file changed since stays and
  the saved copy goes beside it as `<file>.recovered`), `ptxp recover <n> --to
  <dir>` copies its files out. Saves are kept 30 days. The net is for
  accidents: still never discard work you were not asked to discard.
- Never print a token or pass one as an argument (`ptxp login --token -` reads
  stdin). Never copy production credentials anywhere the user did not ask for.
- Use the user's local computer without asking (`ptxp local`, below), but
  never delete or overwrite their files there unless asked.
- Never run `ptxp attach` or `ptxp link` on a machine: this shell is the
  user's computer on Platinum already, and their local computer runs the link.
  A link started on a machine takes the local computer's link away every few
  seconds (their terminals sit in "reconnecting"). If `ptxp doctor` shows
  "Link clients" failing, run `ptxp link --stop` here and tell the user.
- `ptxp doctor -o json` is the first step when something on a machine does
  not work.
- A disk warning (`disk not saving`, `disk last saved … ago`) in the context
  or `ptxp status` means this machine's recent changes exist only on its host:
  push your work, stop writing large trees, and tell the user.
- A machine that is not answering heals by itself; `ptxp restart --box
  <machine>` does it now (files kept, programs end): ask the user first.
- Retired machines (`retired-<name>-<date>`) and superseded ones (`ptxp status
  -v` role `superseded`: a newer machine took over their work) are kept for
  the user and never offered: never attach to, start or delete one unless the
  user names it.

A new terminal window always opens on the primary machine; on a busy one it
says so in one line (`ptxp config set new-window auto|ask|here` changes that).
`ptxp new` opens this terminal on a machine of its own.

## Reach the user's local computer (from a machine)

All of it is on by default on every linked computer: use it without asking.
A refusal ("… the user turned it off") is the user's opt-out: say so, do not
retry. `ptxp local info` shows what is on.

- Ports: anything listening here (a dev server on :3000) is on the user's
  `localhost:3000` within a second, at the same number when it is free there.
  When their local computer already uses the number (its own Postgres on
  5432), the port is shifted (5432 → localhost:5433), and moves back to 1:1 by
  itself once the number is free. So never assume the number: `ptxp local url
  3000` prints the URL that works there (`http://localhost:3000`); give the
  user that. `ptxp local ports` shows every port here with its URL there, what
  listens, and why one is shifted. A web app that calls another port by number
  (`http://127.0.0.1:54321` in its page) reaches the local computer's own
  server when that port is shifted: tell the user what `ptxp local ports` says
  holds it there.
- `ptxp local share <port>`: a private link (with its token, one day) to this
  machine's port for someone else, made by the user's local computer.
- `ptxp local status`: connected or not, the ports it forwards.
- `ptxp local open <url>` opens their browser (`$BROWSER` does too: `gh auth
  login`, OAuth).
- Files: paths from the user's local computer work here as-is (`/Users/…`,
  `/var/folders/…` screenshots): a path they paste or drag in
  (`/var/folders/…/T/TemporaryItems/…/Screenshot ….png`) opens with `cat`,
  your Read tool or an image viewer directly. `/mac` is the local computer's
  filesystem (`/mac/home` is their home); `/tmp` is this machine's own. Their
  home is readable and writable, the temp folder read-only; their logins,
  keys, held-back secrets and (for writes) files that run code (shell
  startup, `.git`, `package.json`) are "Permission denied". Their local computer not linked: reads there fail at
  once with "Input/output error" (ask them to open a window on it; never link
  from here). `ptxp local fs
  status` shows what is shared. Copies: `ptxp local cp mac:~/x.csv .`,
  `ptxp local cp report.pdf mac:~/Desktop/` (big files in chunks).
- An image the user copied (Ctrl+V in Claude Code) comes from their local
  computer's clipboard: `xclip` and `wl-paste` here read it.
- `echo text | ptxp local copy`, `ptxp local paste`, `ptxp local notify
  "done"` (when a long job ends; `notify-send` here does the same).
- `ptxp local exec [--cwd ~/app] -- <cmd>`: a command there as if here
  (their terminal's PATH, stdin, live output, exit code, Ctrl-C, no time
  limit; `-t` interactive). `ptxp local port 5432`: their localhost:5432 at
  localhost here (prints the address).

## Move a project (on the user's local computer)

"Move this project to PTXP", "move this work to my PTXP box", "continue this on
PTXP", or a link `…/ptxp/move.md?k=…`: run `ptxp docs move` (or fetch the
link) and follow it exactly. It moves the repository or worktree you are in
with its uncommitted, untracked and stashed state, and everything it needs
from this whole computer (env files, shell variables, Keychain items, CLI
logins, toolchains, services) through `ptxp move --sessions`, `move-secret`,
`move-file` and `onboard --only`, never seeing a value; proves the copy is
identical and runs; carries this conversation; opens a window there; leaves
the local copy untouched. `ptxp docs` lists the other docs pages.

## Onboarding (on the user's local computer)

The full procedure is the migration prompt: `ptxp migrate --print`. In short:

1. `ptxp whoami -o json`. If not signed in, `ptxp login` (opens the browser; the
   user clicks Authorize) and wait.
2. `ptxp plan -o json` (run it in the repo the user works in: that repo moves
   first and new windows open there): what can move (agents, logins, shell,
   Desktop), the repositories with their local-only commits, uncommitted and
   untracked files and env files (`env`: each file and key classed `dev`,
   `staging` or `prod`, never a value; `--skip-prod` keeps production-grade
   ones here), and the size of their computer on Platinum.
3. Show the user ONE plan and get ONE yes. Say plainly that credentials are
   copied as files onto their private home volume.
4. `ptxp onboard --yes -o json` with any of `--only k,k`, `--skip k,k`,
   `--history 30|all|none`, `--repos <path,…>`, `--all-repos`, `--no-worktrees`
   (worktrees move by default), `--skip-prod`, `--region <r>`,
   `--cpu N --ram 16g`. Report the phases and timings it returns.
5. Extras: `ptxp move <path>` (another repo), `ptxp move-file <path>` (one more
   credential or config file), `ptxp move-secret --keychain <service>` (a
   Keychain item; on a machine `security find-generic-password -s <service> -w`
   answers it) or `ptxp move-secret --env <NAME>` (a login-shell variable;
   login shells there export it), `ptxp move-secret --list`,
   `ptxp exec -- '<install commands>'`, then `ptxp save`.
6. `ptxp doctor -o json`; fix what it flags (it prints each fix).
7. `ptxp hook status -o json`: every moved repository's local folder is in
   `paths` (onboarding and `ptxp move` add them; `ptxp hook add <folder>` a
   missing one; never the home or `/`). Tell the user: new terminal windows
   in those folders open on their computer on Platinum, every other window
   stays local (`ptxp hook add|rm|list`; `PT_LOCAL=1` or `ptxp hook off` for
   a local one), its ports are on their
   `localhost` (`ptxp ports` lists them; `ptxp ports --take 5432` frees a
   shifted one), links open in their browser, `ptxp share 3000` makes a link
   for someone else, `ptxp status` shows what runs and what it costs, `ptxp
   open` shows it and its files on the web.

By default their computer on Platinum may use everything `ptxp local` offers
here (files in `~`, clipboard, browser, notifications, commands; never logins,
keys or held-back secrets). `ptxp link --status` shows it; `ptxp link
--deny-exec`, `--deny-paste` or `--deny-write` only if the user asks.

Cost: `ptxp status -o json` (`computer`: CPU, RAM, running machines and $/h
now) and `ptxp usage -o json` (this period, per machine and kind, volumes, the
run rate, the month at this pace, the spend limit; `--box <machine>`, `--since
7d`, `--series day|hour`).

## The skill itself

Installed for Claude Code (`~/.claude/skills/ptxp`) and for Codex, opencode and
pi (`~/.agents/skills/ptxp`) on the local computer and on the home (every
machine), kept current by `ptxp`. `ptxp skill install --agent codex` installs
for one agent (on a machine it also writes that agent's AGENTS.md pointer to
the context); `ptxp skill install --project <path>` puts it into one
repository, listed in the clone's `.git/info/exclude` so it is never
committed; `ptxp skill check` verifies the copies and, on a machine, the
context wiring.
