---
name: ptxp
description: Cloud-first development on Platinum with the ptxp CLI (PTXP, the Platinum Experience), a distributed computer made of volumes and disposable boxes. Use when the user runs or mentions ptxp, PTXP, a dev box, boxes or the home volume, or wants to move their development (coding agents, logins, configs, repositories) from this computer onto Platinum. Also use whenever you run inside a PTXP box ($PT_BOX is set, home is /home/dev, code under /work) and are about to start heavy work (builds, test suites, installs, parallel agents), need more CPU or RAM, want another box (fork, scale), split work across boxes or agents, hand results between boxes, want to keep installed tools (save), need a file or the browser on the user's computer, or need to know where things run, what is shared, and this box's size and load.
compatibility: Needs the ptxp CLI on PATH (preinstalled on every box). Works with any agent that can run shell commands.
metadata:
  author: kortix
  source: skills/platinum-experience/SKILL.md
---

# PTXP: you are on a distributed computer

The user's computer is not one machine. It is a set of **volumes** that hold all
the state, and any number of **boxes** (Platinum microVMs) that are only CPU and
RAM attached to those volumes. A box can be started, forked, resized, stopped
or deleted at any time and nothing the user owns is lost; 1 box or 30 are the
same computer. You run on one of those boxes (or on the user's own computer,
when `$PT_BOX` is not set). `ptxp` is the CLI everywhere. Every command takes
`-o json`: parse that, never the tables.

## First: read the context

```bash
echo "${PT_BOX:-not a box}"
cat ~/.pt/context.md 2>/dev/null || ptxp status -o json
```

