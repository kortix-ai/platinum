# agent1 objective backlog

Owned by the harness; re-ranked by `harness-reflector` from cycle evidence.
One goal above all of it: **an e2b/Daytona-worthy sandbox cloud — deterministic,
reliable in prod, scales without babysitting.** Every objective cites its
evidence; close an objective only with linked proof (verify JSON, incident doc,
merged CR).

## THE BENCHMARK is now `agent1/bench/` (read `BENCHMARK.md` FIRST)

The old 100/100 scorecard is deleted. The measure is a **capacity profile**
(tails + knees + RTO/RPO), three layers (L1 perf / L2 adversarial / L3 chaos),
run open-loop against the real public edge. `BENCHMARK.md` §4 is the exhaustive
flow catalog (~70 cases: datacenter loss, node death, warm migration, flaky
node, disk fill, region loss, …) — every one is a benchmark case AND a work item.
Run: `PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer {liveness|l1|chaos --case …}`.

**First honest L1 baseline (agent1, 2026-08-11):** cold_spawn p50 602ms/p99 762ms
(vs e2b measured ~717ms / Daytona ~742ms), exec_rtt p50 67ms (beats Runloop 100ms),
fork p50 125ms, **scale knee 16 creates/sec** on one EM-B130E, collapse past it.
Bars to beat (measured): Northflank 100k-in-24s / P99 alloc 566ms; Cloudflare's
p95 24s tail is the opening. Green-field wedge: exec-RTT, fork-under-load, **RTO/RPO**.

Loop's job: drive every §4 flow, push each frontier out, guard every fix, and
publish every loss with an exact failure class. Bench findings become objectives:
- **stop_start false failure retired:** the driver sent SDK-style wait fields in the
  JSON body although the public REST contract takes query parameters. Corrected L1 is
  4/4 green at p50 1.057s / p99 1.352s (commit `70426ef9`).
- **reflink-full-copy caps the knee** (data dir not XFS reflink) — efficiency frontier.

## TOP FINDING — H1 recovery RTO exceeds the 120s bound under continued load

BENCH_VERSION 2 now measures recovery inside every saturated L1 run instead of
inferring it from a later liveness request. The first live public-edge run reached a
12/s knee. Its last healthy pre-knee stage sustained 8/s with p99 3.768s, goodput
6.20/s, and zero errors. After the 12/s and 16/s saturation stages, six consecutive
windows continued offering 8/s for the full recovery interval. None returned p99 and
goodput within the fixed 25% tolerance with error rate no worse than baseline before
120s. The last
window ended at 121.7s with p99 5.079s versus the 4.710s limit; the worst reached p99
16.515s, goodput 3.26/s, and six graceful HTTP 503 refusals. One teardown item was
reaped and an independent create→exec→delete liveness check passed, so the lane is
usable but full capacity recovery remains unproven.

Instrumented reproduction has now isolated the mechanism. The second live run again
reached a 12/s knee, then failed all five continued-load recovery windows through
133.1s (last p99 20.185s). Phase-tagged telemetry showed all 60 tickets repeatedly
allocated with up to 62 create commands in progress but only 0–4 running sandboxes;
real host CPU peaked at 43.2%, so this was neither real-CPU exhaustion nor a retained
ticket after completion. The agent1 host is ext4 and its journal recorded 968 failed
reflink attempts: every 1 GiB rootfs clone became a full copy, with p50 4.406s, p95
14.922s, and max 17.855s. Copy latency grew under concurrency and kept provisioning
occupying every ticket during each recovery window.

Next: make `/var/platinum/data` a durable reflink-capable XFS mount on agent1 without
losing template or sandbox state, prove reflink behavior directly, then rerun the exact
BENCH_VERSION 2 command. Keep only if recovery returns within 120s and the knee/tails do
not regress; otherwise restore the prior mount and record the failed experiment.
Evidence: baseline `reports/agent1/bench/2026-08-11T23-44-40-884Z-l1.json`;
instrumented `reports/agent1/bench/2026-08-11T23-58-58-233Z-l1.json`; commits
`dd20e0a8` and this cycle's commit.

