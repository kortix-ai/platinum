# PlatinumBench — capacity, resilience & competitive proof

**BENCH_VERSION: 32** — adds a fail-closed live E2 PostgreSQL failover guard.
Before any destructive action it proves the exact agent1 CP identity, a distinct
synchronous streaming standby, replication slot, and supported HA controller.
Absent any prerequisite it retains a red topology report and refuses to stop the
sole primary. E2 cannot turn green until an architecture-specific fenced fault
adapter measures under-load request loss, ambiguous mutations, connection-pool
recovery, and RTO/RPO.

**BENCH_VERSION: 30** — locks the H6/D8 rate-limit sweep against an actively
enforcing public lane. Five unchanged runs must retain structured pre-auth,
spawn, and org-mutation 429s with `Retry-After`, quiet-org independence, 40/40
health probes during every storm, exact counter agreement, and complete fixture
cleanup. A separate smoke repeat-five and create→exec→delete liveness gate must
remain green before the configuration challenger is kept.

**BENCH_VERSION: 29** — adds a bounded live H6/D8 rate-limit sweep. Two
disposable non-admin org buckets independently hammer sandbox spawn and a
generic mutation route; the guard requires structured HTTP 429 with
`Retry-After`, no unexpected status, per-org isolation, and 40/40 public health
samples during every storm. A final unauthenticated flood distinguishes active
pre-auth refusal from log-only would-block telemetry and fails closed on the
latter. No real sandbox is created by the malformed/unknown-route workload.

**BENCH_VERSION: 28** — adds the live webhook delivery/retry guard. Five
identical public-edge runs must emit one real `sandbox.created` event to a
public HTTPS receiver, persist the deliberate first HTTP 503, and recover by
automatic retry within a fixed bound. Both attempts must carry valid HMACs and
the same semantic payload; one stable delivery row and complete teardown are
mandatory.

**BENCH_VERSION: 27** — adds the A5 explicit clone-from-snapshot guard. Five
identical public-edge runs must create a named snapshot, mutate the parent after
that point, and clone from the explicit snapshot ID. The child must contain the
snapshot-time persistent bytes, exclude later parent bytes, diverge independently,
and reach running within a fixed bound. API lineage, authoritative placement,
fresh guest identity, shape, capacity accounting, and clean teardown are mandatory.

**BENCH_VERSION: 26** — adds the A7/A8 live lifecycle-topology guard. Five
identical public-edge runs must preserve persistent bytes across the pause/resume
aliases, grow CPU/RAM/disk, shrink CPU/RAM while retaining the grown disk, and
reject disk shrink without mutating state. Guest-visible topology, authoritative
row shape/placement, exact host capacity accounting, bounded transitions, and
clean teardown are all mandatory.

**BENCH_VERSION: 25** — adds the A9 clock-driven ephemeral-lifecycle guard. It
creates a real sandbox through the selected public edge, advances only that
verifier row's idle/retention clocks, and requires bounded auto-stop,
auto-archive, and auto-delete convergence, remote archive completion, capacity
reconciliation, command quiescence, and zero live leak. Five identical runs
must hold before the flow is counted.

**BENCH_VERSION: 24** — adds the B2 stateful cross-host migration guard. It
requires two ready, proxy-reachable, S3-capable hosts with the same non-empty
snapshot family and exact CPU-model key, forces source placement, and migrates
a running guest through the public admin path while probing it and a colocated
control guest. Exact target placement, persistent byte fidelity, zero neighbour
probe failures, cleanup, and customer-path recovery within 60 seconds are hard
invariants. Both source directions must be covered.

**BENCH_VERSION: 23** — adds a lane-aware public-edge guard for two previously
missing file flows. Five identical runs must prove byte-exact ranged reads across
the first page, a page boundary, and a short EOF page with authoritative total/EOF
headers, plus an SSE watch that establishes its ready baseline before mutation and
then emits heartbeat and the exact changed path. Every run uses a discovered legal
template and bounded cleanup.

**BENCH_VERSION: 22** — adds the F1 process-scoped S3 outage guard. It redirects
only one selected agent1 host-agent's object-storage endpoint through a transient
runtime systemd drop-in, while an independently scheduled rollback guarantees
fault removal. The guard requires every configured archive retry to execute, a
clean terminal archive failure with no destructive
data-loss marker, fresh control-plane heartbeat, uninterrupted colocated guest,
local byte survival, automatic S3 capability recovery, and successful remote
archive→restore byte fidelity after recovery.

