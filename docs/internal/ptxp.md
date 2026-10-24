# PTXP — the Platinum Experience

Status: building, October 2026. Owner: Marko. PTXP is the consumer/developer
product on Platinum for cloud-first development: run `ptxp`, get onboarded by
your own coding agent, and from then on every terminal you open is on your box,
your box's ports are on your `localhost`, and 1 box or 30 boxes are the same
machine to you. It is advertised on platinum.dev and runs on platinum.dev.

This page is the spec. The CLI (`packages/cli/src/commands/box/`, bin `ptxp`),
the web app and public page (`apps/web/app/ptxp/`), the skill
(`skills/platinum-experience/`, installed as `ptxp`) and the end-to-end suite
(`verify/experience/`) all build against it. Change a name here first, then in
every consumer.

## Goal

A developer moves 100% of their development to the cloud in one step and keeps
working without noticing the switch: same agents and logins, same files, same
terminal feel, `localhost` links that work, and access to their own computer
from the box. Then they scale it: fork, resize, run 30 boxes on one identity.

## Requirements

| # | Requirement | Acceptance |
|---|---|---|
| R1 | **One-step onboarding.** `ptxp` alone runs it. The user's own default coding agent (Claude Code, Codex, opencode, pi) guides it with the `ptxp` skill (AI-first), or it runs right in the terminal | from a fresh computer with a Platinum login: one command, ≤ 5 questions, to a working box |
| R2 | **Everything moves.** Agents (settings, skills, plugins, memory, sessions in a history window), and every credential: Claude, Codex, opencode, pi, GitHub, git identity, AWS, gcloud, npm, Vercel, Cloudflare, Supabase; shell history and aliases; Desktop | each credential kind is asked for (user approval), copied in-process, and *works on the box* (`ptxp doctor` proves it) |
| R3 | **Repositories move with their state.** Remote clone + local-only commits + uncommitted diff + untracked files + ignored env files; worktrees as worktrees; agent memory re-keyed to the new paths | the author's `suna` and `platinum` arrive with the same HEAD and the same `git status` |
| R4 | **One identity across N boxes.** `$HOME` is one volume shared by every box: same tokens, settings, Desktop, files | a login done on one box works on every box; a file written on one box appears on the others |
| R5 | **Fork, scale, resize.** `ptxp fork`, `ptxp scale N` (up to 30+), `ptxp resize` | fork carries `/work` and the home; resize keeps files and home |
| R6 | **Stateful, crash-safe machine.** The box's whole disk is a volume; installed tools survive anything; the image is rebuildable | stop/start, host loss and fork keep every installed package |
| R7 | **Preinstalled.** Claude Code, Codex, opencode, pi, gh, aws, node, bun, python, uv, git, tmux, zsh | `ptxp doctor` |
| R8 | **Every terminal is on the box, and feels local.** The shell hook opens each new window on the box; native scrollback, no Esc delay, extended keys, truecolor, clipboard (OSC 52), titles, live resize, reconnect to the same session, instant open | keystroke echo p50 within ~1 RTT of the region; never locks the user out of a local shell |
| R9 | **Ports like VS Code Remote.** Anything listening on the box is on the user's `localhost:<same port>` within a second, with a notification; `localhost` links are clickable; preview URLs as the web fallback | `curl localhost:3000` on the computer reaches the box's dev server with `Host: localhost:3000`, including WebSocket/HMR |
| R10 | **The box reaches the computer.** Files (read; write and exec when allowed), open links in the local browser (`BROWSER`), clipboard, notifications; no extra setup | `ptxp local cp mac:~/x .`, `ptxp local open`, `gh auth login` opens the local browser |
| R11 | **Web.** `platinum.dev/ptxp`: a public page that advertises PTXP; `platinum.dev/ptxp/app`: boxes, Desktop/files, terminals, ports, setup | phone and desktop, light/dark, no horizontal scroll |
| R12 | **One skill** for agents, used locally for onboarding and on boxes for operations | the skill names only commands that exist |
| R13 | **Proven.** A live end-to-end suite and a benchmark that moves the author's kortix repos | green suite, a benchmark report with numbers |

