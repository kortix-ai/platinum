# DECISIONS — decision log (semantic memory)

Format: `date · decision · why · status` (✅ kept · ↩️ reversed · 🔨 provisional).
Every architectural / engineering / product decision + the reasoning, so nobody re-litigates
it. Amend status in place when a decision changes; keep the trail.

- **2026-08-11 · Run the harness Kortix-native, not a bespoke runtime** — Kortix already ships
  the exact continual-harness protocol (agents + skills + triggers + CR flow); reuse it. ✅
- **2026-08-11 · `agent1` is a 4th lane like dev/staging/prod, fully isolated** — own Scaleway
  org/project/CP/host/DB/S3/domain/dotenvx keypair; `env.sh check` enforces pairwise isolation.
  Blast radius is its own; the harness holds agent1 creds only. ✅
- **2026-08-11 · Split-box topology (CP instance + bare-metal host), matching staging/prod** —
  Scaleway VMs don't expose KVM for Cloud Hypervisor, so the sandbox host must be bare-metal;
  the CP can be a cheap instance. ✅
- **2026-08-11 · API host is `agent1-api.platinum.dev`, NOT `api-agent1`** — the `api-agent1`
  label is poisoned in the Cloudflare zone (resolves empty on the authoritative NS). ✅
- **2026-08-11 · Caddy uses a Cloudflare Origin Certificate, not `tls internal`** — `tls
  internal` caused intermittent CF→origin 525 under concurrency. ✅
- **2026-08-11 · Host talks to the CP directly (/etc/hosts pin), bypassing Cloudflare** — CF
  resets long-poll/heartbeat; the host registered but went silent. ✅
- **2026-08-11 · `PT_COOKIE_DOMAIN=.platinum.dev` (parent)** — a sibling API host can't set a
  cookie for the FE host, so login silently dropped the session ("nothing happens"). ✅
- **2026-08-11 · DELETE the 100/100 scorecard; benchmark = capacity profile** — the fixed-
  threshold single-op idle bench measured nothing about scale/load/failure. Replace with a
  3-layer (perf/adversarial/chaos) open-loop, coordinated-omission-corrected, tails-not-means
  benchmark that reports frontiers (knees, tails, RTO/RPO), not a score. ✅
- **2026-08-11 · Adopt the ComputeSDK Scale-Invitational + Alchemy methodologies; the honesty
  wedge is end-to-end-under-churn cold start + fork-under-load + RTO/RPO** — the whole market
  publishes warm best-case numbers; measured reality is 5–10× worse. We win on the honest,
  reproducible, adversarially-verified numbers nobody else publishes. ✅
- **2026-08-11 · The loop is a colony (harness=fix, adversary=break, reflector=refine) +
  local Codex goal-loop** — one goal, three renewable fuel sources (adversary findings,
  benchmark frontiers, prod error stream). ✅
- **2026-08-11 · Unify all naming under `agent1`** — branch/lane/env/hosts/workshop/memory/
  triggers share one name. ✅
- **2026-08-12 · Migrate agent1-host data dir to XFS reflink=1 (loop-backed, fail-closed
  migration in `infra/01-bootstrap.sh`)** — root cause of post-saturation recovery failure was
  ext4 full-copy amplification (968 clone attempts → full 1 GiB copies, not CPU/ticket
  saturation). Result: knee 12→24/s, recovery >133s→~15s, clone p50 4.4s→1.2s. ✅ (goal-loop cycle 5)
- **2026-08-12 · Adopt sessionboard's memory rules for agent1** — repo-as-source-of-truth,
  numbered-amendable RULES, DECISIONS log, TASKS tracker, HISTORY + verbatim PROMPTS,
  document-everything-immediately. 🔨 (this change)
- **2026-08-12 · Keep a second protected, same-family agent1 recovery host and require
  CAS-portable templates before C1 tests** — a healthy second host provided no failover
  while the only base template remained pinned to the builder. Chunkifying the template
  made survivor placement work; real source-metal power-off then restored signed bytes
  automatically at RTO 620.1s / RPO 5.5s. ✅
- **2026-08-12 · Accelerate C1 only with independent provider fencing, and count a
  source recovered only when its VM network is persistent** — heartbeat silence is
  ambiguous, while Scaleway terminal `stopped` proves the old hardware cannot run a
  duplicate guest. Provider uncertainty fails closed to the 10-minute path. A host
  that heartbeats without `pt-br0` is not usable recovery. Four held real-metal runs
  now bound RTO at 38.3–40.9s; signed state and source network readiness held. ✅
