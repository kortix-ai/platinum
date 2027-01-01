# ptxp design

The map of the Rust workspace. [`docs/internal/ptxp.md`](../docs/internal/ptxp.md)
is the contract (requirements, budgets, objects, wire behaviour); this page is
how the code meets it. The TypeScript prototype in
`packages/cli/src/commands/box/` is the reference: port its behaviour and
every fix listed under [Lessons](#lessons-from-the-reference).

## Toolchain

- Homebrew `rustc`/`cargo` 1.95, no rustup. `rust-version = "1.95"` in the
  workspace; there is no `rust-toolchain.toml` (Homebrew cargo ignores it,
  and in Docker it would download a toolchain on every build).
- `cargo build && cargo test` from `ptxp/` must pass after every change.
- `./build.sh` → `dist/`: the native release, and static
  `x86_64`/`aarch64-unknown-linux-musl` binaries built in `rust:1.95-alpine`
  (the other arch emulated). Each linux binary must be < 16 MiB (checked).
- TLS is rustls + ring with compiled-in webpki roots. `cargo tree -i
  aws-lc-rs` and `cargo tree -i openssl-sys` stay empty: both break the musl
  build and native roots cost 30–100 ms at startup on macOS.

## Crates

```text
ptxp-ui  ←  ptxp-api  ←  ptxp-term ─┐
                      ←  ptxp-link ─┼─  ptxp (bin)
                      ←  ptxp-move ─┘
```

No cycles, no sideways edges: term, link and move never depend on each
other. The binary is the only crate that knows about all of them.

| Crate | Owns | Key public API | Reference |
|---|---|---|---|
| `ptxp-ui` | the visual language: caps detection, palette, glyphs, the brand mark and field, `Screen`/`Task`/`Step`, bars, tables, prompts, plain mode, formatting | `Caps`, `caps()`, `set_caps`, `Tone`, `paint`, `Glyphs`, `brand::{MARK, field, rows, wordmark, splash}`, `Step`, `Status`, `Sink`, `Quiet`, `Lines`, `Screen`, `ScreenOpts`, `Task`, `spinner`, `bar`, `Table`, `prompt::{confirm, ask, select, multi, Pick}`, `fmt_bytes`, `fmt_duration`, `width`, `truncate` | `packages/cli/src/output.ts`, prime-agent `install-rust.sh` banner, `crates/pa-tui/src/onboarding.rs` |
| `ptxp-api` | the Platinum API: settings and token, the client, boxes, the box cache, exec and managed processes, sandbox files, mounts, previews, API keys, WebSockets, volumes and the upload protocol | `spec::*` (names), `paths::*`, `Secret`, `ApiError`, `CliError`, `config::{resolve, token, store_token}`, `Client`/`Call`, `pinnable_origin`, `Ctx`, `boxes::{DevBox, BoxState, list, find, must, get, create, wait_running, wake, stop, delete, fork, resize, ensure_template, ensure_home, Home}`, `cache::{cached, remember, forget}`, `exec::{exec, run_long, sh_quote, as_dev, ExecResult}`, `sandbox::{put_file, expose, mounts, attach_mount, detach_mount, terminal_ws_url, create_api_key, whoami}`, `ws::{connect, Ws, Message}`, `volumes::{Volume, Uploader, UploadOpts, UploadResult, Pacer, batches, hash_blocks, limits}`, `util::*` | `box/api.ts`, `packages/sdk-ts/src/volumes.ts`, `origin.ts`, `packages/cli/src/{config,auth}.ts` |
| `ptxp-term` | attach: raw mode, the terminal WebSocket, init line, reveal, resize, reconnect, tabs; the shell hook; a new window's gate (same box or another: load probe, policy, thresholds) | `attach`, `attach_gated`, `Gate`, `Question`, `newwin::{Load, Policy, Thresholds, PROBE, parse_probe, decide, next_free}`, `AttachOpts`, `session_name`, `new_tab_id`, `init_line`, `list_tabs`, `resize`, `kill`, `Reveal`, `raw::{RawGuard, install_panic_restore, size}`, `hook::{block, strip, rc_files, install(_in), uninstall(_in), state(_in), set_enabled, migrate, HookState, Shell, BEGIN, END}`, `hook::scope::{normalize, compile, matching, add_at, rm_at}` | `box/attach.ts`, `box/hook.ts`, `sandbox.ts` `terminalWsUrl` |
| `ptxp-link` | the link: protocol, policy, this computer's answers, port listing, the daemon, the box agent, `ptxp local` | `protocol::{Op, Request, Response, LinkPolicy, AGENT_PORT, SOCKET_PATH, SECRET_PATH, not_forwarded}`, `policy::{read, write, allowed_path}`, `answer::{answer, rewrite_local_url, notify, PortMap}`, `ports::{listening_ports, read_ports}`, `daemon::{running, ensure, stop, prepare, run, Transport}`, `agent::{run, run_full}`, `local::{call, ls, cat, cp, open, copy, paste, notify, exec, info, status, fs_status, mac_path}`, `macfs::{Core, Remote, Opts, Shared, run}` (`/mac`; `macfs::fuse`, `macfs::mount` on Linux), `shims::{xclip, wl_paste, wl_copy}` | `box/link/*.ts`, `test/link.test.ts` |
| `ptxp-move` | the kind registry, scan, portable configs, value collection, local agents, home migration, the manifest, repo planning and moves, agent memory re-keying | `kinds::{KindId, Kind, registry, HistoryWindow, Found}`, `scan::{scan, keep_file, walk_kind}`, `portable::{gitconfig, aliases, gh_hosts, rewrite_home, is_text_config}`, `collect::read`, `agents::{AGENTS, local}`, `home::{migrate, HomeResult}`, `manifest::{Manifest, read, update}`, `repos::{RepoPlan, find_repos, find_worktrees, plan_folder, plan_repo, is_heavy, keeps_ignored, move_repo, restore_script, rekey, claude_project_key}`, `sessions::{claude, codex, send, rewrite}` (`ptxp move --sessions`: the agent conversation in progress) | `box/scan.ts`, `box/migrate.ts`, `test/box.test.ts` |
| `ptxp` | the binary: the clap tree, dispatch, output, errors, onboarding, the box image and setup, doctor, login, the embedded skill, a new window's choice and `ptxp new`, the stale-mount guard, the autopilot | `main`, `newwin::{policy, gate, create}`, `fresh::{ensure_fresh, inspect, after_home_write, freshness, unseen, Report}`, `autopilot::{Config, tick, plan_scale, run_loop, install, scale_for_agents}`, `report_error`, `cli::{Cli, Command, …}`, `output::{Output, json}`, `image::{TEMPLATE_REV, template_spec, bootstrap_script, tmux_conf, zshrc, profile}`, `setup::{setup_box, linux_binary, target_for}`, `skill::{SKILL_MD, install_locally}`, `docs::{PAGES, MOVE_WORK_MD, topic}` (`ptxp docs`, ptxp/docs/*.md), `onboard::{run, interactive, print_result, launch_agent}`, `doctor::{checks, run}`, `login::login`, `commands::{run, run_local}`, `gitnet::{wrapper, guard, save}` (git's safety net), `recover::{list, restore, prune}` | `box/{index,onboard,spec,skill}.ts` |