**BENCH_VERSION: 21** — decomposes H3's unchanged 30-second end-to-end gate into
fault-to-allocator, allocator-to-kernel-OOM, and kernel-OOM-to-terminal-state
observations. Streamed host markers preserve causal evidence even when the
injector or state transition crosses the deadline; missing or out-of-order
observations remain unproven rather than manufacturing a timing.

**BENCH_VERSION: 20** — makes the H3 victim-convergence clock honest: victim
state and neighbour health are sampled concurrently from fault initiation under
one fixed 30-second deadline, rather than beginning the terminal-state wait only
after the allocator/observer command returns. The preliminary second-host run's
55.1-second value was observer delay, not admissible RTO evidence.

**BENCH_VERSION: 19** — adds the deterministic H3 VM-cgroup OOM containment
guard. The old stress verifier could finish without causing an OOM. This
agent1-only case places a victim and continuously probed neighbour on one
authoritative host, joins a bounded allocator to the victim's real `pt-vm-*`
cgroup, and requires `memory.oom.group=1`, a positive `oom_kill` delta, victim
terminalization, zero neighbour marker failures, an unchanged host-agent PID,
same-host create/exec recovery, and clean teardown. Target selection is explicit
so repeated proof covers both hosts instead of depending on scheduler luck.

**BENCH_VERSION: 18** — makes the C1/F2 VM-process-loss durability guard
placement-aware in the two-host agent1 cell. The verifier resolves the sandbox's
authoritative `host_id` against authenticated live host inventory, injects the
Cloud Hypervisor loss only on that ready/proxy-reachable host, and selects the
guest process by exact executable plus sandbox ID so an SSH wrapper cannot
self-match. Signed backup bytes, bounded detection/RTO/RPO, and cleanup remain
mandatory.

**BENCH_VERSION: 17** — locks recurring-heartbeat-safe host releases. The host
agent emits bounded accepted/rejected sequence evidence for the full regular
telemetry body, and a rollout cannot pass until each target has an authoritative
accepted `seq>=7` beyond the scheduler's 30-second freshness cutoff. The workflow
then requires authenticated public create→exec→delete. This permanently guards
the `diskUsage.categories=null` incident where register/readiness passed but every
regular heartbeat was schema-rejected and the fleet became unschedulable.

**BENCH_VERSION: 16** — replaces the old false-green C6 chaos case with a
placement-aware disk-pressure guard. It deterministically fills one agent1
host beyond the scheduler's 90% hard floor, requires the control plane to
observe fresh statfs telemetry, cleanly refuse new work on that host while an
existing guest remains byte-correct and exec-reachable, then requires automatic
uncordon plus same-host create/exec recovery after the fault is removed.

**BENCH_VERSION: 15** — adds the E3 PostgreSQL durability guard. The agent1
control plane continuously archives WAL to its lane-isolated S3 namespace and
takes daily physical base backups. The live drill creates a named restore point,
restores into a disposable second cluster, and requires the committed pre-target
marker to survive while a later corruption surrogate is absent. It publishes
base-backup time, archive lag, restore RTO, and benchmark-stream RPO.

**BENCH_VERSION: 14** — makes the stability RTO oracle wall-clock honest. Guest
exec probes fan out concurrently, each request is bounded by the remaining
deadline, and CP/host recovery is timed from fault initiation rather than after
`systemctl restart` returns. Five identical five-guest runs must hold the
30-second CP and placement-agent recovery bounds with no flake.

**BENCH_VERSION: 13** — introduced the lane-aware stability corpus: five identical
public-edge runs must keep five guests exec-reachable for the fixed observation
window, preserve all guests across the active control-plane process restart and
bound public exec-path recovery to 30 seconds after each actual placement host-agent restart, then isolate one Cloud Hypervisor death,
converge it to `failed-start`, release its exact CPU allocation, and keep every
neighbour reachable. Faults are routed by live placement; the verifier must not
assume it runs on a host or restart a local service.

**BENCH_VERSION: 12** — locks the real-vendor compatibility corpus: the pinned
Daytona and e2b SDKs must both run against the live agent1 edge for five
identical iterations with no verdict flake. Every run requires 36/36 supported
Daytona assertions, 9/9 e2b assertions, and terminal archive convergence; an
accepted asynchronous archive is not a pass. The guard also requires a live
template, actual list membership through e2b's paginator, and bounded cleanup.

