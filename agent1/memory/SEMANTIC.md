# SEMANTIC — durable knowledge (what is true)

Facts, architecture, and decisions that persist. Update when a fact changes.

## 1. The objective function (the goal as a number)

The loop maximizes an **objective vector**, reliability-dominant:

```
maximize   Σ frontier_metrics  (capacity: knee, p99 tails, RTO/RPO, density, $/task)
subject to ZERO regression on any locked metric
           ZERO unresolved prod errors older than T
           every invariant (zero-lost / corrupted / phantom) HELD under chaos
weighted   reliability >> speed   (a speed win that breaks an invariant = NEGATIVE reward)
```

The forever-question every cycle asks: *does this change move a frontier toward its
competitor-beating top-mark, verifiably, without regressing anything or breaking an
invariant?* That is the reward. Nothing else counts.

## 2. The 24/7 loop is a COLONY, not one agent

Substrate = RLM + Continual Harness (prime-agent pattern: persistent REPL, context as
variables, subagents as function calls, durable refinable harness state, daemon
persistence, autonomous mode with budgets, persistent goal, heartbeats). We run this on
Kortix. Roles (subagents-as-function-calls):

- **Goal-keeper (orchestrator)** — holds the objective vector, ranks work, spawns others, never exits.
- **Adversary swarm** — N agents (smartest models) whose ONLY job is to break it: ramp
  past the knee, chaos-inject the §4 catalog, attempt escape/cross-org, pathological
  inputs. They manufacture the hard cases = the reward signal's source.
- **Error-ingestion responder** — one long-lived session fed by Better Stack webhooks;
  every prod error → reproduce on agent1 → root-cause → fix → gate → CR.
- **Fixer/implementer** — one finding → champion/challenger experiment (change → deploy
  agent1 → benchmark → keep or revert) → CR.
- **Benchmark-maintainer** — expands the eval so it never saturates (new cases, harder
  loads, tighter targets). The benchmark is a mutable component the loop improves.
- **Verifier (anti-gaming)** — independently confirms every fix + metric claim
  (adversarially tries to refute) before it counts. The scored entity never certifies itself.

## 3. Saturate-then-advance (metric ladder)

Each quantifiable metric has a competitor-beating **top-mark**. The loop drives one
metric family to its top-mark, verifiably (≥3 runs, tails, no regression,
adversary-confirmed), **locks it with a regression gate**, then advances. Locked metrics
are continuously re-attacked; a regression re-opens the metric. This gives "hit the top
mark before moving on" while nothing won can silently rot.

## 4. Three renewable fuel sources (the loop never idles)

1. **Adversary findings** (swarm breaks it).
2. **Benchmark-frontier gaps** (metrics not yet at top-mark; §4 flows without a guard).
3. **Live prod error stream** (Better Stack webhooks). *Every prod error is also a
   benchmark case → becomes a permanent regression guard.*
When all three are quiet, the benchmark-maintainer RAISES difficulty. It never idles.

## 5. The benchmark (the measure) — `../bench/BENCHMARK.md`

Not a 0–100 score. A **capacity profile**: knees, tails (p50→p99.99→max), recovery
times, RTO/RPO, cost-per-task. Three layers:
- **L1 Performance** — latency profiles + scale ramp to the knee (ComputeSDK/Alchemy method).
- **L2 Adversarial (tenant-side)** — saturate past the knee; escape/cross-org/noisy-neighbour under load.
- **L3 Chaos (host-side)** — WE drain/migrate/retire/kill nodes, fill disks, lose regions,
  under load, with the zero-lost invariant. Publishes RTO/RPO (nobody else does).
Rigor rules (non-negotiable): open-loop load, coordinated-omission correction, tails not
means, find-the-knee, everything-under-load-edge-included, reproducible substrate,
publish-your-losses. `BENCHMARK.md §4` = the exhaustive ~70-flow catalog.

## 6. Competitive landscape — the numbers to beat