Shared types live once, in the crate that owns them: `DevBox`, `Ctx`,
`Client`, `Secret`, `CliError`, `ExecResult` in api; `LinkPolicy` in link;
`Found`/`KindId`/`RepoPlan`/`Manifest` in move; `Step`/`Sink`/`Screen`/`Task`
in ui. (`DevBox`, not `Box`: that name is std's.)

### Working in parallel

- One implementer per crate directory. The signatures in each `lib.rs` are
  the contract between crates; split a crate into module files freely.
- A signature change: additive is fine (new fn, new field with a default).
  Breaking one another crate calls → change both in one commit, or ask the
  orchestrator. Never edit another crate's internals.
- `[workspace.dependencies]` is append-only; add a line, never bump one
  another crate relies on without building the whole workspace.
- Remove `#![allow(unused_variables, dead_code)]` from a crate once it is implemented.

## Conventions

**Errors.** Libraries return `anyhow::Result` at their edges and
`ptxp_api::Result<T, ApiError>` for raw API calls, so retry logic can ask
`is_refused()`/`is_transient()`/`retry_wait()`. A failure the user should
read is a `CliError { message, hint, code }` inside the `anyhow::Error`;
`ptxp::report_error` downcasts it and prints `✗ message` and `  → hint` (the
command that fixes it). Messages are lowercase, one line, name the thing
(`box main is failed-start: …`), and never contain a header, token or file
content. `panic = "abort"` in release: `ptxp_term::raw::install_panic_restore`
runs first in `main` so a panic never leaves the terminal raw.

**Failures, structurally.** Five deep modules make robustness the default
instead of each command's job (ptxp/CONTEXT.md, "Never bricked"):

- `ptxp_api::Problem` (`error.rs`): every way a call can fail (offline, DNS,
  TLS/captive portal, clock, not Platinum, slow, key rejected, busy, 5xx,
  404) as one line and its fix. `ptxp::diagnose` maps any error (API,
  reqwest, io: disk full, read-only, permission) to it; `report_error` and
  the hook's line use it. A command's own `CliError` hint still wins.
- `ptxp_ui::guard`: the one terminal guard. Raw mode is entered only through
  it (the cooked termios copied first); its async-signal-safe handlers put
  the terminal back on SIGTERM/SIGHUP/SIGQUIT/an outside SIGINT and crashes,
  chain to whatever was there, and end the process `GRACE` later when a
  graceful handler in front (tokio) does not. SIGCONT re-enters raw mode.
  Its thread is also the hook's **watchdog** (`HOOK_WATCHDOG`, 12 s):
  `attach --from-hook` is given back to the shell by then whatever the
  async code does; the session disarms it once the box's shell is on screen
  or the user sees a wait Ctrl-C ends. The rc block itself snapshots `stty -g`
  and restores it after ptxp, so even `kill -9` leaves a cooked terminal.
- `ptxp_api::state`: this computer's files. `check()` runs once per command
  before anything reads them: a damaged file is kept aside
  (`<name>.corrupt-<time>`), the defaults are used, the run says so once;
  ptxp.toml's hook folders come back from `hook-paths`. Writers start from
  `read_for_write`, which refuses a file it cannot read instead of writing
  less over it. Every write is `config::write_atomic` (temp, fsync, rename).
- `ptxp_api::util::output_within`: every child ptxp waits on (git ls-remote,
  gh, tar, a login shell, a staged binary's `--version`) has a deadline and
  is killed with its process group past it.
- `boxes::poll_get`: a wait on a box counts a transient failure as a miss
  (`POLL_MISSES` in a row end it), never as the end of a minutes-long wait.

Self-repair: `ptxp doctor --fix` and `verify --fix` start with
`ptxp::selfheal::local` (files, hook block, half-written installs, the link
daemon, stale locks), which needs no network; a box that does not answer is
one row with `ptxp restart`. The link daemon runs under
`daemon::supervise` (restarts after a crash with backoff, at most 10 an
hour), its redials are jittered and back off when an agent flaps, and a
failed re-exec falls back to the build the last update kept.

Chaos tests (`crates/ptxp/tests/chaos.rs`, `hook_pty.rs`,
`crates/ptxp-ui/tests/guard.rs`) run the real binary against a stand-in
control plane that fails on purpose, and real shells and signals on a pty,
asserting the time to a usable state, the line and its fix, the exit code
and the terminal's modes.

**Async.** One multi-thread tokio runtime, built by the binary only for
commands that need the network, after the first output is on screen. Libraries
are `async fn` and never build a runtime, block a worker (file hashing and
walks go in `spawn_blocking` or scoped threads) or `std::process::exit`.
Commands with no network (`scan`, `repos`, `hook`, `skill`) run with no
runtime at all (`Command::is_local`). Fan-out (scale N, repo staging, block
PUTs) uses `JoinSet`/bounded streams with a cap, never unbounded `spawn`.

**Streams.** stdout is data: tables of results, `-o json`. Everything a
person reads goes to stderr through ptxp-ui. `-o json` sets `Caps::plain`
and reports through `Quiet`; the JSON shapes match the TS CLI's keys
(`ram_mb`, `disk_gb`, …) so the skill and the web app need no change.

**Secrets.** `Secret` never prints. Tokens go in headers or 0600 files,
never argv, logs or exec scripts; the link secret goes to the box through
the sandbox files API. A child that needs the Platinum token gets
`PLATINUM_API_KEY` in its environment, read in-process.

**Tests.** Unit tests in each crate; pure functions take `home: &Path`
(or texts) so tests run on a fixture HOME (`tempfile` dev-dependency).
Nothing reads or writes the real `~/.zshrc`, `~/.claude*`, `~/.codex` or
`~/.config/platinum/link.json`. Live tests (`verify/experience/`) create only
`home-e2e-*`/`e2e-*` resources and delete them.

**Comments.** The repo's density: a short header per module saying what it
is and why; a line where the code encodes a lesson (cite the issue, e.g.
"root-volume boxes with env fail to boot"). No narration of what the code
plainly does.

## UI design system

One visual language for the installer, the splash, onboarding, attach and
status (R14).

### Palette

Monochrome plus one accent. `Warn`/`Err` color only a glyph, never text.

| Tone | Truecolor | 256 | Use |
|---|---|---|---|
| `Text` | terminal fg | — | labels |
| `Strong` | bold | bold | names, the mark |
| `Dim` | `140,140,150` | 245 | details, timings, hints |
| `Faint` | `82,82,91` | 239 | structure, field dust and contours |
| `Accent` | `110,190,255` (ice blue) | 75 | ✓, spinners, bars, `?`, field traces |
| `Warn` | `245,180,80` | 215 | the `!` glyph |
| `Err` | `248,113,113` | 203 | the `✗` glyph |

### The brand

The mark is P T X P in half-block pixel art, 36×4 (`brand::MARK`), drawn
`Strong` at column `INDENT` = 3 on row 1 of a 6-row band (`BAND_H`). Under
the band: ` PTXP  the Platinum Experience · cloud-first development`.

The field is prime-agent's banner (`install-rust.sh` `field()`,
`pa-tui/src/onboarding.rs` `draw_field`) on our band. For frame `f`, width
`W`, height `H = 6`, each cell takes the highest-priority layer that lands on
it:

| Layer | Rule | Glyph | Tone | Pri |
|---|---|---|---|---|
| dust | `(x·37 + y·53 + f·11 + x·y·3) mod 101 < 3` | `·` | Faint | 1 |
| contour | `c = |x−W·36/100| + 4·|y−H·54/100| + x/6 − f`; `x < W·82/100` and `c mod 24 = 12` (Euclidean) | `╌` if `(x+y) mod 5 = 0`, else `·` | Faint | 2 |
| horizon | `y = H·58/100`, `x` even, `(x+f) mod 13 < 2` | `─` | Accent if `(x+f) mod 3 = 0`, else Dim | 3 |
| scan | `x ≥ INDENT`, outside the mark's box, `x mod 4 = 0`, `0 < y < H−1`, `(y + 2·(x/4) + f/2) mod 6 < 2` | `┃` if `(x/4 + y) mod 4 = 0`, else `▎` | Dim | 4 |
| traces ×3 | base `H·{30,49,72}/100`; `w = (2x + f + 7t) mod 16`, `w > 7 → 15−w`; `y = max(0, base + trunc((w−3)/2))` | `◆` if `(x+f+13t) mod 41 = 0` (Strong), `•` if `(x+f) mod 12 = 0` (Accent, pri 6), else `·` (Accent, pri 3) | | 3/6 |
| mark | every non-space of `MARK` | itself | Strong | 8 |

Integer division throughout (signed where noted), so a frame is a pure
function of `(f, W)` and a test can pin it. One tick is 80 ms. The renderer
hides the cursor and turns off autowrap while it draws, rewrites only rows
that changed, and restores both on finish, Ctrl-C and panic. The splash runs
on bare interactive `ptxp` (first run) and in the installer, at most 1.2 s,
any key skips it; never on `attach`, the hook or a pipe. Narrower than
`MIN_WIDTH` (48): the wordmark line only.

### Components

- **Step** — `  ✓ label   detail   1.2s`: glyph (Accent ✓, Warn !, Err ✗, Dim –),
  label padded to the column, detail and time Dim.
- **Task / spinner** — `  ⠋ label  detail`, braille at 80 ms, Accent. Several
  tasks may be active (scale N). `ok/warn/fail` turns it into a Step.
- **Progress** — a 20-cell bar `█`/`░` (Accent/Faint), then
  `12.0 MB / 40.1 MB · 3.1 MB/s` Dim, inside the task line.
- **Table** — no borders, Dim header, two-space gutters, right-aligned
  numbers, the last column runs long; display-width aware.
- **Prompt** — `? question (Y/n)` with an Accent `?`; selects with arrows,
  j/k or the number; the answer stays on screen as a Step.
- **Screen** — one renderer owns stderr: band, title, finished steps, active
  tasks. Libraries never draw: they report to a `&dyn Sink`.

### Plain mode

| Condition | Color | Animation | Glyphs | Carriage returns |
|---|---|---|---|---|
| stderr is a terminal | yes | yes | Unicode | yes |
| `NO_COLOR` | no | no | Unicode | no |
| `CI`, `PTXP_NO_ANIM` | yes | no | Unicode | no |
| not a terminal, `TERM=dumb`, `--plain` | no | no | ASCII | no |
| `-o json` | — | — | — | stderr only for errors |

Plain output is the same lines without decoration: one line per finished
step, one line per distinct task status, a bar only as `40% 12.0 MB / 40.1 MB`
at most every 10 %. The error is always the last stderr line.

## Performance

Every budget from the contract, and how it is met. Each is measured by
`verify/experience/` and reported.

| Step | Budget | How |
|---|---|---|
| cold start → first output | < 15 ms | static binary, no runtime/TLS/config before the first write; `caps()` is env + `isatty`; bare `ptxp` prints the cached `boxes.json` list at once, then the live one replaces it in place |
| install, warm CDN | < 5 s | one archive (a few MB), one SHA256, no post-install network |
| `ptxp scan`, 20k files | < 1 s | a thread per kind, `walkdir` with `lstat` only, skip lists pruned at the directory, probes in parallel and local (`gh auth token`, `security` without `-w`; never `gh auth status`, which calls GitHub) |
| home upload | link speed | all kinds in ONE upload (one plan, one commit); hashing on every core while walking; a hash cache keyed `(dev, ino, size, mtime)` so a re-run hashes only changed files; only missing blocks are sent, 16 in flight (up to 64 while they are small), paced to the link; a block that deflates by 10 % goes `deflate-raw` when the plan names the codec; a re-run leaves out files the home has at the same size and mtime (one listing, no commit) |
| new window → prompt | < 1 s | the hook runs `ptxp attach --from-hook`: the cached box (no listing), one WebSocket, the init line sent on open, the link daemon spawned detached without waiting, the first resize sent with the first output (not a timer); uncached, a running box is found from the home's mounts and the running list alone, stale cache entries are bounded and forgotten |
| keystroke echo | RTT + ≤ 10 ms | each stdin read is one binary frame at once (no batching), TCP_NODELAY, no permessage-deflate, output written straight to fd 1 unbuffered; each session times its echoes per route (`attach.echo`) and the next window leads with the faster route (`ptxp-term::paths`) |
| box port → localhost | < 1 s | the agent re-reads `/proc/net/tcp{,6}` every 250 ms and pushes changes (a new subscriber gets a fresh list, never the poller's stale one); the daemon binds on the message; the notification never blocks the bind; `GET /ready` on the daemon's endpoint says when ports forward |
| fork / start | platform floor | one API call with `wait_for_state`; setup is two execs, and the binary upload is skipped when the box has this version (else it goes gzipped); the platform's time is reported separately from ours (`box.setup` phases probe · gzip · upload · bootstrap · daemons) |
| save | platform floor | a first save tags the fork of the stopped disk while the box boots on it (no commit after the boot), and renames beside the manifest write; later saves tag both names at once beside the manifest write |
| home write → other box | instant with node share | mounts ask for `share: "node"`; without it the time is reported |

Rules that keep it that way: no network call on a path that can be served
from a local cache; no sequential awaits where the calls are independent
(image build ∥ home upload ∥ box API key in onboarding); no polling faster
than the platform changes (1 s box state, 5 s template); a spinner appears
within one tick of any wait.

## How the box gets the binary

`setup::setup_box` runs on create, fork, resize and `up`:

1. one exec: `uname -m`, the sha256 and `--version` of `/usr/local/bin/ptxp`,
   and the box name into `/etc/pt-experience/box`;
2. a newer build on the box than this one is kept (`setup::decide`: never a
   downgrade). Else, when the sha differs: `setup::linux_binary(target)` —
   `PTXP_LINUX_BIN` (a file), else `PTXP_LINUX_BIN_DIR/ptxp-<target>` (e.g.
   `ptxp/dist`), else a build of this commit beside this one, else
   `<PTXP_RELEASE_BASE or PTXP_DOWNLOAD_BASE or https://platinum.dev/ptxp/releases>/ptxp-v<version>/ptxp-<target>.tar.gz`
   with its `.sha256` and the binary's build stamp checked — gzipped
   (7.4 MB → 3.5 MB, cached by sha in `~/.cache/ptxp`) to
   `/usr/local/bin/.ptxp.gz` through the files API, or as is when the box has
   no `gzip`. The binary is < 16 MiB;
3. one exec: unpack into `/usr/local/lib/ptxp/<sha256 prefix>/ptxp`, check
   its sha256, point `/usr/local/bin/ptxp` at it by a rename (never a write
   into a running binary), keep the three newest builds, then this binary's
   `image::bootstrap_script()` (not the image's copy, so a setup change
   reaches existing boxes); the daemons script restarts the link agent only
   onto a build at least as new as the one it runs (`AGENT_KEEP_SH`).

Onboarding also writes the box's own `~/.config/platinum/{config.toml,credentials}`
(a new scoped API key, 0600) and the skill into the home volume, so `ptxp` on
every box is signed in. On the box, `BROWSER` and `xdg-open` are
`ptxp local open`.

## Releases

A release is one commit: tag `ptxp-v<major>.<minor>.<build>`, where
`<major>.<minor>` is the `[workspace.package]` version and `<build>` the
commit's build number, `git rev-list --count <sha>` (the release lines only
fast-forward, so a later commit is a larger version). `crates/ptxp-api/build.rs`
stamps every binary with the commit and version (`PTXP_BUILD_SHA`,
`PTXP_BUILD_NUMBER`, else from git): `ptxp --version` prints
`ptxp 0.2.3790 (808b1984b6c3, aarch64-macos)`, and the bytes carry
`PTXP-BUILD:<sha>:<version>;`, which box setup reads without running a build.

Releases are automatic: when a change under `ptxp/` (or the skill it embeds)
reaches prod, `promote-prod.yml` tags the prod commit after its deploy is
verified and dispatches `.github/workflows/ptxp-release.yml`, which builds
every target with `release.sh` (cargo-zigbuild: every target from one Linux
guest, the macOS ones ad-hoc signed by zig's linker), packages them with
`package.sh`, publishes the (private) GitHub release, then runs
`release-smoke.sh` when it has a key of an org with PTXP: without a key
platinum.dev answers 401, with it a clean HOME installs, `--version` is the
commit, every file answers 200, and with a Development key a throwaway box
comes up running that build and is removed. Nothing is public: PTXP is a
per-org feature flag.

```text
<base>/ptxp-v<version>/ptxp-<target>.tar.gz          one file, `ptxp` (0755), at the root
<base>/ptxp-v<version>/ptxp-<target>.tar.gz.sha256
<base>/ptxp-v<version>/SHA256SUMS                    `<sha256>  ptxp-<target>.tar.gz` per target
targets: aarch64-apple-darwin x86_64-apple-darwin x86_64-unknown-linux-musl aarch64-unknown-linux-musl
```

`<base>` is `https://platinum.dev/ptxp/releases` (apps/web
`app/ptxp/releases/[...path]`: only for a request with a Platinum key
(`authorization: Bearer`) that the API accepts and whose org has PTXP
(`/v1/auth/me` `features.ptxpEnabled`); the GitHub release assets of the
private repository, read with the deployment's `PTXP_RELEASES_GITHUB_TOKEN`
and never cached publicly). `ptxp update`, box setup and `install.sh` (with
`PLATINUM_API_KEY`) send the user's key. Or a mirror of the same layout
(`PTXP_DOWNLOAD_BASE`), which names its newest version in `<base>/latest`.
`PTXP_DOWNLOAD_BASE=https://github.com/kortix-ai/platinum/releases/download`
reads GitHub directly (the newest is the first non-prerelease `ptxp-v*` in
the releases listing; releases are created `--latest=false`).

Every computer and box runs a tested build, and never an older one than it had:

- Box setup reads the box's `ptxp --version` and keeps a newer build than
  its own (`PTXP_BOX_DOWNGRADE=1` overrides). The build it sends is its own
  commit's: a Linux build found on the computer (`ptxp/dist`,
  `~/.local/share/ptxp`) only when its stamp is this commit, else this
  version's release archive, its stamp checked. Each build lands in
  `/usr/local/lib/ptxp/<sha256>/ptxp` and `/usr/local/bin/ptxp` links to it;
  the link agent runs from there, so an older computer's setup (it renames
  its build over `/usr/local/bin/ptxp`) never pulls the agent's file away,
  and the agent links its own newer build back within seconds.
