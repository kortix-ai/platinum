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
- **reflink-full-copy retired:** agent1 now uses XFS reflink; three runs doubled the
  knee to 24/s and bounded H1 recovery at 15.2–15.4s (see Done).

## TOP FINDING — verification corpus flakiness / drift

C1 RTO is retired below. The smoke suite is the first hardened corpus slice: before,
five identical runs were deterministically 2-pass/24-fail from prod-only template names,
disabled routes, and cascaded empty ids; after lane discovery, feature-aware skips,
single mutations, bounded cleanup, and a root-caused 30s→120s S3-stop bound, five
consecutive runs each passed 22 supported flows with zero failures and no flake
(`reports/agent1/verify/2026-08-12T04-24-55-656Z-smoke.json`). The intermediate
`pass,fail,pass,pass,pass` report is retained: host logs proved the failed pause was a
first-write S3 snapshot taking ~44s, not random noise. Remaining suites still need the
same repeat-five treatment before the corpus is a trustworthy release gate.

The pre-fix duplicate restore/archive plus unbounded serial cleanup also reproduced the
CP-wedge class locally on agent1: systemd remained active and RSS/CPU low while in-flight
requests rose to 68 and direct/public health timed out. A controlled restart recovered
the lane and final liveness passed. This strengthens CP watchdog objective #3 and gives
it a current reproduction signature.

The deep slice is now trustworthy and green. Before hardening, five identical
runs all stopped in ~2s on the prod-only `kortix-computer` fixture. Its first 8 GiB
challenger then reproduced the CP wedge at 51 in-flight requests. After lane discovery,
default legal sizing, bounded calls/cleanup, feature-aware share skips, and diagnostic
report retention, five identical final runs all completed in 54–102s with no leaked sandboxes
or health loss. Its apparent A5/A6 failures were verifier errors: markers lived under guest
`/tmp`, which is tmpfs and explicitly excluded from the disk-only snapshot/fork contract.
Moving those oracles to persistent `/root` made snapshot rollback and fork inheritance/
isolation hold 5/5. G2 then traced to host-pinned DNS without TLS plus missing host-edge
`EDGE_HINT_SECRET`; after CP-routed public TLS and a live guest fixture, the final no-`-k`
repeat-five passed with 43–44 supported checks and zero failures. Report:
`reports/agent1/verify/2026-08-12T06-16-17-145Z-deep.json`.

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
- **`/var/platinum/data` not reflink-capable — FIXED on agent1.** The stock ext4
  tree now lives on an 840 GiB loop-backed XFS mount with `reflink=1`; three live
  runs doubled the knee to 24/s and recovered in 15.2–15.4s. Native XFS remains
  preferred for future hosts; see Done.
- **CP secrets keyring disabled** — `PT_SECRETS_ACTIVE_KID`/`PT_SECRETS_KEY_K1`
  unset in `.env.agent1`, so `/v1/secrets/*` + sealed host leases are OFF. dev
  profile has them; add to agent1.
- **Host S3 config — FIXED on agent1.** Six lane-scoped values are installed in
  `host.env`; the host boot probe proves the namespace readable. The Go client now
  accepts the documented HTTP(S) endpoint contract instead of failing MinIO init.
- **Fresh-host vsock firewall ordering — reproduced and contained on host-2.**
  `setup-vsock-rpc.sh` opened :18048, then the bootstrap nftables reload replaced
  the iptables-nft rule and the host remained heartbeat-ready but
  `proxy_reachable=false`. A CP-IP allow rule in `inet platinum_filter input`
  restored reachability. Fold the ordering/persistence fix into the installer.
