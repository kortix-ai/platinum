# ptxp performance, local and live (2026-10-24)

The Rust binary (`ptxp 0.1.0`, release profile) on the author's MacBook Pro
(Apple silicon, macOS), against production (`api.platinum.dev`, eu-west,
API `cd911ea52c73`). Live rows ran on test resources only (`e2e-ptxp*`
boxes on `home-e2e-ptxp*` volumes, `bench-*` on `home-bench`), all deleted
afterwards. The spec's budget is in the second column.

## Local

| Step | Budget | Measured | How |
|---|---|---|---|
| cold start → first output, `ptxp --version` | < 15 ms | p50 2.8 ms, p90 3.7 ms | spawn → first byte, n=40 (`/bin/echo` is 1.9 ms) |
| `ptxp --help`, `version`, `hook status`, `config get` | < 15 ms | p50 2.8–3.0 ms | same |
| `ptxp status` (not signed in, error path) | < 15 ms | p50 3.5 ms | same |
| bare `ptxp` → first frame of the splash | < 15 ms | 78 ms incl. the Python pty launcher (~21 ms) and the first frame | pty driver |
| `ptxp scan` of the real home (read-only, no values read) | < 1 s | 74 ms warm (18,182 files, 10.8 GB at 30 days; 20,078 files with `--history all`: 118 ms); 1.48 s the very first run (cold page cache) | 5 runs, `PTXP_TELEMETRY=0` |
| macOS arm64 binary | – | 5.4 MiB | `ptxp/build.sh native` |
| linux x86_64 musl (what ships to boxes: hosts are `x86_64`) | < 16 MiB | 6.8 MiB | `ptxp/build.sh x86_64`: 1 m 16 s with the new arm64-native cross build (13 m 42 s emulated before) |
| linux aarch64 musl | < 16 MiB | 5.6 MiB | `ptxp/build.sh aarch64` |

## Live (through the binary)

| Step | Budget | Measured |
|---|---|---|
| `ptxp up` new box (create + setup, binary upload 6.8 MB) | platform floor | 7.0 s; rev-3 image 9.0 s |
| `ptxp up` of a running box (setup in one round trip when current) | – | 0.47–0.66 s |
| box setup with this build already there | – | 215–467 ms (one exec + one managed-process start) |
| `ptxp onboard --yes` (git + shell, one repo with a local commit, a diff, untracked and env files; box already up) | reported | 10 s total: home 1.8 s, box key 2.9 s, repo 5.5 s, re-key 0.2 s |
| new window → prompt, warm (`attach` in a pty, launcher included) | < 1 s | 0.61–0.76 s; first ever on a fresh box 1.6 s (rev 1), 3.4 s (rev 3) |
| keystroke echo | RTT + ≤ 10 ms | p50 ~41 ms, p90 ~120 ms (n=10 × 5 sessions; RTT ~38 ms) |
| a box port → reachable on localhost | < 1 s | 0.56 s from `python3 -m http.server` starting; bench `port` 1.0 s (listen 735 ms + forward 273 ms) |
| `ptxp fork` | platform floor | 3.8 s (12.8 s in the TS prototype's runs) |
| `ptxp scale 2` from the saved machine | – | 4.7 s wall (3.4 s, 4.0 s per box) |
| `ptxp resize` 4c/8g → 6c/12g (stop, resize, start, setup, tmux session reopened) | – | 5.9–6.8 s |
| `ptxp save` first (box moved onto the machine volume) / later | – | 12.3 s / 4.6 s |
| `ptxp restore v1` (stop, restore, start, setup) | – | 6.5 s |
| `ptxp doctor` (all checks in one exec + the localhost port proof) | – | 1.2–1.4 s |
| `ptxp image --rebuild` (rev 3, Ubuntu 26.04) | ~5–6 min | 4 m 37 s |

`ptxp bench --suite quick --boxes 2` (run `d473`): every step green.
spawn 5.1 / 5.4 s, attach 1.6 s (connect 206 ms, first byte 33 ms), echo
37 ms, port 1.0 s, fork 6.6 s, home visible on the other box 1.8 s (private
mounts), stop 1.8 s, start 2.4 s, 16 MiB upload 3.1 s cold / 0.98 s warm (0
blocks sent).

## Verified on the rev 3 image (Ubuntu 26.04.1)

Boots under pt-init; `dev` is uid 1000 (in `docker`); GNU coreutils 9.7;
tmux 3.6; node 24; claude, codex, opencode, pi, gh, aws, rustc, go, bun, uv on
PATH; `unshare -Ur true` as dev; `docker run hello-world` with the dockerd box
setup starts. Shift+Enter in Claude Code was not checked (needs a person at
the keyboard).