- The agent's heartbeat (the first message on `/link`) carries its build;
  `ptxp doctor` flags a box or link agent on another build than the computer.
- Once a day (`ptxp update --auto`, started by a command or the link daemon;
  `PTXP_NO_UPDATE=1` turns it off) a newer release replaces the computer's
  binary and the box builds in `~/.local/share/ptxp`; the link daemon
  re-execs on the new binary, and the next box setup sends it to boxes.

`install.sh` (served at `platinum.dev/ptxp/install.sh` by
`apps/web/app/ptxp/install.sh/route.ts`, prerendered from this file): detect
the target (Rosetta → arm64), resolve the version, fetch the archive and
`SHA256SUMS` in parallel, check the hash, unpack, run the new binary's
`--version` from a staging file beside the target, rename it over
`~/.local/bin/ptxp` (`PTXP_INSTALL_DIR`), print PATH advice (never edits an rc
file). `--version`, `--force`, `--uninstall` (runs `ptxp hook uninstall` first
when an rc file holds the hook; keeps `~/.config/platinum`). Its renderer is
the field above in awk, 120 ms a frame; `--dump-field <width> <frame>` prints
one frame as `chars<TAB>tones` (tone letters S D F A, `.` blank) for a parity
test against `brand::field`. `test-install.sh` runs it against fake releases.