- **Fresh-host network bridge persistence — reproduced and contained on host-2.**
  After the C1 power cycle the host heartbeated ready, but `pt-br0` was absent and
  create failed cleanly in `setupTAP`. Running `03-network.sh` and enabling
  `platinum-network` restored reboot-persistent networking; fold this into install.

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
   Smoke ✅ (5/5, 22 supported flows/run, no flake). Deep ✅ (5/5, 43–44 supported
   flows/run, no failure or flake). Stress/isolation ✅ (5/5, 17 supported checks/run,
   no failure/flake/leak; CPU-victim inflation 0.94–1.07x, bursts 10/10). CAS stress ✅
   (5/5, 191 supported assertions, every 20-create wave 20/20, p95 20s). Perf ✅ (5/5,
   50/50 create-to-exec checks and 100/100 exact execs, no flake/leak). Compat ✅
   (5/5, real Daytona 36/36 plus e2b 9/9 per run, terminal archive convergence,
   no failure/flake/leak). Stability ✅: BENCH_VERSION 14 refuted the suspected backup
   collision with retained journals, corrected the serial/multiplicative RTO oracle, and
   passed five identical five-guest runs (50/50 assertions). CP restart RTO was
   1.512–1.560s, placement-agent RTO 19.856–21.091s across both hosts, and CH-death
   convergence 4.439–8.109s, with no leak. Report:
   `reports/agent1/verify/2026-08-12T12-33-57-273Z-stability.json`.
   Rate-limit sweep ✅: the BENCH_VERSION 29 log-only baseline was reproducibly
   red 3/3 only on active pre-auth refusal. Agent1 commit `a51b11da` enabled
   enforcement; exact-SHA workflow `31637619757` deployed green. BENCH_VERSION
   30 passed 5/5 with 45/45 assertions, 87–117 structured pre-auth 429s per
   500-request storm, exact counter agreement, all concurrent health probes,
   quiet-org isolation, and clean teardown. The broader smoke corpus then passed
   5/5 with 110/110 supported flows and independent liveness/fleet audit held.
2. **DONE: make DB outage refusal and mutation outcomes deterministic.** BENCH_VERSION 31
   now faults only the agent1 PostgreSQL service behind an independent rollback timer.
   Two unchanged live runs raised the honest `db_unreachable` alert in 4.149/4.152s and
   recovered in 2.948/3.119s, while existing bytes and post-recovery liveness held. But
   all 24 creates returned HTTP 500/internal or timed out rather than a structured
   retryable 503, and 4 then 1 sandbox rows materialized after clients had no successful
   response. CP journals show direct `ECONNREFUSED 127.0.0.1:5432` misses the server's
   transient-DB classifier and timed-out create handlers later return 201 after recovery.
   Agent1 commit `d40ce2f2` classifies direct reachability failure as
   `503 database_unavailable` and opens a rolling hard-outage mutation circuit before
   unsafe requests can queue past the caller timeout. Exact-SHA workflow `31640732647`
   deployed green. Five clean unchanged runs returned 60/60 exact 503s, zero successful
   or phantom creates, 4.148–4.152s alerts, and 2.884–7.430s recovery with marker,
   liveness, and cleanup held. E2 automatic standby failover is now the ranked DB frontier.
   Before reports:
   `reports/agent1/bench/2026-08-12T20-52-11-954Z-postgres-outage.json` and
   `2026-08-12T20-53-45-515Z-postgres-outage.json`.
3. **Port hardcoded scripts to lane parameters.** `infra/fault-inject.sh`,
   `infra/evidence.sh` and others pin prod host ids/aliases (`pt-h1`,
   `host_01KRH0M…`); the runner skips them as `needs-lane-param`. Ported =
   runs green on agent1 with `PT_VERIFY_LANE` set.
4. **Postgres automatic failover on the lane.** E3 PITR is now locked: continuous
   lane-isolated S3 WAL, daily retained base backups, and three disposable named-target
   restores held at 3.558–3.824s RTO / zero benchmark-stream RPO. The remaining database
   frontier is E2: a second failure-domain standby, fenced promotion, connection-pool
   recovery, and an under-load failover drill without requests lost or phantom state.
   BENCH_VERSION 32 now makes the gap fail-closed and executable: its exact agent1 live
   baseline found a local primary with zero streaming/synchronous standbys, zero slots,
   and no Patroni/repmgr, then correctly refused to fault it. Retained report:
   `reports/agent1/bench/2026-08-12T21-34-15-993Z-postgres-failover.json`. Next is an
   isolated second failure-domain DB plus fencing/controller architecture, not a weaker
   sole-primary fault variant.
5. **72h soak with zero downtime.** `infra/zdt-probe` running continuously
   against agent1 through deploys, host drains, fault injection; any blip is
   a finding.
6. **Scale envelope.** `scale` suite: find the saturation knee, tune
   `PT_CPU_OVERCOMMIT` / `PT_HOST_CPU_REFUSE_PCT` with data, document
   sandboxes-per-host at p95 targets. The claim "scales infinitely" becomes
   a measured curve plus a host-add procedure proven on the lane.