**Marketing bar:** Daytona sub-90ms cold · Blaxel 25ms resume · CodeSandbox <1s clone /
500ms resume (userfaultfd CoW) · Runloop 100ms exec RTT · Firecracker <5MiB/VM + 150
microVMs/s/host.
**Measured bar (independent):** Northflank **100k concurrent in 24s, 0 failures, P99
alloc 566ms** (ComputeSDK Scale Invitational — the one to beat) · Modal **1M in <60s,
50k/customer** · Cloudflare Containers **p50 1.7s / p95 23.9s** (Alchemy — the blown tail
is the opening).
**The honesty wedge (market publishes NOTHING):** end-to-end exec RTT, fork-under-load,
per-sandbox isolation overhead, **failover RTO/RPO**, honest end-to-end-under-churn cold
start. Every competitor headline is a warm/snapshot best-case; measured reality is 5–10×
(e2b ~717ms, Daytona ~742ms measured). We win by publishing the honest number.
**Our first honest baseline (agent1, 1 EM-B130E):** cold_spawn p50 602ms/p99 762ms,
exec_rtt p50 67ms, fork p50 125ms, waited stop/start p50 1.057s/p99 1.352s,
scale knee 16 creates/sec, host-agent-kill RTO 3.7s / 0 lost / invariant held. Scale
story = horizontal (add hosts) + efficiency (reflink fix).
**Repeated-saturation baseline (2026-08-12):** three consecutive identical public-edge
L1 runs produced knees 12/s, 12/s, then 8/s and 8/s p99 2.392s, 2.867s, then 7.111s.
All 750 failed requests were graceful HTTP 503 capacity refusals; zero 525/network/
timeout failures; liveness recovered.
**Saturation-recovery bound (BENCH_VERSION 2, 2026-08-12):** one L1 run reached a
12/s knee with an error-free 8/s pre-knee baseline (p99 3.768s, goodput 6.20/s), then
sustained that same 8/s load after saturation. None of six consecutive recovery windows
returned p99/goodput within the fixed 25% baseline tolerance with error rate no worse
than baseline before the
120s bound; the last window ended at 121.7s with p99 5.079s versus a 4.710s limit, and
the worst window reached p99 16.515s plus six graceful 503s. Post-run create→exec→delete
liveness passed. Saturation-recovery RTO under continued customer load is the active gap.
**Saturation-recovery root cause (instrumented 2026-08-12):** an identical L1 run
again reached a 12/s knee and failed the 120s recovery bound (last window ended at
133.1s, p99 20.185s). Non-scoring 2s telemetry showed the 60-ticket host repeatedly
full with up to 62 create commands in progress while only 0–4 sandboxes were running;
real CPU peaked at just 43.2%. The host's data directory is ext4, so all 968 observed
1 GiB clone attempts fell back to full copies: p50 4.406s, p95 14.922s, max 17.855s.
This attributes the recovery failure to concurrent full-copy storage amplification,
not CPU saturation or unreconciled ticket leakage.
**Saturation-recovery champion (2026-08-12):** migrated the stock RAID1/ext4 host's
populated data tree to an 840 GiB loop-backed XFS filesystem with `reflink=1`, retaining
the 435 MiB underlying ext4 tree and prior fstab as rollback state. Three identical
public-edge BENCH_VERSION 2 runs each moved the knee from 12/s to 24/s and recovered
the sustained 16/s pre-knee load in 15.4s, 15.2s, and 15.2s. All pre-knee stages were
error-free; all 776 saturation failures were graceful HTTP 503 capacity refusals.
Across the experiment, 3,420 clone samples had p50 1.242s / p95 3.913s / max 4.341s
and zero reflink refusals, versus ext4 p50 4.406s / p95 14.922s / max 17.855s. Cold,
exec, fork, snapshot, file-read, and waited stop/start profiles retained correctness
and showed no consistent latency regression. H1 recovery is now held on this one-host
substrate; native XFS remains the preferred no-loop layout for future hosts.
**Remote-durability baseline (BENCH_VERSION 3, 2026-08-12):** the agent1 host now
uses the lane-isolated Scaleway S3 namespace. Three identical public-edge
backup→VM-loss→restore runs all verified an Ed25519-signed guest marker. Backup
took 2.9–5.2s, loss detection 3.7–3.9s, restore-to-exec RTO 7.9–9.1s, and the
conservative pre-backup-marker RPO upper bound was 3.5–5.8s. This proves F2 remote
backup fidelity and the recovery code path; it does not prove whole-physical-host
C1 failover because the one-host cell has no second recovery target.
**Placement-aware remote-durability lock (BENCH_VERSION 18, 2026-08-12):** after the
cell expanded to two hosts, the old F2 verifier still faulted the fixed host-1 alias and
failed whenever placement selected host-2. The guard now resolves authoritative sandbox
`host_id` against authenticated ready/proxy-reachable inventory and selects only an exact
Cloud Hypervisor executable carrying that sandbox ID. Three identical final runs covered
host-1 once and host-2 twice; backup was 2.9–4.1s, detection 3.9–4.2s,
restore-to-exec RTO 10.3–14.0s, RPO 3.5–4.7s, and every Ed25519 marker verified.
Cleanup and independent public liveness held. This locks VM-process-loss F2 across the
current cell; real physical-host C1 remains the separate provider-fenced guard.
**VM-cgroup OOM finding (BENCH_VERSION 20, 2026-08-12):** the placement-selectable
agent1-only guard joins a bounded allocator to a real `pt-vm-*` cgroup while probing a
colocated marker guest and victim state concurrently from fault initiation. The unchanged
champion reproduced `memory.oom.group=0`: one OOM kill, victim convergence 6.9s, zero of
22 neighbour probes failed, the host agent survived, and same-host recovery took 0.8s,
but atomic containment was unproved. `OOMPolicy=kill` made `memory.oom.group=1` and held
neighbour/agent/recovery isolation on both hosts, yet host-2 missed the fixed 30s state
convergence bound. Retained journals showed `systemd-run --scope`'s watched wrapper did
not return until 62s after launch, delaying `cmd.Wait()` and the synthetic `failed-start`
publish even though the scope was already inactive. The product challenger was reverted;
H3 remains partial and requires direct underlying-CH death detection plus cross-host proof.
**VM-cgroup OOM follow-up (2026-08-12):** exact API-socket VMM identity plus pidfd made
death publication prompt: kernel OOM killed CH at 16:20:12.936 and the host published at
16:20:12.994 (57ms), versus roughly 38s after VMM death in the wrapper-waiting baseline.
Even so, four explicit runs were only 3/4 green (12.8s, 28.7s, 12.3s, then unbounded):
the red sample's OOM itself occurred 30.995s after fault initiation. A cold
1x-RAM-plus-256MiB cap then yielded zero OOM kills inside the fixed verifier window.
Both challengers were reverted and recovery roll `31618069610` held. H3 remains partial;
the next guard revision must publish allocator→OOM and OOM→state components while
retaining the unchanged 30s end-to-end gate.
**H3 causal-timing baseline (BENCH_VERSION 21, 2026-08-12):** the guard now streams an
allocator-start marker and the real cgroup `oom_kill` edge while continuing concurrent
public state/neighbour probes. One current-champion run on each host measured
fault→allocator 0.7s/0.7s, allocator→OOM 12.6s/23.5s, and OOM→terminal-state 0.7s/0.2s;
the complete victim RTOs were 14.0s/24.3s. Both hosts had zero neighbour probe failures,
unchanged host-agent PIDs, same-host recovery in 0.8s/1.4s, and clean teardown. Both
correctly remained red because `memory.oom.group=0`. This confirms the current variable
is memory-pressure time before the kernel OOM, not state publication after it; H3 remains
partial until atomic policy plus deterministic allocator-to-OOM hold repeat-five on both
hosts under the unchanged 30s gate.
**Physical-host-loss baseline (BENCH_VERSION 4, 2026-08-12):** agent1 now has a
second protected EM-B130E-NVMe-64G recovery host with the same kernel/family,
XFS reflink data dir, S3 namespace, secure host key, trusted vsock/sealing path,
and edge proxy. The only active base template was legacy host-pinned; chunkifying
it into S3 CAS cleared the pin and create→exec passed with the source agent
stopped. A real Scaleway power-off of the physical source restored the signed
guest on the survivor automatically: backup 5.4s, host-loss detection 318s,
restore-to-exec RTO 620.1s, RPO 5.5s, signed marker verified. C1/F2 now holds on
this two-host cell; the ~10-minute RTO is dominated by the intentional five-minute
loss detector plus host-loss grace policy and is the next frontier to tighten safely.
**Provider-fenced C1 champion (BENCH_VERSION 5, 2026-08-12):** the control plane
now asks Scaleway only after 20s heartbeat silence and takes the fast path only
when the provider reports terminal `stopped`; `ready`, `stopping`, malformed
identity, provider errors, and unconfirmed fleet-wide blindness all retain the
conservative path. Three initial real-metal runs reduced detection from 318s to
27.9–35.7s and RTO from 620.1s to 38.3–40.9s, with RPO 3.4–5.5s and signed-byte
fidelity held. The final recovery audit then exposed that host-1 returned
heartbeat-ready without `pt-br0`; `03-network.sh` was repaired to create a
missing forward chain and install the persistent unit, and BENCH_VERSION 5 now
requires the recovered source bridge/unit. The post-fix real-metal guard held at
35.6s detection / 40.8s RTO / 3.4s RPO with source readiness verified.
**Verification-corpus smoke baseline (2026-08-12):** the lane-aware smoke suite
now discovers a ready live template and its minimum resource shape, treats disabled
signup/share/volume surfaces as explicit skips, uses portable shell run-code, issues
each mutation once, bounds/parallelizes cleanup, and allows 120s for stop's remote
durability snapshot. Five consecutive identical live runs each passed all 22 supported
flows with zero failures (9 explicitly disabled flows skipped); durations were
60/87/76/63/71s and all five 10-create below-knee bursts were 10/10. The prior
30s pause wait flaked 1/5 because a first-write S3 snapshot took ~44s. An earlier
double-mutation/unbounded-cleanup version wedged the active CP at 68 in-flight
requests despite low CPU/RSS; controlled restart recovered it, final public liveness
passed, and six stranded run-owned sandboxes were deleted. This is verification
corpus hardening, not a new L1 capacity frontier.
**Verification-corpus deep baseline (2026-08-12):** the old deep suite failed
5/5 in ~2s on the production-only `kortix-computer` fixture. After lane template/
database/host discovery, minimum legal template sizing, feature-aware share skips,
bounded requests/cleanup, and expanded report retention, five identical final agent1 runs
all completed in 54–102s without wedging or leaking a sandbox. The initial probe reported
three failures: snapshot restore and fork omitted files placed under `/tmp`, and the minted
preview URL was unreachable. The first two were verifier contract errors: user snapshot/
fork is disk-only while guest `/tmp` is deliberately tmpfs. After moving both byte-fidelity
oracles to persistent `/root`, five identical live runs each held snapshot rollback plus
parent/child fork isolation; every run reported 43 passes and only the preview failure.
This retires the false A5/A6 finding and leaves a stable G2 finding; deep remains red.
The preview failure remained after correcting the verifier to insert `/index.html` before
the signed `?t=` query, so it is not a malformed-URL false positive. An earlier 8 GiB
challenger reproduced the CP wedge at 51 in-flight requests; a controlled
restart recovered it, proving the watchdog gap again while showing why correctness-corpus
load shape and bounded client calls are safety requirements.
**Application-backed CP watchdog baseline (BENCH_VERSION 7, 2026-08-12):** the active
blue/green CP color now uses systemd `Type=notify`, `WatchdogSec=30s`, and pulses only
after its own private DB-backed HTTP health endpoint succeeds. A timer-only heartbeat is
deliberately insufficient for the alive-but-unserving incident class. Three identical
agent1 SIGSTOP experiments replaced the stopped PID without the independent 45s safety
rescue, restored public health in 27.9–33.2s, and completed public
create→exec→delete in 30.3–37.8s. D2 now holds for a deterministic event-loop freeze;
real historical request/pool wedges remain continuously attackable by the same guard.
The exact-SHA GitHub deployment run stopped before SSH because the Agent-1 Environment's
`CP_HOSTS` variable was empty; direct lane-only deployment proved `git:061d55a31131`
live, so CI environment repair remains open and is not conflated with deployment proof.
**Public-preview reliability baseline (BENCH_VERSION 8, 2026-08-12):** the two-host
agent1 cell had never served a valid preview URL. Flat and region-labelled DNS pointed
at host-1, which exposed only plain HTTP :80, so every HTTPS URL failed before token or
guest routing. After moving both wildcard records to the CP, installing a publicly
trusted DNS-01 certificate for both shapes, and distributing the CP's `EDGE_HINT_SECRET`
to both host edges, the fixed deep corpus passed 5/5 twice. The final no-`-k` guard
returned the exact in-guest marker in all five runs (43–44 supported passes, zero
failures); unknown flat/regional hosts reach a clean application 404 with TLS verify=0.
The certificate renews using a zone-scoped Cloudflare token; a dry-run succeeded.
**Agent-1 deployment-proof baseline (2026-08-12):** the Agent-1 GitHub Environment now
owns a verified `agent1-cp` target, pinned SSH host keys, lane-specific deploy identity,
dotenvx key, and authenticated smoke token. The shared smoke workflow uses the canonical
`agent1-api.platinum.dev` endpoint; the legacy `api-agent1` label returned HTTP 525 in the
retained causal probe. Exact-SHA workflow `31570356505` passed every code gate, blue-green
deployment, private exact-version proof, canonical public TLS/health/manifest/auth gate,
and authenticated list smoke for `git:6c7fa56d8ce7`. Independent public
create→exec→delete liveness also passed.
**Stress/isolation corpus baseline (BENCH_VERSION 9, 2026-08-12):** the historical
script failed immediately on agent1 because it required prod-only `pt-base`. It now
discovers a ready lane template and legal resource floor, feature-gates disabled
virtio-fs/signup surfaces, uses the waited stop query contract, and bounds parallel
cleanup. Five back-to-back public-edge runs each passed all 17 supported assertions
(85/85 total) with no verdict flake: CPU-victim inflation was 0.94–1.07x, post-burn
recovery 0.93–1.02x, memory-neighbour survival 0.92–1.12x, and every 10-create burst
was 10/10 in 186–214ms. Zero live sandboxes remained, both hosts stayed ready and
proxy-reachable, public health passed, and independent create→exec→delete liveness held.
This hardens H4/G8 plus unauthenticated rejection evidence; signup was disabled, so the
cross-org/key-revocation assertions were explicit skips. The attempted guest-memory OOM did not fire
and remains an explicit H3 coverage gap rather than a claimed pass.
**CAS verification corpus baseline (BENCH_VERSION 10, 2026-08-12):** the historical
script exported the wrong token name, mapped only two production IPs to SSH aliases,
guessed unprefixed rootfs paths, observed one preselected host despite two-host placement,
and declared every command stuck at five minutes despite per-op visibility policies.
The lane-aware guard now discovers both hosts, resolves authoritative template paths,
proves assembly on the actual placement host, observes fleet-wide materialization and
warmer state, restarts the host carrying live VMs, and checks each command's own timeout.
Five no-cooldown runs passed 191 supported assertions with no verdict flake; all five
20-create waves were 20/20 with p50 14s, p95 20s, p99 20-21s, and each agent restart
recovered 9-12 in-flight VMs. At BENCH_VERSION 10, T12 S3 outage remained explicitly
unproven: a rejected broad OUTPUT-443 challenger severed the CP command path and stranded
its run, and was recovered without keeping the fault rule. BENCH_VERSION 22 later retired
that gap with the process-scoped F1 guard recorded below.
**Public-edge perf corpus baseline (BENCH_VERSION 11, 2026-08-12):** the historical
live script hardcoded `pt-base`, accepted zero successful creates as exit 0, and shared a
suite with a local-only script that rewrites sandbox rows and host capacity using embedded
development DB credentials. The lane-aware guard now discovers a ready template and legal
shape, requires 10/10 creates to become exec-ready, verifies 20/20 exact exec results, and
uses bounded concurrent cleanup. Five consecutive agent1 runs passed 20/20 aggregate
assertions: 50/50 creates and readiness checks plus 100/100 execs succeeded. Across runs,
create p95 was 281–301ms, create-to-exec p95 278–300ms, and exec p95 279–311ms; no run
leaked a sandbox or degraded either ready host. This is a fixed-workload corpus lock, not
a replacement for open-loop L1 knee/tail measurement.
**Real-vendor compatibility baseline (BENCH_VERSION 12, 2026-08-12):** pinned
`@daytona/sdk@0.199.0` and `e2b@2.35.0` now execute against the public agent1 lane rather
than resolving from an invalid ESM `NODE_PATH` or silently skipping e2b. The first full
repeat-five was 0/5: host `51.159.202.234` was ready but lacked the priority-0
`inet platinum_filter forward` base chain, and the verifier raced accepted archive with
fixture deletion. Runtime chain repair plus terminal archive polling and the e2b paginator
contract produced five green runs at 36/36 Daytona and 9/9 e2b assertions per iteration,
with no flake, leak, or new failed host command. Both hosts were exact
`git:b6427e80d328`, ready and proxy-reachable; independent create/exec liveness passed.