## Commands

`ptxp --help` shows this tree; `agent` is hidden. Global: `-o table|json`,
`--profile`, `-q`, `--no-input`, `--plain`.

```text
ptxp                         no box yet: splash + onboarding; else status (+ "attach now?")
ptxp status | ls | list      boxes (tabs, ports), home volume, hook, link (--wide: ids)
ptxp up | start [name]       create or start (--cpu --ram 16g --disk)
ptxp attach [name]           --tab ID, --keep, (--from-hook)
ptxp tabs [name]
ptxp fork <from> <to>
ptxp scale <n> [--from main] [-y]   the run rate first
ptxp scale --for-agent N [--reason R]   (a box asks its computer) boxes for N agents within the autopilot's budget
ptxp autopilot [on | off | status | set <key> <value>]   idle extra boxes stopped, scale requests answered (ptxp.toml [autopilot])
ptxp usage [--since] [--box]  this period, per box and kind, run rate, the month
ptxp resize [name] --cpu --ram [-y]
ptxp stop [name]
ptxp rm | delete <name> [-y]
ptxp move <path> [--box] [--no-worktrees]
ptxp exec <name> -- <cmd…>
ptxp scan [--history 30|all|none]
ptxp repos <folder> [--no-worktrees]
ptxp onboard [-y] [--only k,k] [--repos DIR] [--no-worktrees] [--history] [--box] [--hook]
             [--skip-prod] [--region R] [--link-files ~,…] [--link-write] [--link-exec] [--cpu --ram --disk]
                             (write and exec are on by default; the two flags only re-allow)
ptxp move-secret --keychain SVC [--account A] | --env NAME | --list | --rm NAME
ptxp hook install | uninstall | on | off | status | add [path|glob…] | rm [path…|--all] | list
ptxp link [name] [--allow-files ~,…|none] [--allow-write|--deny-write] [--allow-exec|--deny-exec]
                 [--allow-paste|--deny-paste] [--allow-temp|--deny-temp] [--allow-paste-images|--deny-paste-images]
                 (all on by default; each flag is recorded as the user's choice)
                 [--stop] [--status] (--daemon)
ptxp local info | status | ls [path] | cat <path> | cp <src> <dst> | open <url>
           | copy | paste | notify <msg> [--title] | exec [--cwd] -- <cmd…> | fs status
           | (xclip | wl-paste | wl-copy) -- <args>   (box setup's shims)
ptxp open                    platinum.dev/ptxp/app
ptxp image [--rebuild]
ptxp doctor [name]
ptxp login [--no-browser]
ptxp whoami
ptxp skill install | uninstall | print
ptxp agent                   (hidden) the box side of the link
ptxp hold <session>          (hidden, on a box) the held shell behind a window
ptxp macfs-mount /mac --send <socket>   (hidden, on a box, root via sudo) mount /mac for the agent
```