7. **Compat parity expansion.** The pinned real e2b + Daytona corpus is green and
   BENCH_VERSION 12 locked. Expand documented gaps into supported flows one at a time,
   with each addition held repeat-five before proposing it for `main`.
8. **Disk-fill spawn guardrail — DONE.** BENCH_VERSION 16 refreshes statfs every
   heartbeat and proves one-host 92% pressure → explicit disk cordon → exact clean 503
   while an existing guest survives → automatic uncordon/same-host recovery. Three final
   runs held at 10.6–15.6s detection and 9.2–10.5s recovery; see Done.
9. **Alert independence.** alert-cron runs on the box it monitors (shared
   fate — proven blind in the 2026-08-08 incident). Move lane alerting off-box.
10. **Coverage to 100%.** `bun agent1/bench/coverage.ts` is the matrix —
    78% fully covered (16 bench + 27 verify of 55 flows), 0 missing,
    12 partial. E2 is now an explicit fail-closed partial rather than an absent row;
    H3 is explicit partial coverage rather than hidden inside H4:
    BENCH_VERSION 20 deterministically exposes the current atomicity/convergence gap.
    Every cycle that adds a probe moves a flow up; every limits
    run that finds a new failure mode adds a flow. Method: `agent1/METHOD.md`
    (autoresearch loop — one change, fixed measure, keep or revert).
   H6/D8 rate limits are locked by BENCH_VERSION 30: deployed active pre-auth,
   spawn/org-mut containment, quiet-org isolation, concurrent health, and cleanup
   all held repeat-five.
   E1 DB-unreachable is locked by BENCH_VERSION 31 plus deployed hard-outage refusal:
   exact 503 taxonomy, zero ambiguous mutations, alerting, marker fidelity, bounded
   recovery, liveness, and cleanup held repeat-five.
11. **Codify Caddy/DNS.** Prod Caddyfile is hand-maintained and drifts; the
    lane's Caddyfile + DNS records live in-repo from day one — make that the
    template for every lane.
12. **Repair the Agent-1 Secret Scan baseline without suppressing new leaks.** Exact-cycle
    scans currently fail on generic-key findings from historical commit `aaf8c3a5` in
    `PROMPTS.md`, not on the current diff. Confirm the provider values were rotated, then
    adopt an audited history/baseline fix that keeps working-tree and new-commit scans
    fail-closed.
13. **KNOWN-HARD / PARKED: deterministic H3 VM-cgroup OOM containment.** BENCH_VERSION 21 is fail-closed
    across explicit host indices. Champion: `memory.oom.group=0`, one OOM,
    victim 6.9s, neighbour 0/22 failures, agent survived, recovery 0.8s — observed
    isolation but no atomic guarantee. `OOMPolicy=kill` set group=1 and held neighbour/
    agent/recovery on both hosts; host-2 nevertheless missed the 30s state bound because
    `watchCHExit` waited for a `systemd-run --scope` wrapper until 62s after launch even
    though the scope was inactive. A follow-up exact-VMM/pidfd challenger proved 57ms
    VMM-death publication and held 3/4 explicit runs at 12.3–28.7s, but one host-2 run
    missed 30s because kernel OOM itself landed at 30.995s. A cold 1x-cap attempt then
    produced no OOM kill in the guard window. Both challengers were reverted; recovery
    workflow `31618069610` passed. The guard now emits fault→allocator,
    allocator→kernel-OOM, and kernel-OOM→terminal-state components without weakening the
    fixed 30s oracle. One current-champion run per host measured 12.6s/23.5s to OOM and
    only 0.7s/0.2s from OOM to state; both had zero neighbour failures, agent survival,
    same-host recovery, clean teardown, and remained red on group=0. Champion:
    non-atomic `memory.oom.group=0`. Rejected across cycles 20–22: `OOMPolicy=kill`,
    exact-VMM/pidfd death detection, and cold 1x-RAM cap. Exact unproven invariant:
    deterministic allocator→OOM plus atomic group death and terminal state within 30s
    repeat-five on both hosts, with zero neighbour loss. Do not retry another variant;
    return only with a genuinely new trigger architecture.
## Done

