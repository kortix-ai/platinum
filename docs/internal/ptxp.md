# PTXP — the Platinum Experience

Status: building, October 2026. Owner: Marko. PTXP is the consumer/developer
product on Platinum for cloud-first development: run `ptxp`, get onboarded by
your own coding agent, and from then on every terminal you open is on your box,
your box's ports are on your `localhost`, and 1 box or 30 boxes are the same
machine to you. It runs on platinum.dev as a private internal beta: off and
invisible (404) for every org but the internal ones an admin enables. The
founder's intent, the gate and the decisions behind this spec are in
[`ptxp/CONTEXT.md`](../../ptxp/CONTEXT.md); the v2 design is
[`ptxp-v2.md`](ptxp-v2.md), whose §12 is the north star: a volume-first,
autoscaling cloud dev computer with a local developer experience, shared
by a team as one compute pool with a Desktop per person.

This page is the spec. `ptxp` (a Rust workspace in `ptxp/`, one static
binary), the web app and gated pages (`apps/web/app/ptxp/`), the skill
(`skills/platinum-experience/`, installed as `ptxp`) and the end-to-end suite
(`verify/experience/`) all build against it. The TypeScript prototype in
`packages/cli/src/commands/box/` (`pt box …`) is **superseded** by the Rust
binary, which carries every behaviour and fix it proved on the live platform.
It stays in the tree until the first `ptxp` release ships; then it goes. Change
a name here first, then in every consumer.

## Goal

**A 100% volume-based computer.** All state lives in volumes (the home: who
you are; the machine: what is installed; the workspace: your code); a box is
only CPU and RAM attached to them. Compute is therefore stateless and
disposable, and it scales with the agents' demand: 1 box or 30, started,
forked, resized and stopped freely, all of them the same computer. Every agent
knows it runs on such a distributed computer (the `ptxp` skill and the live
box context), where things run, what is shared and what is local, and when to
use more compute.


A developer moves 100% of their development to the cloud in one step and keeps
working without noticing the switch: same agents and logins, same files, same
terminal feel, `localhost` links that work, and access to their own computer
from the box. Then they scale it: fork, resize, run 30 boxes on one identity.

## v1 scope

v1 is what works cleanly on Platinum as it is today; everything that needs an
unshipped platform change is v1.1, behind a switch that turns on by itself when
the platform has it.