Environment: `PLATINUM_API_KEY`, `PLATINUM_PROFILE`, `PLATINUM_API_URL`,
`PLATINUM_WEB_URL`, `PLATINUM_REGION`, `XDG_CONFIG_HOME`, `PT_HOME_VOLUME`,
`PT_BOX`, `PT_LOCAL=1` (hook stays local), `PT_INSIDE` (set by the hook),
`PT_LINK=0` (attach starts no link), `PTXP_AUTOPILOT_ASK_CMD` (tests: replaces the scale dialog), `PTXP_LINUX_BIN`, `PTXP_LINUX_BIN_DIR`,
`PTXP_RELEASE_BASE`, `PTXP_NO_ANIM`, `NO_COLOR`.

## Lessons from the reference

Behaviour the TS prototype learned on the live platform. Each must survive
the port (the owning crate in brackets).

1. A root-volume box created with env vars fails to boot: create boxes with
   no env; the name reaches shells through `/etc/pt-experience/box`. [api, bin]
2. A root-volume fork drops the home mount and metadata: the fork body
   carries the metadata; rename to `box-<name>` if needed; re-attach the home
   when `/home/dev` is missing. [api]
3. Ubuntu's `ubuntu` user held uid 1000 and the session sockets' paths depend
   on the uid: the image removes it; setup creates `dev` (uid 1000) if missing. [bin]