**BENCH_VERSION: 11** — locks the lane-aware public-edge perf corpus: API-only,
legal live-template sizing, bounded create-to-exec readiness, exact exec results,
bounded cleanup, and five identical runs. The legacy local-only perf script is
excluded because its database capacity rewrite is not a valid live-lane probe.

**BENCH_VERSION: 10** — locks the lane-aware two-host CAS corpus: five
back-to-back public-edge runs must build and chunkify four templates, prove an
authoritative rootfs re-materializes after removal, bound concurrent same- and
different-template spawns, converge the hot template on every ready host while
leaving the cold template unwarmed, recover from a corrupted chunk, preserve
live VMs across a host-agent restart, and complete every 20-create wave with
p95 below 60s, no leak, and no command beyond its declared visibility timeout.
The S3-outage assertion stays an explicit gap until a process-scoped injector
can sever object storage without severing host command/heartbeat traffic. It
retains the lane-discovered stress/isolation corpus: five
back-to-back public-edge runs must hold the supported lifecycle, CPU noisy-neighbour,
memory-neighbour-survival, 10-create burst, auth-gate, and preview-token assertions
without a verdict flake or leaked sandbox. Disabled share/signup surfaces remain
explicit skips, not manufactured failures. It retains G2 public preview reachability:
both flat and
public-region wildcard DNS terminate a browser-trusted certificate on the
control-plane gateway, the CP signs a resolved route for whichever sandbox host
owns the guest, and the deep guard requires an exact marker from a real in-guest
HTTP service without disabling certificate verification. It retains the D2
alive-but-unserving control-plane recovery guard:
SIGSTOP the active process, require the application-backed systemd watchdog to replace it,
publish public create→exec→delete RTO, and fail if the independent 45-second safety rescue
fires. It retains persistent-rootfs state-fidelity oracles for disk-only snapshot/fork flows
(guest tmpfs such as `/tmp` is explicitly outside that contract), provider-fenced fast failover, and recovered-source
network readiness. Version 4 added the agent1-only C1 physical-host-loss guard:
running guest → S3 backup → real Scaleway Elastic Metal power-off → automatic
placement and signed restore on a second host, with detection time, RTO, RPO,
and source-host power-on cleanup. Version 3 added VM-process-loss durability;
version 2 added sustained post-saturation recovery-to-baseline RTO.

The old fixed-threshold scorecard that maxed at 100/100 is **deleted**. It measured
one sandbox at a time on an idle box against soft targets — a smoke test wearing a
benchmark's clothes. It told us nothing about scale, load, failure, or how we stack
up against e2b/Daytona/Modal.

This is the replacement: a benchmark that measures **frontiers and failure behaviour**,
runs the real public edge under real load, is reproducible by a skeptic, and never
saturates — so the 24/7 loop always has real work.

> **The one honesty rule everything hangs off:** every headline number a competitor
> publishes (Daytona "sub-90ms", e2b "~150ms", Blaxel "25ms") is a *pre-warmed
> snapshot-restore of the VM core, best-case, in-region*. Independently measured,
> real end-to-end create-and-run is **~700ms–2.4s** — 5–10× the marketing. We win by
> publishing the honest number nobody else does: **end-to-end p99 time-to-first-exec
> under sustained churn**, plus the things the whole market leaves blank (fork-under-load,
> isolation-under-load, and **failover RTO/RPO**).

---

## 1. The three layers

| Layer | Question it answers | What it does |
| --- | --- | --- |
| **L1 — Performance** | "Are we as fast, at scale?" | Latency profiles as full distributions; the ComputeSDK-style 100k simultaneous-fire scale test; the throughput-vs-latency knee. Head-to-head vs competitors through one harness. |
| **L2 — Adversarial (tenant-side)** | "Does isolation hold when stressed and someone's hostile?" | Saturate past the knee (graceful refuse vs collapse); escape / cross-org / noisy-neighbour attempts **while saturated**. |
| **L3 — Operational chaos (host-side)** | "Does it survive us — and reality — breaking the infra?" | *We* drain / migrate / retire / kill nodes, fill disks, sever the network, lose a region — **under load**, with the hard invariant: **zero lost / corrupted / phantom sandboxes**. Publishes RTO/RPO. |

L1 = "as fast." L2+L3 = "and it doesn't lie, leak, or fall over." L2, L3, RTO/RPO and
fork-under-load are **green-field — the market publishes none of them** — so they are
both the credible differentiator and the loop's inexhaustible fuel.

---

## 2. Measurement rigor (non-negotiable — or the numbers are lies)