- **2026-08-12 — H6/D8 active ingress rate limits benchmark-locked.** The fixed
  BENCH_VERSION 29 before report was red 3/3: 1,500 concurrent login-tier
  requests produced zero pre-auth 429s despite 293 would-block counter increments,
  so expensive auth work reached the downstream semaphore. Agent1 commit
  `a51b11da` set only the encrypted agent1 profile to `PT_PREAUTH_MODE=enforce`;
  exact-SHA workflow `31637619757` passed all tests, blue-green deployment,
  private/public version proof, TLS/manifest/auth gates, and authenticated smoke.
  The unchanged live sweep then passed five runs and 45/45 assertions: each
  500-request pre-auth storm emitted 87–117 structured 429s with matching counters,
  spawn and org mutation remained independently bounded, quiet-org traffic reached
  the route layer, all 600 concurrent health probes were HTTP 200, and every fixture
  was removed. Smoke passed another 110/110 supported assertions across five runs;
  create→exec→delete and a zero-allocation two-host audit held. Before:
  `reports/agent1/verify/2026-08-12T20-17-37-009Z-rateLimits.json`; after:
  `reports/agent1/verify/2026-08-12T20-32-37-349Z-rateLimits.json`; regression:
  `reports/agent1/verify/2026-08-12T20-39-08-992Z-smoke.json`.

- **2026-08-12 — Webhook delivery/retry benchmark-locked after HTTPS repair.**
  The first live public-HTTPS probes consistently timed out before reaching valid
  receivers. The product rewrote HTTPS hostnames to a resolved IP and relied on Bun
  `fetch` `tls.serverName` as an SNI override, which Bun does not provide; commit
  `a16b127e` now keeps HTTPS hostnames for certificate/SNI correctness while rechecking
  every DNS answer before each redirect-disabled attempt. Agent-1 workflow `31633212571`
  deployed and proved that exact SHA. BENCH_VERSION 28 then emitted real
  `sandbox.created` events to a disposable authenticated ngrok receiver. Five unchanged
  final runs passed 70/70 assertions: the first HTTP 503 was retained, attempt 1
  automatically recovered in 48.473–60.733s, both bodies carried valid HMAC-SHA256,
  semantic payload and delivery identity stayed stable, and every webhook, delivery row,
  and trigger guest was removed. Coverage moved 40/54 (74%) → 41/54 (76%), leaving
  zero completely missing flows and 13 explicit partial frontiers. Red product reports:
  `reports/agent1/verify/2026-08-12T19-16-03-962Z-webhookRetry.json` through
  `2026-08-12T19-30-47-388Z-webhookRetry.json`; final verifier-only ordering red:
  `2026-08-12T19-48-54-924Z-webhookRetry.json`; final repeat-five:
  `2026-08-12T19-56-24-199Z-webhookRetry.json`.

- **2026-08-12 — A5 explicit clone-from-snapshot benchmark-locked.** BENCH_VERSION
  27 creates a persistent public-edge source, snapshots one rootfs version, advances the
  parent, and clones from the explicit snapshot ID. Five final identical runs passed
  70/70 assertions with no flake: snapshot readiness 707–720ms, clone acceptance
  301–320ms, and clone-to-running 1.786–1.808s. Every child retained only snapshot-time
  bytes, excluded the later parent file, diverged independently, and matched authoritative
  placement, fresh vsock identity, shape, lineage, and capacity. Cleanup was promoted
  into the scored guard: every iteration removed both guests and the snapshot and required
  fleet counters reconciled before green. Coverage moved 39/54 (72%) → 40/54 (74%),
  leaving webhook delivery/retry as the sole missing flow. Preliminary green report:
  `reports/agent1/verify/2026-08-12T18-41-01-068Z-cloneSnapshot.json`; final strengthened
  report: `reports/agent1/verify/2026-08-12T18-42-38-128Z-cloneSnapshot.json`.

- **2026-08-12 — A7/A8 pause/resume aliases and resize topology benchmark-locked.**
  BENCH_VERSION 26 uses one real public-edge sandbox per run and requires persistent
  bytes, exact guest CPU plus bounded RAM/rootfs truth, authoritative row
  shape/placement, and host CPU/RAM/disk allocation reconciliation across pause,
  CPU/RAM/disk growth, CPU/RAM shrink with the grown disk retained, immutable disk-
  shrink refusal, and final resume. Two initial 0/5 reports plus one single red
  diagnostic were a fail-closed stdout parser error: `tail -1` selected jq's extra
  blank line while every guest response contained the exact evidence. The corrected
  fixed guard passed five identical runs across both hosts with 135/135 assertions:
  grow 1.612–1.650s, downsize 0.640–0.689s, final resume 0.435–0.510s, exact HTTP 400
  `disk_shrink_unsupported`, and zero leak. Coverage moved 37/54 (69%) → 39/54 (72%).
  Reports: `reports/agent1/verify/2026-08-12T18-26-02-950Z-lifecycleResize.json`,
  `2026-08-12T18-29-23-458Z-lifecycleResize.json`, `2026-08-12T18-30-03-583Z-lifecycleResize.json`,
  and final `2026-08-12T18-32-04-057Z-lifecycleResize.json`.