4. Files written through the volume API are root-owned: setup chowns the
   home to dev (`-xdev`, not `lost+found`) and restores 0600 on credentials
   and 0700 on `~/.ssh`. [bin]
5. A running private mount does not see new commits: a repo transfer
   attaches a fresh read-only mount, then detaches it with `commit=false`. [move]
6. Claude Code refuses `--dangerously-skip-permissions` as root: everything
   interactive runs as dev; exec is root, so wrap with `su - dev`. [all]
7. The init line echoes before the session starts: hold output until the
   holder's marker (`ESC _ptxp;<tty>;<offset> ESC \`), `ESC[?1049h` or 2 s. [term]
8. Close 1000 means the shell exited: done. A cached box that never
   connected: one lookup, wake, retry. Anything else: reconnect to the same
   session (300 ms × n, cap 5 s, 30 tries), waking a box that went to sleep. [term]
9. SIGHUP (the window closed) ends the session unless `--keep`. [term]
10. The hook goes at the TOP of the rc file with ptxp's absolute path (a
    window going to the box skips the user's whole local init), skips
    `SHLVL > 1` and every embedded terminal, falls back to a local shell on
    any failure, and exits the window only for a session the user ended:
    a box shell that exits at once (a broken box rc) stays local. [term]
11. A local `.gitconfig` names this machine: drop those lines; route GitHub
    ssh URLs over https so gh is the credential helper. [move]