From the systems-benchmarking canon (Tene, Dean & Barroso, Schroeder/Harchol-Balter,
Gunther, Gregg). A number that violates any of these is inadmissible.

1. **Open-loop load, always.** Fire requests on a *scheduled* arrival rate, decoupled
   from completions. A closed-loop driver (send next when last returns) self-throttles
   exactly when the system stalls → **coordinated omission** → p99.99 under-reported by
   up to 4–5 orders of magnitude. Latency is timed from when a request *should* have
   been sent, not when it went out.
2. **Tails, never means.** Distributions are multi-modal (warm / page-fault / queue-stall).
   Report **p50 / p90 / p99 / p99.9 / p99.99 / max**, each tagged with the concurrent
   load it was measured at. Max is signal, not noise. Merge histograms losslessly; never
   average percentiles.
3. **The tail dominates at scale.** An agent step fans out to N ops and waits for the
   slowest. Per-op p99=10ms → a 100-op step has ~63% chance of hitting it → p99 becomes
   the *median* end-to-end. Optimize tails, not medians.
4. **Find the knee, report the curve.** Ramp arrival rate through saturation and *past*
   it; plot throughput / goodput / p99 vs offered load. The knee is where p99 goes
   non-linear. Fit the Universal Scalability Law for the ceiling + retrograde region.
   Peak throughput past the knee is a lie.
5. **Everything under load, edge included.** Measure from the client edge (CF → Caddy →
   CP → host → vsock), not an internal shortcut. Overcommit under a memory-*touching*
   workload; isolation & fault-recovery while *saturated*, not idle.
   Retain every failed open-loop operation without retry and classify it in the raw
   report (`http_<status>`, `timeout`, `network`, `unknown`) so edge failures cannot be
   confused with graceful capacity refusal or silently disappear behind retries.
6. **Cold vs warm reported separately; errors counted; losses published.** An op slower
   than SLO counts as failed. State where we lose.
7. **Reproducible substrate.** Pin & disclose: bare-metal SKU, CPU+microcode, host+guest
   kernel, hypervisor version, image size+contents, region, storage backend, network.
   ≥3 runs on fresh hosts; ≥10⁴ samples for p99.9; ≤5% run-to-run variance or **fail loud**.

---

## 3. Metric taxonomy

**Latency** (each: p50/p99/p99.9/max @ stated concurrency): cold spawn (no pool/snapshot,
API→first-exec), warm spawn (pool hit), snapshot restore (eager vs lazy; first vs steady),
snapshot create, boot-to-ready decomposition (VMM fork → kernel → init → agent → first exec),
exec round-trip, fork/clone, file I/O (fio matrix), teardown-to-reclaim, in-sandbox net RTT.

**Throughput/scale:** max sustained spawn rate @ SLO, concurrent sandbox ceiling, density
per host/core @ stated size, requests/sec @ SLO, **goodput** vs offered load, time-to-100k.

**Efficiency:** memory overhead per sandbox (pmap), CPU overhead of isolation, CoW/reflink
page-share ratio, achievable overcommit under touch, sandboxes/GB-RAM, **$/sandbox-hour AND
$/agent-task**.

**Reliability:** recovery-time distribution per fault, requests-lost during failover,
data-integrity under chaos, error rate under saturation, availability (nines vs SLO),
pool-hit ratio, **RTO / RPO**.

**Correctness-under-load:** isolation holds under stress, noisy-neighbour victim-p99
inflation, graceful-degrade vs collapse, tail under contention.

---

## 4. THE EXHAUSTIVE FLOW CATALOG — every case we could encounter

Every flow below is a benchmark case: **trigger → expected behaviour → the hard invariant →
what we measure.** Each runs **under a representative workload mix** (§5), never idle. The
loop's job is to drive every one, harden it, and add a permanent regression guard. This is
the master list — "all the flows across that we could potentially encounter."