## Constraints

- **Secrets:** never in a command argument, log, commit or report. Values are
  read in-process and uploaded to the user's private home volume, kind by kind,
  only after the user said yes to that kind.
- **Release lanes:** feature branch → PR → `main` → `staging` → `prod`
  (AGENTS.md). Nothing is pushed or deployed without the author; production
  configuration (flags such as node share) changes only with the author's go-ahead.
- **Tests never touch the real home** (`~/.zshrc`, `~/.claude`, …). End-to-end
  runs use a fixture `HOME` with fake credentials, test volumes (`home-e2e-*`)
  and test boxes (`e2e-*`) in the author's org, and clean them up.
- **Works without node share.** Production's org runs private mounts today:
  boxes see each other's home writes after a commit and the next mount or
  pull. Everything must work in that mode, and be instant with node share on.
- **Platinum as it is.** Use existing primitives (root volumes, volumes, the
  terminal WebSocket, exec, managed processes, private previews). A platform
  bug is fixed on its own branch (see Known issues), with a client workaround
  until it ships.
- **Preserve the author's local work:** the main checkout has unrelated edits;
  build in the `feat/platinum-experience` worktree.

## Known issues (live runs on platinum.dev, 2026-10-24)

| Issue | Status |
|---|---|
| A root-volume box created with env vars fails to boot (`inject boot environment … not a regular file`) | host fix on `fix/root-volume-boot-env`; boxes set no env at create |
| A root-volume fork dropped the home mount and metadata | API fix on `fix/root-fork-carries-mounts`; the client re-attaches and renames |
| Ubuntu's `ubuntu` user held uid 1000 | fixed: image removes it; box setup creates `dev` if missing |
| Files written through the volume API are root-owned | fixed: box setup chowns the home to dev |
| Staging repo state through the home volume is invisible to a running private mount | fixed: a fresh read-only mount is attached for the copy |
| Node share is off for the org in production | needs the author's go-ahead |

## Measured (platinum.dev, box 4c/8g, eu-west)

| What | Time |
|---|---|
| Box image build (first time) | ~3 min |
| Home: gh + git | ~6 s |
| Clone `suna` on the box | ~35 s |
| Terminal: connect → shell in tmux (cold) | 6.8 s |
| Fork one box | 12.8 s |
| Scale 3 (parallel) | 14.2 s |
| Resize 4c/8g → 8c/16g (stop, resize, start) | 5.9 s |
| Home write on one box → visible on another (private mounts) | 8.5 s |

## Objects

| Object | Name | What it is |
|---|---|---|
| Home volume | `home` (per org, override with `PT_HOME_VOLUME`) | `$HOME` of every box. Mounted with `share: "node"` |
| Template | `pt-experience` | Ubuntu 24.04 + zsh, tmux, git, gh, aws, node, bun, python, uv, ripgrep, fd, jq, Claude Code, Codex, opencode, pi |
| Box | sandbox named `box-<name>` | `root_volume: true` (its whole disk is a volume: survives anything, forks by metadata, starts on any host) |

Box sandbox metadata (every key a string):

| Key | Value |
|---|---|
| `pt.experience` | `box` |
| `pt.box` | the box name (`main` for the first one) |
| `pt.home` | the home volume's name |

A sandbox without `pt.experience=box` is not a box. The web surface and the CLI
list boxes by filtering on it.

## Disk layout inside a box

```text
/home/dev           ← home volume, share "node" (FUSE over vsock; same node = one filesystem)
  .claude/ .claude.json .codex/ .config/opencode/ .pi/ .config/gh/ .aws/ .gitconfig .ssh/
  .zsh_history  .zshrc.local  Desktop/  .pt/manifest.json
/work               ← the box's root disk (local ext4: fast for git, node_modules, builds)
  <repo>/           ← repositories; ~/code is a symlink to /work
```

Rules:

- Code lives on `/work`, never on the home volume. FUSE is slow for git and
  `npm install`; the root volume is a local ext4 that a fork carries.