12. `git ls-files -i --directory` collapses ignored directories (`dist/`):
    only files are env-file candidates. [move]
13. A worktree's commits are its main repo's: no bundle; `worktree add -f
    --no-checkout`, then reset and apply. [move]
14. Volume upload: ≤ 8 MiB per single PUT (the edge's ~100 s origin
    timeout); a lost plan (404) is planned again while it makes progress;
    blocks named missing at commit are resent; a failed upload cancels its
    plan. [api]
15. A window is a held shell (`ptxp hold`, dtach style), not tmux: tmux
    redraws its grid and drops frames when output outruns the client, so
    `seq 1 3000` left ~300 lines in the local scrollback. The holder passes
    the PTY's bytes untouched, keeps 4 MiB with their offsets so a reconnect
    resumes at the byte it lost, and slows a burst (backpressure) instead of
    dropping it. A resize is `stty` on the client's tty (SIGWINCH), never
    bytes in the stream. A client whose parent is gone (the terminal
    service killed its `su` and kept the PTY open: no EOF ever comes)
    leaves its session; the machine's restore ends any an older client left
    (main2 2026-11-05: 31 dead connections, up to 6 on one tab). [term]
16. The primary never sleeps by itself (auto-stop 0, since 2026-12-12; the
    link turns an older primary's 60 min off at its next prepare,
    `setup::keep_primary_on`); an extra box sleeps after 30 idle min (a stop
    = a final commit of the root volume). None is archived or deleted for
    it. [api]