### A. Sandbox lifecycle
- A1 Cold create (no pool/snapshot) → running → first exec. *Invariant:* reaches running or clean error; never stuck-provisioning. *Measure:* end-to-end p99.
- A2 Warm create (pool/seed-baker hit). *Measure:* pool-hit ratio, warm p99.
- A3 Create from named template vs inline image (build path). *Measure:* build-once, cache-hit on repeat.
- A4 Exec (single + streaming + long-running + concurrent execs on one sandbox).
- A5 Fork / clone (CoW branch of a running sandbox) — the agent tree-search primitive. *Invariant:* persistent rootfs bytes at fork time appear in the child and parent/child writes diverge; volatile tmpfs state is not promised by the disk-only API. *Measure:* fork p99, page-share ratio.
- A6 Snapshot create → restore (eager + lazy). *Invariant:* persistent rootfs bytes are restored byte-identically and the signature verifies; volatile tmpfs state is not promised by the disk-only API.
- A7 Pause/resume, stop/start (waited + unwaited).
- A8 Resize (cpu/ram/disk up & down) on a live sandbox.
- A9 Auto-stop (idle TTL) → auto-archive → auto-delete (clock-driven lifecycle). *Invariant:* TTLs fire, resources reclaimed.
- A10 Delete → full reclaim. *Invariant:* teardown-to-reclaim gap = 0; no leaked rootfs/TAP/IP/cgroup.
- A11 Rapid create/delete churn (thousands, short-lived). *Measure:* churn creates/sec sustained.
- A12 Concurrent operations racing on the same sandbox (delete-while-exec, resize-while-fork).

### B. Host / node — planned operations
- B1 **Drain / graceful retire** (`/admin/hosts/:id/drain`) → reconciler cold-migrates stopped sandboxes off, ephemeral auto-stop empties the rest. *Invariant:* zero running sandbox dropped. *Measure:* evacuation time, per-sandbox migration latency.
- B2 **Warm stateful migration node→node** (stop-snapshot + CAS fetch to peer, reboot there). *Invariant:* exact target placement, persistent state fidelity, zero colocated-neighbour loss, and public exec-path recovery within 60s. *Measure:* migration latency and downtime per sandbox. `warm-migration` covers both directions on agent1 and fails closed on unclassified or CPU-incompatible hosts.
- B3 **Add a node** mid-load (`host-install` join). *Invariant:* scheduler spreads onto it. *Measure:* does the knee move linearly (horizontal-scale proof) or does CP/scheduler bottleneck.
- B4 **Host-agent restart** (KillMode=process) — VMs must survive the agent bouncing. *Invariant:* zero VM interruption (zdt-probe 6997/6997).
- B5 **Host kernel / hypervisor upgrade** (drain-reboot-cycle).
- B6 **Rolling fleet upgrade** (deploy-hosts one-at-a-time, health-gated).
- B7 **Planned datacenter/rack maintenance** (drain a whole rack/AZ ahead of a maintenance window).

### C. Host / node — failures (unplanned)
- C1 **Node death — hard** (power pulled / kernel panic / "machine catches fire"). Reconciler detects host-loss → auto-failover from S3 continuous backup. *Invariant:* running sandboxes restored or cleanly marked lost — never phantom-running. *Measure:* **detection time, restore time, RPO (data lost), RTO (time to serve).** `physical-host-loss` automates the real Elastic Metal power-off and survivor restore on agent1, then requires the returned source's persistent `pt-br0` network unit before declaring recovery.
- C2 **Node flaky / grey failure** — intermittent: high latency, packet loss, disk slow, heartbeat jitter. *Invariant:* CP detects degradation and stops scheduling to it before it fully dies. *Measure:* time-to-quarantine.
- C3 **Node partial** — one subsystem dies: KVM/CH crash, virtiofsd crash, TAP/bridge down, nft flush. *Invariant:* affected sandboxes recover or fail cleanly; host self-heals or de-registers.
- C4 **Node reboot** (unplanned, then comes back). *Invariant:* re-registers under same host-id; recovers/rehydrates live VMs; no double-scheduling.
- C5 **Node comes back after being declared dead** (split-brain avoidance). *Invariant:* no two hosts claim the same sandbox; fencing holds.
- C6 **Disk fill** on the data dir during spawns. *Invariant:* refuse new spawns cleanly (no corruption of existing); alert. `chaos --case disk-pressure` pressures one placement host beyond 90%, requires its explicit cordon plus exact public 503 capacity envelope, keeps an existing guest byte-correct/exec-reachable, and proves same-host recovery after cleanup.
- C7 **Disk failure / RAID degrade** on the data RAID0. *Measure:* blast radius, restore from backup.
- C8 **Clock skew / NTP drift** on a host (breaks TLS, tokens, snapshot timestamps).
- C9 **Resource exhaustion** — fd/PID/inode/memory exhaustion on the host itself (not a sandbox).