- **2026-08-12 · Make verification lane-discovered and feature-aware, while keeping
  supported flows fail-closed** — production-parallel cells need not share prod's
  historical template names or optional flags. The smoke suite now selects a ready
  template and its declared minimum shape, explicitly skips disabled signup/share/
  volume surfaces, but requires every supported mutation and all ten below-knee creates.
  Each mutation is issued once and cleanup is bounded so the verifier cannot become an
  availability fault. Five identical agent1 runs held with zero supported-flow failures. ✅
- **2026-08-12 · Separate correctness-corpus load shape from capacity benchmarking** —
  deep verification should exercise races and state invariants at the discovered
  template's minimum legal/default shape; L1/L2 own saturation. The old hardcoded 8 GiB
  shape reproduced the known CP wedge at 51 in-flight requests before completing, while
  the bounded default-shape suite completed repeat-five and exposed three stable platform
  failures without sacrificing lane health. Supported assertions remain fail-closed. ✅
- **2026-08-12 · State-fidelity guards must follow the disk-only contract** — user
  snapshot/restore and one-shot fork cold-boot from a captured rootfs; guest `/tmp` is
  intentionally tmpfs and cannot prove disk fidelity. A5/A6 now require byte identity
  and CoW divergence on persistent `/root`. Five identical live runs held both guards. ✅
- **2026-08-12 · CP watchdog health is application-backed and customer RTO ends at exec** —
  a timer can still pulse while handlers or the DB path are wedged, and shallow `/health`
  returned before placement reconverged in the first live run. Each pulse therefore
  requires the active color's private DB-backed HTTP probe; BENCH_VERSION 7 measures from
  SIGSTOP through public create→exec→delete and fails if its independent rescue fires.
  Three identical live runs held at 30.3–37.8s end-to-end RTO. ✅
- **2026-08-12 · Public previews terminate TLS on the stable CP gateway and route to
  hosts with signed hints** — host-pinned wildcard DNS made preview availability depend
  on one machine and could not serve HTTPS; a two-host recovery cell also needs owner
  resolution after placement/failover. Both flat and region-labelled DNS now target the
  CP, Caddy uses public DNS-01 TLS, and every host edge fails closed unless it shares
  `EDGE_HINT_SECRET`. BENCH_VERSION 8 requires a verified-TLS guest marker round-trip. ✅
- **2026-08-12 · Agent-1 owns complete GitHub Environment deployment inputs and smoke
  targets only its canonical API name** — repository-level SSH material and branch state
  were insufficient proof: the selected environment had no hosts, and the smoke workflow
  used a poisoned DNS label. Agent-1 now owns its verified target/host keys/deploy key/token,
  while `agent1-api.platinum.dev` is the sole CI smoke endpoint. Exact-SHA workflow
  `31570356505` proved the full release path without touching another lane. ✅
- **2026-08-12 · Treat stress/isolation as a lane-discovered bounded correctness slice,
  and do not award H3 when the injector cannot trigger OOM** — prod-only fixtures and
  serial unbounded cleanup measure verifier drift and risk lane health, while a skipped
  injector is not proof of memory isolation. Five identical supported-flow runs held;
  H3 stays open for a deterministic cgroup-pressure guard. ✅
- **2026-08-12 · CAS verification follows authoritative placement/storage state and
  preserves unproven S3 outage as a gap** — public names are not on-disk directories,
  one preselected host cannot observe two-host scheduling, and fixed five-minute ages do
  not override per-command visibility policies. BENCH_VERSION 10 uses lane inventory,
  DB rootfs paths, actual placement, fleet-wide warmer evidence, and policy timeouts.
  The broad OUTPUT-443 S3 challenger was rejected because it also severed CP traffic;
  no outage pass is awarded until a process-scoped injector exists. ✅
- **2026-08-12 · Keep live perf verification API-only and separate from local capacity
  manipulation** — fixed-workload corpus checks must discover lane fixtures, fail when any
  operation fails, and clean boundedly. Open-loop L1 owns competitive tails/knees;
  `perf-quick.sh` remains a local utility because its direct DB rewrites cannot safely or
  honestly measure a production-parallel lane. BENCH_VERSION 11 locks repeat-five. ✅
