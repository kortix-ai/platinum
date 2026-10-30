# Moving work

> **Private beta**: enabled per organization by Platinum; ask an admin.

You are in a terminal with work in progress: a repository or a worktree with
uncommitted changes, maybe a coding-agent conversation. Move it onto your
computer on Platinum and carry on there.

## The one-liner

Tell any coding agent (Claude Code, Codex, Cursor, opencode, pi), started in
that repository:

> Move this work to my PTXP box: run `ptxp docs move` and follow it.

It needs nothing else. `ptxp docs move` prints the steps: find the repository
and branch, move it with everything uncommitted, bring the env files it needs,
prove the copy is identical and runs, carry the conversation over, and tell you
how to continue. Your local copy is not touched. Agents with the ptxp skill
also act on just "move this work to my PTXP box".

## What moves

| What | How |
| --- | --- |
| Commits, branches and their upstreams | the machine clones the remote, then gets the commits only this computer has |
| Staged and unstaged changes | as two diffs, so `git status` is the same there |
| Untracked files | as they are (build output and `node_modules` stay behind) |
| Stashes | in the same order |
| Env files (`.env*`, `*.local`, `.envrc`, `.dev.vars`, under 1 MB) | to `~/.pt/secrets/` (0600), linked into the repository; `--skip-prod` keeps production-grade ones here |
| Linked worktrees under the folder | as worktrees of the moved repository (`--no-worktrees` leaves them) |
| The agent conversation in progress (`--sessions`) | Claude Code's and Codex's session for that repository, so `claude --resume <id>` or `codex resume <id>` continues it there |

The repository lands at its path under your home: `~/code/app` is
`/work/code/app`. A repository outside your home lands at `/work/<name>`. A
linked worktree moved on its own (`ptxp move <worktree>`) lands at its path as
a repository of its own, with every branch and stash.

## What does not move

- Dependencies, build output and caches (`node_modules`, `target`, `.next`, …): install and build on your computer on Platinum.
- Other ignored files, and env files of 1 MB or more.
- Local databases and Docker volumes: dump and restore them if you need the data.
- Logins and agent settings: `ptxp onboard` moves those once, or `ptxp move-file <path>` and `ptxp move-secret` one at a time.
- Nothing changes on this computer. From the move on, the two copies are separate: continue in one of them.

## By hand

```bash
cd ~/code/app
ptxp repos . -o json          # what would move: branch, changes, untracked, stashes, env files
ptxp move . --sessions        # move it, with the conversation in progress
ptxp attach                   # a window on your computer on Platinum, in /work/code/app
```

Then in that window: `claude --resume <id>` (the id `ptxp move` printed), or
`codex resume <id>`.

Options: `--skip-prod` or `--secrets dev+staging|dev` keep secrets here,
`--no-env-files` moves none, `--no-worktrees` leaves linked worktrees here.

## Your whole computer

To move everything at once (agents, logins, shell, every repository), run
`ptxp`, or tell your agent `Set me up on PTXP: run ptxp migrate --print and follow it`.
