# Migrate this computer's development to PTXP

The user pasted something like "Set me up on PTXP" (this prompt is also
`ptxp migrate --print`). From here you do everything: install
`ptxp`, sign them in (their only action is one click in the browser), agree
with them which projects move, take over every credential and setting those
projects need, and loop until each project runs cleanly on the box. Their part
is the conversation about projects and one "go" for the plan.

You are moving the user's development from this computer onto PTXP, the
Platinum Experience: their computer on Platinum: one home volume, with machines (boxes) underneath that
they never have to pick or name. When you are done, every new terminal window the user opens is on their
computer on Platinum, and they keep working
as if nothing changed: same coding agents with the same logins, memory and
sessions; same repositories with their uncommitted work; same tools, aliases
and credentials; their dev servers reachable on `localhost`.

`ptxp` is your only tool for the platform. Every `ptxp` command takes
`-o json`. Use JSON for everything you parse, never scrape tables.

## Rules

1. **Talk about projects, approve once.** Investigate everything first.
   Settle the projects with the user in as many turns as they want; then show
   the rest of the plan and get one "go". After the go, do not ask again
   unless something fails in a way only they can decide. Never ask about
   things you can decide yourself.
2. **Secrets.** Credentials move only through `ptxp` (it reads values
   in-process and writes them to the user's private home volume). Never print
   a secret, never put one in a command argument, never paste one into a file
   yourself, never send one anywhere else. **Never open a file that may hold
   one**: no `cat`, `less`, `head`, `grep` with context, or your own file-read
   tool on shell rc files (`~/.zshrc`, `~/.zprofile`, `~/.bashrc`,
   `~/.profile`), `.envrc`, `.env*`, `*.keys`, credential and auth files, or
   launchd plists. Reading a file sends its values to your model provider and
   into this session's transcript, even if you never repeat them. Use the
   names-only views instead: `ptxp plan -o json` gives `shell_vars` (each
   exported variable's name, file and whether it looks like a secret),
   `auth_files` (login-like files by path), and every repo env file key by
   key (`env`). Where you need more, list names only, for example
   `grep -oE '^(export )?[A-Za-z_][A-Za-z0-9_]*=' ~/.zshrc | cut -d= -f1`.
3. **Read-only on this computer.** Do not modify, delete or move anything
   local. Migration copies; the user's computer keeps working.
4. **Verify, don't assume.** Every item is done only when `ptxp doctor` or a
   command on the box proves it works there.
5. **Be brief.** One line per step while you work; a short report at the end.

## 0. Install ptxp

```bash
# PTXP is private: platinum.dev serves the installer and releases only to a key
# of an org with PTXP, read from PLATINUM_API_KEY (never type it into a command).
command -v ptxp || curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY" https://www.platinum.dev/ptxp/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"   # this session only; the installer told the user's shell already
ptxp --version
```

## 1. Sign in and see the plan

```bash
ptxp whoami -o json          # signed in? if not:
ptxp login                   # opens the browser; tell the user "click Authorize in the tab that just opened" and wait
ptxp plan -o json            # what ptxp would move, the box it would create, the repos it found
```

`ptxp plan` is the deterministic baseline: every credential kind and agent it
recognises, sizes, the code folder and its repositories (local-only commits,
uncommitted and untracked files, env files, linked worktrees), and the box
size and region onboarding will create (`placed: true`; signed out it is a
guess, `placed: false`: quote the size and price only from a placed plan or
`ptxp usage -o json`). Started in a folder of repositories, the default is
that folder; repos elsewhere and test fixtures are listed, not selected.

## 2. Find what the baseline misses

Look at this computer the way a developer setting up a new machine would. For
each finding decide: **move** (ptxp can carry it), **install on the box**
(the Linux equivalent), **skip** (macOS-only, or not development), or **ask**
(only if it truly needs the user's judgement).

- **Packages.** `brew list --formula --installed-on-request`, `brew list --cask`,
  global `npm ls -g --depth=0`, `pnpm ls -g`, `bun pm ls -g`, `pipx list`,
  `uv tool list`, `cargo install --list`, `go` binaries in `~/go/bin`, `gem list`,
  version managers (`mise`, `asdf`, `nvm`, `pyenv`, `rbenv`, `volta`) and their
  pinned versions. Map each to apt / mise / npm / uv / cargo on Ubuntu 26.04.
  Skip GUI casks. The box already has: see `ptxp image -o json`.
- **Shell.** Aliases, functions, exported variables and PATH entries, from
  `shell_vars` in the plan (names only; Rule 2: do not open the rc files).
  ptxp moves portable aliases. **One rule for variables:** every variable a
  tool or a selected repo reads moves with `ptxp move-secret --env <NAME>`
  (the value is read in-process); the rest are listed in the plan as staying
  here. Never move a value yourself.
- **Agents.** Claude Code hooks, status lines, MCP servers and plugins that
  call macOS-only programs (`osascript`, `afplay`, `pbcopy`, `open`, paths
  under `/Applications` or `/opt/homebrew`): plan a Linux replacement
  (`ptxp local notify`, `ptxp local copy`, `ptxp local open`) or disable them
  on the box. MCP servers started with local binaries need those binaries on
  the box.
- **Every credential the user's work depends on.** The goal is that nothing
  asks for a login on the box. Discover them; do not rely on a list. A
  credential is anything a tool on this computer uses to authenticate. Sweep
  all of these, recording **names, paths and kinds only, never values**:
  - *Config directories and files:* `auth_files` in the plan lists the
    login-like files under `~/.config` and `~/.local/share` by path; look
    beyond it by name only (`ls`, `find -name`), never by reading contents:
    files a CLI or agent uses for auth under `~/.config/*`,
    `~/.local/share/*`, `~/Library/Application Support/*` (named like `*auth*`, `*token*`,
    `*credential*`, `hosts.yml`, `config.json` with an auth section,
    `.netrc`, `.pgpass`, `.npmrc`, `.yarnrc.yml`, `pip.conf`,
    `~/.cargo/credentials.toml`, `~/.gem/credentials`, `~/.m2/settings.xml`,
    `~/.gradle/gradle.properties`, `~/.terraformrc`, `~/.kube/config`,
    `~/.docker/config.json` (registries; not its Docker Desktop context),
    `~/.aws` (incl. SSO), `~/.config/gcloud`, `~/.azure`, and the CLIs of
    every provider the user has installed: fly, heroku, railway, doctl,
    netlify, vercel, wrangler, supabase, stripe, firebase, expo, sentry,
    neon, planetscale, turso, render, linear, gh, glab). Never
    `~/.config/platinum`: that is this computer's own Platinum login, wider
    than a box's key (each box has its own; `ptxp move-file` refuses it).
  - *The macOS Keychain:* list item names only
    (`security dump-keychain | grep -E '"svce"|"acct"'`, never `-d`), and
    find which ones the user's tools read: grep shell rc files, scripts in
    `~/bin`, `~/.local/bin` and every selected repo for
    `security find-generic-password`, `find-internet-password`, `keychain`,
    and git's `osxkeychain` helper (`git credential-osxkeychain` holds
    GitHub/GitLab tokens). Each one a tool reads moves with
    `ptxp move-secret --keychain <service> [--account <acct>]`; on the box
    the `security` shim answers the same `find-generic-password -s <service> -w`
    call, so the user's scripts work unchanged.
  - *Environment:* the `shell_vars` marked `secret` (`*_TOKEN`, `*_KEY`,
    `*_SECRET`, `*_PASSWORD`, `DATABASE_URL`, …), and names in direnv files
    (`.envrc`) and launchd/env plists (names only, as above). The Shell
    rule applies: each one a tool or repo reads moves with
    `ptxp move-secret --env <NAME>` (value read in-process from the user's
    shell environment, exported in box shells exactly like on this
    computer); the others are listed as staying here.
  - *Keys:* `~/.ssh` (keys used by `~/.ssh/config` hosts and by git remotes;
    `ssh-add -l` for agent-held ones), GPG signing keys
    (`gpg --list-secret-keys`, and `git config user.signingkey`); move with
    `ptxp move-file`, and the box's git signs the same way.
  - *Repositories:* for each selected repo, read its AGENTS.md / README /
    scripts / `.env.example` files to learn which env profiles, dotenvx keys
    (`.env.keys`, `DOTENV_PRIVATE_KEY*`, dotenvx Armor login), service tokens
    and local `.env*` files its dev flow needs, and where each comes from on
    this computer (a file, the Keychain, a password manager CLI such as `op`).
    `ptxp plan` already classifies repo env files key by key (`env`: each
    file and key `dev`, `staging` or `prod`; `env_held`: what `--secrets` /
    `--skip-prod` keeps here). Classes come from file and key names only, so
    say that next to `--skip-prod` (a generic `DATABASE_URL` holding a
    production URL is not caught). Every class moves by default, production-grade
    marked; what `--skip-prod`/`--secrets` holds back is also never readable
    from a box over the link. On the box each lands at `~/.pt/secrets/<repo path>/…` (0600) and
    the repo file is a link to it. Keys a repo keeps only in Dotenv Armor
    (encrypted profiles, no `.env.keys`: platinum) are in `env` as that
    folder's `.env.keys` with `"armor": true`, one key per lane: ptxp pulls
    each allowed key alone at move time, so never move the Armor login
    itself (`DOTENVX_ARMOR_TOKEN` opens every lane, production included).
    Add whatever else the repo needs that lives elsewhere.
  - *Agents:* Claude Code, Codex, opencode, pi, Cursor logins (ptxp moves
    these), and MCP server configs whose headers or env carry tokens.
  - *Password managers:* if the user's tools fetch secrets through `op`,
    `bw`, `pass` or similar at runtime, plan the box-side equivalent (a
    service-account token, or `ptxp move-secret` of the values those tools
    fetch) and list it in the plan.

  Everything found goes into the plan as one table (name, kind, where it comes
  from, where it lands on the box, production-grade or not). The user's one
  yes moves all of it; production-grade items are marked so the yes is
  informed.
- **Repositories.** `ptxp plan` lists the git repos in the code folder. Check
  for repos elsewhere (`~/Desktop`, `~/Documents`, `~/src`, recent `cd`
  targets in shell history) and for non-git project folders worth copying.
  Note each repo's setup needs: `.tool-versions` / `mise.toml` /
  `.nvmrc` / `package.json` engines, `docker-compose.yml` services, `.env*`
  files, local databases they expect.
- **Services and data.** Running dev services (`brew services list`,
  `docker ps`, `lsof -iTCP -sTCP:LISTEN`): Postgres, Redis, etc. Plan to run
  them on the box (docker compose or apt) and, if the user has local
  development data, offer to dump and restore it (ask; this is the one place
  user judgement is normal).
- **Editor.** VS Code / Cursor settings and extensions lists (for reference on
  the box), `.editorconfig`, git hooks managers.

Keep it proportionate: minutes, not hours. Skip anything clearly not
development.

## 3. Agree on the projects, then the plan

**Projects are a conversation.** Show the repositories you found, numbered and
grouped, with your pre-selection:

- **selected:** repos with commits, uncommitted work or file changes in the
  last 30 days, every repo with local-only commits or uncommitted work (that
  work exists nowhere else), and the repo the user started `ptxp` in;
- **not selected:** older, clean repos (one line: count and names).

For each selected repo: name, branch, uncommitted / local-only counts,
worktrees, what it needs to run (services, env profiles, tools) and the setup
you will run on the box. Ask which projects to move. Go back and forth for as
long as the user wants: add, drop, "only these", "also the one in ~/Desktop",
"skip the worktrees of X". After each answer show the updated list. Projects
can always be added later (`ptxp move`), so do not push for completeness.

**Then the plan, once.** When the projects are settled, show everything else
on one screen: every credential and login those projects and the user's tools
need (the table from step 2: name, kind, source, destination,
production-grade marked), agents and settings, what you will install on the
box, what you skip and why, the box size. One "go" approves it all.

## 4. Do it

```bash
ptxp onboard --yes -o json [--only …] [--skip …] [--history 30] [--repos <path,path,…>] [--no-worktrees] [--skip-prod | --secrets dev+staging|dev] [--cpu N --ram MiB]
ptxp move <other repo or folder> -o json          # repos outside the code folder (same --secrets / --skip-prod)
ptxp move-file <path> -o json                     # an extra credential/config file
ptxp move-secret --keychain <service> [--account <a>] -o json   # a Keychain item a tool reads
ptxp move-secret --env <NAME> -o json             # an exported variable from the user's shell
ptxp move-secret --list -o json                   # what moved (names and sources, never values); --rm <name> takes one back
ptxp exec -- '<install commands>'                 # the Linux equivalents you planned, as dev
ptxp exec -- 'cd /work/<repo> && <setup>'         # per repo: install deps, start compose services
ptxp save -o json                                 # the box with everything installed becomes the reference
```

Linked worktrees move by default (as worktrees, re-registered on the box),
the ones with uncommitted work or recent activity selected; `--no-worktrees`
leaves them all here, and with them their uncommitted work: say so if the
user asks for it.

The onboard result: exit 0 is moved and verified; exit 4 is moved but not
verified, and `user_actions` lists what is left (exit 1: a repo did not
move). Read `verify` (each check, with what `--fix` repaired) and
`user_actions` before your own loop.

Read `logins` in the onboard result: each is `moved` or `needs_ok`. For a
`needs_ok`, tell the user to click Always Allow and run `ptxp doctor --fix`
(it reads the login again); if it still cannot be read, its `action` is the
one thing left for them (Claude: `claude /login` once on the box: the home is
shared, every box gets it). Never write `~/.pt/manifest.json` or anything
else under `~/.pt` yourself: ptxp keeps it.

Install on the box in as few commands as possible (one apt line, one
`mise use -g` line, one `npm i -g` line). Run independent repo setups in
parallel where it is safe. Watch progress with `ptxp status -o json`.

## 5. Prove it, and loop until it works

Do not hand over until everything works. Onboarding and `ptxp move` leave
jobs running on the box (local services: `/tmp/ptxp-prepare.log`; worktree
registration: `/tmp/ptxp-worktrees.log`; CLI installs). `ptxp verify` waits for
them before any repo check; before your own repo commands, wait the same way:
`ptxp exec main -- 'while [ -e /tmp/ptxp-prepare.running ] || [ -e /tmp/ptxp-worktrees.running ]; do sleep 5; done'`.
A repo checked while its setup runs breaks both (two installs in one
`node_modules`, Supabase stopped mid-schema). Loop: `ptxp verify --fix -o json`,
then fix what it could not (with `ptxp exec`), then verify again. Stop only
when it is green or what is left needs the user (a browser login, a
permission dialog): then say exactly what, once.

```bash
ptxp doctor -o json            # every moved kind works on the box; the link and ports work
ptxp doctor --fix -o json      # repairs: /Users/<you> paths in agent configs, the Claude login, stray ptxp files
ptxp upgrade -o json           # a box on an older image: re-runs the image script, keeps what is installed
```

Then **every credential, proven on the box** without printing it: `gh auth
status`, `git ls-remote` of each repo's remote, a signed test commit if the
user signs, `aws sts get-caller-identity` per profile, `gcloud auth list`,
`vercel whoami`, `wrangler whoami`, `supabase projects list`, `npm whoami` per
registry, `docker login` registries via `docker pull` of a private image if
one is used, `kubectl auth can-i get pods` per context, `ssh -o BatchMode=yes
-T` per `~/.ssh/config` host the user deploys to, per profile the repos use
`dotenvx get <a key> -f <profile> >/dev/null 2>&1; echo $?` (0 = it
decrypts; never without the redirect: it prints the value), for each service
the user's scripts call `security find-generic-password -s <service> >/dev/null 2>&1; echo $?`,
and each agent starting signed in. A credential that fails is
fixed or reported; nothing asks the user to log in again on the box unless
the provider requires a device check.

Then for each repository: on the box, `git status` matches this computer and
the project's own quick check passes (install, typecheck or build, the fastest
test command it has). For each coding agent: it starts and is signed in. Fix
what fails; re-run doctor until it is clean.

## 6. Hand over

A short report: what moved, what was installed, what was skipped and why,
anything the user must do themselves (rare: a login that needs their browser
on the box, a database dump they declined). Then check the shell hook's
folders:

```bash
ptxp hook status -o json    # {"hook": "on", "paths": ["~/code/app", ...], ...}
```

Onboarding and `ptxp move` add the local folder of each repository that
moved: a new terminal window opened in one of them (or below it) opens on
the box, every other window stays a local shell. Every moved repository must
be in `paths`; add a missing one with `ptxp hook add <its local folder>`.
Add only moved projects: never the home, `/` or a glob that covers the home,
which sends every window to the box. A user who asks for a folder of
projects gets that folder (`ptxp hook add ~/code`), or a glob (`'~/code/*'`).

Then tell them: a new terminal window in one of those folders (name them) is
on the box, any other is local; `ptxp hook add|rm|list` changes the folders,
`ptxp hook off` keeps every window local, `PT_LOCAL=1` one window;
`localhost` links work; `ptxp open` shows their boxes and files on the web.