- **2026-08-12 · Runtime owns the complete nft attachment skeleton, and async archive is
  proven only at terminal convergence** — an installer-owned `forward` chain can disappear
  while the host remains heartbeat-ready; the host agent therefore self-heals the table and
  priority-0 base chain before guard/policy work. An archive HTTP acceptance only proves a
  command was queued, so compatibility evidence waits for `archived` before cleanup.
  BENCH_VERSION 12 locks both rules with five live vendor runs. ✅
- **2026-08-12 · Preserve the last authenticated host routing address when transient
  public-IP discovery returns empty** — host identity is durable control-plane state; one
  failed external discovery request must not erase a previously authenticated address and
  strand CP-to-host routing. The agent still tries three bounded discovery sources, while
  an explicit new non-empty address remains authoritative. Live on agent1 at
  `git:d1f3c489e151`; the routing invariant held across repeated restarts. ✅
- **2026-08-12 · Do not certify BENCH_VERSION 13 stability from routing recovery alone** —
  the final repeat-five opened a suspected host-agent restart/automatic-backup failure
  and a post-CP recovery-oracle race. Keep the causal routing repair, rank the new failures
  P0, and require a clean unchanged repeat-five before calling the stability slice locked.
  **AMENDED:** host journals refuted the backup attribution; BENCH_VERSION 14 corrected the
  serial/deadline oracle and a clean five-guest repeat-five locked D3/B4 at CP RTO
  1.512–1.560s and host-agent RTO 19.856–21.091s. ✅
- **2026-08-12 · Make E3 recovery proof non-destructive and transaction-exact** — keep
  continuous WAL plus retained physical backups in the agent1-only S3 namespace, then
  validate recovery in a disposable second PostgreSQL cluster at a named restore point.
  The benchmark must retain a committed pre-target row and exclude the later corruption
  surrogate; restoring over the live primary or treating backup upload as recovery proof
  is forbidden. Three consecutive BENCH_VERSION 15 drills held; automatic failover and
  cross-region/object-account durability remain explicitly separate gaps. ✅
- **2026-08-12 · Treat filesystem capacity as admission telemetry, not dashboard telemetry** —
  the scheduler's 90% hard floor is ineffective if `fsAvailBytes` is refreshed only with a
  five-minute recursive storage walk. A cheap statfs snapshot now rides every heartbeat,
  while category walks keep their slow cadence. C6 proof must isolate one actual host,
  require its explicit disk-pressure cordon and exact public capacity-refusal envelope,
  preserve an existing guest, then prove automatic uncordon and same-host recovery. Three
  consecutive BENCH_VERSION 16 runs held; the generic multi-host false-green case is retired. ✅
- **2026-08-12 · Detect deploy-blocking host work by executable plus argv, never a broad
  full-command regex** — the remote SSH parent contains the entire rollout program, including
  any embedded `pgrep -f` expression, so bracket tricks only exclude the observer child and
  cannot exclude its wrapper. The dedicated classifier counts only real backup/archive tar
  and template/podman executables. Exact-SHA two-host rollout time fell from 11m13s to 1m48s
  while every health and VM-preservation gate held. ✅
- **2026-08-12 · Reject the VM-scope OOM challenger until host rolls prove recurring
  scheduler heartbeats** — `OOMPolicy=kill` is directionally stronger than the observed
  champion's `memory.oom.group=0`, but both its rollout and the full source revert passed
  a gate that watched only initial registration/readiness while recurring heartbeats later
  froze. Keeping any challenger under an invalid availability gate would violate the
  reliability goal. The source change and benchmark are reverted; agent1 temporarily runs
  the known-heartbeating old binary with S3/CAS explicitly degraded. A current build may
  return only after repeated `last_heartbeat` advancement beyond 30s and authenticated
  create→exec→delete pass. H3 remains open. ⏳
- **2026-08-12 · Host releases require an authoritative regular heartbeat beyond the
  scheduler freshness cutoff, then a customer-path lifecycle** — startup registration,
  readiness, and the minimal capability heartbeat exercise a smaller wire body and can
  all pass while regular telemetry is schema-invalid. The agent therefore logs accepted
  sequences only after the CP response, the rollout requires `seq>=7` after 30 seconds,
  and CI finishes with public create→exec→delete. Exact Agent-1 workflow `31607419872`
  held this contract on both hosts. ✅