**Stability frontier (BENCH_VERSION 13, 2026-08-12):** a ready host may not replace its
last authenticated non-empty `public_ip` with an empty transient discovery result. The
host agent now uses three bounded HTTPS discovery sources and the CP preserves the prior
address on empty re-registration; both agent1 hosts retained correct routing addresses and
`proxy_reachable=true` through repeated restarts at `git:d1f3c489e151`. The stability
slice is not locked: the unchanged repeat-five was 1/5. Its highest-signal failure was a
roughly 10-minute two-host restart collision with automatic live backups, after which
bounded exec recovery and CH-death injection were not proven. Immediate post-CP probing
also produced three transient exec misses, while two later runs retained a workstation
DNS failure. The lane recovered, all verifier-owned guests were deleted, and independent
public create-to-exec liveness passed.

**Stability corpus lock (BENCH_VERSION 14, 2026-08-12):** retained host journals
refuted the earlier backup-collision attribution: the implicated agent restarts actually
completed in 17–18s, while the automatic backups began several minutes later. The
verifier's serial five-by-10s exec loop made a nominal 30s window exceed its own bound,
and its per-guest 90s startup loop could expand to 450s. BENCH_VERSION 14 probes the
fleet concurrently, caps each request by the remaining wall-clock deadline, and measures
CP/host recovery from fault initiation. Five identical five-guest live runs passed 50/50
assertions without flake: initial readiness 1.473–2.211s, CP restart RTO 1.512–1.560s,
two placement-host restart RTO 19.856–21.091s, and CH-death convergence 4.439–8.109s.
Zero verifier guests leaked, both hosts ended ready/proxy-reachable at zero allocation,
and independent public create→exec→delete passed. D3/B4 stability is locked at this load;
the separate workstation DNS failures remain transport evidence, not silently retried.
**PostgreSQL PITR baseline (BENCH_VERSION 15, 2026-08-12):** agent1's on-box PostgreSQL
16 now continuously archives WAL to the lane-isolated Scaleway S3 namespace and takes a
daily physical base backup retained for seven full backups. Three consecutive named-target
restore drills fetched into disposable second clusters and held the E3 invariant: the
committed pre-target transaction existed and the later corruption surrogate did not.
Base backups took 3.276–8.523s, forced-WAL archive lag was 1.108–1.121s, restore RTO was
3.558–3.824s, and benchmark-stream RPO was zero. The primary remained live, archiver
failure count stayed zero, temporary clusters/markers were removed, and public
create→exec→delete passed. This proves recoverability from retained base+WAL on S3; it
does not provide automatic DB failover or protect against loss of the lane's single S3
region/account, which remain E2/F7 gaps.
**Disk-pressure admission lock (BENCH_VERSION 16, 2026-08-12):** the old generic chaos
case reported `recovery=-17.6s` and zero lost because a healthy peer satisfied its watcher
before the hardcoded host's fault finished; it never proved pressure, refusal, or existing-
guest survival. The host now sends cheap statfs capacity on every ~5s heartbeat while
recursive category telemetry stays slow. Three identical placement-aware runs forced one
host to 92%, observed the explicit disk-pressure cordon in 10.6–15.6s, received exact
HTTP 503 `{error:"no capacity",code:"unavailable"}` refusal in 0.1s, kept a persistent
marker byte-correct and exec-reachable, then auto-uncordoned and placed/execed on the same
host in 9.2–10.5s after removal. Cleanup held in every run. Coverage is now 32/52 (62%).
**Host-roll drain reliability (2026-08-12):** broad `pgrep -f` is invalid inside a remote
multiline rollout because the parent SSH shell contains the detector expression itself.
Baseline workflow `31600116539` therefore invented two long ops per idle host, waited two
full 300-second bounds, and took 11m13s. An executable-aware classifier retained real
archive/backup tar and template/podman detection without matching wrappers. Exact-SHA
workflow `31601961043` rolled both hosts with all gates green in 1m48s (44s roll step),
and independent public liveness held at `git:bae7a31fdadc`.
**Host-roll recurring-heartbeat lock (2026-08-12):** service active, registration,
self-test, and one readiness transition did not prove schedulability. Two successive
current-source rolls passed those checks, then both agents stopped advancing
`hosts.last_heartbeat`; after 30s the scheduler correctly excluded them and public create
returned 503 no-capacity. The root cause was a host/CP wire-contract violation introduced
by BENCH_VERSION 16: before the first slow disk-breakdown scan,
`scanDiskCapacity()` encoded its nil `categories` slice as JSON `null`, while the CP's
heartbeat schema requires an array. The synchronous minimal startup heartbeat therefore
succeeded, but every regular full-body heartbeat was rejected before its authoritative
timestamp write. Commit `8405b210` initializes the field as `[]`, logs bounded accepted/
rejected regular sequences, and makes host rolls require an accepted `seq>=7` beyond the
scheduler's 30s freshness cutoff plus public create→exec→delete. Exact-SHA workflow
`31607419872` held on both hosts at seq 7 and the agents continued through seq 19/13 with
zero restarts; both again advertised `s3Configured=true`, and two independent public
liveness runs passed. The old-binary local-only degraded recovery is retired. A follow-up
durability probe uploaded a 36 MB S3 backup in 4.1s but exposed an unrelated verifier gap:
VM fault injection still pins SSH alias `agent1-host`, so a guest placed on host-2 cannot
be killed by that guard. The failed report is retained and is not a platform regression.

