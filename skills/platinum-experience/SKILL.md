---
name: ptxp
description: Cloud-first development on Platinum with the ptxp CLI (PTXP, the Platinum Experience). Use when the user runs or mentions ptxp, PTXP, a dev box, boxes or the home volume, or wants to move their development (coding agents, logins, configs, repositories) from this computer onto Platinum. Also use whenever you run inside a PTXP box ($PT_BOX is set, home is /home/dev, code under /work) and are about to start heavy work (builds, test suites, installs, parallel agents), need more CPU or RAM, want another box (fork, scale), want to keep installed tools (save), need a file or the browser on the user's computer, or need to know this box's size and load.
compatibility: Needs the ptxp CLI on PATH (preinstalled on every box). Works with any agent that can run shell commands.
metadata:
  author: kortix
  source: skills/platinum-experience/SKILL.md
---

# PTXP: the Platinum Experience

The user's development runs on **boxes**: Platinum microVMs whose whole disk is a
volume (it survives anything and forks in seconds) and whose `$HOME` is one
**home volume** shared by every box: the same logins, settings, skills, agent
memory, history and Desktop everywhere. Code lives on each box's own disk under
`/work` (`~/code`). `ptxp` is the CLI on the computer and on every box. Every
command takes `-o json`: parse that, never the tables.

## First: where am I, and how loaded is it?

```bash
echo "${PT_BOX:-not a box}"
cat ~/.pt/context.md 2>/dev/null || ptxp status -o json
```

`~/.pt/context.md` exists only on a box and is rewritten every 15 s by the box
itself: this box's name and size (CPU, RAM, disk), its load and CPU and memory
pressure, whether it is busy or has headroom, its terminal sessions, the other
boxes on the same home and their state, the saved-machine version, whether the
user's computer is linked and which ports it forwards. Claude Code gets it at
session start; it is still a snapshot: read it again before anything heavy.
Without it, `ptxp status -o json` lists the boxes and `nproc; free -m; uptime`
shows this one.

Not on a box (no `$PT_BOX`) means you are on the user's computer: see Onboarding.

## Inside a box: decide where work runs

The box the user is typing in must stay responsive. Before a heavy job, check
`~/.pt/context.md`:

| Situation | Do |
|---|---|
| Light work (edits, a single test, git) | run it here |
| A build, full test suite, big install, or a second agent, and the context says "This box has headroom" | run it here |
| The same, but it says "This box is busy" (load at or above its CPU count, CPU or memory pressure, RAM short) | run it on another box: `ptxp fork -o json` (a copy of this disk, `/work` included, named the next free `<box>-N`; `ptxp fork <name>` to choose), then `ptxp exec <name> -- 'cd /work/<repo> && <cmd>'` |
| N parallel agents or a test matrix | `ptxp scale <n>` creates `main-1`…`main-<n>` from the saved machine, in parallel; give each one task with `ptxp exec main-<i> -- '<cmd>'` |
| The work itself needs a bigger machine | ask the user, then `ptxp resize <box> --cpu 8 --ram 16g --yes` |

- All boxes share the home, so every box has the same logins and agents:
  `ptxp exec main-1 -- 'cd /work/<repo> && claude -p "<task>"'` (or `codex exec`,
  `opencode run`, `pi -p`) runs a full agent there.
- `/work` is not shared. A fork starts with a copy of it and then diverges like
  a git branch: hand results back through git (push a branch on the fork, fetch
  it here) or through a file in `~` (shared, about 1 s across hosts).
- `ptxp save` keeps this box's whole disk (every installed package) as the next
  version of the user's machine; new boxes and `scale` start from it. Suggest it
  after installing tools the user will want on every box. `ptxp save --list`
  shows versions.
- Clean up what you created: `ptxp stop <box>` (sleeps, disk kept) or
  `ptxp rm <box> --yes` (deletes its disk; the home is untouched). Only remove
  boxes you created in this task.

