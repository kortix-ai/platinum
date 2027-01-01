# PTXP: your computer on Platinum

> **Private beta**: enabled per organization by Platinum; ask an admin. Without it, these pages, the installer and the releases do not exist for your account.

PTXP (the Platinum Experience) is your development computer, on Platinum.
You keep working as you do on your laptop: your terminal, your editor,
`localhost`, your coding agents. The computer behind it runs on Platinum,
stays on until you run `ptxp stop`, and keeps your work through restarts.

## What it is made of

- **Home** (`~`, which is `/home/dev`): your logins, agent sessions and memory, settings, shell history. It is a volume, and every machine sees the same one.
- **Work** (`/work`): your repositories with their uncommitted changes. A repository keeps its path under your home, so `~/code/app` on your laptop is `/work/code/app`.
- **Machines**: the CPU and RAM underneath. The system picks the primary machine and wakes it; it stays on until you stop it. You never have to name one. Add machines with fork or scale when one is not enough.
- **This computer**: your laptop. New terminal windows open on your computer on Platinum, and its ports show up on your `localhost`.

## Start here

1. Install `ptxp` and sign in: `ptxp docs install`.
2. Move your whole development setup: run `ptxp`, or tell your coding agent `Set me up on PTXP: run ptxp migrate --print and follow it`.
3. Or move one project, with everything it needs from this computer. Click
   **Copy for your agent** on this page (or in `ptxp open`) and paste it into
   any coding agent started in that project. It reads like this, with a link
   that works for a day for your organization only:

> Move this project to PTXP: https://platinum.dev/ptxp/move.md?k=…

   With `ptxp` installed, this sentence works too:

> Move this work to my PTXP box: run `ptxp docs move` and follow it.

## The pages

- `ptxp docs install`: install, sign in, update, uninstall.
- `ptxp docs daily`: windows, ports, links, sharing, size, more machines, sleep, save and restore.
- `ptxp docs moving-work`: move a project (its uncommitted work, env, variables, logins and the agent conversation) onto your computer.
- `ptxp docs agents`: coding agents on your computer on Platinum.
- `ptxp docs troubleshooting`: when something does not work.
- `ptxp docs move`: the runbook a coding agent follows to move a project.

The same pages are at `https://platinum.dev/ptxp/docs` once you are signed in.