- **2026-08-12 — A9 auto-stop/archive/delete lifecycle benchmark-locked.**
  BENCH_VERSION 25 creates one real sandbox through the public agent1 edge and advances
  only that row's policy clocks; the unchanged reconciler and host-agent must perform
  stop, remote S3 archive, and delete. An initial 0/5 report retained 9/12 assertions per
  run but was a verifier-only boolean spelling error: PostgreSQL returned affirmative
  `true`, `true|true`, and `deleted|true` while the script expected `t`. The corrected
  fixed guard passed five identical runs with 60/60 assertions and no flake: stop
  5.7–7.0s, archive 11.7–73.7s, delete 3.3–7.0s, exact capacity reconciliation,
  S3 key plus completed archive command, public 404/final deleted row, zero active
  lifecycle commands, and zero live leak. Independent liveness and fleet readiness
  held. Coverage moved 36/54 (67%) to 37/54 (69%). Reports:
  `reports/agent1/verify/2026-08-12T18-10-51-340Z-autoLifecycle.json` (oracle red) and
  `reports/agent1/verify/2026-08-12T18-15-02-650Z-autoLifecycle.json` (final green).

- **2026-08-12 — B2 stateful warm migration benchmark-locked.** The first live guard
  failed closed without touching a guest because both identical EPYC 4245P agent1 hosts
  advertised an empty snapshot family. EPYC 4005 now classifies as Grado/Zen 5, distinct
  from 4004 Raphael and 8xxx Siena; exact-SHA workflow `31624527023` rolled both hosts and
  passed its heartbeat/resident-VM/customer gates. Five BENCH_VERSION 24 runs alternated
  both directions and held the fixed 60s public exec recovery invariant: migration
  9.8–46.5s, downtime 10.6–47.6s, exact target placement and persistent bytes, 0/340
  neighbour failures, and clean teardown. Coverage moved 35/53 (66%) → 36/54 (67%).
  Final reports: `reports/agent1/bench/2026-08-12T17-54-34-266Z-warm-migration.json`
  through `reports/agent1/bench/2026-08-12T17-56-05-098Z-warm-migration.json`.

- **2026-08-12 — Ranged-read and SSE file-watch flows benchmark-locked.** BENCH_VERSION
  23 adds a bounded lane-aware public-edge suite. Five identical runs passed 45/45
  assertions with no flake: byte-exact first, cross-boundary, and short-EOF pages retained
  truthful total/EOF headers; every watch emitted ready before mutation, heartbeat, and
  the exact changed path. Zero owned sandboxes leaked, independent liveness and health
  passed, and coverage moved 33/53 (62%) → 35/53 (66%). Report:
  `reports/agent1/verify/2026-08-12T17-34-32-648Z-filesStreaming.json`.

- **2026-08-12 — F1 process-scoped S3 outage and archive retry delivery locked.** A
  transient `/run` systemd drop-in now redirects only one selected agent1 host-agent's
  S3 endpoint, with an independent 180-second rollback timer; host networking and CP
  traffic remain untouched. The first genuine outage exposed a product defect: the CP
  deliberately re-enqueued an idempotent archive under the same command ID with an
  incremented `attempts`, while the host deduped only by ID, ACKed the retry, and left it
  `in_progress` for the 1,800-second visibility timeout. `git:04157e8572ff` keys host
  delivery by `command_id:attempts`, preserving same-attempt redelivery dedupe while
  executing intentional retries. Watched workflow `31621573296` rolled both Agent-1
  hosts and passed recurring heartbeat, resident-VM, and customer liveness gates.
  Unchanged cross-host BENCH_VERSION 22 runs then exhausted 3/3 archive attempts in
  48.3s/50.1s, retained fresh heartbeats and 0/11 neighbour failures, preserved local
  bytes, recovered S3 in 25.1s/24.8s, and restored exact bytes with clean teardown.
  Reports: `reports/agent1/bench/2026-08-12T17-21-18-989Z-s3-outage.json` and
  `reports/agent1/bench/2026-08-12T17-23-25-324Z-s3-outage.json`.