## 7. Credibility — the proof (or it's benchmarketing)

Open, one-command, multi-provider harness (competitors PR their own driver) · head-to-head
on cost-matched hardware · full tails, CO-corrected · capacity curves + breaking points ·
cost-normalized ($/1000 sandbox-min AND $/SWE-bench-task, two competitor denominators) ·
raw data published · public dashboard re-run in CI · methodology + Limitations + where we
lose · third-party reproduction (a self-run sweep is inherently suspect — the Benchmark
Paradox). Anchor "scale" to SWE-bench Verified (tasks/hour + $/task + success%).

## 8. Never-stop mechanics + safety envelope

Kortix triggers = heartbeat re-firing the goal loop; a webhook trigger wakes the error
responder on every prod error. Supervisor keeps ≥1 goal-keeper alive; the reflector fixes
the harness's own crashes. Rails: per-turn/token/day budgets, `triggers_paused` kill
switch, **agent1-only for anything destructive**, **prod read-mostly + human-gated** (the
responder proposes, never self-merges). Reliability-weighted reward means it can't "win"
by cutting a corner.

## 9. The agent1 cell (live infrastructure)

Separate Scaleway org `7813896c…` / project `platinum-agent1` `6a1011c6…`. CP
`agent1-cp` STANDARD3-X4C-16G @ 51.159.141.137 (Bun CP + on-box Postgres `platinum_agent1`
+ Caddy w/ Cloudflare Origin cert). Sandbox hosts `agent1-host` @ 51.159.202.234
and `agent1-host-2` @ 51.159.202.237 are protected EM-B130E-NVMe-64G recovery
peers (KVM + CH fork + XFS reflink + S3). FE `agent1.platinum.dev` (Vercel), API
`agent1-api.platinum.dev` (NOT api-agent1 — that label is poisoned in the CF zone).
Sandboxes `*.sbx-agent1.platinum.dev` and `*.eu-west.sbx-agent1.platinum.dev` route to
the CP preview gateway, which resolves the owning host and sends an HMAC-signed route
hint to its edge proxy. Own S3 bucket, DNS, dotenvx keypair. Branch
`agent1`, PR #605. Admin login: marko@kortix.ai. Full detail: `../../docs/agent1.md`.

