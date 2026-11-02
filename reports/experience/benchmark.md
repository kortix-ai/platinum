# ptxp kortix benchmark, 2026-10-24

The author's two kortix repos moved onto a test box with the Rust binary
(`ptxp 0.1.0`), then the dev loop and the platform timed on that box.
Production (`api.platinum.dev` at `c05ecfb57f9c`, eu-west), from the author's
MacBook Pro in Belgrade (box host 58 ms TCP, API edge 9 ms). Box `bench`
4c/8g on the test home `home-bench`, carrying only gh + git (no agents, no
env files: `ptxp move --no-env-files`). The repos are read-only inputs.

Reproduce: `bun verify/experience/bench.ts` (defaults: suna + platinum,
`home-bench`, box `bench`, `--only gh,git`, 4c/8g, scale 3, 200 keys).
It drives `PTXP_BIN` with a fixture HOME (copies of `~/.gitconfig` and the
global git ignores), the gh token as `GH_TOKEN` and a run key as
`PLATINUM_API_KEY` in its environment, never argv; it deletes the old box and
home first (cold onboarding), checks HEAD and `git status` against the Mac,
deletes its forks, revokes its keys and leaves `bench` stopped.

Runs: `kortix-2026-10-24T11-09-05.{md,json,events.jsonl}` (the table below,
42/42 green) and `kortix-2026-10-24T10-48-03.*` (before the move fixes below).
The TypeScript prototype's run 4: `bench-run4-2026-10-24.md`.

## Latest vs run 4 of the TypeScript prototype

| Step | Run 4 (TS) | ptxp (Rust) | |
|---|---:|---:|---|
| Onboarding, no repos (home volume, image, key, home upload, boot, setup) | 11.8 s | 9.0 s | boot 3.4 · setup 2.3 · home 2.2 |
| Move suna (2,056 branches, 2,836 local-only commits, 12 untracked) | 40.7 s, **failed** (exit 1) | 83.8 s ✓ | was 141 s on the same binary before this pass |
| Move platinum | 8.2 s, **failed** (exit 1) | 14.7 s ✓ | |
| Same HEAD and `git status` as the Mac | – | ✓ both | no env file on the box |
| suna `git status` (box · Mac) | – | 59 ms · 78 ms | |
| platinum `git status` (box · Mac) | – | 16 ms · 56 ms | |
| suna `pnpm install` cold · warm cache · no-op | – | 38.4 s · 15.8 s · 2.4 s | |
| platinum `bun install` (root, sdk-ts + build, mcp, cli) cold · warm · no-op | – | 2.7 s · 2.1 s · 1.6 s | |
| platinum `packages/cli` typecheck (`tsc --noEmit`) | – | 2.3 s (2.2 s again) | |
| `claude --version` · `codex --version` · `gh auth status` | not measured | 94 ms · 105 ms · 319 ms | gh works with the moved login |
| New window → prompt, first · cached (`ptxp attach`, harness wall) | 6.8 s (attach → shell) | 695 ms · 577–607 ms | the binary's own `attach.prompt`: 307–323 ms |
| Keystroke echo p50 / p90 / p99 | 87 / 175 / 349 ms (n 40) | 57 / 59 / 74 ms (n 200) | region TCP RTT 58 ms |
| Fork (box with both repos on `/work`) | 12.8 s | 9.1 s | commit 4.5 s + boot 3.7 s (5.2 s when the disk was quiet) |
| Home write on one box → visible on another (guest clocks) | 6.2 s | 0.5 s | 0.4–5.2 s over three runs: private mounts, no node share |
| Scale 3 (parallel, from the box) | 14.2 s | 6.2 s | per box 3.9–5.3 s |
| Resize 4c/8g → 8c/16g (stop, resize, start) | 5.9 s | 8.4 s | not live: stop 4.2 · resize 0.3 · start 3.1 |
| Stop | (in stop → start) | 12.8 s | 2.0–2.3 s in the two earlier runs |
| Start a stopped box | 7.2 s (stop → start) | 3.9 s | accept 0.9 · running 2.2 |

## What this pass fixed (found by the benchmark)

- **Branches lost on a move.** suna has 1,640 remote-tracking refs, dozens
  for branches since deleted on GitHub. The bundle excluded everything
  reachable from them, the box's fresh clone does not have them, so 25 local
  branches were "skipped" on the box. The bundle now excludes what
  `git ls-remote` says the clone will get (fallback: the local refs).
  Test: `a_branch_deleted_on_the_remote_still_moves`.
- **Clone in parallel.** The box clones while the Mac packs and uploads
  (`preclone_script`, into a side directory so a cut-short clone is never
  taken for the repo). suna 141 s → 84 s.
- **Ref restore in one batch.** 2,056 branches took 23 s of per-ref git
  processes and the cleanup 5 s more; now one `cat-file --batch-check`, one
  `update-ref --stdin`, one config append: 0.2 s.
- **A revoked box key was kept.** Onboarding saw a key on the home and said
  "already there" though it had been revoked; it is now checked against
  `/v1/auth/api-keys` and minted again.
- `ptxp move --no-env-files` (for a box without secrets, like this one).

## Top 3 bottlenecks

1. **Cloning suna on the box: 52–58 s, now the move's critical path**
   (739 MB of history from GitHub at ~13 MB/s; the Mac's pack + upload,
   ~30 s, runs beside it). A blobless clone (`--filter=blob:none`) takes
   4.7 s + 13.3 s for the checkout's blobs. Next: try it with the bundle
   (thin-pack deltas against lazily fetched blobs may each be a round trip),
   or keep a per-org mirror of each remote on a volume and fork it (blocks
   shared, sub-second), refreshed with `git fetch` on the box.
2. **suna's local state: 96 MB bundle, 10 s to pack, 20 s to upload, 17 s to
   apply** (2,056 local branches; the upload runs at the line's ~5 MB/s).
   Next: one bundle per branch group cached by tip sha on the home volume
   (unchanged branches are never re-sent, the block store already dedups),
   and offer `--branches recent` (the last N days) as the default for
   repos with > 200 branches.
3. **Cold dependency install: suna `pnpm install` 38 s cold, 16 s with a
   warm store.** Every new box (not forks) starts with an empty store. Next:
   keep the pnpm store and bun cache on a per-org cache volume (or in the
   saved machine, `ptxp save`) so a new box installs at the warm-cache number,
   and measure the shared-workspace layouts (`ptxp bench --suite workspace`).

Also seen: a fork's time is dominated by committing the source's disk
(0.6 s quiet, 4.5–4.9 s right after installs); `stop` once took 12.8 s
against 2.0–2.3 s; home visibility without node share varies 0.4–5.2 s; a
window's harness wall (0.6–0.7 s) is twice the binary's `attach.prompt`
(0.3 s): process start and the PTY, worth a look against the < 1 s budget.