- **2026-08-12 — Placement-aware VM-process-loss durability locked.** The prior guard
  uploaded a 36 MB S3 backup in 4.1s but faulted only the `agent1-host` alias, so host-2
  placement produced a red verifier result. BENCH_VERSION 18 resolves authenticated live
  placement and selects the exact Cloud Hypervisor executable plus sandbox ID. Three final
  runs covered host-1 once and host-2 twice, all verifying signed bytes at backup
  2.9–4.1s, detection 3.9–4.2s, RTO 10.3–14.0s, and RPO 3.5–4.7s, with clean teardown
  and independent public liveness.

- **2026-08-12 — Recurring-heartbeat-safe host release locked.** The apparent tick-six
  freeze was a wire rejection: BENCH_VERSION 16's fresh capacity snapshot serialized a
  nil `diskUsage.categories` slice as JSON null, while the CP required an array. Startup
  registration and the minimal capability heartbeat passed, hiding that every regular
  heartbeat failed before `last_heartbeat` updated. Commit `8405b210` sends `[]`, records
  bounded accepted/rejected sequence evidence, and requires an accepted regular `seq>=7`
  beyond the 30-second scheduler cutoff plus authenticated public create→exec→delete.
  Exact workflow `31607419872` passed both hosts in 3m05s; each held seq 7, later sequences
  continued with zero restart, S3/CAS returned on both, and independent liveness passed.

- **2026-08-12 — Host-roll phantom long-op drain retired.** Baseline workflow
  `31600116539` saw two idle long ops on each host because `pgrep -f` searched the entire
  multiline parent SSH command containing its own embedded detector; it waited the full
  300-second bound twice and took 11m13s. The kept executable-aware classifier excludes
  wrappers/observers while retaining backup tar, template bake, `podman build`, and
  `podman pull`. Exact-SHA workflow `31601961043` rolled both hosts at
  `git:bae7a31fdadc` with all gates green in 1m48s (44s roll step), no drain wait, exact
  live host-version parity, zero leaked sandboxes, and independent public liveness.

- **2026-08-12 — C6 disk-pressure admission and recovery benchmark-locked.** The old
  generic case false-greened at `recovery=-17.6s`: a healthy peer satisfied its watcher
  before the hardcoded host finished injection, and it checked neither pressure nor an
  existing guest. The scheduler already had a >90% gate, but host statfs rode a five-minute
  dashboard cadence. BENCH_VERSION 16 splits cheap per-heartbeat capacity from recursive
  category walks and isolates one actual host. Three identical final runs forced 92%,
  observed its disk-pressure cordon in 10.6–15.6s, got exact HTTP 503 no-capacity refusal,
  retained byte-correct existing-guest exec, and recovered same-host placement/exec in
  9.2–10.5s after cleanup. Reports: `reports/agent1/bench/2026-08-12T13-24-43-085Z-disk-pressure.json`,
  `13-25-22-418Z`, `13-25-49-182Z`.

- **2026-08-12 — PostgreSQL WAL archive and named-target PITR benchmark-locked.** Before,
  live PostgreSQL 16 reported `archive_mode=off` and agent1 had no remote DB recovery
  chain. BENCH_VERSION 15 pins WAL-G, archives continuously into the lane's existing S3
  namespace, schedules daily physical backups retained seven-deep, and restores only into
  a disposable second cluster. The first drill correctly reached the restore point but
  exposed two verifier races (`pg_ctl -w` before client readiness and an EXIT trap losing
  function-local paths); both were fixed without touching the primary. Three consecutive
  final runs retained the pre-target transaction and excluded the post-target corruption
  surrogate: base backup 3.276–8.523s, archive lag 1.108–1.121s, restore RTO
  3.558–3.824s, RPO 0 for the measured stream. `pg_stat_archiver.failed_count=0`, no
  temporary cluster/marker leaked, public liveness passed, and coverage moved 31/52 (60%).
  Reports: `reports/agent1/bench/2026-08-12T12-47-08-035Z-postgres-pitr.json`,
  `12-47-46-328Z`, `12-48-02-266Z`.