17. `localhost:N` in an opened URL is this computer's forwarded port for N;
    ports bind on 127.0.0.1 and ::1, the next free port when taken (20 tries). [link]
18. `allowed_path` resolves symlinks, and a new path through its nearest
    existing ancestor. Whatever link.json says, this computer's Platinum
    login and link files, `~/.ssh` and the Keychains are never reachable, and
    nothing that runs on its own (shell startup, login items, `~/.local/bin`,
    this binary, git config and hooks) is writable: a write there is code
    execution with `exec` off. The default (rev 2, 2026-11-04) is everything
    `ptxp local` offers: write anywhere under `~`, exec, paste; an older
    link.json migrates on read for each setting the user did not choose
    (`LinkPolicy::migrate`). [link]

Fixed in the port (the prototype got these wrong):

19. The link secret was written inside an exec script (visible in the box's
    argv): it now goes through the sandbox files API. [link]
20. `notify` interpolated text into AppleScript: pass title and body as
    `osascript` argv (`on run argv`), never in the script. [link]
21. Local-only commits counted `--all --not --remotes` (tags and stashes
    too: `suna` showed 4920 in bench run 4, and both repo moves exited 1):
    count and bundle `--branches --not --remotes` (+ `refs/stash`), and write
    `restore_script` with explicit `if …; then …; fi` for every optional step
    so `set -e` never trips on an absent piece. [move]
22. Home kinds uploaded one plan each, in sequence (gh 2.1 s + git 0.8 s for
    two files): one upload for all kinds. [move]
23. The scan probed gh with `gh auth status` (a GitHub round trip): use the
    local `gh auth token` exit status. [move]

Found live while integrating the Rust binary:

24. The box reaps everything an exec started when the exec answers,
    `setsid … &` included: the link agent, dockerd, the context watcher and
    reopened tmux sessions start as managed processes (`exec::spawn`,
    `run_long`), and `setsid` goes outside `runuser` (runuser forwards the
    group's SIGHUP to its child). [api, link, bin]
25. The preview proxy forwards only an allowlist of headers on a WebSocket
    upgrade (cookie, origin, sec-websocket-protocol, …): `x-pt-link-secret`
    never reached the agent (101, then close 1011). The secret also rides as
    the subprotocol `ptxp-link.<secret>`, echoed in the agent's 101. [link]
26. A template its boxes use cannot be deleted, and a build under its name
    answers with the existing one: one template per image rev
    (`pt-experience-3`), so a rebuild never strands a box. [api, bin]
27. Sandbox names are unique per org: the first `ptxp save` boots the box on
    the machine volume under a temporary name and renames it once the old
    box is gone. [bin]
28. The box has `/dev/fuse` but no `fusermount3`, and the preview edge may
    answer the daemon's WebSocket pings for it: `/mac` is mounted by a root
    helper that hands the device back (SCM_RIGHTS), and the computer's
    liveness is its own heartbeat on `/link`, not pings. [link]