- **2026-08-12 · Destructive VM fault probes follow authoritative placement and exact
  process identity** — a fixed SSH alias makes a multi-host durability guard topology-
  dependent, while broad process matching can select its own remote wrapper. BENCH_VERSION
  18 resolves `host_id` through authenticated inventory, requires that host ready and
  proxy-reachable with a safe IP, then selects an exact Cloud Hypervisor executable whose
  cmdline contains the sandbox ID. Three cross-host signed restores held. ✅
- **2026-08-12 · Reject atomic VM-scope OOM policy until death publication is bounded on
  every host** — `OOMPolicy=kill` correctly changed `memory.oom.group` from 0 to 1 and
  preserved every colocated neighbour plus the host agent, but host-2 did not publish
  terminal victim state inside the fixed 30s RTO. Journals attributed the delay to
  `watchCHExit` blocking on a lingering `systemd-run --scope` wrapper rather than the
  underlying Cloud Hypervisor identity. Keep BENCH_VERSION 20 as the fail-closed guard,
  revert the product policy, and require a direct death-detection challenger to pass
  repeated explicit runs on both hosts before atomic OOM containment can ship. ⏳
- **2026-08-12 · Reject direct VMM death detection until the complete H3 clock is
  deterministic** — exact API-socket identity plus pidfd reduced OOM-killed VMM
  death-to-publication to 57ms, but the scored clock begins at fault initiation and one
  repeated host-2 run still crossed 30s because kernel OOM occurred at 30.995s. Also
  reject the cold 1x-cap variant that produced no OOM inside the guard window. Preserve
  both negative reports; next separate trigger, death, and publish timestamps without
  changing the end-to-end pass condition. ⏳
- **2026-08-12 · Decompose H3 causally but keep one unchanged end-to-end pass gate** —
  streamed allocator and cgroup-OOM markers distinguish memory-pressure delay from VMM
  death publication, while the scored invariant remains terminal state within 30s from
  fault initiation. BENCH_VERSION 21 measured allocator→OOM at 12.6s/23.5s and
  OOM→state at 0.7s/0.2s across the two hosts; this ranks deterministic pressure as the
  next subproblem without certifying the non-atomic `memory.oom.group=0` champion. ✅
- **2026-08-12 · Host-command dedupe identity includes the control-plane attempt** —
  at-least-once redelivery of one attempt must remain deduped, but an intentional retry
  of the same command row is a new execution. The CP increments `attempts` before
  re-enqueue; therefore the host key is `command_id:attempts`, not command ID alone.
  BENCH_VERSION 22 reproduced the old ACK-without-execution hang, exact-SHA Agent-1 roll
  `31621573296` deployed the fix, and both hosts then exhausted 3/3 scoped S3-failing
  archive executions before recovering with byte fidelity. ✅
- **2026-08-12 · File streaming is one ordered public contract, guarded end-to-end** —
  ranged paging and SSE watches share the same guest file path but have distinct failure
  oracles. BENCH_VERSION 23 keeps them in one bounded live suite: byte equality plus
  total/EOF headers for paging, and ready-before-mutation plus heartbeat/exact path for
  watches. Five identical runs held and moved both missing coverage rows to verified. ✅
- **2026-08-12 · Snapshot families follow exact EPYC generations and B2 counts only
  under a fixed customer-path bound** — empty family is a safe refusal, but it made two
  identical EPYC 4245P agent1 hosts permanently non-migratable. Classify EPYC 4005 as
  Grado/Zen 5, distinct from 4004 Raphael and 8xxx Siena, retain the raw CPU-model match
  as a second gate, and certify stateful migration only when both directions preserve
  exact bytes/neighbours/cleanup and restore public exec within 60s. Five BENCH_VERSION
  24 runs held; the 47.6s tail remains the frontier. ✅
- **2026-08-12 · Clock-drive only the verifier row, never the lane clock, for A9** —
  public lifecycle units are minutes/days, so a useful release guard creates a real
  sandbox through the public edge and backdates only its authoritative activity and
  retention timestamps. The normal reconciler and host-agent remain the scored system;
  direct fake-row state transitions do not count. A9 certification additionally requires
  remote archive completion, capacity reconciliation, final public invisibility,
  quiesced commands, and zero live leak. Five BENCH_VERSION 25 runs held. ✅
