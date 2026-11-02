# ptxp performance pass against the budget (R15), 2026-10-24

Every row of the spec's performance budget (docs/internal/ptxp.md
"Performance budget") measured live with the release binary, before and after
this pass, through `ptxp bench` and `ptxp metrics`. Production
(`api.platinum.dev`, API `c05ecfb57f9c`, region eu-west), from the author's
MacBook Pro on a home line in Belgrade: Cloudflare PoP 8–10 ms away, the
region 50–59 ms away, uplink 3.9–7.6 MB/s on one connection (Cloudflare's
speed test), downlink 4.3 MB/s. Fixture HOME (fake credentials, 20,010 files,
2.2 GB: 19,960 session/config files of 0.5–16 KiB, 40 files of 50 MiB, half
JSONL text, half random), fresh content per upload run so every block is new
to the org. Test resources only (`perf-*` / `bench-*` boxes, `home-perf-*`,
`home-bench`), all deleted.

Runs (reports in `reports/experience/perf/`, the loop's in `loop/`):

| Run | Binary | Suite | Report |
|---|---|---|---|
| `25d1` | before (HEAD `fb2405559` + the new instruments) | full, 2 boxes, scale 5, `--upload-home` | `perf/bench-2026-10-24T09-50-24.md` |
| `148d` | before | home (scan, uploads), fresh fixture | `perf/bench-2026-10-24T10-08-10.md` |
| `5b9d` | after | full, 2 boxes, scale 5, `--upload-home`, fresh fixture | `perf/bench-2026-10-24T10-16-54.md` |
| `7639` | after (with the lookup fix) | quick, `verify/experience/loop.sh --once --lanes prod` | `bench-2026-10-24T10-24-54.md`, `trend.md` |

## Budget vs measured

| Step | Budget | Before | After | |
|---|---|---|---|---|
| cold start → first output | < 15 ms | 2.6 ms `--version` · 3.5 ms bare `ptxp` on a tty (n=20–40; `/bin/echo` 1.5 ms) | same | ✓ |
| install from a release | < 5 s warm CDN | 0.43–0.59 s (local release over HTTP, `curl … \| sh`, tty and pipe) | same | ✓ ¹ |
| `ptxp scan`, 20k-file home | < 1 s | 46–50 ms warm, 0.23 s first (CLI); 133–194 ms in the bench | same | ✓ |
| home upload, cold | link speed | 2.24 GB in 398 s: 5.4 MiB/s, every byte raw | 306 s: 7.0 MiB/s of files, 4.6 MiB/s on the wire (1.49 GB) | ✓ |
| home upload, unchanged | never resent | 0 bytes, but 35.0 s (plan 4.4 s, commit 29.9 s) | 0 bytes in 2.1 s (one listing; no plan, no commit) | ✓ |
| new window → prompt, cached | < 1 s | 0.38–0.42 s | 0.33–0.48 s | ✓ |
| new window → prompt, uncached | < 1 s | 0.74–0.89 s | 0.55–0.61 s (2.8–9.1 s with stale cache entries before the lookup fix) | ✓ |
| keystroke echo through `ptxp attach`, 200 keys | RTT + ≤ 10 ms | p50 54.5 · p90 71.7 · p99 198 ms (the link; region RTT 59 ms) | p50 37.7–39.5 · p90 39.1–57.1 · p99 45.8–111 ms (the faster route, `/terminal`; RTT through the edge 43–48 ms) | ✓ |
| box port → `localhost` | < 1 s after listening | 0.61 s (`forward`); 1.18 s in a run that hit the flap (#2) | 0.46–0.48 s (bound 0.21 + first byte 0.25–0.26) | ✓ |
| fork | platform floor | 4.7 s (setup 0.18 s) | 5.3–6.8 s (setup 0.22–0.38 s) | platform |
| start a stopped box | platform floor | 2.7 s (first exec 63 ms) | 2.5–2.7 s | platform |
| scale 5 from the reference, wall | – | 7.9 s | 11.0 s | platform ² |
| resize 4c/8g → 8c/16g (stop, resize, start) | – | 5.7 s | 4.8 s | platform |
| `ptxp save`, first · later | – | 13.2 s · 4.2 s | 8.1 s · 4.5 s | ✓ |
| box from the reference | – | 3.5 s | 4.1 s | platform |
| new box (spawn) | platform floor | 7.2–7.5 s (setup 3.2–4.4 s) | 5.3–6.9 s (setup 1.4–2.4 s) | ✓ |
| home write → visible on another box | reported (no node share) | 1.1 s | 2.6–3.2 s | platform |

¹ No release is published yet (`platinum.dev/ptxp/releases` answers 404), so
warm CDN cannot be measured; the 2.9 MB archive at the measured downlink adds
~0.7 s. ² Creates serialize server-side; see the backlog.

Nothing in the budget is over after this pass. What is slow is the
platform's, below.

## What changed (client, `ptxp/**`)

| # | Cause (measured) | Change | Effect |
|---|---|---|---|
| 1 | The link was always the first terminal route, but from here Cloudflare's backbone beats the public route to the region: link echo 55 ms, `/terminal` 38 ms | every session times its keystroke echoes per route (`attach.echo`, ptxp-term `session`); `ptxp-term::paths` keeps each route's median per box and the next window leads with the faster one, the other racing after 400 ms; an unmeasured route, or a loser older than a day, leads one window | echo p50 54.5 → 37.7–39.5 ms, p99 198 → 46–111 ms |
| 2 | The box's agent sent a new `/ports` subscriber a fresh list, then the poller's stale one: a port that had just opened was bound, dropped and bound again, with two notifications | `serve_ports` takes the channel's value only when the poller changes it (test: `a_new_subscriber_never_gets_the_stale_list`, red on the old code) | one bind, one notification |
| 3 | A fresh box got the 7.4 MB static binary raw through the files API: 2.3–3.5 s of every spawn on this uplink | gzipped (3.5 MB, cached by sha in `~/.cache/ptxp`), unpacked beside the binary on the box, sha-checked, renamed into place; `box.setup` now has phases (probe · gzip · upload · bootstrap · daemons) | upload 0.9–1.6 s; spawn setup 3.2–4.4 → 1.4–2.4 s |
| 4 | Upload blocks went raw although the gateway takes `deflate-raw` (apps/web already used it) | a block that deflates by ≥ 10 % (64 KiB sample first) goes deflated when the plan names the codec; a 400 sends the rest raw | wire bytes 2.24 → 1.49 GB for the fixture home |
| 5 | The pacer sized its width in 1 MiB blocks, so 8 KiB session logs ran 2–7 at a time early on | width counted in blocks of the size landing, up to 4× the max (64) while they are small | cold home 398 → 306 s with #4 |
| 6 | An unchanged home re-planned and recommitted all 17,286 files: 35 s for 0 bytes | `UploadOpts::skip_unchanged`: one listing (pages of 10k), files with the same size and mtime (to the second) left out; on for the home migration | 35.0 → 2.1 s |
| 7 | A block PUT answered 404 `volume_not_found` 7 min into a 2 GB upload while the volume existed; the upload died | blocks retry that answer 4 times (idempotent); a deleted volume still fails | the upload survives it |
| 8 | An uncached window listed boxes and read every cached id; `GET` of a deleted sandbox took 3.7–8.5 s to 404, so a window waited up to 9.1 s | the named box running in the home's mounts + running list ends the lookup; cached ids are read with a 2 s bound and forgotten when gone | 0.55–0.61 s |
| 9 | First `ptxp save` committed the machine volume after the box booted on it (4.8 s), then tagged, renamed and wrote the manifest one after another | the fork of the stopped disk is the version: tagged beside the boot; rename beside the manifest write; tags in parallel; `save` has phases | 13.2 → 8.1 s |
| 10 | The bench could not see most rows | `ptxp bench`: `rtt_edge`, `rtt_box`, `rtt_origin`; `window`, `window_api`, `window_uncached` through this binary on a pty (`ptxp::window`), `echo_window`, `echo_window_api`, `echo_window_lead` with `via`; port phases `bound`/`first_byte` after the link is up (daemon `GET /ready`); upload phases and wire bytes; `upload_home` (+ unchanged) of a fixture HOME (refused on the real one; keychain and `gh` never read); `save`, `save_again`, `from_ref`, `scale` from the reference; `--suite home`, `--scale`, `--upload-mib`, `--upload-home`, `--windows` | every row above |

## Attribution

**Keystroke echo** (run `5b9d`, `7639`): TCP connect to the API's edge
8–10 ms (the Cloudflare PoP), a warm `GET /health` through it 43–48 ms (edge
→ origin and back plus the handler), TCP connect to the region's preview
edge 50–59 ms (the public route). `/terminal` echoes in 38–46 ms p50: the
edge RTT plus Cloudflare's backbone to the origin, and nothing measurable on
the platform's side (API → host-agent TLS → vsock → in-VM agent → pty:
`io.Copy` both ways in Go, Bun sockets with NODELAY, `TerminalUpstream`
writes at once, no permessage-deflate, no timer anywhere). The link echoes in
55–56 ms: the region RTT plus 0–3 ms for Caddy on the preview edge, the API's
preview proxy (`sandboxProxy.ts`, a message relay) and the host edge's relay.
No buffering or Nagle on either route, so no platform branch: the platform
adds ≤ 1 ms on `/terminal` and ≤ 3 ms on the link. p90/p99 spikes are this
Mac's Wi-Fi (`rtt_box` p90 61–311 ms in the same runs).

**New window → prompt** (cached, 0.33–0.48 s): process start 3 ms; the
WebSocket 0.23–0.26 s (TCP + TLS + upgrade: ~3 RTT on the link route, 2 short
RTTs plus the edge → origin leg on `/terminal`); the box's shell, tmux and
zsh 100 ms (`attach.prompt` in-process 0.30 s p50). Uncached adds the
lookup: the home's mounts and the running boxes, in parallel, 0.2 s.

**Port → localhost** (0.46 s after listening): the agent's 250 ms poll (125 ms
on average), the list over `/ports` (½ RTT), the bind (`bound` 0.21 s in
all); then the first connection's own tunnel, a new WebSocket to the box
(3 RTT) and the request (1 RTT): `first_byte` 0.25 s.