## Bring-up findings (2026-08-11, real bugs found standing up the agent1 cell e2e)

These were found by actually provisioning the cell from zero — exactly the
"make it fail" evidence the harness exists to generate. Each is a fix candidate
for `main`:

- **`host-install.sh` obs_emit aborted the whole install** under `set -e` when
  no observability env was set (returned 1 on empty value). FIXED + committed
  (`return 0`). Latent on every lane that doesn't forward PT_SENTRY_DSN.
- **`env.sh` aborted on first-ever deploy** — `cat`/`cp` of a nonexistent
  `/etc/platinum.env` under `set -e`. FIXED + committed (guards).
- **host↔CP through Cloudflare doesn't work** for long-poll/heartbeat — CF
  resets the held connections; the host registered but never polled/heartbeat.
  Fix applied on agent1: host `/etc/hosts` pins `agent1-api.platinum.dev` →
  CP IP (direct, bypassing CF) + trusts Caddy's internal CA. **host-install.sh
  should do this automatically for split-box** (objective below).
- **Shared ADMIN_TOKEN is refused for host auth** ("host credential not
  authorized for this host id") — this CP requires SECURE mode (per-host key);
  passing PT_ADMIN_TOKEN produced a registered-but-unusable host. Provision
  hosts WITHOUT PT_ADMIN_TOKEN.
- **`PT_VSOCK_PROXY_CA` is a FILE PATH, not cert content** — setting it to the
  PEM string gave the CP `ENAMETOOLONG` on cert republish → no vsock trust →
  no secrets. Must point at a file the /vsock-cert endpoint appends to.
- **`/var/platinum/data` not reflink-capable** on the EM box (ext4) — now proven
  as the H1 recovery root cause above. Every rootfs clone falls back to full
  byte-copy; the instrumented run measured p95 14.922s for a 1 GiB copy while
  all 60 tickets filled. Set up XFS reflink=1 data dir and rerun BENCH_VERSION 2.
- **CP secrets keyring disabled** — `PT_SECRETS_ACTIVE_KID`/`PT_SECRETS_KEY_K1`
  unset in `.env.agent1`, so `/v1/secrets/*` + sealed host leases are OFF. dev
  profile has them; add to agent1.
- **Host has no S3 config** — `chunk-upload skipped: S3 not configured`;
  templates stay host-pinned (no CAS dedup, no cross-host). Forward PT_S3_* to
  the host.

## THE COLONY is live in kortix.yaml (harness=fix, adversary=break, reflector=refine)

- **adversary** (`.kortix/opencode/agents/adversary.md`, hourly `agent1-adversary`
  trigger): its ONLY job is to break agent1 across L1/L2/L3 + the §4 catalog and write
  reproducible findings here — it never fixes. Should run the smartest available model.
  The harness/fixer turns its findings into guarded fixes. Constant pressure = the fuel.

## Ranked

0. **PlatinumBench green and baselined on the lane.** `agent1/bench/`
   run every cycle; progress = frontier movement in the capacity profile
   (tails / knee / RTO-RPO), never a 0-100 score. Every objective justifies
   itself by which frontier it moves. See agent1/bench/BENCHMARK.md.
1. **Eliminate flakiness in the verification corpus.** Run each suite with
   `--repeat 5` on agent1; every script in the runner's flake table becomes a
   root-caused fix (race, ordering, timing assumption) — never a retry wrapper.
   Evidence: `verify/` has no flake tracking at all today.
2. **Port hardcoded scripts to lane parameters.** `infra/fault-inject.sh`,
   `infra/evidence.sh` and others pin prod host ids/aliases (`pt-h1`,
   `host_01KRH0M…`); the runner skips them as `needs-lane-param`. Ported =
   runs green on agent1 with `PT_VERIFY_LANE` set.
3. **CP watchdog.** The 2026-08-08 SEV-1 (`reports/incidents/`) wedged alive:
   `Restart=always` never fired. Add `WatchdogSec` + sd_notify to
   `platinum-control-plane@.service`, prove on agent1 with
   `infra/fault-inject.sh` (once lane-ported) that a wedged CP self-heals.
4. **Postgres durability on the lane.** Unreplicated PG, no WAL archive
   (RPO hours — prod-readiness B3). Stand up WAL archiving to the lane's S3
   namespace on agent1, prove point-in-time restore end-to-end, write the
   runbook.
5. **72h soak with zero downtime.** `infra/zdt-probe` running continuously
   against agent1 through deploys, host drains, fault injection; any blip is
   a finding.
6. **Scale envelope.** `scale` suite: find the saturation knee, tune
   `PT_CPU_OVERCOMMIT` / `PT_HOST_CPU_REFUSE_PCT` with data, document
   sandboxes-per-host at p95 targets. The claim "scales infinitely" becomes
   a measured curve plus a host-add procedure proven on the lane.
7. **Compat parity green.** `verify/compat/run.sh` (real e2b + Daytona SDKs)
   fully green on agent1; every gap becomes a compat fix proposal for `main`.
8. **Disk-fill spawn guardrail.** Documented gap: disk is tracked, not
   enforced; a full host still accepts spawns. Design + prove on agent1.
9. **Alert independence.** alert-cron runs on the box it monitors (shared
   fate — proven blind in the 2026-08-08 incident). Move lane alerting off-box.
10. **Coverage to 100%.** `bun agent1/bench/coverage.ts` is the matrix —
    56% probed (9 bench + 20 verify of 52 flows), 11 missing,
    12 partial. Every cycle that adds a probe moves a flow up; every limits
    run that finds a new failure mode adds a flow. Method: `agent1/METHOD.md`
    (autoresearch loop — one change, fixed measure, keep or revert).
11. **Codify Caddy/DNS.** Prod Caddyfile is hand-maintained and drifts; the
    lane's Caddyfile + DNS records live in-repo from day one — make that the
    template for every lane.

## Done

- **2026-08-12 — H1 saturation recovery became an explicit RTO guard.**
  BENCH_VERSION 2 sustains the last healthy pre-knee offered rate after the ramp and
  requires p99 and goodput to return within the fixed 25% baseline tolerance with error
  rate no worse than baseline. It publishes every recovery window and either an RTO or explicit timeout;
  passing low-rate liveness can no longer hide degraded capacity. Unit invariant tests:
  9/9 benchmark tests green. First live result exposed the active >120s recovery gap in
  `reports/agent1/bench/2026-08-11T23-44-40-884Z-l1.json`. Commit: `dd20e0a8`.

- **2026-08-12 — Cloudflare 525 finding retired with classified evidence.** The
  benchmark rewrite had removed the old `edgeRetries` field, making the objective
  impossible to prove or refute. Commit `7c963405` now retains every failed raw
  request without retry and publishes bounded HTTP status/semantic-code, timeout,
  network, or unknown censuses. Three identical live L1 runs produced 750 HTTP 503
  capacity refusals and zero edge/TLS failures; Caddy stayed up on the Origin
  Certificate and post-run create→exec→delete passed. The 525 is no longer an
  active finding; any recurrence will be explicit as `http_525`.
- **2026-08-12 — waited stop/start probe corrected and locked.** Root cause was
  benchmark-side: `provider.ts` sent `waitForStopped`/`waitTimeoutMs` in a JSON body,
  so `/stop` returned `stopping` immediately and `/start` raced it into 409. The driver
  now uses `wait_for_state`/`wait_timeout_ms` query parameters and rejects a 200 that
  misses the requested terminal state. Before: 0/4, error rate 1.0
  (`reports/agent1/bench/2026-08-11T23-08-22-815Z-l1.json`). After: 4/4, p50
  1056.77ms, p99 1351.68ms, scale knee unchanged at 16/s
  (`reports/agent1/bench/2026-08-11T23-12-21-893Z-l1.json`). Regression tests: 2/2.
  Commit: `70426ef9`.
