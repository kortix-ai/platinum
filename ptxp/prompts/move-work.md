# Move this work to the user's PTXP box

The user said something like "Move this work to my PTXP box". This prompt is
what `ptxp docs move` and `ptxp move --prompt` print. Follow it from start to
finish without asking, except where it says to ask.

PTXP (the Platinum Experience) is the user's computer on Platinum: a home
volume (`/home/dev`) shared by machines (boxes) that run it. Repositories live
under `/work`. "Their PTXP box" is that computer: `ptxp` picks the machine, so
never ask which one. The work is the git repository (or linked worktree) your
session runs in, with everything not yet committed. When you are done, the same
work is on their computer on Platinum, proven identical and running, the
conversation can continue there, and nothing on this computer has changed.

`ptxp` is your only tool for the platform. Every `ptxp` command takes
`-o json`: parse that, never the tables.

## Rules

1. **Read-only here.** Never commit, stash, reset, check out, clean, pull or
   edit anything in the local repository, and never delete the local copy.
   `ptxp move` copies.
2. **Secrets.** Never print a secret or put one in a command argument. Never
   open env or credential files (`.env*`, `*.keys`, `.envrc`, `.dev.vars`,
   `*.local`, shell rc files) with `cat`, your file-read tool or anything
   else: `ptxp move` carries them, reading values in-process. For names, use
   `env` in `ptxp repos . -o json` (each file and key, classed `dev`,
   `staging` or `prod`, never a value).
3. **Stay on this repository.** Do not touch other repositories, other
   machines, or sessions already running on the box.
4. **Be brief.** One line per step while you work; a short report at the end.

## 0. ptxp is ready

```bash
command -v ptxp && ptxp --version
ptxp whoami -o json       # signed in? if not: ptxp login (tell the user to click Authorize in the browser tab, then wait)
ptxp status -o json       # their computer on Platinum
```

- No `ptxp`: it is a private beta. Tell the user to install it (`https://platinum.dev/ptxp/docs/install`, signed in) and stop.
- `ptxp status` says the computer is not set up yet: ask the user whether to set it up now (`ptxp up` starts a new one; `ptxp` moves their whole setup). Do not create one without their yes.
- A machine that is asleep wakes by itself: no command needed.

## 1. Find the work

```bash
REPO=$(git rev-parse --show-toplevel)       # the repository or linked worktree you are in
cd "$REPO"
git rev-parse --abbrev-ref HEAD             # the branch (HEAD = detached)
git rev-parse --git-dir --git-common-dir    # two different paths: a linked worktree
ptxp repos "$REPO" -o json                  # what will move: dest, branch, local-only commits, changes, untracked, stashes, env
```

`dest` in that JSON is where it lands (`~/code/app` → `/work/code/app`; a
repository outside the home → `/work/<name>`). If it lists linked worktrees
you did not mean to move, add `--no-worktrees` below.

Record the local state now, before anything else, into a temp folder outside
the repository. This fingerprint is what the box must match:

```bash
FP=$(mktemp -d)/fingerprint.sh
cat > "$FP" <<'EOF'
export LC_ALL=C
D='--binary --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/'
echo "head $(git rev-parse HEAD)"
echo "branch $(git symbolic-ref -q --short HEAD || echo detached)"
echo "staged $(git diff --cached $D | git hash-object --stdin)"
echo "unstaged $(git diff $D | git hash-object --stdin)"
git stash list --format='stash %H %gs'
git status --porcelain=v1 --untracked-files=all | grep -vE '(^|/)(node_modules|\.next|\.turbo|target|dist|build|\.venv|\.cache)(/|$)' | sort | sed 's/^/status /'
git ls-files -o --exclude-standard | grep -vE '(^|/)(node_modules|\.next|\.turbo|target|dist|build|\.venv|\.cache)(/|$)' | sort | while IFS= read -r f; do echo "untracked $(git hash-object -- "$f") $f"; done
EOF
sh "$FP" > "${FP%.sh}.local"
```