**Cold home upload** (306 s): blocks 286 s at the uplink (4.6 MiB/s on the
wire vs 3.9–7.6 MB/s measured), commit 14.5 s for two plans of 10k and 7k
files, plan 3.8 s, hash 1.1 s, listing 0.1 s.

**Spawn** (5.3–6.9 s): accept 1.6–2.5 s, provisioning 1.8–2.6 s, first exec
0.1–0.4 s, setup 1.4–2.4 s (upload 0.9–1.6 s of it).

**Scale 5** (`5b9d`): five creates sent within 0.4 s complete 4.1, 5.5, 6.7,
8.6, 10.7 s later: 1.2–2.1 s apart, serialized server-side.

**First save** (8.1 s): stop 2.3 s, volume fork 0.4 s, boot on the machine
3.4 s (tags beside it), old box delete 0.7 s, rename + manifest 0.9 s.
**Later save** (4.5 s): commit of the running disk 3.5 s, tags + manifest
0.7 s.

## Platform hill-climb backlog

Each slow phase with the layer it lives in and the change that would move it,
largest first.

| # | Phase (measured) | Layer | Change | Moves |
|---|---|---|---|---|
| 1 | Root-volume creates of one org serialize: 1.2–2.1 s each (scale 5 wall 7.9–11.0 s) | API create transaction: `pg_advisory_xact_lock('sbx-spawn:<org>:<region>')` held across its round trips (`api/sandboxes.ts`) | `limits.spawn_skip_lock_unlimited_orgs` for unlimited-pool orgs (production config: the author's go-ahead), `create.collapse_spawn_tx`, or a shorter locked section for root-volume creates | scale N → about one create (~3–4 s) |
| 2 | `GET /v1/sandboxes/:id` of a deleted sandbox: 3.7–8.5 s to 404 | API sandbox lookup, not-found path | answer from the row (`deleted_at`) at once | listings and wakes that meet a stale id (client now bounds it at 2 s) |
| 3 | An upload whose files all match the base: plan 4.4 s + commit 25–30 s for 17k files and no new block | volume gateway upload commit (`hosts/host-agent/internal/volgw`) builds the whole tree | a noop commit when every planned file equals the base; or plan against the base and name the unchanged paths | re-uploads (client now skips unchanged files) |
| 4 | Commit of a running root volume: 2.6–4.8 s (`save`, `fork`) | host volume commit (flush and upload of dirty blocks) | continuous background commits so a commit is the last delta | `save` → ~1 s, `fork` −2–3 s |
| 5 | Link route 55 ms vs `/terminal` 38 ms from Belgrade (region RTT 53 ms) | edge/DNS: `*.<region>.sbx` is DNS-only to one Caddy, then the API's preview proxy, then the host edge | the preview edge on an anycast backbone (proxied, origin certificate for the region wildcard), or the link on the host's direct ingress | far users: link ≈ `/terminal`; near users: one relay less |
| 6 | Home write → visible on another box 1.1–3.2 s | volume share mode (private mounts in production) | node share for the org (production config: the author's go-ahead) | instant |
| 7 | A fresh box needs this build: 3.5 MB gzipped over the user's uplink, 0.9–1.6 s | template and release | bake the released `ptxp` into `pt-experience-<rev>`, or let the box fetch the release archive itself | spawn −1–1.5 s |
| 8 | A block PUT answered 404 `volume_not_found` for an existing volume (1 of 4 big uploads) | API `resolveVolume` on the block route | find the read that misses (replica, cache); client retries now | robustness |
| 9 | First save: stop 2.3 s + boot 3.4 s | lifecycle | `root_volume: {from, at}` one-call boot (spec backlog 1); a fork of a running box at its last commit | `save` first → ~4 s |
| 10 | Uncached window: the lookup 0.2 s | API | the terminal by box name (`/v1/sandboxes/box-<name>/terminal`) | uncached = cached |
| 11 | Each new link connection is a new WebSocket to the box (3 RTT): the first byte of a forwarded port 0.25 s, a link window 0.1–0.2 s more than `/terminal` | client (`ptxp-link`) | multiplex `/tcp` streams over one connection; a pre-dialed spare `/pty` in the daemon | −150–200 ms per new connection and window |

## Reproduce

```text
# a fixture HOME (never your own), the token read in-process
HOME=<fixture> PLATINUM_API_KEY=<from ~/.config/platinum/credentials, in-process> \
  ptxp bench --suite full --boxes 2 --scale 5 --prefix perf --home home-perf-<n> --upload-home
ptxp bench --suite home --prefix perf --home home-perf-<n> --upload-home    # uploads only
ptxp metrics --since 3h --op 'bench.*,attach.*,save,box.*,port.*,upload'
verify/experience/loop.sh --once --lanes prod                                # seeds trend.md
```