- Caches stay on the root disk: `XDG_CACHE_HOME=/work/.cache`, `npm_config_cache`,
  `BUN_INSTALL_CACHE_DIR`, `UV_CACHE_DIR`, `GOMODCACHE`, `CARGO_HOME` all under
  `/work/.cache`.
- The user is `dev` (uid 1000, passwordless sudo). Claude Code refuses
  `--dangerously-skip-permissions` as root.

## The home volume

Volume root = `$HOME`. `/.pt/manifest.json` records the onboarding:

```json
{
  "version": 1,
  "created_at": "…", "updated_at": "…",
  "source": { "hostname": "…", "os": "darwin", "user": "…" },
  "imported": [ { "kind": "claude", "paths": [".claude", ".claude.json"], "at": "…" } ],
  "repos": [ { "name": "suna", "remote": "git@github.com:kortix-ai/suna.git", "branch": "main", "box": "main", "dirty_files": 3 } ],
  "default_agent": "claude"
}
```

`/Desktop` is the user's Desktop: the web surface shows it first.

## Credentials

Onboarding moves what the user already has, and asks before each kind:

| Kind | Local source | Lands at |
|---|---|---|
| Claude Code | macOS Keychain `Claude Code-credentials` (or `~/.claude/.credentials.json`), `~/.claude/`, `~/.claude.json` | `~/.claude/.credentials.json`, `~/.claude/`, `~/.claude.json` |
| Codex | `~/.codex/auth.json`, `config.toml`, `AGENTS.md`, prompts | `~/.codex/` |
| opencode | `~/.config/opencode/`, `~/.local/share/opencode/auth.json` | same paths |
| pi | `~/.pi/` | `~/.pi/` |
| GitHub | `gh auth token` | `~/.config/gh/hosts.yml` |
| git | `~/.gitconfig` (user, aliases; local credential helpers dropped) | `~/.gitconfig` |
| AWS | `~/.aws/config`, `~/.aws/credentials` | `~/.aws/` |
| SSH | a new key made for the box (default), or chosen existing keys | `~/.ssh/` |

Never a command argument: every value is read in-process and uploaded through
the volume files API. Projects (`~/.claude/projects`), session logs, and caches
are copied too: agent memory is part of the experience.

## Commands

| Command | Does |
|---|---|
| `pt` (bare, interactive, no box yet) | onboarding: scan, plan, confirm, migrate, boot, install the hook |
| `ptxp` | status of your boxes |
| `ptxp up [name]` | create or start a box |
| `ptxp attach [name] [--tab id]` | terminal on the box, in tmux session `tab-<id>` |
| `ptxp fork <from> <to>` / `scale <n>` | more boxes on the same home |
| `ptxp resize <name> --cpu --ram` | stop, resize, start |
| `ptxp move <path>` | move a local repo onto a box |
| `ptxp hook install\|uninstall` | the shell hook: new terminal windows open on the box |
| `ptxp open` | the web surface |

## The shell hook

A block between `# >>> platinum experience >>>` and `# <<< platinum experience <<<`
in `~/.zshrc`. It runs `ptxp attach` for an interactive top-level shell and
falls back to a local shell on any failure. It skips: non-interactive shells,
`PT_LOCAL=1`, SSH sessions, VS Code / Cursor / JetBrains terminals, tmux
already inside, and Claude Code / Codex subshells.

## The terminal

It must feel identical to a local terminal. `ptxp attach` speaks the raw
`/terminal` WebSocket (one hop of bytes), sizes the PTY with `stty` before tmux
starts and with `tmux resize-window` (over exec) on every SIGWINCH, and box
setup writes `/etc/tmux.conf`:

- no alternate screen (`smcup@:rmcup@`): output lands in the local terminal's
  own scrollback, so trackpad scroll, search and selection work as locally;
- `escape-time 0`, `extended-keys` (Shift+Enter in Claude Code), truecolor,
  OSC 52 clipboard (`set-clipboard on`), focus events, titles, no status bar;