On a box, `~/.pt/context.md` is rewritten every 30 s by the box itself (it is
a link to this box's `/run/pt/context.md`, so every box reads its own). It
states: what lives where (the state model below, with whether `/work` is shared
here and whether node share is on), this box's size, load, pressure and
headroom, its terminal sessions and the coding agents running on it, **every
box on the same home** with its state, size, load, sessions and agents, the
saved machine version, the link to the user's computer with each forwarded
port's URL there, the run rate of the running boxes and the spend limit,
where work should run, and what the box last cleaned by itself. Claude Code
gets it at session start, opencode with every request; Codex and pi read it when their AGENTS.md block points there.
It is a snapshot: read it again before anything heavy and before touching
another box. Without it, `ptxp status -o json` lists the boxes, `ptxp tabs
<box>` their sessions, and `nproc; free -m; uptime` describes this one.

No `$PT_BOX` means you are on the user's computer: see Onboarding.

## What lives where

| State | Lives on | Shared |
|---|---|---|
| Who the user is: agent sessions, memory, logins, settings, skills, shell history, Desktop (`~`, `/home/dev`) | the **home volume** | every box, live: same host at once, across hosts about 1 s |
| The machine: OS, installed tools and toolchains (`/`) | this box's **root volume** | no; `ptxp save` keeps it as the next version (vN), new boxes and `ptxp scale` start from it |
| Code: repositories, worktrees, uncommitted work (`/work`, `~/code`) | this box's disk | no, unless the context says `/work` is a shared volume mount; a fork starts with a copy and then diverges |
| Caches: package stores, build output (`/work/.cache`, `/opt/pt`) | this box's disk | no; rebuilt anywhere |
| Compute | the box | none: disposable |

Keep repositories, `node_modules` and build output on `/work`, never elsewhere
in `~`: the home is a network filesystem and slow for them. A dotfile edited in
`~` reaches every box at once. Two boxes writing the same file in `~` race (the
last write wins across hosts): each box writes its own files, named with
`$PT_BOX`.

### When `/work` is the shared workspace

The context's state model says which `/work` this box has. When it names the
workspace volume (node share on), every box on this home sees the same
repositories and worktrees at once:

- One worktree per box and task: `git worktree add ../<repo>-<task> -b <task>-$PT_BOX`.
  A box holds the worktrees its terminal sessions are in (a lease, refreshed
  every 30 s); `ptxp work leases` lists them and the context names the ones
  another box holds. Never commit, rebase or check out in one of those.
- Results are already on every box: no push, pull or bundle between boxes,
  only a branch per task.
- Installs and dev servers run per box: `.cache` (package stores), `.data`
  (databases) and `.kortix` are each box's own, behind links in `/work`.
  `ptxp work localize` (in a repo) keeps its `.next`, `.turbo` and `target` on
  each box's disk too. Run a dev server on the box that holds the worktree.

When `/work` is this box's own disk (node share off), "Work across boxes"
below is how work moves. On the computer, `ptxp work status` shows the org's
node share and every box's `/work`; `ptxp work share --box <name> --dry-run`
shows moving a box's `/work` into the workspace.

## Decide where work runs

The box the user is typing in must stay responsive. Before a heavy job, read the
context:

| Situation | Do |
|---|---|
| Light work (edits, a single test, git) | here |
| A build, full test suite, big install or a second agent, and the context says "This box has headroom" | here |
| The same, but it says "This box is busy" (load at or above its CPUs, CPU or memory pressure, RAM short) | another box: an idle one from the context's box list (`ptxp exec <box> -- '…'`), else `ptxp fork -o json` (a copy of this disk, `/work` included, named the next free `<box>-N`; `ptxp fork <name>` to choose) |
| You (an agent) need room for N more agents and the user did not size it | `ptxp scale --for-agent N --reason '<task>'`: the user's computer decides within their autopilot budget (an idle box first, then a sleeping one, then a new one from the saved machine; it asks the user above a run-rate threshold) and answers with box names; a refusal says why, so do not retry it in a loop |
| N parallel agents or a test matrix | `ptxp scale <n>` creates `<box>-1`…`<box>-<n>` from the saved machine in parallel (`--from $PT_BOX` copies this box's live disk, `/work` included, instead); one task per box |
| The work itself needs a bigger machine | ask the user, then `ptxp resize <box> --cpu 8 --ram 16g --yes` |
| Tools every box should have were installed here | suggest `ptxp save` (`ptxp save --list` shows versions) |

A box made from the saved machine has the `/work` of that version, not this
box's latest: push or bundle the base first (below), or use `--from $PT_BOX`.

Compute is stateless: everything that matters is on volumes, so a box that
sleeps or is deleted loses nothing but what only its own disk held. With
`ptxp autopilot on` (on the user's computer) idle extra boxes are stopped
after `idle_stop_minutes` (never `main`, never a box with a terminal
attached or an agent running), and `ptxp autopilot status` shows each box's
agents, load and the last decisions. Work you leave on an extra box: commit
and push it (or bundle it into `~/.pt/xfer`) before you go idle.

## Work across boxes

Every box has the same home, so the same logins and agents:
`ptxp exec <box> -- 'cd /work/<repo> && claude -p "<task>"'` (or `codex exec`,
`opencode run`, `pi -p`) runs a full agent there. Coordinate like this:

1. **One branch (or worktree) per box.** Commit the base first. Each box works
   on its own branch, named with its box: `git switch -c <task>-$PT_BOX`.
   Never two boxes in one worktree.
2. **Results come back through git.** On the box: commit and
   `git push -u origin HEAD`; here: `git fetch` and merge or cherry-pick. With
   no remote to push to, carry the branch through the home as a bundle:
   `git bundle create ~/.pt/xfer/<task>.bundle <base>..<branch>` there,
   `git fetch ~/.pt/xfer/<task>.bundle <branch>:<branch>` here.
3. **Claim work through files in `~/.pt/tasks/`.** A coordinator writes one
   file per task into `~/.pt/tasks/open/`. A box claims one by renaming it:
   `mv ~/.pt/tasks/open/<id>.md ~/.pt/tasks/claimed/<id>.$PT_BOX.md` (a rename
   is atomic; a failed `mv` means another box has it). Across hosts the home
   syncs in about 1 s, so after a claim wait 2 s and check that
   `ls ~/.pt/tasks/claimed/<id>.*` shows only yours; if not, the box whose name
   sorts first keeps it and the others move on. When done, write
   `~/.pt/tasks/done/<id>.md` with the branch, the result and anything left
   open. Logs go to `~/.pt/tasks/logs/<id>.log` (read them from any box).
4. **`~` carries small artefacts only** (a summary, a patch, a bundle, a
   report). Big outputs, datasets and build trees stay on the box's `/work`.
5. **Clean up what you created**: `ptxp stop <box>` (sleeps, disk kept) or
   `ptxp rm <box> --yes` (deletes its disk; the home is untouched), and only
   boxes you created in this task. Remove your finished worktrees too
   (`git worktree remove <path>` once pushed). Beyond that there is nothing
   to run: every box cleans its own disk by itself, daily and whenever it
   fills (finished worktrees that are pushed and untouched, unused package
   caches, Docker build cache; never anything uncommitted, unpushed, running
   or recent, and branches always stay). The context's `Housekeeping:` line
   says what it last removed. A disk still nearly full afterwards (`ptxp
   status` says so): `ptxp doctor <box> --fix` cleans it at once; if that
   frees nothing, tell the user what fills it.

## Safety

- Never exhaust the box the user types in. Run heavy work elsewhere when the
  context says busy, and cap parallel jobs here (`-j` at most half its CPUs
  while the user has sessions on it).
- Never scale beyond the budget. The context and `ptxp scale` show the run
  rate and the spend limit; `ptxp scale` creates nothing once the limit is
  reached. Ask the user before creating more boxes than they asked for, and
  pass `-y` only for a spend they agreed to.
- Never kill other boxes' work. A box whose context line shows sessions or
  agents is someone's work in progress: no `ptxp stop`, `ptxp rm`,
  `ptxp resize` or `ptxp restore` on it (this box included: it stops you too)
  unless the user asked for exactly that box. Never write into another box's
  `/work`, and never touch another box's claimed task.
- Never print a token or pass one as an argument (`ptxp login --token -` reads
  stdin). Never copy production credentials anywhere the user did not ask for.
- Ask first before `ptxp local exec` or writing to the user's computer.
- `ptxp doctor -o json` is the first step when something on a box does not work.
- A disk warning (`disk not saving`, `disk last saved … ago`) in the context
  or `ptxp status` means this box's recent changes exist only on its host:
  push your work, stop writing large trees, and tell the user. Never stop or
  resize the box while it shows.
- Retired boxes (`retired-<name>-<date>`) are kept for the user and never
  offered: never attach to, start or delete one unless the user names it.

A new terminal window on a busy box already asks the user whether to open on
a new one (`ptxp config set new-window ask|auto|main` changes when); `ptxp new`
opens this terminal on a fresh box.

## Reach the user's computer (from a box)

- Ports: anything listening here (a dev server on :3000) is on the user's
  `localhost:3000` within a second, at the same number when it is free there.
  When their computer already uses the number (its own Postgres on 5432), the
  box's port is shifted (5432 → localhost:5433), and moves back to 1:1 by
  itself once the number is free. So never assume the number: `ptxp local url
  3000` prints the URL that works on their computer (`http://localhost:3000`);
  give the user that. `ptxp local ports` shows every box port with its URL
  there, what listens, and why one is shifted. A web app that calls another
  box port by number (`http://127.0.0.1:54321` in its page) reaches the
  computer's own server when that port is shifted: tell the user what `ptxp
  local ports` says holds it there.
- `ptxp local share <port>`: a private link (with its token, one day) to this
  box's port for someone else, made by the user's computer.
- `ptxp local status`: is the computer connected, which ports it forwards.
- `ptxp local open <url>` opens their browser (`$BROWSER` already does this, so
  `gh auth login` and OAuth flows work).
- Files: paths from the user's computer work here as-is (`/Users/…`,
  `/var/folders/…` screenshots): a path they paste or drag in
  (`/var/folders/…/T/TemporaryItems/…/Screenshot ….png`) opens with `cat`,
  your Read tool or an image viewer directly. `/mac` is the computer's
  filesystem (`/mac/home` is their home); `/tmp` is this box's own. Write
  only where the user allowed: by default their home is readable, `~/Desktop`
  and `~/Downloads` writable, the temp folder read-only; anything else is
  "Permission denied", and their Platinum login, ssh keys and startup files
  are never reachable. Their computer not linked: reads there fail at once
  with "Input/output error" (ask them to attach a window). `ptxp local fs
  status` shows what is shared. Copies: `ptxp local cp mac:~/x.csv .`,
  `ptxp local cp report.pdf mac:~/Desktop/` (big files in chunks).
- An image the user copied (Ctrl+V in Claude Code) comes from their
  computer's clipboard: `xclip` and `wl-paste` here read it.
- `echo text | ptxp local copy`, `ptxp local notify "done"`; `ptxp local paste`
  only when the user allowed it (`ptxp link --allow-paste` on their computer).
- `ptxp local exec -- <cmd>` runs on their computer only if they allowed it
  (`ptxp local info` shows what is allowed). Ask before every use.

## Onboarding (on the user's computer)

The full procedure is the migration prompt: `ptxp migrate --print`. In short:

1. `ptxp whoami -o json`. If not signed in, `ptxp login` (opens the browser; the
   user clicks Authorize) and wait.
2. `ptxp plan -o json` (run it in the repo the user works in: that repo moves
   first and new windows open there): what can move (agents, logins, shell,
   Desktop), the repositories with their local-only commits, uncommitted and
   untracked files and env files (`env`: each file and key classed `dev`,
   `staging` or `prod`, never a value; `--skip-prod` keeps production-grade
   ones here), and the box size.
3. Show the user ONE plan and get ONE yes. Say plainly that credentials are
   copied as files onto their private home volume.
4. `ptxp onboard --yes -o json` with any of `--only k,k`, `--skip k,k`,
   `--history 30|all|none`, `--repos <path,…>`, `--all-repos`, `--no-worktrees`
   (worktrees move by default), `--skip-prod`, `--region <r>`,
   `--cpu N --ram 16g`. Report the phases and timings it returns.
5. Extras: `ptxp move <path>` (another repo), `ptxp move-file <path>` (one more
   credential or config file), `ptxp move-secret --keychain <service>` (a
   Keychain item; on the box `security find-generic-password -s <service> -w`
   answers it) or `ptxp move-secret --env <NAME>` (a login-shell variable; box
   login shells export it), `ptxp move-secret --list`,
   `ptxp exec main -- '<install commands>'`, then `ptxp save`.
6. `ptxp doctor -o json`; fix what it flags (it prints each fix).
7. Tell the user: new terminal windows open on the box (`PT_LOCAL=1` or
   `ptxp hook off` for a local one), box ports are on their `localhost`
   (`ptxp ports` lists them; `ptxp ports --take 5432` frees a shifted one),
   links open in their browser, `ptxp share 3000` makes a link for someone
   else, `ptxp open` shows boxes and files on the web.

What boxes may do on the computer is the user's choice:
`ptxp link --allow-files ~ --allow-write` (write anywhere in `~`, not only
Desktop and Downloads), `--allow-exec` only if they say yes, `ptxp link --status`
to show it.

Cost: `ptxp usage -o json` (this period, per box and kind, volumes, the run
rate, the month at this pace, the spend limit; `--box <name>`, `--since 7d`,
`--series day|hour`).

## The skill itself

Installed for Claude Code (`~/.claude/skills/ptxp`) and for Codex, opencode and
pi (`~/.agents/skills/ptxp`) on the computer and on the home (every box), kept
current by `ptxp`. `ptxp skill install --agent codex` installs for one agent
(on a box it also writes that agent's AGENTS.md pointer to the context);
`ptxp skill install --project <path>` puts it into one repository, listed in
the clone's `.git/info/exclude` so it is never committed; `ptxp skill check`
verifies the copies and, on a box, the context wiring.
