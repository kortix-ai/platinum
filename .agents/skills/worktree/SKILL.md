---
name: worktree
description: "Set up or resume one canonical Platinum branch/worktree without touching release lines."
---

# Worktree and setup

First `git worktree list` and `git status --short`: resume the existing objective's
branch, preserve unrelated edits, never switch another agent's worktree.

In the managed platinum-dev environment:
```bash
BUNDLE=$(dirname "$(ls -dt /opt/kortix/config/*/platinum-dev | head -1)")
PDEV="$BUNDLE/platinum-dev/bin/pdev"
"$PDEV" doctor
"$PDEV" setup --worktree <topic>
```
Doctor must report agent-kortix, push access to kortix-ai/platinum and Dev API key ok.
A refusal stops work; never try another credential. Setup creates
`/workspace/platinum-<topic>` from `origin/main`, installs hooks and Go.
Before each commit/push/gh shell: from the bundle root source
`. "$BUNDLE/scripts/agent-kortix-github-auth"`, then return to the worktree.

For contributors outside the managed environment, use your authorized identity:
`git fetch origin main` then `git worktree add -b <topic> ../platinum-<topic> origin/main`;
run `bash infra/install-git-hooks.sh` there. Never push main/staging/prod or force-push.
Read the root and nearest AGENTS.md, CONTRIBUTING.md and release runbook before edits.
Local API setup is in CONTRIBUTING.md; plaintext only in ignored apps/api/.env.local.
Never copy Production values. Do not fetch encrypted environment secrets just for docs.