- a dropped connection reconnects to the same tmux session; closing the window
  ends it; `--keep` and `ptxp tabs` / `attach --tab` reattach.

New windows connect to the box remembered in `~/.config/platinum/boxes.json`
without listing sandboxes; a stale entry costs one failed connect.

## The link: ports, and the box reaching this computer

One channel between this computer and each box, over what Platinum already
has: a **private preview** (token-gated, WebSocket pass-through) of the box's
link agent on port 47000. No new platform endpoint.

```text
Mac: ptxp link (daemon) ══ wss://47000-<sbx>.sbx.platinum.dev/… (private preview) ══▶ box: pt box link-agent (dev, :47000)
       │ binds localhost:<port>       /tcp?port=N  raw TCP to 127.0.0.1:N (bytes untouched: Host stays localhost:N)
       │ answers box requests         /ports       listening ports, from /proc/net/tcp{,6}
       │                              /link        the box → Mac request channel
       ▼                                                     ▲ unix socket /tmp/pt-link-1000.sock
     files, open URL, clipboard, notify, (exec)        ptxp local … · BROWSER="ptxp local open"
```

- **Ports** (as VS Code Remote): every port a box process listens on is bound
  on this computer at the same port (the next free one when taken), on
  127.0.0.1 and ::1, with a notification. `http://localhost:3000` printed in
  the box is clickable and opens the real app, cookies, OAuth callbacks and
  HMR included. Ports below 1024, 22 and 47000 are not forwarded.
- **The box reaches this computer** through `pt local`: `ls`, `cat`, `cp`
  (`mac:` paths both ways), `open <url>`, `copy` / `paste` (clipboard),
  `notify`, and `exec` only when allowed. What is allowed is the user's answer
  at onboarding, stored in `~/.config/platinum/link.json`:
  `{ "files": ["~"], "write": true, "open": true, "clipboard": true, "exec": false }`.
  Paths are resolved and must stay under an allowed root (symlinks resolved).
- **Trust:** the preview token gates the internet side; a per-link secret
  (written by the daemon over exec to `/run/pt-link/secret`, root:dev 0640)
  is required on every link-agent request; on the box, only local processes
  reach the unix socket (0600, dev).
- `ptxp attach` starts the daemon (one per box, pidfile in
  `~/.config/platinum/link-<box>.pid`) when it is not running. It starts the
  link agent on the box when it is not answering.

## Web

`platinum.dev/experience`: the user's boxes, the home volume as a desktop
(Desktop first, then the rest of home), terminals per box (the Tabs terminal),
and the onboarding state from `/.pt/manifest.json`.

## Plan and status

| # | Piece | Status |
|---|---|---|
| 1 | `ptxp` CLI: scan, onboard (agent-guided or here), up, attach, tabs, fork, scale, resize, stop, rm, move, exec, hook, open, image, doctor | built, 8 unit tests + 188 CLI tests green |
| 2 | Box image `pt-experience`, setup script, tmux that feels local | built; image rev 2 pending rebuild (uid 1000 fix) |
| 3 | Home migration with history window, credentials in-process, path rewrite | built; measured on the author's Mac: 10.7 GB at 30 days |
| 4 | Repo move: clone from remote + local-only bundle + diff + untracked + env files, worktrees as worktrees | built; live run in progress |
| 5 | Web `/experience`: boxes, desktop, terminals as dev, setup | built against mocks; live check pending |
| 6 | Link: ports, `pt local`, BROWSER | building |
| 7 | API: a root-volume fork keeps mounts + metadata | done on `fix/root-fork-carries-mounts` (not deployed) |
| 8 | Host: a root-volume box with env vars fails to boot | fixing on `fix/root-volume-boot-env`; boxes avoid env meanwhile |
| 9 | Benchmark `verify/experience/bench.ts` (onboarding, dev loop, platform) | built; first live runs found #8 and the uid bug |
| 10 | The author's real move (all credentials, suna + platinum) | after #2, #6 and a green benchmark, with the author's approval |
| 11 | Node share for the org in production | needs the author's go-ahead (production config) |