The fingerprint holds file names and content hashes, never contents.

## 2. Move it

```bash
ptxp move "$REPO" --sessions -o json
```

- `--sessions` carries the coding-agent conversation in progress in this
  repository (Claude Code: this session, from `$CLAUDE_CODE_SESSION_ID`, else
  the newest one; Codex: the newest one that ran here) to the user's private
  home volume, under the repository's path on the box. It is the same place
  `ptxp` onboarding puts agent sessions. Leave the flag out if the user said
  not to carry the conversation. Cursor and other agents keep their
  conversations in their app: nothing to carry.
- Env files: by default every ignored env file under 1 MB moves, key by key
  classed, to `~/.pt/secrets/` on the home (0600), linked into the
  repository. If `env` in step 1 has files or keys classed `prod`, ask the
  user once whether those come along; on no, add `--skip-prod`.
- The result has one row per repository: `ok`, `dest`, and `sessions` (each
  with `agent`, `id`, `box_cwd` and `resume`, the command that continues it).
  Exit 0 is moved; anything else: read the error, fix what it names (it
  prints the command that fixes it), run the move again.

## 3. Prove it is the same work

Wait for the jobs the move started on the box, then fingerprint the box copy
the same way and compare:

```bash
DEST=<dest from the move>
ptxp exec -- 'while [ -e /tmp/ptxp-prepare.running ] || [ -e /tmp/ptxp-worktrees.running ]; do sleep 5; done'
ptxp exec -- "cd '$DEST' && $(cat "$FP")" > "${FP%.sh}.box"
diff "${FP%.sh}.local" "${FP%.sh}.box" && echo PARITY
```

Every line must match: the same HEAD, branch, staged and unstaged diff,
stashes, `git status` and untracked files. A difference is a failure: find
out why (`ptxp exec -- "cd '$DEST' && git status"`) and fix it on the box,
never here. Env files are not in the fingerprint (their values are never
read); check that they arrived by name: `ptxp exec -- "cd '$DEST' && ls -la .env* 2>/dev/null"`.

## 4. Prove it runs

Find the repository's own dev flow: its `AGENTS.md`, `CLAUDE.md`, `README`,
`package.json` scripts, `Makefile`, `Cargo.toml`. On the box, install the
dependencies and run its quickest real check (a typecheck, a build or the
fastest test command), as the user would:

```bash
ptxp exec -- "cd '$DEST' && <install> && <quick check>"
```

Fix what fails because of the move (a tool missing on the box: install it
there; a variable the user's local shell exports: `ptxp move-secret --env <NAME>`).
A check that also fails on this computer is not yours to fix: report it.

## 5. Open a window there

```bash
ptxp hook status -o json
```

When the hook is `on` and the repository is under the home, a new terminal
window opened in the repository opens on their computer on Platinum, in
`$DEST`. On macOS open one (`open -a Terminal "$REPO"`, or the user's own
terminal app). Never run `ptxp attach` yourself: it takes over the terminal
it runs in. Otherwise, tell the user to run `cd "$REPO" && ptxp attach`
(for a repository outside the home, `cd "$DEST"` once the window is open).

## 6. Report

Leave the local copy as it is. Tell the user, briefly:

- what moved: the repository and branch, to `$DEST`; the counts of local-only
  commits, changed, untracked and stashed files; which env files (names only)
  and which stayed here; the conversation (`agent` and `id`);
- the proof: PARITY (or what differed and how you fixed it) and the check
  that ran on the box;
- how to continue: the window you opened, or `ptxp attach`; then the
  `resume` command from the move (`claude --resume <id>` or `codex resume <id>`
  in `$DEST`). The resumed conversation ends at the move: the steps after it
  happened only here;
- that the local copy is untouched, and that from now on the two copies are
  separate: keep working on the box.