| v1 | v1.1 |
|---|---|
| R1 R2 R3 R12 R17 R19 R20 R22 R23 R25 R26 R28 in full; R4 home shared (private mounts ≈ 1 s); R5 fork/scale; R8 R9 R10 R11 (web without Metrics); R13 E2E + kortix parity; R15 budgets measured; R16 events + `ptxp bench --suite quick`; R18 resize = fast restart with sessions restored | R27 shared `/work` (built behind the flag, "State model": needs node share for the org; once `/v1/volumes/limits` says `node_share: true`, `ptxp work share` moves `main`'s `/work` in and every new box mounts it); R18 live resize and R24 autopilot (need `feat/live-resize` deployed); R21 swarm suite; the scheduled hill-climb loop; web Metrics; the 10k primitive (`shared-fs-10k.md`) |

v1 is **done** (2026-10-25): E2E 237/0 (`reports/experience/e2e-2026-10-25T01-11-01.md`), kortix parity 115/0 (round 6), `ptxp` 0.1.0 installed on the author's computer. The criterion was: the live E2E suite is green, `devflow-kortix.sh` passes every
check for suna, platinum and company on a box migrated with their dev-lane
secrets, and `ptxp` is installed on the author's computer.

## State model

Volumes are the source of truth; compute is disposable. The user works in
**one shared workspace from many computers**: 5 or 30 sessions, each on its own
box, all in the same `/work`, isolated from each other by git worktrees.

| State | Lives on | Shared how |
|---|---|---|
| Identity: agent sessions, memory, logins, settings, skills, shell history, Desktop | the **home volume** at `/home/dev` | every box, live |
| Work: repositories, worktrees, uncommitted changes, project files | the **workspace volume** at `/work` (`share: "node"`) | every box, live: one filesystem per node (POSIX, `flock`); across nodes per-file sync in ~1 s |
| Machine: OS, installed tools and toolchains | each box's **root volume**, forked from the user's **reference** (`ptxp save`) | per box; new boxes start from the reference |
| Hot caches: package stores, build caches (placement decided by benchmark) | box-local disk (`/var/cache/pt`) | per box |
| Compute | a box (microVM) | none: stop = every volume committed; start or fork on any host |

Share everything that is sensible; the volumes are custom-designed for it. The
target primitive is one filesystem for up to 10,000 agents on the same files:
its design (consistency per kind of file, git, file watching across boxes,
scale math, phases) is `docs/internal/shared-fs-10k.md`. Until its phases ship,
the rules below hold.

Git safety: on one node the workspace is a single filesystem, so git behaves
exactly as on one machine; boxes of a user are placed on their volumes' node
(replica cap 64 per host). Across nodes, files git rewrites whole
(`packed-refs`, refs, the index) could race, so a worktree is **leased** to one
box at a time while boxes span nodes (`ptxp` takes the lease when a session
opens in a worktree, shows who holds it, releases it on exit). This model
needs node share on for the org; without it, `/work` falls back to per-box
root volumes (the earlier model) and PTXP says so.

Performance gate: FUSE is slower than local ext4 for installs, `git status` on
large trees and dev builds. `ptxp bench --suite workspace` measures, on the
author's suna and platinum, pnpm/bun install, `git status`, typecheck, dev
server start and HMR on (a) the shared workspace, (b) the shared workspace with
package stores and build caches local, (c) a local disk; the default layout is
the fastest one within 1.5× of local, recorded here with its numbers.

**Built (2026-10-26, behind the flag; `ptxp/crates/ptxp/src/work.rs`).**
`/work` is shared exactly when `/v1/volumes/limits` says `node_share: true`
*and* the workspace volume exists (`work`; `<home>-work` for any other home;
`PT_WORK_VOLUME` overrides): the volume's existence marks the migration, so a
box created before `main`'s code moved never mounts an empty workspace over
it. Then every create (`up`, `new`, `fork`, `scale`, a box from the saved
machine) adds `"/work": {"volume": "work", "share": "node"}`, and right after
boot reads its mounts: a `/work` mount the platform ran private (the
`share_fallback_reason`, e.g. `replica_elsewhere` in P1 when the volume's node
replica is on another host) is detached without committing and the box keeps
its own disk, because a private copy of a shared workspace merges at commit
(the stale-mount data-loss row in Known issues). Onboarding with node share
makes the volume for a first box. `PTXP_WORK_SHARE=0` keeps `/work` per box;
`PTXP_WORK_SHARE=request` asks for the mount without the flag (to watch the
fallback).

| In the shared `/work` | Resolves on each box to |
|---|---|
| `.cache` (pnpm store, npm/bun/uv/pip/go/turbo/mise caches) | `/var/cache/pt` |
| `.data` (pt-postgres data: one server per box) | `/var/lib/pt/data` |
| `.kortix` (the kortix CLI's worktree registry: ports, services) | `/var/lib/pt/kortix` |
| a repo's `.next`, `.turbo`, `target` (`ptxp work localize`) | `/var/cache/pt/build/<repo path>/…` |

They are symlinks in the volume to absolute box paths, so every box follows
them to its own disk; box setup writes them and `/etc/pt-experience/work`
(`shared`/`local`), and the env (`env-extra.sh`) names the box paths too
(`PNPM_STORE_DIR=/var/cache/pt/pnpm-store`, `XDG_CACHE_HOME=/var/cache/pt`,
`KORTIX_HOME`, `PT_POSTGRES_DATA`, …). Measured: Node's `mkdir -p` through a
dangling link fails with ENOENT (node 22), so each box creates every link
target itself (box setup and the agent's 30 s tick read
`/work/.pt/local-dirs`); `ptxp work localize` adds the links to the repo's
`.git/info/exclude` (git's `.next/` pattern ignores a folder, not a link).
With the store on the box's disk and `node_modules` on the volume, pnpm
imports by copy, not hard link (its `auto` method falls back by itself);
whether `node_modules` itself should stay per box is what
`ptxp bench --suite workspace` has to decide once node share is on.

Leases: `/work/.pt/leases/<path-slug>-<hash>.json` (`{path, box, session,
acquired_at, heartbeat_at}`), written by the box agent every 30 s for each
worktree (the nearest folder with `.git`) its terminal sessions are in, from
the held sessions' working directories; released when no session is there; a
lease without a heartbeat for 120 s is free. Another box's live lease is not
taken: the box context names it ("held by main-2: do not commit, rebase or
check out there"), and `ptxp work leases` lists them all. Across nodes the
files sync in ~1 s, so two boxes can both write one in that window; the next
tick reads the winner. Sync conflict copies are ignored.

`ptxp work share [--box <b>] [--dry-run] [-y] [--force]` moves a box's `/work`
in once: an inventory exec (top-level entries, sizes, free space, processes
whose working directory is in `/work`), the plan (`move`, `keep` on the box
for the three local folders, `skip` for a name the workspace already has:
never merged or overwritten), then `/work` set aside at
`/var/lib/pt/work-local-<time>`, the workspace attached at `/work`
(`share: "node"`; a private answer is detached and the swap undone), each
entry copied with `rsync -a`, box setup's links. Nothing is deleted; busy
processes refuse it unless `--force`. Without node share it says so and
changes nothing.

Live (2026-10-26, platinum.dev, throwaway `e2e-vc-*` boxes on a fixture
home): node share is off for the org, so `ptxp work status` reports it and
new boxes keep their own `/work`; `PTXP_WORK_SHARE=request ptxp up` created a
box with the `/work` mount requested, the platform ran it private
(`flag_off`), `box.create` recorded `work: fell_back` and the box kept its own
disk (`/etc/pt-experience/work` = `local`); `PTXP_WORK_SHARE=request ptxp work
share --yes --force` attached the workspace, got `flag_off`, detached it and
undid the swap (`/work` and its files as before, 3.2 s). The node-shared path
itself is unit-tested only until node share is on.

**Status of the volume computer (2026-10-26, `21fd8dda2`).** The home and the
machine are volumes today, and a box is disposable compute on them: stop,
start, fork, `scale`, `ptxp new` and `scale --for-agent` all rebuild a box
from volumes (E2E 293/0). Two things keep it short of 100 % volume-based:
`/work` is per box until node share is on for the org (built behind the flag,
above), and a private mount that falls behind its volume can lose files at
commit (Known issues, the data-loss row; the platform fix is on
`fix/vol-stale-mount-merge` and not complete). Until both close, PTXP guards
every API write to the home (`fresh.rs`: pull, refresh in place or remount,
then check the written paths at head) and `ptxp verify` repairs a stale home
mount (E2E R4: 24 uploads under an open shell, all 24 seen and kept).

## Requirements

| # | Requirement | Acceptance |
|---|---|---|
| R1 | **One-step, implicit migration.** `ptxp` alone runs it. It decides everything itself (what moves, box size, name, hook, link policy, code folder) and asks exactly once: one plan screen, one Enter. The user's own coding agent may guide it (AI-first), but the defaults never need it | fresh computer with a Platinum login → `ptxp` → Enter → working box; zero other questions; every choice overridable by a flag |
| R2 | **Everything moves.** Agents (settings, skills, plugins, memory, sessions in a history window), and every credential: Claude, Codex, opencode, pi, GitHub, git identity, AWS, gcloud, npm, Vercel, Cloudflare, Supabase; shell history and aliases; Desktop | each credential kind is asked for (user approval), copied in-process, and *works on the box* (`ptxp doctor` proves it) |
| R3 | **Repositories move with their state.** Remote clone + local-only commits + uncommitted diff + untracked files + ignored env files; worktrees as worktrees; agent memory re-keyed to the new paths | the author's `suna` and `platinum` arrive with the same HEAD and the same `git status` |
| R4 | **One identity across N boxes.** `$HOME` is one volume shared by every box: same tokens, settings, Desktop, files | a login done on one box works on every box; a file written on one box appears on the others |
| R5 | **Fork, scale, resize.** `ptxp fork`, `ptxp scale N` (up to 30+), `ptxp resize` | fork carries `/work` and the home; resize keeps files and home |
| R6 | **Stateful, crash-safe machine.** The box's whole disk is a volume; installed tools survive anything; the image is rebuildable | stop/start, host loss and fork keep every installed package |
| R7 | **Preinstalled.** Claude Code, Codex, opencode, pi, gh, aws, node, bun, python, uv, git, tmux, zsh | `ptxp doctor` |
| R8 | **Every terminal is on the box, and feels local.** The shell hook opens each new window on the box; native scrollback, no Esc delay, extended keys, truecolor, clipboard (OSC 52), titles, live resize, reconnect to the same session, instant open | keystroke echo p50 within ~1 RTT of the region; never locks the user out of a local shell |
| R9 | **Ports like VS Code Remote.** Anything listening on the box is on the user's `localhost:<same port>` within a second, with a notification; `localhost` links are clickable; preview URLs as the web fallback | `curl localhost:3000` on the computer reaches the box's dev server with `Host: localhost:3000`, including WebSocket/HMR |
| R10 | **The box reaches the computer.** Files (read and write), commands (`exec`), open links in the local browser (`BROWSER`), clipboard both ways, notifications; all on by default, no extra setup | `ptxp local cp mac:~/x .`, `ptxp local open`, `gh auth login` opens the local browser |
| R11 | **Web.** `platinum.dev/ptxp`: a public page that advertises PTXP; `platinum.dev/ptxp/app`: boxes, Desktop/files, terminals, ports, setup | phone and desktop, light/dark, no horizontal scroll |
| R12 | **One skill** for agents, used locally for onboarding and on boxes for operations | the skill names only commands that exist |
| R13 | **Proven.** A live end-to-end suite and a benchmark that moves the author's kortix repos | green suite, a benchmark report with numbers |
| R14 | **Beautiful.** An animated, procedural ASCII brand mark (PTXP) in the installer and the first-run splash, in the spirit of `prime-agent`; one visual language for every screen: steps with ✓, spinners, progress bars, tables, a calm monochrome palette with one accent; plain output for pipes, `NO_COLOR`, `TERM=dumb` | screenshots/recordings of install, first run, onboarding, attach, status |
| R15 | **Fast from start to end.** S-tier: every step has a budget and is measured | see the performance budget |
| R16 | **Measured from the client, for hill-climbing Platinum.** Every ptxp operation records a timed event; `ptxp bench` runs the standard suite over N boxes; a continuous loop runs it per lane and trends it, so Platinum's architecture is improved against client-perceived numbers | see "Metrics and the hill-climb loop" |
| R18 | **Resize is live.** CPU and RAM change while every process and the RAM contents keep running (platform: CPU + virtio-mem hotplug, built on its own branch); until it ships, a stop/start the user barely notices (sessions restored, link and ports back by themselves). Resize, fork and start times are benchmarked and hill-climbed | see "Resize, fork and the reference machine" |
| R19 | **Your machine is a reference you own.** `ptxp save` keeps the box's whole disk (every installed dependency) as the user's versioned reference; new boxes, `scale` and crash recovery start from it; `ptxp save --list` / `ptxp restore <version>` roll back | a package installed on main, then `ptxp save`, is present on a box created by `ptxp scale 3` |
| R20 | **The right Linux, cleanly provisioned.** A researched default base image and preinstalled stack (agents, runtimes, build tools, Docker where the kernel allows), updated without breaking the shared home | see "The box image" |
| R21 | **PTXP is Platinum's end-to-end benchmark.** The same binary benchmarks the whole platform from a real client, including multi-agent swarms working on the same code and the same home | see "Swarm benchmarks" |
| R22 | **The author's real dev flow, 100%.** suna, platinum and company work on a box exactly as on the Mac: `pnpm worktree create/start/stop/nuke`, installs, dev servers with their services (local Supabase, Postgres, tunnel, gateway), tests, typecheck, lint, migrations, git hooks and merge drivers, dotenvx dev profiles, `gh` flows | `verify/experience/devflow-kortix.sh` all PASS on a migrated box; map and checklist in `docs/internal/ptxp-devflow-kortix.md` |
| R23 | **Everything moves, knowingly.** For a seamless switch every key and credential moves by default, repository env files and dotenvx keys included (dev, staging, production, Armor). Each is classified so the plan shows exactly what it is, production-grade ones marked; the one yes approves them; `--skip-prod` or editing the plan holds any back | the author's suna/platinum/company dev flows work with every profile they use locally; the plan lists every secret by class, never a value |
| R24 | **Autopilot.** PTXP manages compute itself: a new terminal window lands on the right box (a new box `main-N` from the reference when the busy one is saturated, or on request), boxes resize up and down with load, idle extra boxes sleep, and nothing the user is running is interrupted to do it | see "Autopilot" |
| R25 | **One PTXP skill, everywhere, with perfect context.** The skill is installed wherever each agent discovers skills (Claude Code, Codex, opencode, pi, the cross-agent `.agents/skills`, global and per-repo), and it is resource aware: it tells the agent the box it runs on, its size and load, the other boxes, and when to fork or scale instead of overloading | see "The skill" |
| R26 | **Start where you are.** `ptxp` run inside a project directory makes that repo the first one moved and the first window's working directory, and the box can read that directory over the link from the start | `cd ~/Projects/kortix/suna && ptxp` → the first box window opens in `/work/Projects/kortix/suna` (box paths keep the path under the home) |
| R27 | **One shared workspace.** `/work` is a shared volume every box mounts: all sessions work on the same repos and worktrees at once, across boxes and nodes, without copying code | a worktree created in one session is usable in another box's session immediately; git stays consistent under the swarm benchmark |
| R28 | **Fat machines, charged only for use.** Boxes are big by default (the plan's per-box maximum, up to 16 vCPU / 64 GB, with a 100 GB root disk that grows by itself up to 500 GB), billed per second only while running; idle boxes shrink (live resize) and idle extra boxes sleep (the primary stays on until `ptxp stop`, 2026-12-12); `ptxp usage` shows exactly what was spent, per box and per kind, and what the month will cost | `ptxp usage` matches `/v1/billing/usage` to the cent; an idle box costs storage only within the idle window |
| R29 | **Onboarding converges.** It does not hand over until everything works: migrate → verify (doctor + every moved repo's real dev flow) → repair → verify again, until green or a problem only the user can solve is left (named, with the one action). Existing boxes converge the same way with `ptxp upgrade` + `ptxp doctor --fix` | the author's box: `pnpm` matches `packageManager`, Docker reachable, `pnpm worktree create` preflight green, `pnpm dev` up, `open` reaches the Mac — without the author doing anything but the one yes |
| R17 | **Login and configuration are perfect.** `ptxp login` signs into the user's account in the browser (loopback flow, org choice, `--no-browser` paste fallback), `--api-url` / `--lane dev|staging|prod` / profiles, `ptxp whoami`, `ptxp logout`, `ptxp config`; shares `~/.config/platinum` with `pt`; onboarding starts with login when needed | a fresh computer → `ptxp` → signed in and onboarded without reading docs; switching lanes works |

## Performance budget

| Step | Budget |
|---|---|
| `ptxp` cold start to first output | < 15 ms |
| install (`curl … \| sh`), warm CDN | < 5 s |
| `ptxp scan` of a heavy home (20k files) | < 1 s |
| home upload | at the link's speed, files in parallel, unchanged blocks never resent |
| new terminal window → prompt on a running box | < 1 s (no API listing; one WebSocket) |
| keystroke echo | network RTT to the region + ≤ 10 ms |
| a box port → reachable on `localhost` | < 1 s after it starts listening |
| fork / start a stopped box | the platform's floor, reported; nothing added client-side |
| home write → visible on another box | instant with node share; reported without |

## Metrics and the hill-climb loop

Client-perceived numbers are the truth Platinum is tuned against.

- **Events.** Every operation (`login`, `scan`, `upload`, `box.create`,
  `box.start`, `box.fork`, `box.resize`, `box.stop`, `attach.connect`,
  `attach.first_byte`, `attach.echo`, `port.forward`, `link.prepare`,
  `repo.move`, `exec`, `volume.commit`, `home.visible`, …) appends one JSON line
  to `~/.local/state/ptxp/metrics.jsonl`: `{ts, op, ms, ok, error_code, bytes,
  box, sandbox_id, region, host_id, lane, api_url, ptxp_version, phases:{…}}`.
  Phases split a number into its parts (e.g. box.create = api accept →
  provisioning → running → setup), so a regression points at its layer.
  Never a secret, a token, a file path from the user's home, or file contents.
  `PTXP_TELEMETRY=0` turns recording off.
- **Shared store.** With the user's consent (default on for the author's org,
  asked at onboarding otherwise), events are also appended to the org's
  `ptxp-metrics` volume (`/events/<yyyy-mm-dd>/<client-id>.jsonl`), so the web
  app's Metrics view and the loop read every client's numbers.
- **Everything is measured.** Each operation below records `ms` plus its
  phases, so a number always says which layer it spent its time in:

  | Area | Operations (op name) | Phases |
  |---|---|---|
  | Lifecycle | `box.create` (cold · from reference · warm template), `box.start`, `box.stop`, `box.pause`, `box.resume`, `box.archive`, `box.unarchive`, `box.restore`, `box.delete` | api accepted → queued → host picked → disk ready → VM booted → guest agent ready → box setup done → shell ready |
  | Copies | `box.fork`, `box.clone`, `scale` (per box and wall), `save`, `restore.version` | source commit → volume fork → create phases above |
  | Size | `box.resize` (live or cold), disk grow | api → stop → resize → start phases → session restored |
  | Terminal | `attach.connect`, `attach.first_byte`, `attach.prompt`, `attach.echo` (p50/p90/p99 per session), `attach.reconnect`, `attach.resize` | ws open → shell → held session → prompt |
  | Commands and files | `exec` (round trip), `process.start`, `files.read`, `files.write` | |
  | Volumes | `volume.upload` (MB/s, blocks sent vs skipped), `volume.commit`, `volume.pull`, `volume.attach`, `volume.detach`, `volume.fork`, `home.visible` | |
  | Network | `expose`, `preview.first_byte`, `link.prepare`, `port.forward` (listen → reachable), `port.first_byte` | |
  | Onboarding | `login`, `scan`, `onboard` and each of its phases, `repo.move` (stage / restore), `image.build` | |

  Each event carries the box's size, region, host id (when the API returns
  it), and whether the box was cold, warm or from a reference, so numbers
  are compared like for like.
- **Saved three ways:** the local JSONL (always), the org's `ptxp-metrics`
  volume (consent), and `reports/experience/` (bench, loop and E2E runs).
  Only the summaries are committed: `benchmark.md`, `perf.md`, `trend.md`,
  `numbers.json` (the site's numbers), and the run reports a doc cites. Raw
  outputs (`*.json`, per-run `.md`, casts) are ignored there; `git add -f`
  one when a doc needs it.
- **`ptxp metrics`** prints p50/p90/p99 and counts per op (filters: `--op`,
  `--since`, `--lane`, `--region`, `--box`), and `--json` for machines.
- **`ptxp bench`** runs every operation in the table above at least once
  (lifecycle round trips: create → stop → start → pause → resume → archive →
  unarchive → resize → fork → save → box from reference → delete; `--boxes N`
  parallel spawns; attach + 200-keystroke echo; port → localhost; preview first
  byte; home visibility; upload throughput; scan), `--repeat K` for
  percentiles. `--suite quick|full`, `--lane`.
  Results are events (op `bench.*`) plus a report in
  `reports/experience/bench-<stamp>.md` when run from the repo.
- **The loop.** `verify/experience/loop.sh` runs `ptxp bench --suite quick`
  on a schedule per lane (Development first), keeps a trend
  (`reports/experience/trend.md`: per op p50/p90 over time with the API's
  deployed SHA), and flags regressions (> 20 % over the 7-day median) so an
  agent can bisect them to a commit and hill-climb the platform.
- **Web.** `/ptxp/app` has a Metrics view: per op percentiles and trends from
  the `ptxp-metrics` volume, per box spawn/start history.

## Resize, fork and the reference machine

Researched against origin/main `7b5f8145e` (2026-10-24).

**Resize today.** Not hot. Cloud-hypervisor boots with `--cpus boot=N` and a
fixed `--memory size=` (no `max`, no hotplug region, no balloon), cgroup limits
are fixed at launch, and the API refuses cpu/ram on a running box (409
`sandbox_not_resizable`). For a stopped root-volume box `/resize` only updates
the row (`applies_at: next_start`); the next start places it like a create, on
any host. Root-volume `disk_gb` is refused everywhere, and the 409's hint
("fork it into a larger disk_gb") cannot work: root forks keep their size.
Measured: 4c/8g → 8c/16g = 5.9 s (stop, row update, cold start).

**`ptxp resize`** = `POST /:id/resize` on the running box; on 409 → stop →
resize → start, then restore the session (held sessions reopened in their
directories, agents resumable, link and ports re-prepared; an open window says
"<box> restarted (resized to …): running processes stopped; /work and your
home are kept"). Disk: see below.

**Disk: live, in place (2026-10-27).** `ptxp resize <box> --disk N` is
`POST /:id/resize {"disk_gb": N}`: on a running box the guest's ext4 grows
online, nothing restarts or is copied; on a stopped one it takes the size at
its next start. A root disk is a ublk device, which cannot change size while
it runs on the hosts' kernel 6.8 (`UBLK_U_CMD_UPDATE_SIZE` is 6.16+), so a
box boots on a device as big as its plan's root disk cap (vold
`VolMount.deviceBytes`: the rest is holes, nothing is stored or billed for
it) and a grow is only the filesystem's (host-agent `growRootDisk`, invm-agent
`grow_rootfs_to`). A box that booted before that answers `applies_at:
next_start`. Root disks autogrow at 90% used, +50% (at least 10 GB), up to the
cap: `limits.root_disk_max_gb` (500), at most 5x the plan's per-sandbox disk
cap; `ptxp resize --autogrow <GB|off>` sets a box's own limit. A root disk is
billed by the bytes it stores, never by its size. `ptxp status` and the box's
context show its size, what is free and how it grows.

**Box cleanup: automatic, for everyone (2026-10-27; rules for /work
2026-12-03).** Nobody runs a command to keep a box's disk clean and nobody is
asked. `ptxp agent` (always running on the box) runs one pass of
[`cleanup.sh`](../../ptxp/crates/ptxp/src/cleanup.sh) as dev
([`cleanup.rs`](../../ptxp/crates/ptxp/src/cleanup.rs)), under `nice -n 19`
and best-effort IO at its lowest level (never the idle class, which a busy
disk starves), holding the one lock placement's scan holds too, with every
deletion paced on the disk's io pressure
([`workscan.rs`](../../ptxp/crates/ptxp/src/workscan.rs),
[`pace.sh`](../../ptxp/crates/ptxp/src/pace.sh)). The fill is the fuller of
`/` and `/work` (space or inodes).

| When | Finished worktrees (clean, pushed) | Build output of worktrees kept for their work | Caches | Docker |
|---|---|---|---|---|
| once a day, when the box is idle (1-min load under a quarter of its CPUs; never more than 36 h apart; the first an hour after the agent starts) | untouched 7 days | idle 3 days | none | dangling images, build cache older than the age |
| from 85%: at once, then at most every 30 min (every 3 h while a pass frees under 1 GB) | untouched 1 day | idle 1 day | least recently used files first, down to 75%, on each disk 85% full | all unused build cache older than a day |
| from 95%: every 5 min | untouched 1 day | idle 1 day, or no process in the checkout for 1 h (main checkouts too) | as from 85% | as from 85% |
| `ptxp work clean` (on the box), `ptxp doctor <box> --fix` | the rules of the fill now (`doctor`: at least those from 85%) | | | |

The rules are the same for every user, repository, layout, package manager and
agent, and nothing the user cannot get back is touched:

- **Worktrees** are found through git without walking `/work`: the folders
  outside every checkout are read (never into one), and each repository's
  worktrees come from git's registry, so a worktree made anywhere by any agent
  is found. A linked worktree (never a main checkout) goes only when it is on
  this box's own disk (never a FUSE or network filesystem, so never the home
  or a shared `/work`: another box may be in it), no `keep` rule covers it
  (`ptxp work keep <path>`), it is not locked, no process has its cwd, an open
  file or a command-line argument in it and no running container mounts it,
  it is untouched for the age, clean (no change, no untracked file, no
  ignored file but build output, links out of it or byte-for-byte copies of
  the main worktree's), with its HEAD on a remote-tracking ref and no
  submodules. It is checked again right before `git worktree remove`
  (without `--force`); its placed folders are unmounted first, its build
  output is deleted paced, and its branch stays.
- **Build output** of a worktree kept for its work (uncommitted, unpushed, an
  ignored file worth keeping): only the folders placement would place
  ([`rebuildable.sh`](../../ptxp/crates/ptxp/src/rebuildable.sh):
  `node_modules`, `.next`, `.turbo`, `target`, `.venv` next to the file that
  makes them, ignored by git, holding no tracked file), never one already on
  the scratch disk, once nothing in the worktree changed for the window (its
  index, HEAD and every changed file) and no process is in it. Never in a
  locked worktree or a `keep` path. The next install or build makes them
  again.
- **Caches**: each tool is asked where its cache is (`npm config get cache`,
  `pnpm store path`, `yarn cache dir`, `bun pm cache`, `uv cache dir`, `pip3
  cache dir`, `go env GOCACHE GOMODCACHE`), plus every folder in
  `/work/.cache` and `/scratch/cache`. On a disk at least 85% full, files
  nobody used for the longest go first, until the disk is at 75%; never one
  used in the last hour or with another hard link (it frees nothing and is
  someone's install), never while an install runs. The pnpm store is pruned
  by pnpm (`pnpm store prune`: it knows what projects use); a second pnpm
  store no `node_modules` came from goes whole.
- A tagged image, a container or a volume is never touched.

Every removal is a line in `/work/.pt/clean.log` (saved with `/work`): the
time, what, the path, its branch and commit, the size and why, so `git
worktree add <path> <branch>` makes a worktree again. `ptxp work clean --plan`
shows what the next pass would do and why each worktree stays; `ptxp work
clean` runs it now; `ptxp work clean --log` prints the log.

Cleaning starts at 85% and the control plane grows a root disk at 90%, so a
root disk filling at an ordinary pace is cleaned first and grows only if it
still needs to (a test pins `AUTOGROW_AT_PCT` in apps/api/src/diskGrow.ts). A
work volume does not grow: from 95% the pass comes every 5 min. What a pass
removed is one quiet line, kept in `/run/pt/clean.json` on the box: the box
context's `Housekeeping: cleaned 12 finished worktrees, build output of 5 idle
worktrees, 9.6 GB, 2 h ago`, the same at the end of the box's `disk` line in
`ptxp status` (pushed to the computer as a `{"clean": …}` message on
`/ports?v=2`, kept in `link-<box>.clean`; `-o json` has it as `cleaned`), a
`box.clean` metrics event per pass (why, bytes, files, worktrees, trimmed,
caches, percent used before and after), and, after a pass the disk's fill
started that freed something, one notification on the linked computer. A disk
still 90% or more used adds `ptxp doctor <box> --fix` to that line.

`/run/pt` is the host's tmpfs, mounted root's at every boot (host-agent
`guest_guard.go`): every box start makes it dev's again and the agent asks
for that itself (`sudo -n`) when it cannot write there. (From 2026-12-01 to
12-03 main2's agent could not, and every one of 5,926 passes failed while
`/work` filled to 99%.)

**Git safety net: work in no commit is never destroyed without a copy
(2026-10-28).** An agent asked to "clean up trash worktrees" force-removed 41
worktrees (five with uncommitted changes) and deleted 769 branches on a box.
Box setup now writes `/usr/local/bin/git`
([`gitnet.rs`](../../ptxp/crates/ptxp/src/gitnet.rs) `wrapper`), ahead of
`/usr/bin/git` on every standard PATH (so every shell, agent and tool finds
it). For nearly every command it is one `sh` loop and an `exec` of the real
git; before `worktree remove` (the worktree's changed, untracked and own
ignored files), `worktree prune`, `branch -D`/`-f`/`-M`/`-C`, `checkout -B`,
`switch -C` (tips with commits on no remote), `reset --hard`, `checkout` /
`restore` / `switch -f` / `rm -f` over changed files, `clean -f` (exactly what
`clean -n` lists) and `stash drop`/`clear`, `ptxp git-guard` copies what would
be lost to `/work/.recovered/<day>/<repo>/<time>-<what>/` (`files/`,
`changes.patch`, `manifest.json`; never rebuildable output, files over 64 MB
or past 1 GB a save) and keeps the commits as `refs/ptxp-recovered/…`; then git
runs exactly as asked (exit code, output, stdin untouched). Nothing to save:
no copy and no output; something saved: one stderr line, `ptxp: saved … :
ptxp recover`. `ptxp recover` (hidden; the skill and the box context name it)
lists and restores saves; the cleanup pass removes them after 30 days.
`PTXP_GIT_GUARD=0` skips the copy (the cleanup pass sets it).

**Hot resize (platform, ranked below).** CPU and RAM grow live with
`--cpus boot=N,max=M`, `--memory …,hotplug_method=virtio-mem,hotplug_size=…`,
a host `sandbox.resize_live` (`ch-remote resize` + cgroup `set-property`), guest
`memhp_default_state=online_movable` + CPU online through the guest agent, and
an API branch reserving only the delta. Root-volume boxes first (they never
memory-snapshot). ~2–3 engineer-weeks; shrink +1 week. Live root-disk grow needs
ublk update-size (newer host kernel) + a CH patch.

**Fork.** Disk-only: commit the source (≤ 120 s wait), copy the head's
metadata (blocks shared, sub-second), cold boot anywhere in the region
(measured 12.8 s). `ptxp fork` does it from the parts (commit, volume fork,
create with the box metadata and the source's home) until the API's fork
keeps the caller's metadata (Known issues). Carried with `fix/root-fork-carries-mounts`: mounts,
metadata, name; never env vars or network policy. Memory-warm forks of
root-volume boxes are not possible (and any mount, even the home, forces a
cold boot even from a stateful template); deferred (4–6 weeks, high risk).

**Scale limits** (per org, running boxes only; the plan in [billing](../billing.md#sandbox-limits)):
pool free 4 vCPU / 8 GiB, t1 10 / 10,
t2 64 / 128, t3 128 / 256, t4 256 / 512, t5 512 / 1 TiB; one box ≤ 2c/2g free,
4c/4g t1, 8c/16g t2, 16c/32g t3+; creates in flight 10–100 by tier; spawn
20/s burst 100 per org. 30 boxes of 4c/8g need t3+. `ptxp scale` runs a
pipeline at concurrency ≤ in-flight cap − 1 and retries 429/503 with
`retry_after`.

**The reference machine (works today).** A standalone machine volume, so its
tags outlive any box (a box's own `root-…` volume dies with the box):

| Step | Calls |
|---|---|
| First save | `POST /v1/volumes/<main root>/fork {at:"head", name:"ptxp-machine"}`; main is recreated on `root_volume: {volume: "ptxp-machine"}` (no delete flag) |
| `ptxp save` | `POST /v1/volumes/ptxp-machine/commit` → `PUT …/tags/ref-v<N>` and `PUT …/tags/ref`; the manifest records `{volume, tag}` |
| New box, `scale`, replacement | `POST /v1/volumes/ptxp-machine/fork {at:"ref", name:"root-box-<n>"}` → `POST /v1/sandboxes {root_volume:{volume, delete_with_sandbox:true}, volumes:{home}, metadata}` |
| `ptxp rm` | the box's root volume read, `DELETE /v1/sandboxes/:id`, then `DELETE /v1/volumes/<root>?missing_ok=true` retried for 60 s while its mount ends — only for a root the box owns (`root-box-…`, or the API's `root-` + 20 `[a-z0-9]`), never `ptxp-machine` or a home. The API alone reaps an owned root about a minute later (live, 2026-10-26: 24–63 s, so a fork's volume showed in `pt vol ls` after `rm`), and never one whose create failed (no owner yet), which `boot_from` now also deletes with the same retry |
| `ptxp restore <vK>` | move `ref` to `ref-vK`; for main itself: stop → `POST /v1/volumes/ptxp-machine/restore {to:"ref-vK"}` → start |
| `ptxp rename [<a>] <b>` (and the web page's rename) | `PATCH /v1/sandboxes/:id {name:"box-<b>"}`; no `<a>`: your computer (the primary). The box's name is its sandbox name (`pt.box` is the name it was made with: the API cannot change metadata yet). Names: letters, digits, `-`, `_`, up to 48, not `retired-…` or `auto`, unique without case. The pin, the primary record, the cache, `term-paths.json` and `shares.json` follow (`ptxp-api` `renamed`); the link daemon re-keys `link-<a>.*` to `link-<b>.*` in place (SIGUSR1 from `rename`, else its 60 s name check), so forwarded ports and open terminals stay; the machine's `/etc/pt-experience/box`, `~/.pt/sessions/<b>` (moved; a running session writes there from then on) and its context follow. Volumes are named by id and do not move |
| `ptxp retire <a>` / `ptxp repoint <a> --to <b>` | retire = stop, then rename to `retired-<a>-<yyyymmdd>`; repoint = retire `a`, rename `b` to `a`, make it the default. A `retired-` box is in no listing, picker or default (`ptxp status --all` lists it); nothing is deleted ([`ptxp-v2.md`](ptxp-v2.md) §5) |

The box key needs `volumes:write` (fork, tag, boot an existing volume). A
volume fork counts toward the org's volume quota until a create owns it, so
scale throttles forks to the free slots.

**Platform backlog** (impact ÷ effort): (1) one-call boot from a reference,
`root_volume: {from, at}` (1–2 days); (2) merge `fix/root-fork-carries-mounts`
+ carry env and network policy; (3) merge `fix/root-volume-boot-env`;
(4) root-volume disk resize at next start + fix the 409 hint (2–3 days);
(5) prewarm root volumes on placement; (6) live CPU/RAM resize (2–3 weeks);
(7) cross-volume restore; (8) node share for the org (production config);
(9) live root-disk grow; (10) memory-warm root-volume fork (defer);
(11) document root volumes.

## The box image

Researched 2026-10-24; the script is `ptxp/image/setup.sh` (idempotent, rev 4,
template `pt-experience-4`, built and booted on Platinum 2026-10-24).

**Base: Ubuntu 26.04 LTS** (`docker.io/library/ubuntu:resolute-20261006`,
pinned by digest), with GNU coreutils swapped back in (`coreutils-from-gnu`).
Standard support to 2031 suits long-lived boxes; glibc 2.43 runs every
prebuilt agent and toolchain; tmux 3.6 gives `extended-keys-format csi-u`
(Shift+Enter in agents); GitHub's `ubuntu-latest` moves to 26.04. Fallback:
24.04. Rejected: Debian 12 (tmux 3.3a segfaults), Fedora (13-month releases),
Arch, NixOS (needs systemd), Alpine/Wolfi (musl, Playwright).

**Platform facts it relies on:** templates are built from a Dockerfile with
podman, ≤ 20 GB, no floating tags, a step must log at least every 10 minutes;
no systemd (pt-init: cgroup v2, sysctl.d, modules-load.d, then the
entrypoint), so box setup starts dockerd; the guest kernel is Ubuntu
6.8.0-88-generic with the module tree attached to every VM (overlayfs,
nftables, user namespaces, FUSE); Docker inside a box works (giga
`flow.docker_in_sandbox`); hosts are amd64. A template only boots on hosts
with its guest kernel: a fleet kernel change needs a plan for long-lived root
volumes.

**Where things live:** toolchains and agents on the box's disk under `/opt/pt`
(owned by dev; never on the shared home: Claude Code's own docs warn a shared
install directory kills running sessions); configuration on the home; caches
in `/work/.cache`.

| Baked in | On demand |
|---|---|
| mise (node 22, bun 1.4.3, pnpm through corepack, go 1.27, uv, yq; user/project `mise.toml` override), rustup stable + clippy/rustfmt/rust-analyzer, Python 3.14, build-essential, clang, lld, cmake, ninja, common `-dev` libs | Postgres/Redis servers, deno, Java, gcloud, az, Homebrew (opt-in), Nix |
| git, git-lfs, gh, delta, ripgrep, fd, fzf, bat, eza, zoxide, jq, tmux 3.6, zsh + plugins, neovim, vim, nano | Vercel, Wrangler, Supabase CLIs (installed by onboarding for each moved credential kind) |
| Docker CE + buildx + compose, Postgres 18 and Redis clients, `pt-postgres` (a repo's loopback dev Postgres as `postgres:16` in Docker), cloudflared, gitleaks, dotenvx, Playwright's Chromium libraries, bubblewrap, socat, aws v2 | Playwright browsers per version (`/opt/pt/ms-playwright`) |
| Claude Code, Codex, opencode, pi (`@earendil-works/pi-coding-agent`), npm -g into `/opt/pt/npm` | |

Agents keep their own updaters (npm -g as dev, per box, no race on the shared
home); `ptxp save` records the versions. Size ≈ 4.7 GB rootfs tar (≈ 6.8 GB as ext4), build
≈ 25 min on Platinum (apt and the image export dominate; the setup steps
after apt take under a minute); re-run on a box ≈ 75 s (`ptxp upgrade`, v1.1: today
`sudo bash` the setup script). `ptxp save` also writes a
manifest (extra apt packages, `mise ls`, `npm ls -g`,
`/etc/pt-experience/versions.tsv`) so a reference machine can be rebuilt on a
newer base.

**Fixes to carry from the prototype's spec:** the pi package moved
(`@mariozechner/pi-coding-agent` is frozen); `$HOME/.bun/bin` must not lead
PATH; default zsh config in `/etc/zsh`, `~/.zshrc` only for the user; add
`extended-keys-format csi-u`; start dockerd in box setup; `ptxp doctor` flags
migrated Claude hooks that call macOS-only tools (`osascript`, `afplay`);
drop `DISABLE_AUTOUPDATER`.

**Required by the author's repos (R22, `docs/internal/ptxp-devflow-kortix.md`):**
node 22 as the default (or per-repo `mise.toml`), pnpm through corepack
honouring `packageManager` (pnpm 8.11 for suna; never `latest`), bun pinned to
1.4.3, cloudflared and gitleaks baked in, `PNPM_STORE_DIR=/work/.cache/pnpm-store`,
`KORTIX_HOME=/work/.kortix` (worktree slot registry per box, not on the shared
home), `/opt/pt` before `~/.local/bin` on PATH, raised inotify limits, dev in
the docker group, `security` / `pbcopy` / `pbpaste` shims through the link.
The home move skips Mach-O binaries, `~/.docker` (Docker Desktop contexts) and
`~/.kortix/worktrees`; git config drops `safe.directory` and `core.ignorecase`;
repo-local `.git/config` is carried with paths rewritten, then each repo's hook
installer runs; suna worktrees are re-registered with `pnpm worktree create
--branch … --no-start --yes`; platinum's local Postgres runs in Docker.

`ptxp/image/setup.sh` carries all of the above (node 22, bun 1.4.3, pnpm
8.11.0 through corepack with `COREPACK_DEFAULT_TO_LATEST=0`, cloudflared,
gitleaks, dotenvx, the cache and slot variables, `MISE_TRUSTED_CONFIG_PATHS=/work`,
`/opt/pt` before `~/.local/bin`, inotify and open-files limits), all in
template rev 4. Box setup applies what does not need a rebuild to every box,
older ones included: the PATH order, `PNPM_STORE_DIR`, `KORTIX_HOME`,
`PT_ENV_NO_ARMOR=1`, inotify limits, `pt-postgres`, the
`security`/`pbcopy`/`pbpaste` shims (`security` without `-a` answers from the
service's one stored account, like macOS), the agents' managed context files and
the moved login-shell variables (`/etc/pt-experience/env-extra.sh`).

Box setup also writes (no rebuild; kortix parity round 1): `/etc/pt-experience/path.sh`,
which the image's `env.sh` sources in place of its fixed `export PATH=…`
(box setup rewrites that line), adding only the missing box folders in front
of the first system folder, so `env PATH="$stub:/usr/bin:/bin" zsh -c …`
keeps its stub first (zshenv sources env.sh in every zsh); and
`/opt/pt/bin/pnpm`, pnpm itself except for the scoped worktree keys above.
Onboarding and `ptxp move` install the Linux builds of developer CLIs the
computer has or a moved repo needs, in the background (`ptxp_move::tools`):
the kortix CLI from suna's GitHub release (`kortix-linux-<arch>`, checked
against its `SHA256SUMS`, the computer's version) into `/opt/pt/bin`, and
agent-browser through npm. A repo whose CI pins another bun than the box's
1.4.3 (platinum: 1.4.2) gets a `mise.local.toml` listed in
`.git/info/exclude`. After the moves, one background job prepares the
repos' local services (`/tmp/ptxp-prepare.log`): suna's Supabase schema
(`supabase start --ignore-health-check`, test prereqs, `migrate:local`,
stop) and a `pt-postgres` plus `db:migrate` for a loopback `DATABASE_URL`
in a moved `.env.local` (platinum).

**Verified on rev 4 (2026-10-24, throwaway box):** 26.04.1 boots under
pt-init in 13 s, `docker run hello-world` as dev (Docker 29.9, overlayfs,
cgroup2; needs the template's `kernel_modules: container` step), `unshare -Ur
true` and `bwrap` as dev, Playwright Chromium launches, tmux reports
`extended-keys-format csi-u`. Not yet verified: Shift+Enter reaching Claude
Code in a real window.

## The onboarding flow

**The entry point is one sentence** pasted into the user's coding agent:

> Set me up on PTXP: follow https://platinum.dev/ptxp/migrate.md

The agent fetches the migration prompt (served by apps/web from
`ptxp/prompts/migrate.md`), installs `ptxp` (`curl … | sh`), runs `ptxp login`
(the user clicks Authorize in the browser — their only action besides the one
yes), migrates, sets up, and proves it. The public page leads with this
sentence and a copy button; `curl -fsSL https://platinum.dev/ptxp/install.sh | sh && ptxp`
is the second option for people without an agent.

**AI-first by default.** When a coding agent is installed (Claude Code, Codex,
opencode, pi — in that order of preference, or the one the user runs most),
`ptxp` installs the skill and hands the agent the migration prompt
(`ptxp/prompts/migrate.md`, embedded in the binary; `ptxp migrate --print`
shows it). The agent investigates what a fixed flow cannot judge (Homebrew and
global tools → their Linux equivalents, shell functions and variables,
macOS-only agent hooks, extra credentials, repos outside the code folder,
services and local data), shows **one plan**, gets **one yes**, and executes it
with `ptxp` alone, then proves it with `ptxp doctor` and each repo's own quick
check. `ptxp --no-agent` (or no agent installed) runs the deterministic flow
below. Commands the prompt relies on: `ptxp plan -o json` (the baseline plan,
no side effects), `ptxp onboard --yes`, `ptxp move`, `ptxp move-file <path>`
(one extra file, treated as a credential), `ptxp exec`, `ptxp save`,
`ptxp status`, `ptxp doctor`, `ptxp image -o json` (what the box has).

**Deterministic flow:**

No questions, one confirmation. `ptxp` scans, decides, shows the plan, and on
Enter does it all with live progress:

```text
  P T X P                                      (animated brand field, ~1 s)

  ✓ signed in as marko@kortix.ai · Kortix Dev            (browser login only if needed)
  ✓ scanned this Mac in 0.4 s

  Moving to your Platinum home
    Claude Code   settings, skills, plugins, memory, 30 days of sessions   9.0 GB
    Codex · opencode · pi                                                  1.6 GB
    Logins        GitHub, AWS (2 profiles), npm, Vercel, Cloudflare, Supabase
    git · shell   identity, aliases, history
  Repos           12 active in ~/Projects: suna, platinum, … (uncommitted work included)
                  48 older, clean: not moved (ptxp move later)
  Box             main · 8 cpu · 16 GB · eu-west
  Then            new terminal windows open on your box · its ports on your localhost
                  your box can read files in ~ and write to ~/Desktop, ~/Downloads (ptxp link to change)

  Enter to start · e to edit · Ctrl-C to cancel
```

The one Enter is the user's approval of every credential kind listed. `e`
opens the project list for editing (add, drop, re-scan another folder) and
returns to the plan; the agent path does the same as a conversation: projects
are settled in as many turns as the user wants, then the rest of the plan is
approved with one "go", then the convergence loop runs until every project
runs cleanly on the box (see "Convergence").

Decisions it makes, each overridable by a flag:

| Choice | Default | Flag |
|---|---|---|
| What moves | every kind found (Desktop and gcloud included when present); agent history 30 days; repository secrets by class (`--skip-prod` holds production-grade ones back) | `--only`, `--skip`, `--history`, `--skip-prod` |
| Code | the code folder found (`~/Projects`, `~/code`, `~/src`, `~/dev`, `~/Developer`); **selected:** repos active in the last 30 days and every repo with local-only commits or uncommitted work; older clean repos listed, not moved (`ptxp move` later); worktrees as worktrees. The plan shows the selection; the one answer may change it (agent path) or `e` edits it | `--repos <path,…>`, `--all-repos`, `--no-repos` |
| Box | `main`; your `[box]` default in `~/.config/platinum/ptxp.toml`, else the tier's largest box (`/v1/billing/tier` `maxCpu`/`maxRamMb`, for a member `/v1/auth/orgs/quota` `perSandbox`, disk `maxRootDiskGb`; up to 16c/64g: R28); when neither answers, 16c/64g; the disk starts at 100 GB (within the plan's root disk cap) and grows by itself, live, at 90% full up to that cap (500 GB on the largest plans); 4c/8g when the plan refuses that, and 8c/32g then 4c/8g when no host has room for the size right now (a capacity 503); no idle stop for the primary (it runs until `ptxp stop`: founder, 2026-12-12), 30 min for extra boxes | `--box`, `--cpu`, `--ram` |
| Region | nearest to this computer: the one region the org may use, else the region API that answers a TCP connect first; the plan shows `eu-west (nearest)` | `--region` |
| Start | the repo `ptxp` runs in moves first, new windows open in its `/work` path (R26) | run it elsewhere |
| Terminal | shell hook installed, scoped to the moved repositories' folders (`ptxp hook rm\|off` undoes it) | `--no-hook` |
| Link | everything `ptxp local` offers (2026-11-04): ports forwarded, links open here, clipboard both ways (text and images), boxes read and write `~`, read `$TMPDIR`, and run commands here (`exec`); never this computer's Platinum login, ssh keys, other logins and keys, held-back secrets, and never a write to anything that runs on its own (shell startup, login items, `~/.local/bin`, git hooks), whatever the policy says | `ptxp link --deny-exec`, `--deny-paste`, `--deny-write`, `--allow-files <roots>\|none` |
| Metrics | recorded locally; shared to the org's store for the author's org | `PTXP_TELEMETRY=0` |
| Agent-guided | on when an agent is installed (the migration prompt); off otherwise | `--no-agent`, `--agent claude\|codex\|opencode\|pi` |

Large homes and many repos move in the background after the box is usable:
the box boots while the home uploads (neither needs the other), the current
repo moves first, the rest two at a time, largest first (each repo packs and
uploads at once; its box-side clone waits until the home is uploaded,
pulled and dev's, because a private clone reads the uploaded `gh` login); the login CLIs
(Vercel, Wrangler, Supabase, gcloud) install in the background and
`ptxp doctor` says when they are done.

## Credential discovery

The migration prompt discovers credentials instead of trusting a list (sweep:
auth files under config dirs, provider CLIs, Keychain items the user's tools
read, exported variables, ssh/gpg keys, git credential helpers, each repo's
env needs, agent and MCP configs, password-manager usage), shows them as one
table (name, kind, source, destination, production-grade), and proves each on
the box (`gh auth status`, `aws sts get-caller-identity`, `dotenvx get` exit
code, `ssh -T`, …). ptxp provides the tools:

| Command | Does |
|---|---|
| `ptxp move-file <path>` | copies one file from this home to the same path on the home volume, 0600, treated as a credential |
| `ptxp move-secret --keychain <service> [--account a]` | reads the Keychain item in-process and stores it at `~/.pt/secrets/keychain/<service>[@<account>]` (0600); on the box `/usr/local/bin/security` answers `find-generic-password -s <service> [-a a] -w` from it (exit 44 when absent, like macOS), so scripts work unchanged |
| `ptxp move-secret --env <NAME>` | reads the variable from the user's login shell in-process (`$SHELL -lic`), stores it in `~/.pt/secrets/env/<NAME>` (0600); box login shells export every stored variable |
| `ptxp move-secret --list` | names and sources of moved secrets (never values); `--rm <name>` removes one |

`ptxp move-secret` stores under `~/.pt/secrets/`; box setup's
`/usr/local/bin/security` answers from it and `env-extra.sh` exports the
variables in login shells. `PTXP_NO_KEYCHAIN` turns Keychain reads off
(fixtures, tests).

## Secrets in repositories

The author's decision (2026-10-24): everything moves, for a flawless switch,
but never blindly. Every env file is parsed key by key and classified, so the
plan says exactly what is moving (production-grade secrets marked: anything
with the user's rights on any box can read them). Rule:

| Class | Examples | Default |
|---|---|---|
| Dev lane | `DOTENV_PRIVATE_KEY_DEV`; the unsuffixed `DOTENV_PRIVATE_KEY` only where the repo shows its `.env` is not production (a `.env.prod`/`.env.production` beside it, and no production key names or header in it: suna's apps); otherwise it is staging, and production when `.env.development` sits beside `.env` (dotenvx's own layout); `.env.local` settings that are not credentials; `tests/.env`, `tests/.env.dev`; platinum's dev-lane `.env.local` / `.env.dev.local` | moves (approved by the plan's yes); stored at `~/.pt/secrets/<repo>/…` (0600), the repo file is a symlink; never exported into every shell (one scoped exception: `pnpm worktree …` in a suna checkout gets the primary's moved keys as `SUNA_{API,WEB}_DOTENV_PRIVATE_KEY*`, for that command only: box setup's `/opt/pt/bin/pnpm`) |
| Staging, credential-bearing | `*_STAGING` keys, `tests/.env.staging`, provider tokens inside `.env.local`, `company/.env`, `~/.kortix` secrets | moves (listed by class in the plan) |
| Production-grade | `*_PROD` keys, dotenvx Armor tokens, `.vercel/.env.production.local` | moves, **marked** in the plan ("production access on every box"); held back with `--skip-prod` |

Lane rules the classifier applies (kortix parity round 1): a file named for
the dev lane (`.env.dev.local`, `tests/.env.dev`) and a file generated from
one of the repo's own dotenvx profiles (its leading comment says so, e.g.
platinum's `# generated by infra/env.sh pull dev`, and every key name is in
the sibling `.env.<lane>`) are that lane: their credentials are the lane's,
not staging's by default (the dev key opens them anyway). A key that names a
lane but is only a switch (`PT_PRODUCTION`, `IS_PROD`) is not a secret of it.
Keys a repo keeps only in Dotenv Armor (encrypted profiles, no `.env.keys`
here: platinum) are planned as that folder's `.env.keys` and pulled at move
time one profile at a time (`ptxp_move::armor`: the profile alone in a 0700
temp dir, `dotenvx armor pull -f .env.<lane>`, the one key read in-process;
`PTXP_NO_ARMOR=1` turns it off, `PTXP_ARMOR_HOME` names the home whose Armor
login is used when ptxp runs under a fixture home).

What `--skip-prod` / `--secrets` holds back also stays out of the link: the
held files' absolute paths go into link.json's `deny` list (under this
computer's config, which no box can reach), and the link never reads `.env.keys`,
`.env.prod*`, `.env.production*`, other providers' logins (`~/.aws`,
`~/.config/gh`, `~/.netrc`, `~/.gnupg`, `~/.docker/config.json`, `~/.kube`,
gcloud, dotenvx's login) or a browser's cookie and login stores, whatever
`files` says. Classification is by file and key names only (a generic
`DATABASE_URL` that holds a production URL is staging); the plan says so next
to `--skip-prod` and names each production-grade file by path.

`.env.keys` files are rewritten key by key (only the allowed keys); a value is
never printed, logged or passed in argv. The classifier (`ptxp_move::envclass`:
by key name and file name, never by value) is shared by the deterministic flow
and the migration prompt: `ptxp plan -o json` reports each repo's `env` as
files and keys with their class (`dev`, `staging`, `prod`), never values.

## Autopilot

Built: the new-window choice and `ptxp new` (below), and demand-driven
scaling (`ptxp autopilot on|off|status|set`, `ptxp scale --for-agent N`,
below the table); growing and shrinking a box in place waits for live
resize, deleting week-old stopped boxes and the `ptxp save` suggestion are
not built. Defaults (all configurable in `~/.config/platinum/ptxp.toml`,
`ptxp autopilot off`):

| Situation | What PTXP does |
|---|---|
| New terminal window | opens on `main` (a new tab session). When `main` is busy it first asks whether to open on another box or a fresh `main-N` from the reference (below); `ptxp new` does it on request |
| Load rises on a box | grows it: live (hotplug) when the platform supports it; otherwise only when no interactive session is attached, else suggests `ptxp scale` / opens new windows on a fresh box |
| Load falls | shrinks back to the box's floor size (live only; never restarts a box to shrink) |
| Extra box idle (no session, no process using CPU) for 20 min | stops it (its disk and the home are saved); never the primary, which runs until `ptxp stop` |
| Extra box stopped for 7 days | deletes it (its disk only; the reference and the home stay) |
| Repeated setup work on boxes (same package installed on several) | suggests `ptxp save` so the reference has it |

Decisions are made by the link daemon on the computer (it already holds a
channel to each box) from the box's `/proc/pressure` and load, never by
polling the API in a loop; every decision is a metrics event.

**Demand-driven scaling (built, `crates/ptxp/src/autopilot.rs`).** Off
until `ptxp autopilot on`. `[autopilot]` in ptxp.toml: `max_boxes` (4,
running at once, `main` included), `max_hourly_usd` (3.00, the run rate of
every running box), `idle_stop_minutes` (20), `ask_above_usd` (0.50/h added),
`agents_per_box` (3). The loop runs in one link daemon on the computer (a
lock in the state folder; the others take over when it ends) and ticks every
60 s while on: one listing of the home's boxes and one exec per running box
that reads the new-window probe plus the coding agents running (top-level
`claude`, `codex`, `opencode`, `pi`, or node/bun running one) and the
terminals attached (a `ptxp hold` client or a tmux client on a pts). An
extra box (never `main`) with no session, no terminal, no agent and no CPU
for `idle_stop_minutes` is stopped; a box that could not be read or has a
terminal attached is never touched; a box turning busy (the new-window
thresholds, or `agents_per_box` agents) is recorded once per turn. `ptxp
scale --for-agent N [--reason R]` on a box goes over the link (`Op::Scale`)
to the computer, which gives one box per agent: an idle running extra box
(nothing added to the run rate), then a sleeping extra box started, then a
new `main-N` from the saved machine; it stops at `max_boxes` or
`max_hourly_usd`, refuses everything at a reached spend limit (the scale
guard's), and above `ask_above_usd` added asks the person on the computer
in a dialog (60 s, no answer is a no; on the computer itself a terminal
question). The answer lists the boxes (`ptxp attach <name>`) and, for what
was refused, why. Every decision (stop, keep, busy, scale, grant, on, off)
is an `autopilot.decision` event; the last tick is in
`~/.local/state/ptxp/autopilot.json` and `ptxp autopilot status` adds a
live reading of every box. Live smoke (2026-10-26, two throwaway 2c/4g
boxes, `autopilot::live`): both read; an agent process kept the extra box
past its idle window, without it the box was stopped and `main` was not;
a scale for one agent was refused on a no and, on a yes, started the
sleeping box (50.6 s: start 4–5 s, box setup the rest); once its boot load
passed it was handed over as idle (nothing added, nothing asked) and a
second agent was refused by `max_boxes = 2`. Full E2E (R24, 9 rows,
`e2e-2026-10-26T19-31-59.md` on `21fd8dda2`): the policy file (off by
default, documented limits, `set`, bad values refused, `on`/`off`);
`autopilot status` reads a fake agent on one extra box and never stops
`main` or that box; `ptxp scale --for-agent 2` run *on a box* goes over the
link to the computer, grants the idle box and refuses the second agent at
`max-boxes`; a scale that would start a sleeping box asks first (the E2E
answers through `PTXP_AUTOPILOT_ASK_CMD`, a recorder; no real dialog) and a
no grants nothing; every decision is an `autopilot.decision` event. Not
built: grow/shrink in place (needs live resize), deleting week-old stopped
boxes, the `ptxp save` suggestion.

**A new window: the box or a new one (built).** The hook's `ptxp attach
--from-hook` starts one exec on the box (`/proc/loadavg`, `/proc/pressure/{cpu,memory}`
`some avg10`, `MemAvailable`, the live `tab-*` holders) in the same instant
as its WebSocket connect, and holds the open connection, before the session
starts, only until that reading is in (at most 0.7 s from the start; a late
probe uses the box's last reading if it is under 60 s old, else the window
opens on the box). Measured on a calm 2-vCPU box from Belgrade, 16
interleaved windows each: p50 318 ms before, 316.5 ms after (the probe,
~105 ms, finishes under the connect). `new-window` in `ptxp.toml`
(`ptxp config set new-window ask|auto|main`, default `auto`):

| Policy | Asks |
|---|---|
| `main` | never (no probe) |
| `auto` | only when the box is busy: load average (1 min) per CPU > 0.85, CPU PSI `some avg10` > 25, memory PSI `some avg10` > 10, MemAvailable < 15 %, or ≥ 6 sessions open |
| `ask` | every new window (the other boxes are listed while the probe runs) |

Sustained, not a spike: the load average is a minute and avg10 ten seconds,
so a `cargo check` flicker never moves a window; a build or a test suite
that saturates the box does (live: two `yes` per CPU on 2 vCPU put CPU PSI
avg10 at 88 within 20 s; one per CPU takes ~2 min to pass load 0.85 and
leaves PSI near 0, which is why both count). The question is one line in
the window, `? main is busy · cpu 92% · mem 81% · 5 sessions — open this
window on a new box? [Y/n]`; other boxes on the same home come first by
number, running ones probed (`1 main-2 (idle) · 2 main-3 (asleep) · Y new
· n main`). While `/work` is per box, a sleeping box last used before this
box was made is not offered (its repositories are older than the ones the
window is on: prod 2026-10-27, `main`, idle 16 h and replaced by `main2`,
was offered to a window on `main2`), and the sleeping ones offered say how
old their work is (`main-3 (asleep, work 5h old)`). One key answers; Enter
takes the default (new when busy, the box when `ask` asked on a calm one);
10 s without an answer, or input that ends, opens the window on the box,
never a new box (it did, on 2026-10-27: an unanswered window made and
billed a whole box). Ctrl-C leaves the window local. Keys typed before the question are the shell's,
never an answer. The answer holds for that window only. Never asked without
a terminal or with `--no-input` (the window opens on the box). "New" runs
`ptxp new --from <box>` in the window and attaches there; a number attaches
to that box (woken if asleep). Each window records `window.choice`: the
reading (cpus, load1, load per CPU, PSI, MemAvailable %, sessions, its
source), the policy, whether it asked, how it was answered and in how long,
what the gate cost the window (`held_ms`), and the choice (`main`, `new`,
`box`, `cancel`).

**`ptxp new [--from <box>] [--name <n>] [--saved] [--no-attach]`**: the
next free `<box>-N` (from 1; `--from` defaults to the current box, else
`main`) on the same home, set up, then this terminal on it. While `/work`
is per box (node share off) it is a fork of the box (its disk committed),
so the new window has the box's current repositories and tools; with a
shared `/work` it boots the saved machine's `ref` (else a fork). `--saved`
asks for the saved machine while `/work` is per box (its repositories are
the save's). Prod 2026-10-27: "new" from a busy `main2` booted the 2-day
old save, so the new window's `/work` (and its `/usr/local/bin/ptxp`) were
that save's. The box's context says what its `/work` began as
(`/etc/pt-experience/work-origin`, `box=<name>` then one sentence; a fork
of it carries the file, and the box line keeps it from speaking for the
fork). Names: the next free `<box>-N` is claimed in
`~/.local/state/ptxp/claims/` (`create_new`, 10 min) so two windows asking
at once get two names, and an API `409 name_taken` (another computer)
takes the next one, up to 5. A box whose setup fails is removed (else
stopped) and the error says which (`box.setup_cleanup`); a window whose
new box failed opens on the box it was opened for. The ptxp build goes up
through `PUT /files/atomic`; when the API's upload spool refuses it (`503
overloaded`, "file upload spool is busy (<reason>)", apps/api
`fileUploadSpool.ts`: `busy`, `org-cap`, `disk-short`, `unavailable`; the
reason is recorded on `box.put_file`) the build goes as base64 parts
through `exec` (96 KiB per `sh -c` argument, 6 at a time), joined, size
and sha256 checked and renamed into place (`box.put_file_exec`), and only
then the PUT again with growing backoff. The
run rate (`1 × 2 cpu · 4 GB ≈ $0.11/h while running · spend limit …`) is
read while it boots (at most 2.5 s; slower reads price at the list rates).
Live, a fork of a 2c/4g box (`box.new` records the phases): `ptxp new`
5.3 s to a running box (list 0.2 s, commit and boot 4.1 s, setup 0.9 s),
5.7 s to its prompt; a busy box's new window answered `y`, 6.5 s from the
window opening to the new box's prompt. (Before the run rate was read
concurrently, the usage read's 12 s timeout made that 18 s.) `ptxp fork` with no names forks the current box into the next
free `<box>-N`; `ptxp fork <to>` forks the current box (main on the
computer) into `<to>`.

## The skill

Research: `docs/internal/ptxp-skills.md` (Claude Code 2.1.310, Codex 0.163,
opencode 2.0.29, pi 0.87 on the author's Mac). One skill `ptxp`
(`skills/platinum-experience/SKILL.md`, embedded in the binary), procedures
only; the box's live facts go into each agent's always-loaded context, because
a skill loads only when a task matches it.

| Where | What |
|---|---|
| Computer | `~/.agents/skills/ptxp/` (Codex, opencode, pi) and `~/.claude/skills/ptxp/` (Claude Code), real copies, rewritten only when they differ; a `ptxp` folder whose SKILL.md is not ours is left alone; no edits to the user's instruction files |
| Home volume | the same two skill folders (copies an older ptxp left in `~/.codex/skills`, `~/.pi/agent/skills` or `~/.config/opencode/skills`, or under the prototype's `platinum-experience/` name, are removed: only folders whose SKILL.md frontmatter names `ptxp` or `platinum-experience`); `~/.pt/context.md` → symlink to `/run/pt/context.md` (box setup re-points a link an older build made); a marked pointer block (`<!-- >>> ptxp >>> -->`) in Codex's `~/.codex/AGENTS.md` (`AGENTS.override.md` when that exists) and pi's `~/.pi/agent/AGENTS.md` (or the override / `CLAUDE.md` it reads), written idempotently by `ptxp agent` at its start and every minute after (an agent first run later gets its block), only for agents set up there (`ptxp skill install --agent codex` writes one for an agent not run yet); `~/.pt/boxes/<box>.json`: each box's report for the others (CPUs, RAM, 1-min load, busy, sessions, coding-agent process counts; never a command line), written by its agent when it changes or every 90 s, not while onboarding's upload is pending (the stale-mount merge in "Known issues"), read fresh (≤ 3 min), removed after 7 days |
| Each box | `/run/pt/context.md` written by `ptxp agent` every 30 s and at once when the computer links or goes away: "you are on a distributed computer"; the state model in six lines (home = shared live, machine = this box's root volume saved as vN, `/work` this box only or a shared mount, caches local, compute disposable, node share on/off from `/v1/volumes/limits`); this box (size, load, CPU/memory PSI, busy or headroom, sessions, the coding agents running: `claude`/`codex`/`opencode`/`pi` process counts); every box on the same home (API state and size joined with each box's report: load, sessions, agents); the saved version; the link with each forwarded port's URL on the computer; the running boxes' run rate (list rates) and the spend limit (`/v1/billing/limits`, read every 10 min in the background); where work runs (fork, scale, save, git branch per box, `~` for small artefacts only). Facts and conditions, no orders, about 45 lines, ≤ 6,000 chars (Claude Code's SessionStart passes 10,000 whole), golden-tested; Claude Code's `/etc/claude-code/managed-settings.d/ptxp.json` SessionStart hook printing it and opencode's `/etc/opencode/opencode.json` `instructions` entry, both written by box setup (and the image) |
| Per repo | nothing by default; on request (`ptxp skill install --project <path> [--agent …]`), `.claude/skills/ptxp` and/or `.agents/skills/ptxp` at the repo root, listed in the clone's common `info/exclude` (every worktree), never `.gitignore`; `ptxp skill uninstall --project <path>` takes both back |

Never install to `~/.codex/skills` (deprecated; Codex then lists it twice),
`~/.pi/agent/skills` (pi name-collision warning) or a folder not named `ptxp`
(opencode takes the ID from the folder). `ptxp skill install [--agent claude,codex,opencode,pi] [--project <path>]|uninstall [--project <path>]|print|check`
(uninstall removes only our folders and, on a box, the pointer blocks);
onboarding writes the home volume's copies and `ptxp agent` keeps them
current. `ptxp doctor` runs `ptxp skill check` on the box: "Agent context"
(the managed-settings file parses — a broken one stops Claude Code from
starting — opencode's file, a fresh `~/.pt/context.md`, current skill copies)
and "Agent configs" (plaintext tokens in migrated agent configs, e.g. MCP
headers in `opencode.jsonc`, named by file and key, never shown).

Live (E2E R25, 19 rows, `e2e-2026-10-26T19-31-59.md` on `21fd8dda2`): each
box's context names its own agents and the other boxes' reports from the
home, the state model and where work runs (including `ptxp scale
--for-agent N`), stays under 6,000 chars (3.0–3.2 k) and holds no secret;
box reports on the home hold numbers only; skill installs per agent, per
project and per worktree keep `git status` clean, and `skill uninstall
--project` takes them back. A box on a home other than the org's `home`
now reads its home's name from `/etc/pt-experience/home` (it listed `home`'s
boxes before), and scaled or forked boxes start `ptxp agent` (a copied pid
file in the source's `/tmp` no longer counts). Rerun after the integration
(R24 + R25 only, run `vc-ctx1`, 35/0, 2026-10-26 19:40 UTC):
`PTXP_E2E_CONTEXT_OUT=<dir>` keeps both boxes' scrubbed contexts (only when
the leak scan is clean); `-1`'s was 3,005 chars and named its `claude 1`,
`main` and the stopped `-2`, node share off and `/work` per box, and `ptxp
scale --for-agent N`.

## Starting where you are

`ptxp` remembers the directory it was started in. If that is inside a repo, the
plan puts that repo first (moved before the rest, while the box is usable), the
first window opens in its `/work` path, and the link's file policy includes
that directory from the start.

## Swarm benchmarks

`ptxp bench --suite swarm --agents N [--real]` runs many agents at once, the way
people will use PTXP, and measures what the platform does under it:

| Scenario | What runs | What it measures |
|---|---|---|
| Fan-out | `scale N` from the reference, each box takes one task on the same repo (own branch), results merged back | spawn wall time at N, per-box first-useful-work time, merge conflicts, end-to-end time |
| Shared home | N boxes write agent sessions, memory and history into one home at once | write → visible latency across boxes, lost writes (must be 0), lock waits (node share), commit backlog |
| Build farm | N boxes run the repo's install + typecheck + tests | per-box time vs one box, block cache hit rate (warm vs cold hosts), host spread |
| Burst | N boxes created at once, then stopped, then started | p50/p90/p99 of every lifecycle phase at N, 429/503 rate, retries |
| Long run | K agents work for an hour | box health, memory growth, reconnects, cost |

The default agent is a deterministic workload that behaves like a coding agent
(writes session JSONL, edits files, runs git and builds), so runs are cheap
and comparable; `--real` runs Claude Code or Codex on a given task file for
true end-to-end numbers. Results are events and reports like every other bench,
so the hill-climb loop tracks them per lane.

## Size and cost

Platinum bills vCPU-seconds and GiB-seconds of RAM while a box runs (sampled
every 60 s), disk and volumes per GiB-hour; a stopped box pays storage only
(docs/billing.md). Effective rates from the author's org usage (2026-10):
≈ $0.032 per vCPU-hour, ≈ $0.011 per GiB-hour of RAM: a 16c/32g box ≈ $0.86
per running hour, 8c/16g ≈ $0.43.

- **Default size:** the largest the org's tier allows for one box (t3 and up:
  16c/32g; t2 8c/16g; lower tiers their cap), so builds, `tsc` and agents never
  wait on the machine. `--cpu/--ram` override; `ptxp.toml` sets a personal default.
- **Pay for use:** autopilot keeps the floor small and the ceiling fat once live
  resize ships (boot 4c/8g with headroom to the tier max, grow on pressure,
  shrink when idle); until then an extra box runs at its size and stops after
  its idle window (`auto_stop_minutes` 30). The primary has none (0): it runs
  until `ptxp stop` (founder, 2026-12-12, `ptxp/CONTEXT.md` "Idle"); the link
  turns off the 60-minute timer of a primary made before that, once, at its
  next prepare (`PATCH /v1/sandboxes/:id {auto_stop_minutes: 0}`).
  Platinum bills allocation, not utilisation: shrinking idle boxes is what makes
  the bill follow real use.
- **What keeps a box awake** (`ptxp_term::hold::activity`, read by `ptxp agent`
  every 4 min): only real activity in a held session within the last 25 min:
  input (a key, a paste, a window opened on it), output (≥ 1 KB in a minute),
  or its processes working (≥ 3% of a core, or ≥ 16 KB/s read and written,
  reaped children included). An open window, or `claude`, `vim` or a dev
  server idle at its prompt, is not activity, so such a box with an idle
  timer (an extra box) sleeps within 25 min + its idle timer. No input in
  any session for 8 h lets such a box sleep whatever runs; the primary has
  no idle timer and never sleeps for either. A window over a box that went to sleep never wakes it: it
  says so and waits for a key. A box that has run 12 h tells the computer
  (a notification, with what it cost today); `ptxp status` and each window's
  title show `$X today`.
- **`ptxp usage`:** this period's spend (total, and compute, memory, disk,
  volumes, other from `/v1/billing/usage` `by_event`), per box
  (`?group=sandbox`), the run rate of the boxes running now (the org's own
  rates: µ$ charged ÷ units used), the month at this pace (period spend ÷ days
  × 30.4), the tier and its box cap (`/v1/billing/tier`, owner/admin), credits
  and the spend limit (`/v1/billing/account`, `/v1/billing/limits`). `--since`,
  `--box`, `--series day|hour` (`?series=`), `-o json`; volumes from
  `/v1/billing/volume-usage`; a member's tier and box cap from
  `/v1/auth/orgs/quota`. Every number comes from the API; with no usage yet to
  price from, the run rate says it uses the list rates above.
- **Guard rails:** `ptxp new` (and a new window answered "new") prints
  the same run-rate line for its one box while it boots. `ptxp scale N` shows `N × <size> ≈ $X/h while running ·
  spend limit $Y ($Z spent, <time> at this rate)` and asks before creating
  (`-y` skips the question); a spend limit set with `pt billing limits` is
  shown, a reached one (the org's or your own) creates nothing, a passed alert
  and more boxes than the org's pool holds are warned about. Its billing reads
  start as soon as the size is known (while the source disk is saved); if they
  have not answered 2.5 s after that, scale goes on at the list rates and shows
  the measured line (and any limit warning) while the boxes boot — Platinum
  refuses a box past a spend limit itself.

## Convergence

`ptxp verify` checks a box the way the user will use it, and `--fix` repairs
what it can; onboarding runs `verify --fix` in a loop (max 5 rounds, each round
only re-checks what failed) before it says done. Checks:

- the box: image rev current (else `ptxp upgrade` re-runs the image script on
  the running box, ~75 s, keeping everything installed), Docker reachable,
  `open` / `xdg-open` / `pbcopy` / `security` shims answering, the link up;
- every agent signed in, every moved credential proven (see "Credential
  discovery"), agent configs free of `/Users/<user>` paths and macOS-only hooks;
- every moved repo: the package manager the repo pins (`packageManager`,
  `.tool-versions`, `mise.toml`, `.nvmrc`, `engines`) is the one on PATH in that
  directory; a frozen install succeeds without wiping `node_modules`; the
  repo's own preflight passes (suna: `pnpm worktree` preflight; a repo's
  `check`/`doctor` script when it has one); services it needs start (Docker,
  local Supabase/Postgres); its dev server answers; its fastest test passes.
  Repo-specific knowledge lives in `ptxp/verify/<repo>.toml` recipes (the
  author's three from `docs/internal/ptxp-devflow-kortix.md`) plus generic
  detection for any repo.

Each failure has a repair (install the pinned tool, start the service, rewrite
the path, re-run the hook installer, re-register the worktree, re-move the
credential) or a named user action. The migration prompt uses the same loop.

Order and bounds (kortix parity round 4, where `verify --fix` stopped suna's
Supabase in the middle of the prepare job's schema migration): before any repo
check, verify waits (a task line, at most 15 min, `PTXP_VERIFY_WAIT_S`) while
the background jobs a move leaves run (`/tmp/ptxp-prepare.running`,
`/tmp/ptxp-worktrees.running`, each holding its job's pid); if they are still
running, the repo rows say so instead of racing them. Repo batches run three at
a time; dev servers one at a time across repos (platinum's API proves on
`PORT=3100`: suna's web holds :3000), and a port that answers from another
repo's folder is not "already running". Worktrees, and repos past the first
four without a recipe, get the cheap checks (the pinned package manager and
node). Onboarding waits up to 20 s for the link it just started before the
first round; `Ports` / `Your computer` / `Link on this computer` repair by
(re)starting the daemon on this build. `ptxp onboard` exits 4 when the repos
moved but verify left items (`user_actions` in its JSON).

## Login and configuration

- `ptxp login`: the `pt login` loopback flow (packages/cli/src/commands/login.ts:
  open the dashboard's `/cli-auth`, a localhost callback with a `state` nonce,
  a scoped key minted for this computer), `--org`, `--no-browser` (paste a key
  created in the dashboard), `--token -` (from stdin, never argv).
- `--api-url <url>`, `--lane dev|staging|prod` (→ the lane table in AGENTS.md:
  `https://api-dev.platinum.dev`, `https://api-staging.platinum.dev`,
  `https://api.platinum.dev`), `--profile <name>`; the web URL follows the lane.
- `ptxp whoami` (user, org, api, lane, key scopes), `ptxp logout` (revokes the
  key, removes it), `ptxp config get|set api-url|region|profile|lane`.
- Same files as `pt`: `~/.config/platinum/config.toml` and `credentials`
  (0600); `PLATINUM_API_KEY` and `PT_API_URL` override.
- The box gets its own scoped key (sandboxes, volumes, templates read) stored on
  the home volume, minted for 30 days and renewed from this computer before it
  lapses (onboarding, and the link daemon twice a day; the old key revoked once
  the new one is stored, a minted key revoked when it could not be stored);
  `ptxp logout --everywhere` revokes it too. Its scopes cover the whole org
  (Known issues).

## Implementation (Rust)

`ptxp/` is a Cargo workspace (edition 2021, MSRV the Homebrew toolchain):

| Crate | Owns |
|---|---|
| `ptxp-api` | the Platinum HTTP API: auth and configuration (login loopback flow, profiles, lanes, `~/.config/platinum` shared with `pt`, `PLATINUM_API_KEY`), sandboxes, exec, managed processes (SSE), expose, templates, volumes incl. the files API and the missing-blocks upload protocol (port of `packages/sdk-ts/src/volumes.ts`) |
| `ptxp-ui` | the visual language: brand field animation, steps, spinners, progress bars, tables, prompts, plain mode |
| `ptxp-term` | attach: raw mode, the terminal WebSocket, resize, reconnect, the shell hook |
| `ptxp-link` | the link: box agent (`ptxp agent`), the computer daemon, `ptxp local`, the policy |
| `ptxp-move` | scan, home migration, repository moves, agent memory re-keying, the manifest |
| `ptxp-metrics` | events (local JSONL + the `ptxp-metrics` volume), `ptxp metrics`, the bench suite |
| `ptxp` | the binary: clap commands, onboarding, the box image spec and setup script, the embedded skill |

- macOS (arm64, x86_64) and Linux (x86_64, arm64, static musl) binaries. The
  box runs the same binary (`/usr/local/bin/ptxp`, placed by box setup).
- Install: `curl -fsSL https://platinum.dev/ptxp/install.sh | sh`. The script
  is served by apps/web from `ptxp/install.sh`, downloads the release archive
  for the platform from `https://platinum.dev/ptxp/releases` (apps/web passes
  the private repository's release assets through with a server-side token),
  verifies its SHA256, installs to `~/.local/bin/ptxp`. Its band is the
  binary's own (`brand::installer_frames`, kept equal by a test).
- `pt` (TypeScript) stays the platform CLI; `ptxp` never needs Node.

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
| A root-volume fork dropped the home mount and metadata | API fix on `fix/root-fork-carries-mounts`; `forkRootVolumeSandbox` still builds the new box's metadata as `{forkedFrom}` only and ignores the caller's (and PATCH takes only `name`), so `ptxp fork` forks from the parts: commit the source's root volume → `POST /v1/volumes/<root>/fork {at: <commit>}` → one create with the metadata, the name and the source's home |
| The preview edge keeps a link WebSocket open (and answers its pings) after the box behind it restarts | the agent sends an app-level heartbeat (`{"hb":"<boot id>"}` every 15 s on `/ports` and `/link`); the daemon redials after 45 s without one; `ptxp resize` restarts the daemon right after a cold restart |
| Ubuntu's `ubuntu` user held uid 1000 | fixed: image removes it; box setup creates `dev` if missing |
| Files written through the volume API are root-owned | fixed: box setup chowns the home to dev |
| Staging repo state through the home volume is invisible to a running private mount | fixed: a fresh read-only mount is attached for the copy |
| Node share is off for the org in production | needs the author's go-ahead; until then `/work` is per box (the shared `/work` is built behind the flag: a requested mount answers `share_effective: private`, `flag_off`, and is detached) |
| `ptxp plan` run in `~/Projects/kortix` reports "0 repos in ~/Projects" (Rust build, 2026-10-24) | fixed: nested repos are found; the repo `ptxp` runs in moves first and new windows open in its `/work` path (R26) |
| A repo's local branches whose commits are on a remote-tracking ref the remote no longer has (deleted on GitHub, never pruned here) were left out of the bundle and skipped on the box (suna: 25 of 2,056) | fixed: the bundle excludes what `git ls-remote` says the clone will have, not the local `--remotes` |
| Onboarding kept a box key on the home that had been revoked ("already there"), so boxes were signed out | fixed: the key on the home is checked against `/v1/auth/api-keys` and minted again when revoked or expired |
| The box key's scopes (`sandboxes:*`, `volumes:*`, `templates:read`) cover the whole org: any process or agent on any box (a compromised dependency, a prompt-injected agent) can list, read, overwrite or delete every sandbox and volume in it, other members' homes included, and mint previews and exec into other boxes. The API's only narrower grant is `sandbox:<id>` (one box and its children), which cannot create boxes or touch volumes | platform backlog: owner-scoped keys (this user's home volume, boxes labelled with it); meanwhile the key lives 30 days, is renewed from the computer, the plan says the blast radius before the yes, and `ptxp logout --everywhere` revokes every box key |
| Onboarding's `verify --fix` ran while the background prepare job set up suna's Supabase and platinum's Postgres (kortix parity round 4: S10 ×4, platinum dev server): two installs in one `node_modules`, Supabase stopped mid-schema; every repo's dev server started at once (platinum's API and suna's web on :3000) | fixed in `c66e080bc`: verify waits for the jobs' pid markers, dev servers prove one at a time, platinum on :3100 (see "Convergence"); unit-tested and confirmed by hand on `kortix-v1`; parity round 6 (fresh onboard, 115/0) confirms it: onboarding's verify found all 127 checks green |
| `devflow-kortix.sh` C04 failed every round on company's own suites (validate, negative-ponytail, negative-validator, bun-scripts-lib at `15d43413`, failing the same on the Mac) | C04 is a parity check: with the Mac's failing suites (`DEVFLOW_C04_MAC_FAILS`, its HEAD in `DEVFLOW_C04_MAC_HEAD`) it passes when the box fails exactly those |
| A running link daemon kept the build it started with (the author's predated the path denylist); the hook block and local skill copies of an older build were never updated | fixed: see "The link", Upgrades |
| `~/.local/bin/ptxp` on the author's computer was a symlink into this worktree's `target/release` | fixed 2026-10-25: a real 0.1.0 binary (Mach-O, identical to `ptxp/dist/ptxp-aarch64-apple-darwin`) installed by `install.sh --force` from a local release (`PTXP_DOWNLOAD_BASE=file://…`, archive + `SHA256SUMS`, checksum verified); the author's running link daemon saw its build change and re-executed itself on it within 30 s; the hook block already names `~/.local/bin/ptxp` |
| After a sleep or a network drop the windows took 12–80 s to come back, and a wall of `35;81;6M35;81;7M…` landed in a shell on main2 (2026-10-30): the link's timers do not run while a Mac sleeps, so dead sockets were kept for their heartbeat limit (15–45 s; one slow beat left it at 45 s for good) plus 10 s dial timeouts and up to 10 s of backoff; and attach held every byte typed during the outage, mouse moves included, and typed them all at once on reconnect, after the program that had asked for the mouse was gone | fixed: a sleep (either clock jumping) or a network change (this computer's IPv4 addresses) drops every link connection and terminal at once and redials with no backoff (`ptxp_api::wake`; the HTTP pool is renewed too); dials are hedged (a second try after 2.5 s), redials pause at most 2 s, the heartbeat cadence is the slowest of the last 8 gaps. A window never holds reports, holds keys only through a sub-second blip, turns its terminal's reports off while it reconnects, and is put back in the program's modes the holder names (`PTXP_HOLD_PROTO=2`: mouse, focus, paste, alternate screen, cursor, keypad, kitty keys); a replay's queries are never answered twice; a program back after a gap repaints (SIGWINCH); a shell in front never receives reports it did not ask for, and a dead program's reporting modes are turned off in the stream. Keys typed into a connection that went dead are never delivered later: abandoned sockets reset (nothing queued is retransmitted), a window's reconnect supersedes its old connection at the holder (`PTXP_HOLD_CLIENT`), dead terminals are noticed in 6 s, and what piled up while the process was stopped is dropped. A dial with no answer keeps the transport (no re-prepare whose backoff outlived the outage). Live e2e: `verify/experience/wake/run.py` |
| After every long reconnect on a busy box, our bootstrap line (`export TERM=…; stty …; exec su - dev -c "… ptxp hold tab-…"`) was drawn into Claude Code's input box, and a color sequence's tail (`53;153;153m`) printed as text (main2, 2026-11-01): a reconnect whose login shell or holder took over 2 s hit attach's reveal timeout, which then showed that raw shell (the echo of the bootstrap typed before its `stty -echo`), sent keys to it, and lost the stream offset, so the next reconnect asked for no `--from` and replayed the whole ring from where it had been trimmed, inside a sequence | fixed: nothing before the holder's marker is ever shown; a connection without it waits (the title says reconnecting) and is dialled again after 20 s; keys wait for the holder; the holder's ring is trimmed only at a sequence and character boundary. Live e2e: `verify/experience/wake/run.py --slow-shell 5`, both paths, several long outages in a row |
| tmux redrew its grid and dropped frames when output outran the client: a burst never reached the local scrollback (`seq 1 3000` left ~300 lines) | fixed: a window is a held shell (`ptxp hold`), every byte passed through, a reconnect resumes at the byte it lost |
| A box could write `~/.config/platinum/link.json`, `~/.local/bin/ptxp` or `~/.zshrc` on the computer under the default policy (code execution with exec off), and read the computer's operator key | fixed: a hard denylist in `allowed_path`; the default writes only to Desktop and Downloads; preview hosts are never pinnable API origins |
| `platinum.dev/ptxp/releases` needs `PTXP_RELEASES_GITHUB_TOKEN` (read-only contents of the private repository) on the web deployment | needs the author's go-ahead (production config); until then `PTXP_DOWNLOAD_BASE` points elsewhere |
| A template build that fails stays `building` for 20+ minutes and DELETE answers 409 `build_in_progress` | platform backlog; `POST /v1/templates/<id>/cancel` gets out, `ptxp image --rebuild` cannot by itself |
| `/v1/billing/usage` over a whole month, `?series=day` and `/v1/billing/limits` take ~30 s for the author's org and often answer 503 "database unavailable" | platform backlog; `ptxp usage` reads everything at once, falls back to the limits' month spend and lists what did not answer |
| A volume can get stuck for API writes: every `files` write to the author's `home` took 90 s then failed (504), with the box running or stopped, while a metadata fork of the same volume accepted writes in 0.8 s; detach of its mount stayed `unmounting` (2026-10-25, `vol_01M5PD59C5K87HMEHPDSXFVKKT`, kept as `home-stuck-20261025`). Likely a stale per-volume upload intent or merge lock after a 504'd upload | platform bug; cause found on `fix/vol-stale-mount-merge` (`8d3dbf096`, not deployed): every gateway change takes one per-volume mutex with no timeout, so a write queued behind a long merge answered after the proxy's 90 s (the 504s) and still ran; failing merges retry up to 16 times (~1 h) and the detach waits on its final commit's merge. Fixed there by a 20 s lock wait (retryable 503 `volume_busy`) and the merge-queue admin endpoints (inspect, kick); needs a host-agent and CP rollout. Recovered by `ptxp save` (main restarts on its machine volume) and swapping the home to a fork. PTXP should detect a stuck home (a probe write > 30 s) and offer this swap itself |
| **Data loss: a stale private mount's merge deleted ~12,000 files it never saw.** `home` (`vol_01M5SP257AV89MHDMJKKW2RR34`) had 21,513 files after onboarding's API upload (commit `vc_01M5TG1CMEFCEEF3RHS8YF3C6Z`, 2026-10-25 21:39 UTC); the box's mount, attached before that upload and never pulled, committed at 21:49:27 (`vc_01M5TGMEK1PPDFK05Q5SH2QH79`) and the merge produced 9,376 files. The same mount stayed on its old commit across a stop/start (docs say a start pulls the latest) | **fixed on `fix/vol-stale-mount-merge` (local, not deployed): `8d3dbf096` (no trust in an ungiven base), `5dd0919ae` (generation-checked base, filtered removed copies, migration 0155), `13a10bbe5` (node-share replicas, own-commit and per-generation counters, migration 0156); every `src/vol` int test green; adversarial passes found and closed 4 further gaps. Still open: the read-only production look at the incident merge `vc_01M5TGMEK1PPDFK05Q5SH2QH79`; the deploy (CP + migrations 0155/0156) through the lanes before node share is enabled anywhere** |
| Resize restarts the box | live CPU/RAM resize built on `feat/live-resize` (`5dfa60eb5`, flag `PT_LIVE_RESIZE`, off by default; design + validation checklist in that branch's `docs/internal/live-resize.md`); not validated on a real host; client calls `/resize` on the running box and follows the 409 `hint` (`stop_then_resize`) until it ships |
| Kortix parity round 1 (`devflow-kortix.sh`, 10 of 113 failed): private repos cloned before the uploaded gh login was dev's; platinum's dev key (Armor only) and dev-lane `.env.local` held under `--secrets dev`; no suna schema before the first `supabase start`; no keys for a new suna worktree; no Linux kortix CLI; env.sh dropped a caller's PATH in every zsh; bun 1.4.3 breaks platinum's refused-connection tests (CI pins 1.4.2) | fixed (round 1 fixes above); company's `validate`, both negative suites and 7 `bun-scripts-lib` tests fail on the Mac at the same company SHA (`15d43413`): repo state, not PTXP |
| Gaps in the evidence: warm-CDN install (needs `/ptxp/releases` live), host loss (R6), scale beyond 5 (R5), Shift+Enter into Claude Code in a real window (R20), live proof of credential kinds other than gh and git (R2), the one-Enter recording on the converging binary (R1) | open; each needs a deploy, a real-credential lane, a template rebuild or a test the platform can force |
| E2E R9 "bound on ::1 too" was intermittent (2 of 5 full runs): not IPv6. About 8 % of TCP SYNs from this Mac to the sandbox host (`51.158.243.127:443`, the preview edge every `/tcp`, `/link` and `/ports` dial goes to) are lost per flow, so that connect waits out the kernel's retransmits (5.6 s) or never completes (the 10 s dial timeout; the `/link: timed out` lines). Each forwarded connection is a new dial, so whichever single-attempt check came first after the forward lost it: `::1` twice, `localhost` twice in 10 R9-only runs. Probe before: 150 curls per loopback, 13 and 14 over 5 s, 9 and 6 failed; the API host (Cloudflare) 0 of 100 | fixed in `ptxp-api` `ws::tcp_happy`: a connect still pending after 750 ms is dialed again on a new socket (new source port, new flow) beside the one still trying, up to 6 redials; refused stays immediate. Probe after: 0 over 5 s, 0 failed, max 1.8 s; R9-only 10 of 10 green. The daemon now logs a forwarded connection that is slow (> 2 s) or dropped, and why. The SYN loss itself is platform backlog (sandbox host network) |
| `ptxp verify --fix` cannot bring dockerd back: the Docker repair is a `Repair::Sh` run through `exec::run_long`, whose children the box reaps when the exec answers, so the `setsid dockerd &` it starts dies right after `docker info` succeeds and the re-check reads "dockerd is not running" (E2E R29 on `7c97d00e7` and `e2e-2026-10-24T22-03-29`, both after R6's stop/start; why dockerd was down after `ptxp up` there is not known: setup's `daemons_script` starts it through `exec::spawn`) | open, blocks done criterion 1: start dockerd through `exec::spawn` (as `daemons_script` does, or make the Docker repair `Repair::Setup` plus a wait for `docker info`), and find why it is not running after a stop/start (a stale `/var/run/docker.pid` on the persisted root disk is the first suspect) |
| Fork took 27.1 s in one E2E (5.3–9.1 s in earlier runs) | not reproduced: 5.4 s in the next full run (`e2e-2026-10-24T23-34-39`); a slow source commit on the platform, within the platform-floor budget |
| Kortix parity round 4 ran on the tree before `c66e080bc` (the converge/prepare race fix) | closed: round 5 found one more (a detached worktree HEAD, fixed in `7c97d00e7`), round 6 on `7c97d00e7` passed every check (115 pass, 0 fail, 0 warn, 1 skip) |
| Deferred client perf: a pre-dialed spare `/pty` and lazy `/tcp` in the link (agent protocol change), pipelined upload batches (~3 % of a cold home), setup's bootstrap and daemons as one managed process | open; every R15 budget is met without them (`reports/experience/perf.md`) |
| Platform hill-climb backlog: serialized creates per org (scale), 3.7–8.5 s 404 for a deleted sandbox, 25–30 s no-op upload commit, 2.6–4.8 s running-disk commit, link route off Cloudflare, home visibility without node share | `reports/experience/perf.md` "Platform hill-climb backlog"; two need production config (`limits.spawn_skip_lock_unlimited_orgs`, node share) |

## Measured (platinum.dev, eu-west, from Belgrade)

Sources: `reports/experience/benchmark.md` (kortix benchmark, box 4c/8g,
42/42, run `kortix-2026-10-24T11-09-05`), `reports/experience/perf.md`
(budget pass), the E2E runs of 2026-10-24 (ranges) and the last one on
`7c97d00e7`, `reports/experience/e2e-2026-10-25T00-57-53.md` ("last"; the
green run before it, `e2e-2026-10-24T23-34-39.md`, in brackets), and kortix
parity round 6 (onboarding the three kortix repos). "TS" is run 4
of the superseded prototype.

| What | TS | ptxp (Rust) | Budget |
|---|---:|---|---|
| Cold start → first output | – | 1–3.5 ms (last 1 ms [2 ms]) | < 15 ms ✓ |
| Install from a local release · warm CDN | – | 0.43–0.59 s · not measured (no release served yet) | < 5 s |
| `ptxp scan`, 20k-file home | – | 46–50 ms warm, 0.13–0.35 s first (last 326 ms [482 ms]) | < 1 s ✓ |
| Home upload, fresh 2.2 GB / 17k files | – | 306 s: 7.0 MiB/s of files, 4.6 MiB/s on the wire (deflated 2.24 → 1.49 GB) | link speed ✓ |
| Home re-upload, unchanged | – | 0 bytes in 2.1 s | never resent ✓ |
| Onboarding to a working box, no repos | 11.8 s | 9.0 s (boot 3.4 · setup 2.3 · home 2.2); the one-Enter flow 15 s (`reports/experience/ui/onboarding.cast`) | reported |
| Onboarding with convergence (fixture: 14 kinds, a repo and a worktree; link wait, `verify --fix`) | – | 28.9–42.2 s end to end, of which the move 21–26 s (E2E 2026-10-24 21:54 · 22:03 · 22:12 · 22:21); last 26.8 s [30.4 s] | reported |
| Onboarding suna + platinum + company (`--secrets dev`, parity round 6) | – | 5 min 37 s end to end, every repo and worktree moved, verify 127/127 green (round 4: 1 min 56 s to the moved box, ~5 min with `verify --fix`) | reported |
| `devflow-kortix.sh --deep` on the migrated box (round 6) | – | 115 pass / 0 fail / 0 warn / 1 skip (round 4: ~64 min, 108/5/1/1) | – |
| Move suna (2,056 branches, 2,836 local-only commits) · platinum | 40.7 s failed · 8.2 s failed | 83.8 s ✓ · 14.7 s ✓, same HEAD and `git status` | reported |
| New window → prompt, running box | 6.8 s | 0.33–0.48 s cached, 0.55–0.68 s uncached (last 554 ms [598 ms]) | < 1 s ✓ |
| Keystroke echo p50 / p90 / p99 | 87 / 175 / 349 ms | 38–57 / 39–59 / 46–111 ms at a 53–62 ms region RTT (last p50 57 / p90 64 ms at 61 ms RTT [60 / 64 ms at 94 ms]) | RTT + 10 ms ✓ |
| Box port → `localhost` after listening | – | 0.22–0.48 s (last 0.27 s [0.30 s]) | < 1 s ✓ |
| Fast output → local scrollback | – | `seq 1 5000`: 5000 contiguous lines in 0.11 s | – |
| Start a stopped box · stop | 7.2 s (stop → start) | 2.5–3.9 s · 2.0–4.0 s (last 2.9 · 1.8 s [3.1 · 2.0 s]) | platform floor |
| Fork one box | 12.8 s | 5.3–9.1 s (source commit 0.6–4.9 s + boot 3.7 s); one run 27.1 s; last 8.5 s [5.4 s] | platform floor |
| Scale 3 · scale 5 (parallel) | 14.2 s · – | 6.2 s · 11.0 s (creates serialize per org) | reported |
| Resize 4c/8g → 8c/16g (stop, resize, start) | 5.9 s | 4.8–8.4 s (last 7.0 s [6.0 s]) | reported |
| `ptxp save` first · later · box from the reference | – | 8.1 s · 4.5 s · 4.1 s | reported |
| Home write → visible on another box (private mounts) | 6.2–8.5 s | 0.4–5.2 s (last 2.0 s [2.7 s]) | reported (instant with node share) |
| On the box: `git status` suna · platinum (Mac) | – | 59 ms (78) · 16 ms (56) | – |
| On the box: suna `pnpm install` cold · warm · no-op | – | 38.4 · 15.8 · 2.4 s | – |
| Binary size: darwin-arm64 · linux x86_64 · aarch64 (musl) | – | 6.0 · 7.7–7.9 · 6.6 MiB | < 16 MiB ✓ |

## Objects

| Object | Name | What it is |
|---|---|---|
| Home volume | `home` (per org, override with `PT_HOME_VOLUME`; on a box, box setup writes the one it mounts to `/etc/pt-experience/home`, so its context, `ptxp scale` and `/work`'s volume name follow that home, not the org's `home`) | `$HOME` of every box. Mounted with `share: "node"` and `share_fallback: "private"` (every PTXP node mount — create, attach, `/work`, fork re-attach, fresh remount — sends it: a mount that cannot be node-shared runs private rather than answering 409 `share_unavailable`; an API without the field ignores it) |
| Template | `pt-experience-<rev>` (`pt-experience-4`) | one per image rev ("The box image"): a template its boxes use cannot be rebuilt in place, so a new rev is a new name and older boxes keep theirs. The prototype's rev 1 is `pt-experience` |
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
  `/work/.cache`. With the shared `/work` (R27, "State model") `/work` is the
  workspace volume and `.cache`, `.data`, `.kortix` are links to
  `/var/cache/pt` and `/var/lib/pt/{data,kortix}` on each box's root disk.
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

Onboarding moves what the user already has: every kind it finds is on the
one plan, and the one Enter approves them all (`e` or a flag holds one back):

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
| `ptxp` (bare, interactive, no box yet) | onboarding: scan, plan, confirm, migrate, boot, install the hook |
| `ptxp` (a box exists) | status of your boxes, then "Open a terminal on main now?" |
| `ptxp up [name]` | create or start a box |
| `ptxp attach [name] [--tab id]` | terminal on the box, in the held session `tab-<id>`, starting in the box path of this directory |
| `ptxp fork [<from>] [<to>]` / `scale <n>` | more boxes on the same home (`fork` alone: the current box into the next free `<box>-N`) |
| `ptxp new [--from <box>] [--name <n>]` | a new box for this terminal (the next free `<box>-N`, from the saved machine, else a fork), then attach |
| `ptxp resize <name> --cpu --ram` | stop, resize, start (`--ram 16g`; a bare number up to 64 is GB) |
| `ptxp usage` | what boxes cost: this period, per box and kind, the run rate, the month |
| `ptxp move-secret` | one Keychain item or login-shell variable to the home volume |
| `ptxp skill install\|uninstall\|print` | the skill in `~/.claude/skills/ptxp` and `~/.agents/skills/ptxp` |
| `ptxp move <path> [--no-env-files]` | move a local repo onto a box (`--no-env-files` leaves ignored env files here) |
| `ptxp work [status]` | the org's node share, the workspace volume, each box's `/work`, worktree leases |
| `ptxp work share [--box b] [--dry-run]` | move a box's `/work` into the shared workspace once (needs node share) |
| `ptxp work leases` / `release [path]` / `localize [path]` | who holds which worktree; free one (on a box); a repo's build output on each box's disk |
| `ptxp hook install\|uninstall\|on\|off\|status` | the shell hook: new terminal windows in its folders open on the box |
| `ptxp hook add\|rm [path\|glob…]` / `list` | the hook's folders (`[hook] paths` in ptxp.toml; none = this folder) |
| `ptxp open` | the web surface |

## The shell hook

A block between `# >>> platinum experience >>>` and `# <<< platinum experience <<<`
at the top of `~/.zshrc` (a window that goes to the box skips the rest of the
local init), naming ptxp by its absolute path. It runs
`ptxp attach --from-hook --cwd "$PWD"` for an interactive top-level shell and
falls back to a local shell on any failure; it exits the window only when the
user ended the session (a box shell that ends at once, untouched, exits 3:
the window stays local). Installing replaces any earlier block wherever it
is (an older build appended one at the end, where an instant prompt, an
`exec tmux` or an early `return` in the user's init kept it from firing),
under any marker a build used; with `ZDOTDIR` set it goes to
`$ZDOTDIR/.zshrc` and a stale one in `~/.zshrc` is removed; for bash, an
existing `~/.bash_profile` / `~/.bash_login` gets it too (never created). It skips: non-interactive shells, `PT_LOCAL=1`, SSH
sessions, VS Code / Cursor / JetBrains terminals, tmux already inside, and
Claude Code / Codex subshells.

**Folders, not every window** (2026-11-04). It fires only when the new
shell's `$PWD` (zsh: also `${PWD:A}`) is under one of its folders, `[hook]
paths` in `~/.config/platinum/ptxp.toml`. Every ptxp change to it also
writes `~/.config/platinum/hook-paths` (`p <abs folder>` / `g <abs glob>`
per line, each also under its real path when a symlink is in it), which the
block reads with a `while read` loop: no fork, no process, no output for a
shell outside every folder. A folder matches itself and everything under
it; an entry with `*`, `?` or `[` is a shell `[[ == ]]` glob (`*` crosses
`/`) and also matches everything under what it matches. No folders (a fresh
install, which `install.sh` now runs `ptxp hook install` for): every shell
stays local. Onboarding and `ptxp move` add each moved repository's local
folder. `ptxp hook on|off` is the switch (`hook-off`); `install` keeps it.
An install from before (a block, no `[hook]`) gets `paths = []` at its first
ptxp command, with one line: never silently global. A new window on a busy box asks first whether
to open on another box or a new one (`new-window` policy, see Autopilot);
on a calm box it opens exactly as fast as without the question.

## The terminal

It must feel identical to a local terminal. `ptxp attach` speaks the raw
`/terminal` WebSocket (one hop of bytes) to `ptxp hold <session>` on the box: a
login shell on its own PTY, held by a small server (dtach style) that passes
the PTY's bytes untouched. Not tmux: tmux is a terminal emulator that redraws
its grid and drops frames when output outruns the client, so a burst never
reached the local scrollback.

- every byte lands in the local terminal's own scrollback, so trackpad scroll,
  search and selection work as locally; the program's own escapes (truecolor,
  OSC 52, titles, extended keys, the alternate screen of a full-screen app)
  reach the terminal as they are;
- the holder keeps the last 4 MiB with their offsets: a dropped connection
  resumes at the byte it lost; a burst is slowed (backpressure), never dropped;
- the PTY is sized with `stty` before the session starts and with `stty` on
  the holder client's tty on every SIGWINCH (it resizes the session's PTY):
  a resize never injects bytes;
- a blank window says `⬡ <box>…` after 250 ms, which the first output clears;
- closing the window ends its session; `--keep` and `ptxp tabs` /
  `attach --tab` reattach; a box that restarted under a window says so.

New windows connect to the box remembered in `~/.config/platinum/boxes.json`
without listing sandboxes; a stale entry costs one failed connect.

## The link: ports, and the box reaching this computer

One channel between this computer and each box, over what Platinum already
has: a **private preview** (token-gated, WebSocket pass-through) of the box's
link agent on port 47000. No new platform endpoint.

```text
Mac: ptxp link (daemon) ══ wss://47000-<sbx>.sbx.platinum.dev/… (private preview) ══▶ box: ptxp agent (dev, :47000)
       │ binds localhost:<port>       /mux         every forwarded connection as a stream on one WebSocket (2 kept open)
       │                              /tcp?port=N  raw TCP to 127.0.0.1:N, one WebSocket each (fallback; bytes untouched)
       │ answers box requests         /ports?v=2   listening ports, who holds them, the ephemeral range; ← the table
       │                              /link        the box → Mac request channel
       ▼                                                     ▲ unix socket /tmp/pt-link-1000.sock
     files, open URL, clipboard, notify, (exec)        ptxp local … · BROWSER=/usr/local/bin/pt-open (ptxp local open)
```

- **Ports** (as VS Code Remote): a port a box process listens on is bound on
  this computer at the same number, on 127.0.0.1 and ::1. `http://localhost:3000`
  printed in the box opens the real app, cookies, OAuth callbacks and HMR
  included. Ports below 1024, 22 and 47000 are not forwarded, and neither is
  ptxp's own listener on the box.
  - **1:1 first, and stable.** When this computer already uses the number
    (its own Postgres on 5432, its own Supabase on 54321–54324), the box's
    port gets the next free one (5432 → localhost:5433), and that choice is
    remembered per box and box port (`remembered` in the table file), so a
    reconnect or a restart lands on the same port, never a random other one.
    Every 5 s the daemon checks whether the number came free here; once it
    has, the port moves to 1:1 by itself (the 1:1 listeners are bound before
    the shifted ones go). `[ports] 5432 = 15432` in `~/.config/platinum/ptxp.toml`
    pins a port; `ignore = [9229]` never forwards one.
  - **No noise.** A port in the box's ephemeral range (its
    `ip_local_port_range`, which the agent sends) forwards only after it has
    listened for 3 s (test runners and language servers open and close those
    every second: the author's log had dozens forwarded and dropped within
    seconds); other ports after 1 s; dev ports 3000–9999 and pinned ports at
    once. A forwarded port that stops listening keeps its local port for 2 s,
    so a dev server restarting makes no new forward and no new notification.
  - **Visible.** The daemon keeps its table in `~/.config/platinum/link-<box>.json`
    (0600): per box port, the local address and (once a `HEAD /` through the
    tunnel answered `HTTP/`) its URL, the process on the box (from /proc,
    by socket inode), protocol, 1:1 / shifted / pinned, who holds the number
    here when shifted (`lsof` on macOS, /proc on Linux; another user's process
    is named as such, with the `sudo lsof` that names it), and since when.
    `ptxp ports [box] [--watch] [-o json]` prints it (no API call; `--watch`
    redraws in place), `ptxp status` adds a `ports main 3000 · 5432→5433`
    line per box, and the daemon pushes the table to the box over `/ports`:
    `ptxp local ports` there shows it, `ptxp local url <port>` prints the URL
    on this computer for a box port, and `/run/pt/context.md` lists the
    mapping for agents. `ptxp ports --take <port>` names what holds the port
    here, offers (y/N, never on its own) to stop a well-known dev service
    (`supabase stop --project-id …` for a Supabase CLI stack, `docker stop`
    for a container publishing it, `brew services stop <formula>`), then
    waits until the box's port is at its number.
  - **Apps that call ports by number.** For each HTTP port, the daemon reads
    the first page and up to four of its same-origin scripts once (2 MiB each
    at most) and collects every `localhost:N` / `127.0.0.1:N` in them. When
    one of those box ports is shifted here, the browser would reach this
    computer's own server on that number (the author's suna on :13000 calls
    `http://127.0.0.1:54321`, which the Mac's own Supabase answered):
    `ptxp ports` and a notification say so, with the holder and how to stop it.
  - **Notifications:** one per HTTP port that newly appears, several within
    2 s as one (`localhost:3000, :8008 ready`); none for non-HTTP or
    ephemeral ports (`notify = "all"|"http"|"none"` under `[ports]`). A shift
    says why (`box :5432 → localhost:5433 (this computer's postgres (pid 812)
    has 5432)`), and the return says `box :54321 now at localhost:54321`.
    With `terminal-notifier` installed, clicking one opens the URL (an
    osascript notification cannot carry a click).
  - Onboarding's plan lists the moved repos' dev ports (their Supabase
    config, compose `ports:`, `PORT=` in env examples) that a process here
    already holds: "will shift unless it is stopped". `ptxp verify` lists the
    same for the repos already moved (their files read on the box in one exec;
    `port_collisions` in `-o json`): a note, not a failure.
- **The mux.** Every forwarded connection rides one of two pre-warmed
  `/mux` WebSockets per box as a stream (frames `OPEN port`, `DATA`, `FIN`,
  `RST`, `WIN credit`, `BEAT`; 8 MiB in flight per stream and direction,
  credit returned as the receiver writes; OPEN, WIN and RST go ahead of
  queued data; a new connection goes to the connection with the least data
  queued). OPEN and the first bytes leave together, so a new connection's
  first answer takes about one round trip instead of the 4–5 a fresh
  WebSocket through the preview edge takes (TCP, TLS, upgrade, the box-side
  dial). The daemon pings every 5 s and redials a `/mux` with nothing for
  15 s, or whose agent stopped beating. An agent without `/mux` (404) or a
  mux that is down: one `/tcp` WebSocket per connection, as before
  (`PT_LINK_MUX=0` forces it). A burst of new connections reaches the box
  in microseconds, which floods a small listen backlog (Python's
  `http.server` has 5; a dropped SYN is retried by the kernel after 1 s, then
  3 s): the agent paces its connects by the listener's accept queue (room =
  backlog + 1 − queued, from inet_diag), at most 8 in flight per port, and
  waits up to 10 s for a connect that is not refused.
  Measured from the author's Mac to a box in eu-west (RTT 57 ms, live E2E
  `e2e-2026-10-26T14-12-42.md`): a new connection's first byte 59 ms (was
  231 ms per-connection; the preview edge itself, TLS included, 210 ms); 100
  connections at once p50 113 ms, max 124 ms (was 332 / 748 ms); a 50 MB
  download 1.6 MB/s, which is what the preview edge gives straight through a
  share link (1.6 MB/s); the per-connection path did not finish it in 180 s.
- **Share links.** `ptxp share <port> [box]` exposes a box port through
  Platinum's preview URLs: private by default (the link carries its token
  as `?t=`, 1 day; `--ttl 1h|7d`), `--public` only when asked (a warning:
  anyone with the URL reaches the dev server), `--copy` puts it on the
  clipboard, `--stop` unexposes the port (every token for it dies),
  `--list` shows the links this computer made (`~/.config/platinum/shares.json`,
  0600; `ptxp ports` shows a share column). On a box, `ptxp local share
  <port>` asks this computer over the link to mint a private one with its
  login (the box key never mints links; a box cannot ask for a public one;
  each is announced here). The preview proxy connects to the box's own
  address, so a dev server listening on 127.0.0.1 only would answer 502: the
  daemon sends the box its shared ports, and the agent relays each one whose
  server is on loopback only from the box's addresses to it (while the link
  runs; `ptxp share` says so when it does not).
- **The box reaches this computer** through `ptxp local`: `ls`, `cat`, `cp`
  (`mac:` paths both ways; over 4 MiB in chunks, so `/link` keeps answering
  during a copy), `open <url>`, `copy` / `paste` (clipboard; `pbcopy` /
  `pbpaste` on the box), `notify`, and `exec`, all on by default (founder,
  2026-11-04: "make sure all of this is allowed by default … for whatever
  computer is running the ptxp … out of box"). What is allowed is
  `~/.config/platinum/link.json`; absent, it is the default:
  `{ "files": ["~"], "write": true, "read_only": ["$TMPDIR"], "open": true, "clipboard": true, "paste": true, "paste_images": true, "exec": true, "localhost": true, "rev": 2 }` (a file without `localhost` has it on).
  `clipboard` is box → this computer (`copy`); `paste` (this computer's
  clipboard text read by a box) and `paste_images` (an image, as PNG) show a
  notification here on every read. `exec` runs `<login shell> -l -c <cmd>` (the
  account's shell, so Homebrew's and mise's PATH from its profile apply;
  `PT_LOCAL=1` keeps the window hook out) with the PATH of the user's
  interactive shell restored after the profile (asked once with `-i -l -c`,
  between markers so rc noise is ignored, cached and asked again when an rc
  file changes or after 10 min: tools set up in `.zshrc`, like bun, are
  found; `ptxp-link/src/shell.rs`) in the home (or `--cwd` under
  `files`). A current box streams it (`exec.stream`, `ptxp-link/src/stream.rs`):
  stdin in, stdout and stderr out as they come and apart, the exit code (128+n
  for a signal), Ctrl-C/SIGTERM/SIGHUP forwarded to its process group, `-t` a
  PTY here (raw keys, resizes), no time limit; at most 1 MiB unacknowledged
  per direction (a slow reader slows the command, memory stays flat). A
  `/link` that drops resumes every stream within 60 s (both sides resend what
  the other did not acknowledge); past that the box's caller fails in one line
  and this computer stops the command (2 min without its link, or 20 s after a
  new link that did not resume it). Closing the box's caller hangs up the
  command (SIGHUP, SIGKILL after 3 s); three Ctrl-C stop waiting at once. An
  older computer answers "does not know that request" and the box falls back
  to the buffered `exec` (14 min cap, no stdin). `ptxp local port <port>` puts
  this computer's `localhost:<port>` on the box's loopback (the same number
  when free, else another; kept in the agent until the box restarts): each
  connection is a `tcp.open` stream, refused while `localhost` is off
  (`ptxp link --deny-localhost`) or when the port is the box's own forwarded
  one; the first connection to each port is a log line (once per 10 min) and
  the first ever a notification. Each word of `ptxp local exec -- a 'b c'` is quoted as given; every command is one line in
  `link-<box>.log` (`NAME=value` words and secret-named flags elided; a box
  sends no environment), and the first one on a computer shows a
  notification saying so. The user's opt-outs are `--deny-exec`,
  `--deny-paste`, `--deny-paste-images`, `--deny-write`, `--deny-temp` and
  `--allow-files`; each flag is recorded in `chosen`. **Migration:** a file
  with `rev` below 2 (every file before 2026-11-04) is brought to the new
  defaults on read, in memory, for each setting not in `chosen`: `exec` and
  `paste` turn on (their `false` was the old default; a `--deny-exec` then
  wrote the same bytes, so the two cannot be told apart, and the founder's
  rule is new defaults for every computer), and a write list of exactly
  `~/Desktop`, `~/Downloads` (the old default) widens to all of `files`.
  What only a user could have written stays: fewer `files`, `write: false`,
  no `$TMPDIR`, `paste_images: false`, a narrower write list, every held-back
  file. The file is rewritten (at `rev` 2) only when the user next changes a
  setting, and a later default change never overrides a `chosen` setting. `read_only` roots are readable and never writable, whatever
  `write` says: `$TMPDIR` is this user's temp folder (`$TMPDIR`, else macOS's
  per-user `confstr` folder, `/var/folders/<..>/<..>/T`), where a screenshot
  dragged into a terminal lives (`…/T/TemporaryItems/NSIRD_screencaptureui_…/`);
  `--deny-temp` / `--allow-temp` toggle it, `--allow-files none` leaves it, and
  `ptxp link --status` lists each root as it resolves here. Paths are resolved and must stay under an allowed root
  (symlinks resolved). Whatever the policy says, this computer's Platinum login
  and link files, `~/.ssh`, the Keychains, other providers' logins, production
  env files, browsers' cookie and login stores and the `deny` list (what a move
  held back) are never read or written, and nothing that runs on its own is
  written: shell startup files (and `ZDOTDIR`), `~/.local/bin`, `~/bin`, this
  binary's folder, LaunchAgents, git config and any `.git` folder, agent
  configs (`~/.claude`, `~/.codex`, `~/.config/opencode`, `~/.pi`, `~/.agents`),
  editor configs (nvim, vim, VS Code and Cursor user settings, `.vscode`),
  tmux, cargo, mise, package-manager rc files, and in any folder `.envrc`,
  `package.json`, Makefiles, `node_modules/.bin`, hooks folders and `.command`
  files. A file a box writes is never executable here unless `exec` is on, and
  on macOS it carries the quarantine flag. `--allow-write` (anywhere under
  `files`) still means a box can change a repository's source, which runs the
  next time you build or test it here: it is code execution, by design.
- **`/mac`: this computer's files on the box, at its own paths.** A path the
  user pastes or drags into a box terminal works there as it is: `cat`,
  `sha256sum`, an agent's Read tool or an image viewer open
  `/var/folders/4b/…/T/TemporaryItems/NSIRD_screencaptureui_…/Screenshot ….png`
  or `/Users/<user>/Projects/x` directly. (The failure this fixes: a screenshot
  dragged into Claude Code on a box pasted that path and the agent could not
  read it.)
  - **The mount.** The box's link agent serves a FUSE filesystem at `/mac`
    (fuser, pure Rust, no libfuse: the musl build stays static; the guest
    kernel has `fuse` and `/dev/fuse` 0666, the image has no `fusermount3`).
    Mounting needs root: the agent (dev) runs `sudo -n ptxp macfs-mount /mac
    --send <socket>`, which opens `/dev/fuse`, mounts it `allow_other,
    default_permissions` (root and Docker reach it too, by mode bits) for uid
    1000, and hands the open device back over a unix socket (SCM_RIGHTS); the
    agent serves it as dev, never as root. A mount an exited agent left
    (`ENOTCONN`) is detached first. `/mac` lists only the way down to what the
    computer shares (`/mac/Users/<user>`, `/mac/private/var/folders/<..>/<..>/T`),
    plus `/mac/home` → the computer's home and `/mac/var` → `private/var`. A
    path outside every root is `EACCES` with one line in the agent's log
    (`/tmp/pt-link.log`, once a minute per path) and the daemon's.
  - **The same paths.** Box setup links `/Users` → `/mac/Users`,
    `/var/folders` and `/private/var/folders` → `/mac/private/var/folders`,
    each only where the box has nothing of its own (the mount helper re-creates
    them). `/tmp` is never mapped: the box's `/tmp` stays the box's. `$HOME` on
    the box stays `/home/dev`.
  - **Policy.** The computer decides every request with the same
    `allowed_path` as `ptxp local` (symlinks resolved, the never-reachable
    list, `deny`); `fs.lstat` checks the entry itself, so a symlink to
    outside shows as a link and reading through it is refused; a listing
    names a protected entry (`.ssh`, a login) without its size or times.
    Absolute symlink targets read back under `/mac` (`/etc/hosts` →
    `/mac/etc/hosts`), never the box's own file. Attributes show the
    computer's mode bits owned by dev, with the write bits cleared wherever the
    policy refuses writes (outside `write_files`, read-only roots), so a
    refused write is `EACCES` from the kernel at once. Writes (create, write,
    truncate, rename, unlink, mkdir, rmdir) land only where `write` and
    `write_files` allow; what runs code there (`package.json`, `.git`, rc
    files) is refused as for `ptxp local cp`.
  - **Data.** Attributes and listings are trusted 1 s; file data is fetched
    in 1 MiB blocks (`fs.pread`, answered as a binary frame on `/link`:
    `\0ptb · json length · JSON · bytes`, no base64, no 100 MB limit) with
    readahead growing to 8 blocks for a sequential reader, kept in a 192 MiB
    LRU on the box; a block from another version of the file (mtime or size
    changed) drops what was cached of it, and an open sees a changed file
    afresh (no `keep_cache`). File bytes queue behind every other message on
    the daemon's side, so a `stat` or a heartbeat never waits behind a read. A
    file opened for writing is spooled on the box (`/tmp/pt-macfs-1000`, 0700)
    and sent on close or fsync in 4 MiB `fs.write_at` chunks into a part file
    renamed into place there.
  - **A dead link never hangs a process.** Not linked: every request is
    `EIO` at once (`ls /mac` is empty). Every request has a deadline (10 s
    metadata, 20 s a block). The daemon sends `{"hb":"computer"}` on `/link`
    every 2 s; once the agent has seen one, 7 s without one fails every request
    at once, waiting ones included (a killed daemon behind a preview edge that
    keeps the socket open; WebSocket pings alone may be answered by the edge).
    The same rule covers `ptxp local` (a Ctrl+V never waits two minutes).
    Measured on a throwaway box (eu-west, from Belgrade): the first read after
    the daemon was SIGKILLed failed with EIO in 6.3 s, the next ones in 7 ms,
    nothing in D state; a 200 MB file streamed byte-exact in 25.9 s (7.7 MB/s,
    203 block fetches for 805 kernel reads). Live E2E R30 (12 rows,
    `e2e-2026-10-27T00-37-24.md`, run `mf-1f68`): the temp-folder screenshot
    and a Desktop PNG read at their exact paths (`/var/folders/…` and
    `/private/var/folders/…`), 200 MB byte-exact at 8.6 MB/s, a Desktop write
    landed, writes to the temp folder, a `package.json` and outside every
    root refused, `xclip`/`wl-paste` returned the PNG, the link killed → EIO
    in 4.8 s, back 2.5 s after the restart.
  - **Status and events.** `ptxp local fs status [-o json]`: mounted,
    connected, the roots (read/write, write only to …, read-only), per
    operation counts and p50/p99, bytes from the computer, served, written,
    the cache, the last error. Events: `macfs.read` per file read (ms waited,
    bytes, blocks fetched and cached), `macfs.write` per upload (ms, bytes),
    and per minute one `macfs.<op>` per operation (ms = p50, `n`, `errors`,
    `p99_ms`); never a path or a name.
  - **Agents know.** `/run/pt/context.md` says "paths from the user's computer
    work here as-is (/Users/…, /var/folders/… screenshots); /mac is the
    computer's filesystem" while `/mac` is mounted and linked, and while
    linked that every `ptxp local` command is on by default, to use without
    asking (a refusal means the user turned it off); the skill says how.
- **Clipboard images on a box.** Coding agents on Linux read a pasted image
  with `xclip`/`wl-paste` (Claude Code 2.1.310 runs `xclip -selection
  clipboard -t TARGETS -o | grep -E "image/(png|…)"`, then `xclip -selection
  clipboard -t image/png -o > file`, and `wl-paste -l` / `wl-paste --type
  image/png` after). Box setup writes `/usr/local/bin/{xclip,wl-paste,wl-copy}`
  as `exec ptxp local <tool> -- "$@"`; they answer from this computer's
  clipboard over the link (`clipboard.read`: `TARGETS`, text under `paste`,
  `image/png` under `paste_images` as a binary frame). On the Mac,
  `osascript -l JavaScript` reads `NSPasteboard` (PNG, or a TIFF-only board
  converted), nothing to install. Live: Ctrl+V in Claude Code on a box showed
  `[Image #1]`. Copying into the shims goes to this computer's clipboard as
  text (`clipboard`).
- **Upgrades.** The daemon records its build (version, binary path, size,
  mtime) beside its pidfile; `ptxp`, `attach`, the hook and onboarding replace
  a daemon of another build (or one from before builds were recorded), and a
  daemon whose binary changed on disk re-executes itself within 30 s. `ptxp
  doctor` reports `Link on this computer`, `Shell hook` and `Skill on this
  computer` (an older build's block or skill copies), which bare `ptxp` and
  `attach` repair on their own; `ptxp on the box` compares the box's binary
  with this computer's build by sha256, so box setup brings an old one current.
- **Signing out** (`ptxp logout`) stops every link daemon; `--everywhere`
  revokes this user's live box keys through the api-keys list (the key each
  of their homes holds, whichever computer minted it, and this computer's
  leftover `ptxp box (<host>)` keys; the listing is the org's, so another
  member's are never touched), and removes a home's copy only once its key
  no longer works. A box
  key whose revoke failed during a renewal is retried on the next one.
- **Trust:** the preview token gates the internet side; a per-link secret
  (sent through the sandbox files API, moved into place as
  `/run/pt-link/secrets/<computer id>`, root:dev 0640, one per linked
  computer so two never lock each other out; it rides as the WebSocket
  subprotocol `ptxp-link.<secret>` because the preview proxy forwards only an
  allowlist of headers on the WS path) is required on every link-agent
  request; on the box, only local processes reach the unix socket (0600, dev).
- `ptxp attach` starts the daemon (one per box, pidfile in
  `~/.config/platinum/link-<box>.pid`) when it is not running, and onboarding
  starts it at the end. It starts the link agent on the box when it is not
  answering.
- **Terminals over the link.** The agent serves `/pty?cols=&rows=` (a shell
  on a fresh PTY as dev, same contract as `/terminal`); the daemon serves it
  on `ws://127.0.0.1:<port>/pty` with a bearer from the 0600
  `~/.config/platinum/link-<box>.term`, dialling the agent before it answers
  the upgrade and refusing it unless the box's shell sent data first.
  `ptxp attach` races it with `/terminal`: the route that echoed faster on
  this box before (`attach.echo`, kept per box in
  `~/.config/platinum/term-paths.json`) starts first, the other joins after
  400 ms or a failure, and the first open socket wins (`PT_LINK_TERM=0`
  skips the link); a route never measured, or a loser measured over a day
  ago, leads one window. Neither route is a hop shorter: the private
  preview reaches the region's preview edge directly (DNS only), whose Caddy
  hands it to the API's preview proxy and the host's edge, while
  `/terminal` goes through the API's Cloudflare edge, whose backbone can
  beat the public route (from Belgrade: `/terminal` 38 ms, the link 55 ms,
  region RTT 53 ms).
- **Ports** are the box's TCP listeners from NETLINK_SOCK_DIAG (listeners
  only, with each socket's inode; /proc/net/tcp is the fallback), every
  100 ms, off the runtime; the process behind a new socket is found once by
  its inode in `/proc/<pid>/fd` (dev's processes); a forwarded connection
  tries loopback first.
- **Liveness.** Terminals and tunnels over the link ping upstream every 20 s.
  The agent sends `{"hb":"<boot id>"}` every 15 s on `/ports`
  and `/link`; no heartbeat for 45 s (pings alone are not enough: the edge
  answers them for a box that restarted) and the daemon redials; a
  connection the edge opens and closes (1011 "upstream error") without a
  word from the agent counts as a failure, and two prepare the link again.
  `ptxp resize`, `up`, `save` (first) and `restore` restart a running daemon,
  and a daemon whose sandbox is gone follows the box's name to its new one.
- **Events:** `link.prepare` (phases `agent`, `preview`) per prepare,
  `port.forward` (attrs `port`, `remapped`) per port bound here; on a box,
  `macfs.read`, `macfs.write` and `macfs.<op>` (above).
- **The web app** (`/ptxp/app`, Ports panel): the exec that lists the box's
  listeners also asks the box's agent for the table the computer pushed
  (`ptxp local ports -o json`), so each port shows `your computer:
  localhost:5433 (shifted)` with the reason. No server-side store: the
  table lives on the computer and the box only; a box with no computer
  linked shows the listeners alone.

## Web

`platinum.dev/ptxp/app` (`/experience` redirects there): the user's boxes, the home volume as a desktop
(Desktop first, then the rest of home), terminals per box (the Tabs terminal),
and the onboarding state from `/.pt/manifest.json`.

## Plan and status

As of `21fd8dda2` (`fix(ptxp): volume-computer integration`, 2026-10-26).
Evidence paths are under `reports/experience/`. "E2E" is the live suite
against production with a fixture home (`PTXP_BIN=ptxp/target/release/ptxp`).

**Latest full run: `e2e-2026-10-26T19-31-59.md` on `21fd8dda2`: 293 passed,
0 failed**, 1 skipped (warm-CDN install), 842 s, run `vc-int16`, with the new
rows for the stale-mount guard (R4, 9), autopilot (R24, 9) and the
distributed context and skill installs (R25, 19). `cargo test --workspace`
570/0, clippy `-D warnings` clean, Linux musl x86_64 9,978 KiB and aarch64
8,198 KiB. It found and fixed: onboarding releasing its home hold while the
mount was still behind (the Codex pointer block then replaced a user's
`~/.codex/AGENTS.md` at merge); a box on a non-`home` home listing the wrong
boxes; scaled/forked boxes never starting `ptxp agent`; the box link agent
unable to restart (root-owned `/tmp/pt-link.log`); repo transfer racing
`.pt-repl.*.tmp` files. Platform: the data-loss and stuck-writes fixes are on
`fix/vol-stale-mount-merge` (Known issues), not complete, not deployed.
Shared `/work` is built behind node share (`90f953cde`, "State model"), off
in production. Earlier runs, for history:

- `e2e-2026-10-24T23-34-39.md` on `2dc101fda` (the lost-SYN redial fix):
  **237 passed, 0 failed**, 1 skipped (R15 warm-CDN install), 493 s, run
  `2mpk1b3a`. R9 `[::1]` passed in 260 ms.
- `e2e-2026-10-25T00-57-53.md` on `7c97d00e7` (adds only the `ptxp-move`
  detached-worktree bundle fix): **236 passed, 1 failed**, 1 skipped, 587 s,
  run `zmu0c5dc`. The failure is R29 "verify --fix: every non-repo check
  passes": `Docker: dockerd is not running` after the repair (see Known
  issues). The same row failed once before (`e2e-2026-10-24T22-03-29.md`):
  2 of the last 12 full runs, every time after R6's stop/start.

Kortix parity is round 6 on `7c97d00e7` (`ptxp-devflow-kortix.md`):
**115 pass, 0 fail, 0 warn, 1 skip**.

**v1 done criterion** (criterion 1 now met again on `21fd8dda2`, 293/0, R29
Docker repair green in that run; it stays to watch, 2 of 12 earlier runs). The criterion has
three parts:

1. Live E2E green: **met on `2dc101fda` (237/0), not on the final tree**
   (236/1, the Docker repair below). It needs the Docker repair fixed, then
   one green full run.
2. `devflow-kortix.sh` passes every check for suna, platinum and company
   on a box migrated with dev-lane secrets: **met**. Round 6: a fresh
   onboard of all three with `--secrets dev` exited 0 in 5 min 37 s and its
   verify found all 127 checks green; `devflow-kortix.sh --deep` 115 pass,
   0 fail, 0 warn, 1 skip (B04, the optional stripe CLI). Per repo: base
   22/0, suna 49/0, platinum 35/0, company 9/0 (C04 as parity with the Mac
   at company `15d434134`: the same four suites fail on both, 739/7).
3. `ptxp` installed on the author's computer: **met**. `~/.local/bin/ptxp`
   is a real 0.1.0 binary (Mach-O arm64, identical to
   `ptxp/dist/ptxp-aarch64-apple-darwin`), installed by
   `sh ptxp/install.sh --force` from a local release
   (`PTXP_DOWNLOAD_BASE=file://…` with the archive and `SHA256SUMS`,
   checksum verified). The author's link daemon re-executed itself on the
   new build within 30 s (its build record now names `~/.local/bin/ptxp`).

| # | Requirement | Scope | Status | Evidence |
|---|---|---|---|---|
| R1 | One-step migration | v1 | met | E2E R1 (6); `ui/onboarding.cast`: bare `ptxp` → Enter → working box in 15 s (recorded before convergence; re-record on the final binary); every choice has a flag |
| R2 | Everything moves | v1 | partial | E2E R2 (32): 14 kinds arrive 0600, byte-for-byte, paths rewritten. Fixture credentials are fake; live only gh and git (parity, `--only gh,git`). Claude, Codex, opencode, pi, AWS, gcloud, npm, Vercel, Cloudflare and Supabase working on a box are not proven |
| R3 | Repos with their state | v1 | met | `benchmark.md`: suna 83.8 s and platinum 14.7 s, same HEAD and `git status`; E2E R3 (5) incl. worktrees; parity round 4 moved all three repos first try; worktrees move by default (`--no-worktrees`) |
| R4 | One identity across N boxes | v1 (private mounts) | met | E2E R4 (3): home write visible on another box in 1.7 s; a login on one box used on another. Stale-mount guard (9, `21fd8dda2`): 24 API uploads under an open shell, `verify` sees the mount behind, `--fix` refreshes it, all 24 seen and kept, a `mount.fresh` event. Platform fix: Known issues |
| R5 | Fork, scale, resize | v1 | partial | E2E R5 (9): fork carries `/work`, packages, home and metadata; scale 2; resize. Largest scale run is 5 (`perf.md`), not 30+. Fork took 27.1 s in the last run (5.3–9.1 s before) |
| R6 | Crash-safe machine | v1 | partial | E2E R6 (4): a package survives stop/start and fork. Host loss and `ptxp image --rebuild` not exercised |
| R7 | Preinstalled | v1 | met | E2E R7 (14), `ptxp doctor` |
| R8 | Terminals on the box, feel local | v1 | met | E2E R8 (13): scrollback, resize, reconnect, hook for zsh/bash/ZDOTDIR + uninstall; echo p50 64 ms / p90 66 ms (RTT 105 ms) |
| R9 | Ports like VS Code Remote | v1 | met | E2E R9 6/6 in both full runs after the lost-SYN redial fix (`[::1]` 260 ms) and in 10 of 10 R9-only runs: `Host: localhost:P`, `[::1]`, WebSocket/HMR, new port, notification. Port on `localhost` in 0.26–0.39 s. Ports you can see (table, 1:1 first, stable shifts, no ephemeral noise, the mux, share links): R9-only run `e2e-2026-10-26T14-12-42.md` 31/0 |
| R10 | The box reaches the computer | v1 | met | E2E R10 (14): `local cp` both ways, `open`, `BROWSER`, clipboard (paste on by default since 2026-11-04), symlink-escape and denylist refusals |
| R11 | Web (without Metrics) | v1; Metrics v1.1 | partial | `apps/web/app/ptxp/` (public page, `/ptxp/app`, `/ptxp/releases`); Metrics behind `NEXT_PUBLIC_PTXP_METRICS`; typecheck, lint (0 errors, 33 warnings) and `next build` pass on `c66e080bc`. Not deployed; signed-in app screenshots predate the review fixes |
| R12 | One skill | v1 | met | E2E R12 (34); `cargo test` `skill::the_skill_and_prompt_name_only_commands_that_exist` |
| R13 | Proven | v1 | partial | E2E 237/0 on `2dc101fda`, 236/1 on `7c97d00e7` (R29 Docker repair); `benchmark.md` 42/42; parity round 6 115/0 |
| R14 | Beautiful | v1 | met | `ui/*.cast` (install, onboarding, plan, attach, status, doctor, scale, components); installer frames equal `brand::installer_frames` (test) |
| R15 | Fast | v1 (measured) | partial | every measured budget met in both last E2E runs (see Measured); warm-CDN install not measured (`/ptxp/releases` not live; local release 0.43–0.59 s); onboarding with convergence 29–42 s on the fixture, ~5 min for the kortix repos |
| R16 | Measured from the client | v1 (events + `bench --suite quick`); loop v1.1 | met | E2E R16 (17): scrubbed events, `ptxp bench --suite quick`; `loop.sh` seeded `trend.md` |
| R17 | Login and configuration | v1 | met | E2E R17 (7): `--token -`, lanes, config, whoami, logout revokes; loopback `/cli-auth` and `--no-browser` unit-tested only |
| R18 | Resize | v1 fast restart; live v1.1 | v1 met | E2E R18 (6): stop-resize-start 6.2 s, sessions, link and ports back by themselves; live CPU/RAM on `feat/live-resize` (not deployed, not host-validated) |
| R19 | Machine as a reference | v1 | met | E2E R19 (9): save, list, scale from the reference, restore |
| R20 | The right Linux | v1 | met | template `pt-experience-4`; docker, `unshare -Ur`, bwrap, Playwright Chromium on a live box. Shift+Enter into Claude Code in a real window unverified |
| R21 | Swarm benchmarks | v1.1 | not started | – |
| R22 | The author's dev flow, 100% | v1 | met | parity round 6 (`devflow-kortix.sh --deep`, fresh onboard with `--secrets dev`): base 22/0 (1 skip: optional stripe CLI), suna 49/0, platinum 35/0, company 9/0 (C04 as parity with the Mac); 115 pass, 0 fail, 0 warn |
| R23 | Everything moves, knowingly | v1 | met | E2E R23 (9) incl. a held-back file denied over the link; parity B12, S06, P04: no prod key, prod profile or Armor token on the box under `--secrets dev` |
| R24 | Autopilot | v1.1 (scaling built) | partial | demand-driven scaling and idle stop built and live (E2E R24 9/0 on `21fd8dda2`: policy, status, `scale --for-agent` from a box over the link, ask before adding spend); grow/shrink in place needs `feat/live-resize` deployed |
| R25 | One skill everywhere | v1 | met | E2E R25 (19, `21fd8dda2`): distributed context on each box (own agents, other boxes, state model, where work runs, no secrets), skill installs per agent/project/worktree |
| R26 | Start where you are | v1 | met | E2E R26 (7): the first window opens in the start repo's `/work` path |
| R27 | One shared `/work` | v1.1 | built, off | `90f953cde`: mount, local caches, leases, `ptxp work share` migration; live fallback proven (`flag_off` → detached, own `/work` kept, swap undone in 3.2 s); the node-shared path itself unit-tested only; needs node share for the org |
| R28 | Fat machines, pay for use | v1 | met | E2E R28 (8): `ptxp usage` equals `/v1/billing/usage`, default 16c/32g, idle stop, `scale` cost and spend-limit refusal. "Idle costs storage only" shown by the auto-stop setting, not a bill |
| R29 | Onboarding converges | v1 | partial | kortix round 6: onboarding's verify found all 127 checks green. E2E R29: converge result in onboarding's JSON, exit 4 with `user_actions`, `verify --fix` repairs a broken shim; the Docker repair cannot keep dockerd running (2 of 12 runs, Known issues) |

Integration of the v1 tracks (migration secrets, image rev 4, skill/hook/context,
usage/sizing), 2026-10-24: template `pt-experience-4` rebuilt from the final
`setup.sh` (26 min 18 s); live smoke `e2e-2026-10-24T15-27-47.md` (R0 R1 R2 R3
R7 R8 R9 R10 R12 R26 R28: 120 passed, 0 failed; box `e2e-int8fd0`, deleted).
The full suite was not re-run on this commit.

| Piece | Status |
|---|---|
| `ptxp` (Rust) | built; `cargo test --workspace` and clippy green; darwin + static musl binaries under 16 MiB; no release tag yet |
| TS prototype (`packages/cli/src/commands/box/`) | superseded; removed after the first `ptxp` release |
| API `fix/root-fork-carries-mounts` · host `fix/root-volume-boot-env` · `feat/live-resize` | local branches, not pushed or deployed; ptxp works around the first two |
| `fix/vol-stale-mount-merge` (stale-mount data loss, stuck writes) | local (`8d3dbf096` fix, `6e74f5049` two failing gap tests); review: closes the named-base hole, not the start-dispatch and removed-copies paths; needs those closed, the read-only production check, then CP + host-agent rollout |
| `/ptxp/releases` on the web | built; needs `PTXP_RELEASES_GITHUB_TOKEN` on the web deployment (production config) |
| Node share for the org in production | needs the author's go-ahead (production config) |
| The author's real move (all credentials, suna + platinum + company) | the author's own, on box `main` (volume `home`); not touched or checked by the agents. Its link daemon now runs the installed 0.1.0 build (it re-executed itself when `~/.local/bin/ptxp` changed) |
| Kortix parity | done: round 6 115/0 on `7c97d00e7`; box `kortix-v1` and volume `home-kortix-v1` (and its `-machine`/`-metrics` names) deleted, its box key revoked |
| Copied install on the author's computer | done 2026-10-25 (0.1.0 from a local release of `ptxp/dist`); the hook was not reinstalled: its block already names `~/.local/bin/ptxp`, and a plain `ptxp`, `ptxp attach` or `ptxp verify --fix` rewrites it if this build's block differs |