## Inside a box: reach the user's computer

- Ports: anything listening here (a dev server on :3000) is on the user's
  `localhost:3000` within a second. Print `http://localhost:3000`; they click it.
- `ptxp local status`: is the computer connected, which ports it forwards.
- `ptxp local open <url>` opens their browser (`$BROWSER` already does this, so
  `gh auth login` and OAuth flows work).
- Files: `ptxp local ls ~/Downloads`, `ptxp local cat <path>`,
  `ptxp local cp mac:~/x.csv .`, `ptxp local cp report.pdf mac:~/Desktop/`.
  By default the box reads the user's home and writes only to `~/Desktop` and
  `~/Downloads`; their Platinum login, ssh keys and startup files are never
  reachable. Big files copy in chunks.
- `echo text | ptxp local copy`, `ptxp local notify "done"`; `ptxp local paste` only when the user allowed it (`ptxp link --allow-paste` on their computer).
- `ptxp local exec -- <cmd>` runs on their computer only if they allowed it
  (`ptxp local info` shows what is allowed). Ask before every use.

## What lives where

| Path | On | Shared across boxes |
|---|---|---|
| `~` (`/home/dev`) | home volume | yes: same host instantly, across hosts about 1 s |
| `/work` (`~/code`) | this box's disk | no; a fork or `ptxp save` carries it |
| `/work/.cache`, `/opt/pt` | this box's disk | no (caches and toolchains stay off the shared home) |

Keep repositories, `node_modules` and build output on `/work`, never elsewhere in
`~`: the shared home is a network filesystem and slow for them. Edits to dotfiles
in `~` reach every box at once.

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
   `--history 30|all|none`, `--repos <path,…>`, `--all-repos`, `--no-worktrees` (worktrees move by default),
   `--skip-prod`, `--region <r>`, `--cpu N --ram 16g`. Report the phases and
   timings it returns.
5. Extras: `ptxp move <path>` (another repo), `ptxp move-file <path>` (one more
   credential or config file), `ptxp move-secret --keychain <service>` (a
   Keychain item; on the box `security find-generic-password -s <service> -w`
   answers it) or `ptxp move-secret --env <NAME>` (a login-shell variable; box
   login shells export it), `ptxp move-secret --list`,
   `ptxp exec main -- '<install commands>'`, then `ptxp save`.
6. `ptxp doctor -o json`; fix what it flags (it prints each fix).
7. Tell the user: new terminal windows open on the box (`PT_LOCAL=1` or
   `ptxp hook off` for a local one), box ports are on their `localhost`, links
   open in their browser, `ptxp open` shows boxes and files on the web.

What boxes may do on the computer is the user's choice:
`ptxp link --allow-files ~ --allow-write` (write anywhere in `~`, not only
Desktop and Downloads), `--allow-exec` only if they say yes, `ptxp link --status`
to show it.

Cost: `ptxp usage -o json` (this period, per box and kind, volumes, the run
rate, the month at this pace, the spend limit; `--box <name>`, `--since 7d`,
`--series day|hour`). `ptxp scale` shows the hourly rate before it creates
boxes and creates none once a spend limit is reached.

## Rules

- Never print a token or pass one as an argument (`ptxp login --token -` reads
  stdin). Never copy production credentials anywhere the user did not ask for.
- Ask first before anything that interrupts or destroys: `ptxp resize`,
  `ptxp stop` or `ptxp restore` on a box someone is using (including the one you
  run on: it stops you too), `ptxp rm`, `ptxp local exec`, writing to the user's
  computer.
- Prefer a new box over overloading the one the user is typing in. A new
  terminal window on a busy box already asks the user whether to open on a
  new one (`ptxp config set new-window ask|auto|main` changes when);
  `ptxp new` opens this terminal on a fresh box.
- `ptxp doctor -o json` is the first step when something on a box does not work.