### D. Control plane
- D1 **Blue-green deploy under load** (SO_REUSEPORT swap). *Invariant:* zero dropped request (zdt-probe).
- D2 **CP wedge / freeze** (alive but not serving — the 2026-08-08 SEV-1 class). *Invariant:* application-backed watchdog fires, replaces the stuck process, and restores public create→exec→delete before the independent rescue bound. *Measure:* detection plus end-to-end RTO; rescue use is a failure.
- D3 **CP crash / OOM / restart.** *Invariant:* recovers, no in-flight corruption, host-agents reconnect.
- D4 **CP failover** (multi-node, leader re-election under load). *Measure:* RTO, requests-lost.
- D5 **Bad deploy → auto-rollback** (health gate fails the new colour). *Invariant:* old colour keeps serving; no traffic to broken build.
- D6 **Migration applied on deploy** (expand-only) races an old colour. *Invariant:* both colours tolerate the schema during the window.
- D7 **Config/env drift or bad render** (`env.sh`). *Invariant:* refuses to drop keys; bad env fails only the incoming colour.
- D8 **CP overload** — API flooded (spawn storm, poll storm). *Invariant:* rate-limits hold, CP stays responsive, degrades gracefully.

### E. Database
- E1 **DB unreachable** (network / down). *Invariant:* honest alerts (db_unreachable), graceful HTTP 503 `database_unavailable` refusal, no successful or phantom scheduling, existing-guest byte fidelity, and bounded recovery. `chaos --case postgres-outage` stops only the agent1 CP's local PostgreSQL cluster after arming an independent 90-second rollback timer, probes public health/auth/create/exec through the fault, inspects sanitized installed-alert evidence, restores the service, and requires post-recovery create→exec→delete liveness.
- E2 **DB failover** (primary → standby). *Invariant:* a distinct synchronous standby and supported HA controller exist before fault injection; promotion is fenced, committed state is not lost or duplicated, and the connection pool recovers. *Measure:* RTO/RPO, requests lost, ambiguous mutations, connection-pool behaviour. `chaos --case postgres-failover` currently fails closed at topology preflight and will not stop a sole primary.
- E3 **DB point-in-time restore** from WAL after data loss/corruption. *Invariant:* a named restore point retains the last committed good transaction and excludes later corruption; validation restores into an isolated second cluster, never over live state. *Measure:* base-backup time, archive lag, RPO/RTO. `postgres-pitr` is the agent1-only live guard.
- E4 **Pooler quirks** (transaction pooler: no prepared stmts / LISTEN across checkouts).
- E5 **DB slow / lock contention / connection exhaustion** under load. *Invariant:* graceful, no cascade.
- E6 **Migration failure / half-applied** mid-deploy. *Invariant:* aborts before swap, batch rolled back.

### F. Storage / data / backup
- F1 **S3 outage / stall** during archive / restore / CAS fetch. *Invariant:* local-pinned templates still work; retries; no data loss. `chaos --case s3-outage` faults only one host-agent's S3 endpoint, proves the CP channel and a colocated guest remain live, requires all configured archive attempts to execute and fail without a destructive marker while local bytes survive, then proves S3 capability and archive→restore fidelity recover.
- F2 **Continuous backup → host-loss restore** (the C1 recovery path). *Measure:* backup lag (RPO), restore fidelity. `durability` guards VM-process loss; `physical-host-loss` guards a real source-server power-off and signed restore on the survivor.
- F3 **Snapshot signature tamper** (Ed25519). *Invariant:* tampered snapshot refused.
- F4 **CAS GC under churn** (GC chunks while forks/snapshots race). *Invariant:* no live chunk GC'd; no dedup corruption.
- F5 **Volume create / attach / mount / detach**; single-attach contention; volume host-loss. *Invariant:* single-attach enforced; data survives host restart.
- F6 **Backup corruption / restore-from-corrupt** — detect and fail, don't restore garbage.
- F7 **Cross-region backup replication** (for region-loss recovery, §I).

### G. Network / edge
- G1 **Cloudflare ↔ origin churn** (our live 525-class cold-handshake). *Invariant:* transient, self-heals; loop drives it to zero.
- G2 **Public preview gateway / host edge-proxy (Bun :80) restart or routing drift.** *Invariant:* a private signed URL traverses trusted wildcard TLS → CP owner lookup → signed route hint → owning host → guest and returns the exact marker; multi-host placement and certificate renewal cannot turn it into TLS failure or `no-such-sandbox`.
- G3 **vsock RPC partition** (CP ↔ host :18048 severed mid-exec). *Invariant:* exec fails cleanly, reconnects, no zombie.
- G4 **Host network flap** (interface down/up, packet loss, latency injection). *Invariant:* heartbeat gap tolerated within threshold, then quarantine.
- G5 **DNS failure / propagation** (Cloudflare records, cert issuance).
- G6 **Cross-region routing / region-pinning** under partition.
- G7 **Egress proxy** — per-sandbox nft policy + org-secret injection under load. *Invariant:* secret never reaches the guest; one tenant's secret never leaks to another.
- G8 **Preview-URL HMAC** token forgery/expiry under load.