**F1 scoped object-storage outage baseline (BENCH_VERSION 22, 2026-08-12):** a transient
process-level S3 endpoint override can degrade one host-agent without severing its CP
heartbeat or guest dataplane. The first genuine run found that CP retries reuse a command
ID and increment `attempts`; host ID-only dedupe ACKed but suppressed the new attempt,
stranding archive for its 1,800-second visibility timeout. Delivery identity is now
`command_id:attempts`. After exact-SHA host roll `31621573296`, both agent1 hosts reached
terminal 3/3 archive failures in 48.3s/50.1s with fresh heartbeats and 0/11 neighbour
failures, preserved local bytes, recovered S3 capability in 25.1s/24.8s, and completed
archive→restore marker fidelity. Coverage moved to 33/53 (62%).
**File-streaming corpus lock (BENCH_VERSION 23, 2026-08-12):** a new lane-aware
public-edge guard closes two previously missing customer flows without changing runtime
behaviour. Five identical runs each passed all nine assertions: discovered legal template,
waited running create, byte-exact 64 KiB first page, exact cross-64-KiB-boundary window,
short final page with truthful 196,608-byte total and EOF headers, then SSE ready before
mutation, heartbeat, and the exact changed path. All five verifier guests were deleted,
independent create→exec→delete and public health passed, and coverage moved from
33/53 (62%) to 35/53 (66%).
**Warm-migration lock (BENCH_VERSION 24, 2026-08-12):** both agent1 EM-B130E hosts
were identical AMD EPYC 4245P but advertised empty snapshot families, so the B2 gate
correctly refused all cross-host moves. EPYC 4005 is now classified as Grado/Zen 5,
distinct from 4004 Raphael and 8xxx Siena. Exact-SHA host workflow `31624527023`
rolled both hosts and passed recurring-heartbeat, resident-VM, and customer-path gates;
both then advertised `amd-grado-fr-par` plus the identical raw CPU-model key. Five
unchanged stateful public-admin migrations alternated both directions and all held the
60s public exec-path recovery bound: migration 9.8–46.5s, downtime 10.6–47.6s, exact
target placement and persistent marker fidelity, 0/340 colocated-neighbour failures,
and clean teardown. Coverage is 36/54 (67%). The 47.6s tail is retained as the current
B2 frontier, not averaged away.
**Ephemeral-lifecycle lock (BENCH_VERSION 25, 2026-08-12):** the lane-aware A9 guard
creates a real public sandbox, commits a persistent marker, and advances only that row's
idle/retention clocks. Five corrected identical runs held all 60 assertions: auto-stop
5.7–7.0s, auto-archive 11.7–73.7s, and auto-delete 3.3–7.0s. Every run reconciled host
capacity, proved an S3 archive key plus completed archive command, returned public 404
only after an authoritative `deleted`/`deleted_at` state, quiesced all lifecycle commands,
and left zero live verifier rows. The initial 0/5 report was a fail-closed oracle spelling
error (`true` versus `t`), not a platform failure, and remains retained. Coverage is
37/54 (69%).
**Lifecycle-topology lock (BENCH_VERSION 26, 2026-08-12):** a new bounded public-edge
guard closes A7 pause/resume aliases and A8 resize. Five identical runs covered both
hosts and each passed 27/27 assertions: persistent bytes survived every transition,
CPU/RAM/disk growth converged in 1.612–1.650s, CPU/RAM shrink with the grown disk
retained converged in 0.640–0.689s, and final resume converged in 0.435–0.510s.
Guest-visible CPU/RAM/rootfs, authoritative row shape/placement, and all host allocation
counters agreed throughout; disk shrink returned exact HTTP 400
`disk_shrink_unsupported` without mutation, and no verifier guest leaked. The first two
0/5 reports and one single red diagnostic were oracle-only: `jq -r` added a newline to
stdout that already ended in newline, and `tail -1` selected the blank record despite
truthful guest bytes. Coverage moved to 39/54 (72%), leaving two completely missing
flows: clone-from-snapshot and webhook delivery/retry.
**Explicit snapshot-clone lock (BENCH_VERSION 27, 2026-08-12):** the dedicated
public-edge guard snapshots a persistent rootfs marker, mutates the parent afterward,
then clones from that exact snapshot ID. Five final identical runs passed 70/70
assertions: snapshot readiness 707–720ms, clone acceptance 301–320ms, and clone-to-
running 1.786–1.808s. Every child contained the snapshot-time bytes, excluded the later
parent file, diverged without mutating its parent, and matched authoritative placement,
fresh vsock identity, shape, lineage, and capacity. Each run removed both guests and the
snapshot before tallying green; independent liveness and both-host zero-allocation held.
Coverage moved to 40/54 (74%), leaving webhook delivery/retry as the sole completely
missing flow.
**Webhook delivery/retry lock (BENCH_VERSION 28, 2026-08-12):** normal public HTTPS
webhooks were broken because the emitter rewrote hostname URLs to a vetted IP while Bun
`fetch` could not override TLS SNI with `tls.serverName`. Agent1 commit `a16b127e` keeps
the HTTPS hostname for certificate/SNI correctness, still resolves and rejects every
blocked DNS answer before every attempt, and never follows redirects; plain HTTP remains
IP-pinned. Exact-SHA workflow `31633212571` deployed green. Five fixed live runs each
passed 14/14 assertions against one real `sandbox.created` event: deliberate first 503,
stable failed-to-success row, automatic attempt-1 recovery in 48.473–60.733s, 2/2 valid
HMACs, semantic payload fidelity, and zero webhook/delivery/guest leak. Coverage is
41/54 (76%), with zero missing and 13 partial flows. HTTPS has a documented residual DNS
validation-to-connect race until a custom hostname-SNI-capable pinned connector exists.
**Live rate-limit finding (BENCH_VERSION 29, 2026-08-12):** three identical
public-edge sweeps used two disposable non-admin orgs and a 500-request concurrent
login-tier burst per run. Spawn admission emitted structured 429s (29/29/29 per
run), created zero sandbox rows, and per-org mutation admission emitted 30/14/30
structured 429s while a quiet org still reached its route-level 404. Every one of
120 health probes per run set remained HTTP 200 and teardown left zero keys, audit
rows, orgs, or guests. Pre-auth itself emitted zero 429s across 1,500 requests even
though its would-block counter rose 91/109/93; the downstream auth semaphore shed
100/84/73 requests as truthful Retry-After 503s. The current lane therefore degrades
gracefully and keeps liveness, but H6/D8 remains partial: ingress pre-auth is log-only,
so expensive auth work is reached before overload refusal. Active enforcement needs a
separate champion/challenger cycle and repeat-five no-regression proof.
**Active rate-limit lock (BENCH_VERSION 30, 2026-08-12):** agent1 now explicitly
sets `PT_PREAUTH_MODE=enforce`. Exact-SHA workflow `31637619757` deployed
`git:a51b11da0454` through every code, blue-green, version, public, auth, and smoke
gate. Five unchanged rate-limit sweeps passed 45/45 assertions: their 500-request
pre-auth storms produced 101/94/117/108/87 structured 429s with exact counter
agreement, while spawn/org mutation remained bounded, quiet-org isolation held,
all 600 concurrent health probes returned 200, and cleanup was exact. The broader
smoke corpus passed 110/110 supported flows across five runs, independent public
create→exec→delete passed, and both hosts ended ready/proxy-reachable at zero
allocation. H6/D8 is locked on the current public lane; new ingress tiers or rate
defaults must rerun both guards.
**PostgreSQL-outage finding (BENCH_VERSION 31, 2026-08-12):** two bounded live E1
faults stopped only agent1's local PostgreSQL after arming independent 90-second rollback
timers. The installed alert named `db_unreachable` and its all-zero blindness in
4.149/4.152s; public DB service recovered in 2.948/3.119s; persistent guest bytes and
fresh post-recovery create→exec→delete held. The customer contract did not: all 24 create
calls returned HTTP 500/internal or timed out, and 4 then 1 sandbox rows materialized
after clients received no successful response. CP journals show raw `ECONNREFUSED
127.0.0.1:5432` misses the transient-DB classifier, while queued handlers later returned
201 after recovery. The benchmark's delayed quiet-window cleanup leaves the lane clean,
but the platform invariant is red until direct DB refusal is structured as retryable 503
and mutation outcomes are deterministic or safely discoverable. This is E1 single-primary
outage behavior; E2 standby promotion remains separately unproven.
**PostgreSQL-outage refusal lock (BENCH_VERSION 31, 2026-08-12):** agent1 now
classifies direct `ECONNREFUSED`/unreachable network errors as transient database
unavailability and returns HTTP 503 `database_unavailable`. A process-local rolling
hard-outage circuit refuses unsafe HTTP mutations before they can enter postgres-js's
reconnect queue; ordinary pooler idle-connection resets do not open the circuit. The
unchanged live E1 guard passed five clean sequential runs: all 60 creates returned the
exact 503 contract, zero succeeded or materialized later, alert detection was
4.148–4.152s, recovery was 2.884–7.430s, and existing-marker, post-recovery liveness,
and cleanup invariants held. The guard itself also gained an exclusive host-side fault
lock and scored timer/lock teardown after an accidentally overlapping verifier process
caused a transient PostgreSQL stop/start collision; that red evidence is retained.
E1 graceful single-primary outage behavior is locked, while E2 automatic standby
promotion and stronger request cancellation remain separate frontiers.
**PostgreSQL failover preflight (BENCH_VERSION 32, 2026-08-12):** the exact live
agent1 database is PostgreSQL 16.14, primary (`pg_is_in_recovery=false`), with zero
streaming or synchronous standbys, zero replication slots, and neither Patroni nor
repmgr active. The new E2 guard therefore refused fault injection and retained null
RTO/RPO rather than manufacturing a failover claim from a sole-primary restart. E2
remains partial until a distinct failure-domain standby plus fencing/controller exists
and an under-load drill proves request and mutation fidelity, pool recovery, and bounded
RTO/RPO.
