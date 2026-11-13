# Move a project to PTXP

The user said something like "move this project to PTXP" (or "move this work to
my PTXP box") and gave you this runbook: as a link
(`https://www.platinum.dev/ptxp/move.md?k=…`), or through `ptxp docs move`. Follow
it from start to finish. Ask only where it says to ask.

PTXP (the Platinum Experience, a private beta of Platinum) is the user's
computer on Platinum: a home volume (`/home/dev`) shared by the machines (boxes)
that run it, with projects under `/work`. Their "PTXP box" is that computer.
`ptxp` picks the machine, so never ask which one. **The project** is the git
repository (or linked worktree) your session runs in, unless the user named
another. When you are done, the project is on their computer on Platinum with
everything it needs from this whole computer (env files, variables, Keychain
items, CLI logins, toolchains, services), proven identical and running there,
and nothing on this computer has changed.

`ptxp` is your only tool for the platform. Every `ptxp` command takes
`-o json`: parse that, never the tables.

## Rules

1. **Read-only here.** Never commit, stash, reset, check out, clean, pull,
   install or edit anything on this computer, and never delete the local
   copy. Moving copies. Do not run the project's own tools, CLIs, tests or
   dev server here either: they write caches and state into the project
   (`.temp/`, `.next/`, lock files) and the copies stop matching. Run them on
   the box.
2. **Secrets never pass through you.** Never print a secret, never put one in
   a command argument, never write one into a file yourself. Values move only
   through `ptxp` (it reads them in-process and writes them to the user's
   private home volume, 0600). **Never open a file that may hold one**: no
   `cat`, `head`, `grep -A`, `less` or your file-read tool on `.env*`,
   `*.keys`, `.envrc`, `.dev.vars`, `*.local`, `.npmrc`, credential or auth
   files, shell rc files (`~/.zshrc`, `~/.zprofile`, `~/.bashrc`,
   `~/.profile`) or launchd plists. Reading a file sends its values to your
   model provider. Use names only: `ptxp repos -o json` and `ptxp plan -o json`
   list env files key by key and shell variables by name; for anything else
   list names (`grep -oE '^(export )?[A-Za-z_][A-Za-z0-9_]*=' <file> | cut -d= -f1`).
3. **Production stays unless the user says so.** Anything classed `prod` (or
   clearly production: a production database URL, a live payment key) is
   listed and left here unless the user explicitly asks for it.
4. **Stay on this project.** Do not touch other repositories, other machines,
   or sessions already running on the box.
5. **Be brief.** One line per step while you work; a short report at the end.

## 0. ptxp and sign-in

```bash
command -v ptxp || ls ~/.local/bin/ptxp
```

If `ptxp` is missing, install it with the link this runbook came from (the
installer checks the download's SHA256; the link opens only ptxp downloads):

```bash
curl -fsSL "https://www.platinum.dev/ptxp/install.sh?k=PTXP_AGENT_LINK" | PLATINUM_API_KEY="PTXP_AGENT_LINK" sh
export PATH="$HOME/.local/bin:$PATH"
```

(`PTXP_AGENT_LINK` is the `k=` value of the link you were given. Without a
link, send the user to `https://www.platinum.dev/ptxp/docs/install` and stop.)

```bash
ptxp --version
ptxp whoami -o json       # not signed in? run: ptxp login   (it opens the browser; tell the user
                          # "click Authorize in the tab that just opened", and wait for it to return)
ptxp status -o json       # their computer on Platinum
```

If `ptxp status` says the computer is not set up yet, ask the user whether to
set it up now (`ptxp up` starts one; `ptxp` alone moves their whole setup).
Never create one without their yes. A sleeping machine wakes by itself.

## 1. The project

```bash
REPO=$(git rev-parse --show-toplevel)       # or the folder the user named
cd "$REPO"
git rev-parse --abbrev-ref HEAD             # the branch (HEAD = detached)
git rev-parse --git-dir --git-common-dir    # two different paths: a linked worktree
git submodule status --recursive 2>/dev/null
git lfs ls-files 2>/dev/null | head -3      # any output: it uses Git LFS
ptxp repos "$REPO" -o json                  # dest, branch, local-only commits, changes, untracked, stashes, env files
```

`dest` is where it lands (`~/code/app` → `/work/code/app`; outside the home →
`/work/<name>`). Linked worktrees under the folder move as worktrees; add
`--no-worktrees` below if the user did not mean them. A worktree moved on its
own lands as a repository of its own.

Record the local state now, into a temp folder outside the project. The box
must match this fingerprint (names and content hashes only, never contents):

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

## 2. Everything the project needs, across this computer

Find what the project's dev flow reads, wherever it lives. Make one list:
each item, its kind, where it comes from, how it moves, and whether it is
production.

- **Env files.** `env` in `ptxp repos -o json`: the ignored env files in the
  project, key by key, classed `dev`, `staging` or `prod`. `ptxp move` carries
  these. Also look for env files the project loads from outside itself
  (`../.env.shared`, `~/.config/<app>/.env`, a `--env-file` or `dotenv`
  path in scripts or config): note each path.
- **Variable names the code reads.** From `.env.example`/`.env.sample`, and
  the code and config: `process.env.X`, `import.meta.env.X`, `Bun.env.X`,
  `os.environ["X"]`, `os.getenv("X")`, `os.Getenv("X")`, `env::var("X")`,
  `ENV["X"]`, `${X}` in `docker-compose*.yml`, `.npmrc`, `*.toml`, CI-free
  scripts. Subtract what the project's own env files define. For each name
  left, find where its value lives, by name only:
  - the user's shell: `ptxp plan -o json` → `shell_vars` (name, file, whether
    it looks like a secret), or `zsh -lic '[ -n "${X+x}" ] && echo set'`;
  - the Keychain: scripts or code calling `security find-generic-password -s
    <service>`, and `security dump-keychain | grep -E '"svce"|"acct"'`
    (names only; never `-d` or `-w`);
  - direnv (`.envrc`: names only), dotenvx (`.env.keys`, `DOTENV_PRIVATE_KEY*`,
    an Armor login: `ptxp move` handles the project's dotenvx keys), a
    password manager CLI the scripts call (`op`, `bw`, `pass`), or another
    project's env file.
- **CLI logins.** Which CLIs the project uses: `package.json` scripts and
  dependencies, `Makefile`, config files (`vercel.json`/`.vercel/`,
  `supabase/`, `convex/`, `firebase.json`, `wrangler.toml`, `fly.toml`,
  `netlify.toml`, `railway.json`, Terraform, Dockerfiles pulling private
  images), the git remote (https → the GitHub login; ssh → an SSH key from
  `~/.ssh/config`), private registries in `.npmrc`/`bunfig.toml`/`pip.conf`.
  `ptxp scan -o json` lists the logins ptxp knows on this computer (kind
  ids: `gh`, `git`, `aws`, `gcloud`, `npm`, `vercel`, `cloudflare`,
  `supabase`, …); for any other CLI, find its credential file by name
  (`~/.config/<cli>/…`, `~/.<cli>/…`, `~/Library/Application Support/<cli>/…`).
- **Toolchains.** `.tool-versions`, `mise.toml`, `.nvmrc`, `.node-version`,
  `package.json` `engines` and `packageManager`, `bun.lock`/`pnpm-lock.yaml`/
  `yarn.lock`, `.python-version`, `pyproject.toml`, `go.mod`,
  `rust-toolchain(.toml)`, `Gemfile`. The box already has: `ptxp image -o json`.
- **Local services.** What the dev flow expects running: `docker-compose*.yml`
  services, `supabase/config.toml`, a local `DATABASE_URL`/`REDIS_URL`
  (by name), `brew services list`, `lsof -iTCP -sTCP:LISTEN -nP` for what
  runs here now. Data in a local database is the user's decision: ask once
  whether to copy it (a dump restored on the box), default no.

## 3. Move it

```bash
ptxp move "$REPO" --sessions -o json        # add --skip-prod when the project has prod-classed env (Rule 3)
```

- It moves the commits only this computer has, staged and unstaged changes,
  untracked files, stashes, linked worktrees and the project's env files (to
  `~/.pt/secrets/` on the home, 0600, linked into the project). `--sessions`
  carries the coding-agent conversation in progress (Claude Code: this
  session, from `$CLAUDE_CODE_SESSION_ID`; Codex: the newest that ran here)
  so it resumes on the box. Leave it out if the user said not to. Cursor and
  other app-based agents keep their history in the app: nothing to carry.
- The result has one row per repository: `ok`, `dest`, and `sessions` (each
  with `agent`, `id` and `resume`, the command that continues it). Exit 0 is
  moved; otherwise fix what the error names (it prints the fixing command)
  and run it again.

Then everything else from your list, one item at a time, values never seen:

```bash
ptxp move-secret --env NAME -o json                          # a variable from the user's login shell; every shell on the box exports it
ptxp move-secret --keychain SERVICE [--account ACCT] -o json # a Keychain item; on the box `security find-generic-password -s SERVICE -w` answers it
ptxp move-file ~/path/to/file -o json                        # a credential or config file under the home, to the same path on the box (0600)
ptxp onboard --yes --only KIND,KIND --no-repos --no-hook --history none -o json   # logins ptxp knows (ptxp scan kind ids), e.g. gh
ptxp move-secret --list -o json                              # what moved (names and sources, never values)
```

- A CLI that keeps its login in the macOS Keychain (gh, Supabase, many Go
  CLIs: `security dump-keychain` names like `Supabase CLI`, `gh:github.com`)
  reads a file or a variable on Linux instead. When ptxp knows the CLI,
  prefer `ptxp onboard --only <kind>` (it writes the Linux form). Otherwise move the
  item with `ptxp move-secret --keychain`, then let the box's shells read it
  through the `security` shim, never printing it: append to `~/.zshrc.local`
  on the box a line such as
  `export SUPABASE_ACCESS_TOKEN="$(security find-generic-password -s 'Supabase CLI' -a access-token -w 2>/dev/null | sed 's/^go-keyring-base64://' | base64 -d 2>/dev/null)"`
  (the variable that CLI documents; decode only what the CLI stored encoded).
- An env file outside the project that it loads by a relative path: move it
  with `ptxp move-file`, then link it where the project looks on the box:
  `ptxp exec -- 'mkdir -p <dir under /work> && ln -sf /home/dev/<path> /work/<path>'`.
- A value in a password manager: plan its box-side equivalent and tell the
  user; never fetch the value yourself.
- Never move this computer's Platinum login (`~/.config/platinum`); the box
  has its own.

## 4. Make it run there

On the box, as the user would after a fresh clone, in `$DEST` (the `dest`
from the move). Wait for the jobs the move started first:

```bash
DEST=<dest from the move>
ptxp exec -- 'while [ -e /tmp/ptxp-prepare.running ] || [ -e /tmp/ptxp-worktrees.running ]; do sleep 5; done'
ptxp exec -- "cd '$DEST' && git submodule update --init --recursive"   # if it has submodules
ptxp exec -- "cd '$DEST' && git lfs pull"                              # if it uses Git LFS
ptxp exec -- "cd '$DEST' && mise use <tool>@<version>"                 # a toolchain version the box lacks
ptxp exec -- "cd '$DEST' && <install dependencies>"                    # bun install, pnpm i, uv sync, cargo fetch, …
ptxp exec -- "cd '$DEST' && docker compose up -d <services>"           # local services the dev flow needs
```

A submodule with its own uncommitted changes: move it too, after the init
(`ptxp move "$REPO/<submodule>"`), and say so in the report. Installs on the
box are fine (they are the box's own); nothing is installed here.

## 5. Prove it

**Same work.** Fingerprint the box copy the same way and compare:

```bash
ptxp exec -- "cd '$DEST' && $(cat "$FP")" > "${FP%.sh}.box"
diff "${FP%.sh}.local" "${FP%.sh}.box" && echo PARITY
```

Every line must match: HEAD, branch, staged and unstaged diff, stashes,
`git status`, untracked files. A difference is a failure: find out why and
fix it on the box, never here.

**Everything it needs arrived**, checked by name or exit code, never by value:

```bash
ptxp exec -- "cd '$DEST' && ls -la .env* 2>/dev/null"                  # env files, as links
ptxp exec -- 'zsh -lic "[ -n \"\${NAME+x}\" ] && echo NAME set"'        # each moved variable
ptxp exec -- 'security find-generic-password -s SERVICE >/dev/null 2>&1; echo $?'   # each Keychain item: 0
ptxp exec -- 'gh auth status >/dev/null 2>&1; echo $?'                 # each CLI login, with that CLI's own check
```

**It runs.** Its dev flow from its `AGENTS.md`, `CLAUDE.md`, `README`,
`package.json` scripts, `Makefile`. Run both, in a login shell (that is where
moved variables are exported): the quickest real check (its test command, a
typecheck or a build) and the dev command, which must start and answer on
its port:

```bash
ptxp exec -- "cd '$DEST' && zsh -lic '<quick check>'"
ptxp exec -- "cd '$DEST' && (zsh -lic '<dev command>' > /tmp/dev.log 2>&1 & echo \$! > /tmp/dev.pid); sleep 15; tail -5 /tmp/dev.log; curl -s -m 5 -o /dev/null -w '%{http_code}\n' http://localhost:<port>/"
ptxp exec -- 'pkill -P "$(cat /tmp/dev.pid)"; kill "$(cat /tmp/dev.pid)" 2>/dev/null; true'   # stop it, unless the user wants it running
ptxp ports -o json            # its port, forwarded to this computer's localhost by the link (when the user has a window open)
```

Fix what fails because of the move (a missing tool, variable or login: go
back to step 3). A check that also fails on this computer is not yours to
fix: report it.

## 6. Open a window there

```bash
cd "$REPO" && ptxp hook status -o json    # {"hook": "on|off|absent", "paths": [...], "here": true|false}
```

The shell hook opens a new terminal window on their computer on Platinum
only in its folders (`paths`); every other window stays a local shell.
`ptxp move` added `$REPO` to them, so `here` is `true`: a window opened in
the project, or below it, opens in `$DEST`.

- `here` is `false` (an older ptxp, or the user removed it): run
  `ptxp hook add "$REPO"`. Add only moved projects: never the home, `/` or a
  glob that covers them, which sends every window to the box.
- `hook` is `off`: the user turned windows off. Say `ptxp hook on` turns them
  back on; do not run it yourself. `absent`: `ptxp hook install` puts it in.

When `hook` is `on` and `here` is `true`, open a window on macOS
(`open -a Terminal "$REPO"`, or the user's own terminal app). Never run
`ptxp attach` yourself: it takes over the terminal it runs in. Otherwise,
tell the user to run `cd "$REPO" && ptxp attach` (for a project outside the
home, `cd "$DEST"` once the window is open).

## 7. Report

Leave the local copy as it is. Tell the user, briefly:

- **moved:** the project and branch, to `$DEST`; local-only commits, changed,
  untracked and stashed files; env files, variables, Keychain items and
  logins (names only); the conversation (`agent` and `id`);
- **skipped, and why:** production secrets left here, data not copied,
  anything that could not move (and the one thing the user must do, if any);
- **proof:** PARITY (or what differed and how you fixed it), what ran on the
  box, and the URL its dev server answers on;
- **how to continue:** the window you opened (new windows in `$REPO` open
  there; everywhere else stays local, `ptxp hook list`), or `ptxp attach`; then the
  `resume` command from the move (`claude --resume <id>`, `codex resume <id>`)
  in `$DEST`. The resumed conversation ends at the move.
- the local copy is untouched; from now on the two copies are separate: keep
  working on the box.
