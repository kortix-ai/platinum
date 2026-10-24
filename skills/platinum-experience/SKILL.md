---
name: platinum-experience
description: Cloud-first development on Platinum boxes with `ptxp`. Use when the user wants to move their development (coding agents, logins, configs, repositories) from this computer onto Platinum, when they run or mention `ptxp`, a dev box or their home volume, or when you run inside a Platinum box ($PT_BOX set, /home/dev on a volume, code under /work) and need to fork, scale or resize boxes, reach the user's computer, or open something in their browser.
---

# The Platinum Experience

The user's development runs on **boxes**: Platinum sandboxes whose whole disk is a
volume (it survives anything and forks instantly) and whose `$HOME` is one shared
**home volume**. Every box has the same logins, settings, skills, history and
Desktop. Code lives on each box's own disk under `/work` (`~/code`).

`ptxp` is the CLI. Every command takes `-o json` for machine-readable output.

## Find out where you are

```bash
echo "${PT_BOX:-local}"   # set inside a box
ptxp status               # the user's boxes, their state, the home volume
ptxp doctor               # what works on the box and what does not, with the fix
```

## Onboarding (on the user's computer)

Move the user's development onto Platinum completely, with as little effort from
them as possible. Work in this order; tell them what you do in one line per step.

1. `ptxp whoami`. If it fails, run `ptxp login` (it opens a browser) and wait.
2. `ptxp scan -o json` lists what can move: each kind (`claude`, `codex`,
   `opencode`, `pi`, `gh`, `git`, `aws`, `gcloud`, `npm`, `vercel`,
   `cloudflare`, `supabase`, `shell`, `desktop`) with its files and size, and the
   local coding agents. `--history 7|30|all|none` sizes agent session history.
   Show a short table, defaults on, and ask once: "Move all of these?" Say
   plainly that credentials are copied as files onto their private home volume.
3. Ask which folder holds their code (look first: `~/Projects`, `~/code`,
   `~/src`, `~/dev`). `ptxp repos <folder> -o json` previews each repository:
   branch, local-only commits, uncommitted and untracked files, the ignored env
   files that come along. `--worktrees` includes linked worktrees.
4. Ask what boxes may do on this computer, and record it:
   `ptxp link --allow-files ~ --allow-write` (files), `--allow-exec` (commands;
   only if they say yes). Opening links and the clipboard are on by default.
5. Run it:
   ```bash
   ptxp onboard --yes --only <kinds> --repos <folder> [--worktrees] --hook -o json
   ```
   It builds the box image the first time (a few minutes), uploads the home,
   boots the box `main`, rebuilds every repository under `/work` with its
   uncommitted state, and installs the shell hook. Report the timings.
6. `ptxp doctor`. Fix what it flags; it prints each fix.
7. Tell the user: a new terminal window opens on the box. Ports the box listens
   on are on their `localhost`, and links open in their browser. `PT_LOCAL=1` or
   `ptxp hook off` gives a local shell; `ptxp open` shows boxes, Desktop and files.

Never print a token, never pass one as a command argument, and never copy
production credentials anywhere the user did not ask for.

## Inside a box

- **Their computer:** `ptxp local ls ~/Downloads`, `ptxp local cp mac:~/x.csv .`,
  `ptxp local cp report.pdf mac:~/Desktop/`, `ptxp local open <url>`,
  `echo hi | ptxp local copy`, `ptxp local paste`, `ptxp local notify "done"`,
  `ptxp local exec -- <cmd>` (only if they allowed it). `ptxp local status`
  says whether their computer is connected.
- **Ports:** anything listening here (a dev server on :3000) is on their
  `localhost:3000` within a second. Print `http://localhost:3000` and they click it.
- **More boxes, same home:** `ptxp fork main exp-1` (carries `/work`),
  `ptxp scale 5` (boxes `main-1`…`main-5`). They share `$HOME` live.
- **Bigger box:** `ptxp resize main --cpu 8 --ram 16384` (a stop and start;
  tmux sessions end, files and the home survive).
- **Heavy work:** builds, test matrices and parallel agents go in forks or
  scaled boxes, not in the box the user is typing in.
- **Tabs:** `ptxp tabs` lists terminal sessions; `ptxp attach main --tab <id>` rejoins one.

## What lives where

| Path | On | Shared across boxes |
|---|---|---|
| `/home/dev` (`~`) | home volume | yes (same node: instant; across nodes ~1 s) |
| `/work` (`~/code`) | the box's root volume | no; a fork copies it |
| `/work/.cache` | root volume | no (caches stay off the shared home) |

Do not put repositories, `node_modules` or build output in `~` outside `~/code`:
the shared home is a network filesystem and slow for them.
