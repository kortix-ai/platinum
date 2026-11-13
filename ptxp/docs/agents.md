# Coding agents on your computer on Platinum

> **Private beta**: enabled per organization by Platinum; ask an admin.

Claude Code, Codex, opencode and pi are installed on every machine. They run
with your logins, memory and sessions, because those live on your home, which
every machine shares. Setup (`ptxp`) moves them from this computer once.

## What agents know

- **The ptxp skill** tells an agent how your computer on Platinum works and which `ptxp` command does what. It is installed for Claude Code (`~/.claude/skills/ptxp`) and for Codex, opencode and pi (`~/.agents/skills/ptxp`), here and on your home. `ptxp skill install` reinstalls it (`--agent codex` for one agent, `--project <path>` into one repository); `ptxp skill check` verifies it.
- **The machine's context**: on a machine, `~/.pt/context.md` is rewritten every 30 s with its size, load, the other machines, the forwarded ports and the spend. Claude Code gets it when a session starts, opencode with every request, Codex and pi through a pointer in their `AGENTS.md`.
- After a restart each window reopens in its folder with the agent's resume command typed in, never run.

## Hand work to an agent

Paste one sentence into any coding agent on this computer:

- Set up your computer on Platinum: `Set me up on PTXP: run ptxp migrate --print and follow it`
- Move one project with everything it needs: **Copy for your agent** on the docs or in the app, then paste:

> Move this project to PTXP: https://www.platinum.dev/ptxp/move.md?k=…

- The same with `ptxp` installed:

> Move this work to my PTXP box: run `ptxp docs move` and follow it.

## Heavy work

An agent on a machine reads the context before a build, a full test suite or
a second agent. When the machine is busy it uses another one: `ptxp fork` (a
copy of this machine as it is now), or `ptxp scale --for-agent 2 --reason '<task>'`,
which asks your computer's autopilot for room within its budget. Results come
back through git.

## Rules agents follow

- They never print a token or put one in a command argument (`ptxp login --token -` reads stdin).
- They never run `ptxp attach` or `ptxp link` on a machine: your laptop runs the link.
- They never stop, resize or delete a machine with someone's sessions on it unless you asked for that machine.
- `ptxp doctor -o json` is their first step when something does not work.