- **2026-08-12 · Resize truth spans guest topology, control-plane state, and host
  accounting** — a successful `/resize` response or `state=running` alone cannot prove
  that CPU/RAM/disk changed without data loss or capacity drift. BENCH_VERSION 26 pauses
  before each cold resize, verifies persistent bytes and guest-visible topology against
  the authoritative row, reconciles every host allocation counter, requires immutable
  HTTP 400 disk-shrink refusal, and finishes through the resume alias. Five repeat runs
  held across both agent1 hosts. ✅
- **2026-08-12 · Explicit snapshot clone is a separate state-branch contract from
  one-shot fork** — snapshot/restore and `/fork` coverage does not prove that a caller-
  selected snapshot remains cloneable after the parent advances. BENCH_VERSION 27
  therefore snapshots one rootfs version, commits later parent state, and requires the
  named-snapshot child to restore only the earlier bytes, diverge independently, carry
  truthful lineage with a fresh guest identity, reconcile capacity, and clean every row
  before green. Five identical public-edge runs held. ✅
- **2026-08-12 · Preserve HTTPS webhook hostnames for TLS SNI; retain fail-closed DNS
  validation per attempt** — Bun `fetch` does not use `tls.serverName` to override SNI
  after an HTTPS hostname is rewritten to a vetted IP, so the former pinning scheme broke
  ordinary hostname certificates and every valid HTTPS delivery timed out. Keep plain
  HTTP pinned to a vetted public IP; for HTTPS retain the original hostname, reject the
  target when any fresh DNS answer is internal, and disable redirects. This restores
  certificate-verified delivery, while the residual validation-to-connect DNS race stays
  explicit until a custom pinned connector can preserve hostname SNI. BENCH_VERSION 28
  held 5/5 after exact-SHA Agent-1 workflow `31633212571`. ✅
- **2026-08-12 · Do not count downstream 503 shedding as pre-auth rate-limit
  enforcement** — H6/D8 requires the earliest configured ingress tier to emit
  structured 429 plus `Retry-After`; a later auth semaphore can preserve health but
  still admits expensive auth work. BENCH_VERSION 29 therefore scores spawn, org-mut,
  quiet-org isolation, public health, and teardown independently, and remains red when
  the pre-auth would-block counter rises without a 429. The current `log` champion is
  documented; an `enforce` configuration is a future measured challenger, not an
  unverified cycle-end flip. 🔨
- **2026-08-12 · Keep active pre-auth enforcement on agent1 after fixed-guard proof** —
  encrypted `PT_PREAUTH_MODE=enforce` is now the agent1 champion. Exact-SHA workflow
  `31637619757`, unchanged rate-limit repeat-five (45/45), smoke repeat-five
  (110/110), independent liveness, and a fresh two-host zero-allocation audit all held.
  The log-only baseline stays retained as the before evidence. ✅
- **2026-08-12 · E1 certification requires graceful refusal and unambiguous mutation
  outcome, not merely fast database restart** — BENCH_VERSION 31 fixes the outage oracle
  at HTTP 503 `database_unavailable`, zero successful or later-materialized creates,
  honest `db_unreachable` alerting, preserved existing bytes, bounded recovery, and clean
  post-recovery liveness. Two live runs recovered PostgreSQL in about three seconds but
  violated both refusal and outcome semantics, so E1 stays red. The guard is retained;
  E2 standby failover cannot substitute for fixing these customer-visible semantics. 🔨
- **2026-08-12 · Refuse unsafe mutations at a hard database-outage circuit** — direct
  endpoint reachability errors open a short process-local rolling circuit before
  subsequent POST/PUT/PATCH/DELETE requests enter postgres-js. GET/HEAD remain recovery
  probes; pooler `CONNECTION_ENDED`/`CONNECT_TIMEOUT` events retain per-request retryable
  503 classification without globally blocking mutations. This removes the measured
  post-timeout commit ambiguity without conflating one stale pooled connection with a
  dead database. Unchanged E1 repeat-five held; keep. ✅
- **2026-08-12 · E2 must fail closed before faulting a sole PostgreSQL primary** — a
  failover benchmark may inject a database fault only after proving a distinct
  synchronous streaming standby, replication slot, and active supported HA controller
  on the exact agent1 cell. Those prerequisites reduce accidental outage risk but are
  not certification: green still requires architecture-specific fenced promotion under
  load, bounded RTO/RPO, pool recovery, and zero lost or ambiguous mutations. The first
  BENCH_VERSION 32 live preflight found none and correctly performed no fault. 🔨