### H. Capacity / saturation / fairness (L2)
- H1 **Push to the knee and past it.** *Invariant:* clean refusal (503/queue), no corruption, full recovery after. *Measure:* graceful-degrade vs collapse curve, then sustain the last healthy pre-knee rate until p99, goodput, and error rate all return within the fixed baseline tolerance; publish recovery RTO or an explicit timeout.
- H2 **CPU overcommit ceiling** (ticket cap) + **real-CPU failsafe** (refuse-pct). *Measure:* achievable overcommit under touch.
- H3 **RAM pressure / OOM** (1× cgroup cap, KSM dedup). *Invariant:* OOM kills the offending sandbox, not neighbours/host.
- H4 **Noisy neighbour** — fork bomb / IO storm / mem hog in one sandbox. *Measure:* victim p99 inflation vs neighbour aggression (fairness bound).
- H5 **Spawn storm / thundering herd** (100k simultaneous creates). *Measure:* time-to-N, failure count, tails (the ComputeSDK Scale Invitational).
- H6 **Rate-limit correctness** under concurrent hammering (preauth/spawn/org-mut).

### I. Region / datacenter / catastrophic
- I1 **Whole region / datacenter loss** ("datacenter burning") — every host + CP + DB in one region gone. *Invariant:* another region takes over (or clean, bounded, communicated outage). *Measure:* region-failover RTO/RPO.
- I2 **Multi-region failover** + failback. *Invariant:* no split-brain, no double-scheduling across regions.
- I3 **Cross-region latency / partition** (region A can't see region B).
- I4 **Provider/account-level failure** (Scaleway project/API outage, quota hit). *Invariant:* can't provision new hosts → graceful, alert, no data loss on existing.
- I5 **Correlated failure** (a bad deploy or a shared dependency takes out many hosts at once).

### J. Isolation / security under load (L2)
- J1 **Cross-org access attempt** while saturated. *Invariant:* denied.
- J2 **Guest escape attempt** (kernel/CH surface) under load. *Invariant:* contained.
- J3 **L2 anti-spoof** (spoofed MAC/IP during a storm). *Invariant:* enforce-mode drops; audit counts.
- J4 **Path traversal / API abuse** under load.
- J5 **Secret exfiltration** — one tenant tries to read another's injected egress secret under concurrency. *Invariant:* never.
- J6 **Resource-based side channels** between co-tenants.

### K. Identity / quota / billing
- K1 **Credit exhaustion → billing gate** (402) mid-workload. *Invariant:* enforced without corrupting running state; idempotent under retry.
- K2 **Org tombstone / deletion** with live sandboxes. *Invariant:* clean teardown, no orphans.
- K3 **API key / token revocation** mid-session. *Invariant:* immediate effect, no stuck sessions.
- K4 **Signup/auth surge** (auth-DB load).

### L. Observability / self-healing (the health story)
- L1 **Heartbeat gap → host quarantine → recovery.** *Measure:* detection latency.
- L2 **Alert fires on real incident** (stuck_provisioning / host_silent / queue_backlog / failed_commands / db_unreachable) — and **doesn't** on non-incidents (no false pages).
- L3 **Alert independence** — alerting must survive the thing it monitors dying (off-box). *(gap — alert-cron colocated.)*
- L4 **Reconciler drift healing** — phantom-running reap, orphan cleanup, causal state propagation under load.
- L5 **Status-page SLI honesty** — induced incident must show red (anti sea-of-green).
- L6 **Self-heal loops** — do they converge, or oscillate/thrash under sustained fault.

---

## 5. Workload profiles (what runs *inside* sandboxes)

The driver assigns these to sandboxes and mixes them at ratios to model real traffic.
The **canonical agent trace** is the headline workload: `create → exec×k → fork×n →
snapshot → restore → destroy` with realistic sizes (2–4 vCPU, 2–8 GiB, a real repo).

| Profile | Exercises |
| --- | --- |
| idle/ping | lifecycle churn, TTL paths |
| cpu-bound (compile/bench) | overcommit ceiling, fairness |
| mem-bound | 1× RAM cap, OOM, KSM |
| io-bound (git clone / installs / big files) | reflink CoW, disk pressure |
| net/egress | egress proxy + secret injection |
| exec-chatty (1000s small execs) | vsock RPC throughput |
| **fork-heavy (boot→fork N→discard)** | **the AI-agent pattern; CoW fork fast path** |
| snapshot/restore churn | CAS + signed snapshots |
| preview-serving (HTTP under load) | edge-proxy `*.sbx` path + HMAC |
| long-running stateful + volumes | soak leaks, volume stability |
| **SWE-bench Verified task** | **the buyer-trusted anchor: tasks/hour + $/task + success%** |
| pathological (fork storm, huge image, malformed) | edge cases |

---

## 6. Competitor anchors (what to beat)

**Marketing bar:** Daytona sub-90ms cold · Blaxel 25ms resume · CodeSandbox <1s clone /
500ms resume (userfaultfd CoW) · Runloop 100ms exec RTT · Firecracker <5MiB/VM + 150
microVMs/s/host.

**Measured bar (independent):** Northflank **100k concurrent in 24s, 0 failures, P99
allocate 566ms / readiness 733ms** (ComputeSDK Scale Invitational — the one to beat) ·
Modal **1M in <60s, 50k/customer** · Cloudflare Containers **p50 1.7s / p95 23.9s**
(Alchemy — the blown tail is the opening).

**Green-field (market publishes nothing — our wedge):** end-to-end exec RTT, fork-under-load,
per-sandbox isolation overhead, **failover RTO/RPO**, and honest end-to-end-under-churn cold start.

---

## 7. Credibility — the proof artifacts (or it's benchmarketing)

A benchmark nobody else can rerun is advertising. To claim we compete on scale, publish:

1. **Open, one-command, multi-provider harness** (public repo, MIT). Neutral spec (agent
   trace + SWE-bench anchor) + one **vendor-tunable driver per provider** (us, e2b, Daytona,
   Modal) behind a fixed interface — competitors can PR their own driver (defeats "you
   sandbagged our config").
2. **Head-to-head on identical workloads + cost-matched hardware.**
3. **Full tail distributions** (HDR, CO-corrected), engine-restore vs end-to-end separately.
4. **Capacity curves + breaking points** — show where we break, honestly.
5. **Cost-normalized:** `$/1000 sandbox-min` AND `$/SWE-bench-task`, two competitor
   denominators (on-demand list + committed), each vendor's real billing model.
6. **Raw data published** (per-run JSON in the repo), not screenshots.
7. **Public dashboard, continuously re-run in CI.**
8. **Written methodology + Limitations + where we lose.**
9. **Path to third-party reproduction** (the Benchmark Paradox: a self-run sweep is
   inherently suspect → invite reproduction, accept competitor driver PRs).

**Anti-patterns that get benchmarks dismissed:** asymmetric tuning, cherry-picked
workloads, apples-to-oranges hardware, hidden config, means-not-tails, testing idle,
non-reproducible setup, peak-throughput-past-the-knee, closed-loop capacity claims,
short runs hiding leaks, stale-platform comparisons.

---

## 8. Layout

```
agent1/bench/
  BENCHMARK.md      this spec (source of truth)
  hdr.ts            HDR latency recorder — tails, lossless merge, CO-aware
  provider.ts       fixed provider interface + Platinum driver (competitor drivers slot in)
  workload.ts       agent-trace sessions + profiles + the §4 case catalog as data
  driver.ts         open-loop arrival-rate load generator (CO-corrected), ramp-to-knee
  layer1.ts         L1 perf: latency profiles + scale ramp + knee → capacity profile
  chaos.ts          L3 chaos: §4 B/C/D/E/F/G/I flows injected under load; RTO/RPO + invariants
  durability.ts     C1/F2: remote backup → VM loss → signed restore + RTO/RPO
                    plus real physical-host power-off → survivor restore
  liveness.ts       30s liveness gate (replaces the old bench as the cheap CI check)
  run.ts            CLI: --lane --layer --workload --rate --duration --json
  coverage.ts       the §4 flow catalog as a machine-checkable coverage matrix
  reports/          (gitignored) raw per-run JSON — the published evidence
```

Output is never a 0–100 score. It's a **capacity profile**: knees, tails, recovery
times, RTO/RPO, cost-per-task — frontier vectors the loop pushes outward, with a gate
that fails on any frontier moving *inward*.