- **2026-08-12 — Real-vendor compatibility corpus benchmark-locked.** The initial live
  verifier could not resolve its temporary Daytona install and silently skipped e2b.
  After wiring the real SDKs, the first complete repeat-five was 0/5: one agent1 host
  had lost `inet platinum_filter forward`, causing deterministic create/policy failures,
  and the verifier accepted `archiving` then deleted the source under the host tar.
  BENCH_VERSION 12 self-heals the runtime attachment chain, requires archive to converge
  to `archived`, follows e2b 2.35's paginator, and fails closed if either vendor does not
  run. Watched host workflow `31584416393` rolled both hosts at `git:b6427e80d328`.
  Five identical post-fix runs passed with no flake: Daytona 36/36 and e2b 9/9 each time,
  no leaked sandbox or new failed command, followed by independent public liveness.
  Before: `reports/agent1/verify/2026-08-12T09-37-50-832Z-compat.json`; after:
  `reports/agent1/verify/2026-08-12T10-14-41-159Z-compat.json`.

- **2026-08-12 — Public-edge perf verification slice benchmark-locked.** The unchanged
  live script hardcoded `pt-base` and exited 0 after 20/20 creates failed; its suite also
  included a local-only script that rewrites DB sandbox rows and host capacity. BENCH_VERSION
  11 discovers a ready lane template/legal shape, requires 10/10 create-to-exec success plus
  20/20 exact exec markers per run, and cleans concurrently with bounded clients. Five
  consecutive runs passed all 20 aggregate assertions: 50/50 creates became exec-ready and
  100/100 execs returned the marker, with create p95 281–301ms, readiness p95 278–300ms,
  exec p95 279–311ms, and no leak. Report:
  `reports/agent1/verify/2026-08-12T08-42-55-692Z-perf.json`.

- **2026-08-12 — CAS verification slice benchmark-locked.** The old script failed 7
  assertions on agent1 before reaching its invariants because it read the wrong token,
  production-only SSH mappings, guessed non-org-prefixed paths, and single-host observers.
  BENCH_VERSION 10 uses lane inventory, authoritative DB paths, actual placement,
  fleet-wide warmer evidence, live-VM restart targets, and per-command visibility
  timeouts. Five no-cooldown runs passed 191 supported assertions with no flake or leak;
  every 20-create wave was 20/20 at p50 14s/p95 20s/p99 20-21s, and restarts recovered
  9-12 live VMs. Report: `reports/agent1/verify/2026-08-12T08-29-19-881Z-casStress.json`.
  At BENCH_VERSION 10, T12 S3 outage remained explicitly open rather than counted green;
  BENCH_VERSION 22 has since retired it in the F1 entry above.

- **2026-08-12 — Stress/isolation verification slice benchmark-locked.** Before,
  `stress-and-isolation.sh` failed immediately because agent1 does not carry prod's
  historical `pt-base`. BENCH_VERSION 9 discovers the ready lane template/legal shape,
  feature-gates disabled share/signup paths, uses the waited REST stop contract, and
  bounds concurrent cleanup. Five back-to-back runs passed 85/85 supported assertions
  with no flake or leak: CPU-victim inflation 0.94–1.07x, recovery 0.93–1.02x,
  memory-neighbour survival 0.92–1.12x, and every 10-create burst 10/10 in 186–214ms.
  Report: `reports/agent1/verify/2026-08-12T06-53-06-555Z-stressIsolation.json`.
  H3 guest OOM remains unproven and explicitly open.

- **2026-08-12 — Agent-1 exact-SHA CI deployment proof restored.** The Agent-1
  Environment now owns its verified CP target, pinned SSH keys, deploy identity, dotenvx
  key, and authenticated smoke token. The first repaired-environment probe deployed but
  retained the old workflow's deterministic 525 on poisoned `api-agent1`. Commit
  `6c7fa56d` moved only agent1 smoke to canonical `agent1-api`; workflow `31570356505`
  then passed all ten test jobs, blue-green deploy, exact-version proof, public TLS/health/
  manifest/auth gate, and authenticated smoke for full SHA
  `6c7fa56d8ce78f5ca65b4f66452985f00c9d975e`. Independent liveness passed.

- **2026-08-12 — G2 public preview reachability benchmark-locked.** Both flat and
  `eu-west` wildcard DNS now target the CP gateway, which terminates a browser-trusted
  DNS-01 certificate and signs the owning-host route for either edge proxy. The installer
  now requires/distributes `EDGE_HINT_SECRET`; the verifier runs a real guest service and
  refuses untrusted TLS. Before: 10/10 preview failures, first as TLS handshake failure
  and then deterministic `no-such-sandbox`. After: final repeat-five passed 43–44
  supported checks/run with zero failures; marker 5/5. Report:
  `reports/agent1/verify/2026-08-12T06-16-17-145Z-deep.json`.

- **2026-08-12 — D2 alive-but-unserving CP recovery benchmark-locked.** The active
  blue/green color now uses `Type=notify`, `WatchdogSec=30s`, and withholds pulses unless
  its private DB-backed HTTP path succeeds. BENCH_VERSION 7 SIGSTOPs the live process and
  requires PID replacement plus public create→exec→delete before its independent 45s
  rescue. Three identical live runs self-healed with no rescue: public health RTO
  27.9–33.2s; full customer-path RTO 30.3–37.8s. Reports:
  `2026-08-12T05-36-31-434Z`, `05-37-18-716Z`, `05-38-14-531Z-watchdog.json`.

- **2026-08-12 — Retired false A5/A6 state-fidelity findings with contract-correct
  guards.** The deep verifier had placed both persistence markers under guest `/tmp`,
  but Platinum's documented snapshot/fork semantics are disk-only and `/tmp` is tmpfs.
  BENCH_VERSION 6 requires persistent-rootfs bytes instead. After moving the markers to
  `/root`, five identical live runs each held snapshot rollback plus fork inheritance and
  parent/child isolation (43 passes / 1 failure per run); only G2 preview remained red.
  Report: `reports/agent1/verify/2026-08-12T05-15-15-090Z-deep.json`.

- **2026-08-12 — Provider-fenced C1 RTO reduced and source readiness locked.**
  The CP asks Scaleway after 20s silence but accelerates only on terminal
  `stopped`; ambiguous provider/network states keep the conservative path.
  Three identical real-metal runs held detection 27.9–35.7s, RTO 38.3–40.9s,
  RPO 3.4–5.5s, and signed bytes. The recovery audit exposed host-1 returning
  heartbeat-ready without `pt-br0`; the network installer now creates a missing
  forward chain and persists `platinum-network`, while BENCH_VERSION 5 refuses
  source recovery without bridge+unit proof. Post-fix real-metal report:
  `2026-08-12T03-07-33-174Z-physical-host-loss.json` (40.8s RTO, invariant held).

- **2026-08-12 — Real physical-host C1 failover is benchmark-locked.** Added a
  second protected EM-B130E-NVMe-64G survivor with XFS reflink, S3, secure host
  identity, trusted vsock/sealing, and edge proxy. The existing base template was
  legacy host-pinned; chunkifying it into CAS cleared the pin, after which
  create→exec passed with the source host agent stopped. BENCH_VERSION 4 powered
  off the real source server and automatically restored the guest on the survivor:
  backup 5.4s, detection 318s, RTO 620.1s, RPO 5.5s, signed marker verified.
  Report: `2026-08-12T01-33-25-904Z-physical-host-loss.json`.

- **2026-08-12 — Lane-isolated S3 + signed F2 durability guard.** The host-agent
  now normalizes the documented HTTP(S) `PT_S3_ENDPOINT` before constructing its
  MinIO client, and the existing agent1 host carries all six lane-scoped S3 values.
  Three public-edge durability runs backed up a running guest, killed its VM,
  restored from S3, and verified an Ed25519-signed marker: backup 2.9–5.2s,
  detection 3.7–3.9s, RTO 7.9–9.1s, conservative RPO ≤3.5–5.8s. Physical-host
  C1 remains open because the cell has one sandbox host.

- **2026-08-12 — XFS reflinks closed the H1 saturation-recovery gap.** The
  populated agent1 data tree was staged and verified into an 840 GiB loop-backed XFS
  mount with `reflink=1`; the underlying 435 MiB ext4 tree and prior fstab remain as
  rollback state. Three identical public-edge BENCH_VERSION 2 runs all moved the knee
  from 12/s to 24/s and recovered sustained 16/s load in 15.4s / 15.2s / 15.2s.
  All 776 past-knee failures were graceful HTTP 503s. Across 3,420 clone samples,
  p50/p95/max improved from 4.406s/14.922s/17.855s to 1.242s/3.913s/4.341s with
  zero reflink refusals. Reports: `2026-08-12T00-11-43-600Z-l1.json`,
  `2026-08-12T00-15-10-433Z-l1.json`, `2026-08-12T00-18-25-389Z-l1.json`.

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
