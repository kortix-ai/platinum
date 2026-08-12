# TASKS — master tracker

Source of truth for everything Marko asked + build status. Update continuously.
✅ done · 🔨 in progress · ⏳ queued · 💤 stretch/later · ❌ dropped

## Environment (the agent1 cell)
- ✅ agent1 lane like dev/staging/prod: `.env.agent1` (encrypted), env.sh/deploy/smoke wired, 4-lane isolation check
- ✅ Provisioned real Scaleway cell: project `platinum-agent1`, CP STANDARD3-X4C-16G @51.159.141.137, host EM-B130E @51.159.202.234, S3 bucket, DNS
- ✅ One-command provisioner `agent1/bootstrap/provision-agent1.sh`
- ✅ e2e verified: real microVM spawn + exec via public SDK; admin login (marko@kortix.ai)
- ✅ FE at agent1.platinum.dev (Vercel), API at agent1-api.platinum.dev (CF Origin cert)
- ✅ Secrets keyring enabled; signup opened for the team domain
- 🔨 Fold bring-up fixes back into the provisioner (DNS host, secure-mode auth, split-box) for true one-shot replication; network persistence path fixed, full one-shot replay remains
- ⏳ agent2..N cell replication (per-cell cost + org key)

## The loop (colony + goal agent)
- ✅ Continual harness on Kortix: harness + harness-reflector + session-reviewer + adversary agents; triggers agent1-{cycle,adversary,reflect}
- ✅ Local 24/7 Codex goal loop: `agent1/bootstrap/goal-loop.sh` + `goal-prompt.md` (running)
- ✅ codex skill (~/.claude/skills/codex) — drive Codex/Claude CLIs as steerable sub-agents
- ⏳ Better Stack webhook → error-ingestion session that resolves prod errors e2e (highest-leverage next build)
- ⏳ Kortix colony goes live on merge to main (triggers read the default branch)

## The benchmark (the measure)
- ✅ Nuked the fake 100/100 scorecard
- ✅ BENCHMARK.md spec: 3 layers (perf/adversarial/chaos) + rigor rules + §4 exhaustive ~70-flow catalog + competitor anchors + proof artifacts
- ✅ Engine: hdr (tails) · driver (open-loop, CO-corrected) · provider (fixed interface) · workload · layer1 (perf→knee) · chaos (host-side, RTO/RPO) · liveness · run
- ✅ First honest baselines + live chaos (host-agent-kill RTO 3.7s / 0 lost)
- 🔨 L2 adversarial layer (saturate→escape under load) — driven by the adversary agent
- 🔨 L3 chaos: remaining §4 cases (add-node-linearity, region loss); F1 scoped S3 archive outage, B2 warm migration, and E1 graceful PostgreSQL outage refusal are locked
- ⏳ Competitor drivers (e2b/Modal/Daytona) + SWE-bench anchor + cost-per-task → publishable head-to-head
- ⏳ Public reproducible harness + dashboard (credibility artifacts)
- ✅ A7/A8 lifecycle topology guard: pause/resume aliases plus CPU/RAM/disk grow,
  CPU/RAM shrink, disk-shrink refusal, persistent bytes, capacity truth, repeat-five
- ✅ A5 explicit clone-from-snapshot guard: named-snapshot time fidelity, later-parent
  exclusion, parent/child divergence, authoritative lineage/identity/capacity, bounded
  clone readiness, and self-asserted cleanup passed repeat-five
- ✅ Webhook delivery/retry guard: real `sandbox.created`, public HTTPS delivery,
  deliberate 503 persistence, bounded automatic retry, stable row, 2/2 HMAC and
  payload fidelity, and self-asserted cleanup passed repeat-five; HTTPS hostname
  delivery repaired and exact-SHA deployed on agent1
- ✅ H6/D8 live rate-limit guard: the BENCH_VERSION 29 log-only baseline emitted
  0/1500 pre-auth 429s despite 293 would-blocks. Agent1 now sets
  `PT_PREAUTH_MODE=enforce`; exact-SHA workflow `31637619757` deployed
  `a51b11da0454`, BENCH_VERSION 30 passed 5/5 (45/45 assertions), smoke passed
  5/5 (110/110 supported flows), and independent liveness/fleet cleanup held.
- ✅ E1 live fault guard: BENCH_VERSION 31 stops only agent1 PostgreSQL behind an
  independently armed rollback timer and scores alert honesty, public failure taxonomy,
  ambiguous/phantom create outcomes, persistent guest bytes, recovery RTO, liveness, and
  delayed cleanup. Coverage is 43/54 (80%), 11 partial, zero missing.
- ✅ E1 graceful outage contract: exact-SHA workflow `31640732647` deployed
  `d40ce2f22559`; the unchanged guard passed five clean sequential runs with 60/60
  exact `503 database_unavailable`, zero successful/phantom creates, alert detection
  4.148–4.152s, recovery 2.884–7.430s, marker/liveness/cleanup held. The verifier now
  excludes overlapping DB faults and scores rollback timer/lock teardown.
- 🔨 E2 automatic PostgreSQL failover: BENCH_VERSION 32 now inspects the exact live
  agent1 topology and fails closed before destructive action. The retained baseline
  proved one primary, zero streaming/synchronous standbys, zero replication slots, and
  no Patroni/repmgr; `faultInjected=false`, so RTO/RPO, fenced promotion, under-load
  request fidelity, and pool recovery remain explicitly unproven. Coverage is now
  43/55 (78%), 12 partial, zero missing.

## Memory / documentation
- ✅ agent1/memory: MEMORY (hub) · SEMANTIC · BUILD-LOG · PROCEDURAL
- ✅ Adopt sessionboard rules: RULES · DECISIONS · TASKS · HISTORY · PROMPTS/SESSIONS (this change)
- 🔨 Wire harness/adversary/goal prompts to the full document-everything protocol
- ⏳ Repair the Agent-1 PR Secret Scan baseline: current scans include historical commit
  `aaf8c3a5` and fail on old `PROMPTS.md` generic-key findings; confirm provider rotation,
  then use an audited history/baseline remedy without weakening current-diff scanning.

## Open findings (from the loop, ranked) — mirror of .kortix/memory/agent1/objectives.md
- ✅ P0 E1 DB outage semantics and ambiguous writes: two live agent1 runs detected the
  honest alert at 4.149/4.152s and recovered in 2.948/3.119s, but every create returned
  HTTP 500/internal or timed out instead of `503 database_unavailable`; 4 then 1 rows
  materialized without a successful client response. Classify direct PostgreSQL
  `ECONNREFUSED` as retryable 503 and make mutation outcome deterministic/idempotently
  discoverable under recovery. Agent1 now classifies hard reachability errors and opens
  a rolling unsafe-mutation circuit; five unchanged final runs returned 60/60 exact
  503s with zero ambiguous rows. E2 standby, fenced promotion, and under-load
  connection-pool failover remain the separate next step.
- ✅ Pre-auth rate limiting actively enforces on agent1. Before:
  `reports/agent1/verify/2026-08-12T20-17-37-009Z-rateLimits.json` was red 3/3
  with zero pre-auth 429s. After:
  `reports/agent1/verify/2026-08-12T20-32-37-349Z-rateLimits.json` passed 5/5;
  each 500-request storm produced 87–117 structured pre-auth 429s with exact
  counter agreement while every concurrent health probe and cleanup invariant held.
- ✅ First verification-corpus target hardened: lane-aware smoke now passes 5/5
  identical agent1 runs (22 supported flows/run, 0 failures, no flakes); deterministic
  fixture drift, duplicate mutations, unbounded cleanup, and the 30s S3-stop timing
  assumption fixed. Remaining suites still need the same repeat-5 treatment.
- ✅ Deep verification slice hardened and green: old fixture-drift baseline was 0/5;
  corrected state oracles and G2 routing/TLS now produce 5/5 runs with 43–44 supported
  passes, zero failures, no flakes or leaks. Remaining suites need repeat-five treatment.
- ✅ Stress/isolation slice hardened and green: old prod-only `pt-base` fixture failed
  immediately; lane discovery, legal sizing, feature-aware skips, waited stop, and bounded
  cleanup produced 5/5 back-to-back runs (85/85 supported assertions, no flakes/leaks).
  CPU noisy-neighbour inflation held at 0.94–1.07x and all bursts were 10/10; H3 OOM
  injection remains unproven rather than silently counted green.
- ✅ CAS slice hardened and green: token/host/path/placement/timeout assumptions were
  corrected; five no-cooldown two-host runs passed 191 supported assertions with no
  flake or leak, every 20-create wave was 20/20 at p95 20s, and live agent restarts
  recovered 9-12 VMs. The former T12 gap is now covered by the BENCH_VERSION 22
  process-scoped F1 guard below.
- ✅ Perf slice hardened and green: the old `pt-base` probe reported exit 0 after 0/20
  creates and the suite included a local DB-capacity rewrite. BENCH_VERSION 11 is API-only,
  lane-discovered, fail-closed, and bounded; five consecutive runs held 50/50 create-to-exec
  checks plus 100/100 exact execs with no flake or leak (create p95 281–301ms, exec p95
  279–311ms).
- ✅ File-streaming slice locked: BENCH_VERSION 23 discovers a legal lane template and
  repeat-five passed 45/45 assertions with no flake or leak. Exact first-page,
  cross-boundary, and short-EOF ranged reads held with authoritative headers; SSE emitted
  ready before mutation, heartbeat, and the exact changed path. Coverage is 35/53 (66%).
- ✅ B2 stateful warm migration locked: the initial live guard failed closed because both
  identical EPYC 4245P hosts advertised `family=""`. EPYC 4005 now maps to the distinct
  Grado/Zen 5 family; exact-SHA workflow `31624527023` rolled both hosts. Five final runs
  alternated directions and held migration 9.8–46.5s, public exec downtime 10.6–47.6s
  under the fixed 60s gate, exact target/marker/cleanup, and 0/340 neighbour failures.
  Coverage is 36/54 (67%).
- ✅ A9 ephemeral lifecycle locked: BENCH_VERSION 25 advances only one real verifier
  sandbox's policy clocks, then requires the normal reconciler/host path to stop it,
  archive it to S3, and soft-delete it with capacity convergence, quiesced commands,
  public 404, and zero live leak. The initial 0/5 was a fail-closed PostgreSQL boolean
  spelling oracle (`true` versus `t`), while every platform proof was affirmative.
  Corrected repeat-five passed 60/60 assertions: stop 5.7–7.0s, archive 11.7–73.7s,
  delete 3.3–7.0s. Coverage is 37/54 (69%).
- ✅ A7/A8 pause/resume + resize locked: BENCH_VERSION 26 passed five identical
  public-edge runs across both hosts at 135/135 assertions. CPU/RAM/disk growth was
  1.612–1.650s, CPU/RAM shrink with grown disk retained was 0.640–0.689s, final resume
  was 0.435–0.510s, persistent bytes and guest/row/capacity truth held, disk shrink
  refused without mutation, and no sandbox leaked. Coverage is 39/54 (72%).
- ✅ A5 explicit clone-from-snapshot locked: BENCH_VERSION 27 passed five identical
  public-edge runs at 70/70 assertions. Snapshot readiness was 707–720ms, clone
  acceptance 301–320ms, and clone-to-running 1.786–1.808s. Snapshot-time bytes,
  post-snapshot exclusion, child/parent divergence, authoritative lineage/fresh vsock/
  shape/placement, fleet capacity, snapshot deletion, and zero guest leak all held.
  Coverage is 40/54 (74%); webhook delivery/retry is the only missing flow.
- ✅ Webhook delivery/retry locked: BENCH_VERSION 28 passed five identical live runs
  at 70/70 assertions. Each real `sandbox.created` delivery persisted the deliberate
  first HTTP 503, recovered automatically at attempt 1 in 48.473–60.733s, retained one
  stable delivery row, verified 2/2 HMAC signatures and semantic payload fidelity, and
  cleaned its webhook/history/guest. Coverage is 41/54 (76%) with zero missing flows.
- ✅ Compat slice hardened and green: real pinned Daytona/e2b SDKs now run live rather
  than being unresolved/skipped. The first repeat-five was 0/5 and exposed a missing
  host `forward` base chain plus a verifier archive/delete race. Runtime self-heal,
  terminal archive convergence, and the e2b paginator contract produced 5/5 green runs
  (36/36 Daytona + 9/9 e2b per run), no flake, no leak, and independent liveness.
- ✅ Agent-1 host release path: `deploy-hosts.yml` can select the Agent-1 environment,
  the environment owns its two-host `HOSTS` inventory, and watched exact-SHA workflow
  `31584416393` rolled and health-gated both hosts at `git:b6427e80d328`.
- ✅ Host routing identity survives transient discovery failure: an authenticated empty
  re-registration no longer erases the last non-empty `public_ip`; both agent1 hosts stayed
  ready/proxy-reachable with correct IPs through repeated restarts at `git:d1f3c489e151`.
- ✅ D3/B4 stability corpus locked: host journals refuted the suspected backup collision
  (actual restarts were 17–18s); BENCH_VERSION 14 replaced serial/multiplicative waits with
  concurrent wall-clock-bounded probes measured from fault initiation. Five identical
  five-guest runs passed 50/50 assertions with CP RTO 1.512–1.560s, two-host agent RTO
  19.856–21.091s, CH-death convergence 4.439–8.109s, and no leak.
- ⏳ Add first-class request failure classification to stability reports so workstation DNS
  transport failures remain distinct from lane HTTP/vsock failures without retries.
- ✅ Host-roll long-op detector: replaced parent-command-matching `pgrep -f` with an
  executable-aware classifier plus fixture. Exact-SHA Agent-1 workflow `31601961043`
  rolled both hosts with all gates green in 1m48s (44s roll step), versus 11m13s
  (10m14s roll step) and two phantom 300s drains in `31600116539`.
- ✅ P0 recurring-heartbeat-safe host release: `diskUsage.categories` encoded as JSON null
  before the first breakdown scan, so the CP rejected every regular full-body heartbeat
  while startup registration/minimal heartbeat passed. Commit `8405b210` sends `[]`, logs
  authoritative accepted/rejected sequences, and gates host rolls on `seq>=7` beyond 30s
  plus public create→exec→delete. Exact workflow `31607419872` passed both hosts; later
  sequences advanced, both hosts restored S3/CAS capability, and independent liveness held.
- ✅ C1/F2 VM-process-loss durability is placement-aware. BENCH_VERSION 18 resolves the
  sandbox's authoritative host against authenticated inventory and kills only its exact
  Cloud Hypervisor process. Three identical final runs covered both hosts and held signed
  restore fidelity: backup 2.9–4.1s, detection 3.9–4.2s, RTO 10.3–14.0s, RPO 3.5–4.7s;
  zero verifier guests leaked and independent public liveness passed.
- 💤 H3 deterministic VM OOM containment is a known-hard parked finding:
  BENCH_VERSION 21 is placement-
  selectable, and wall-clock honest. Champion baseline reproduced `memory.oom.group=0`
  despite victim-only observed failure. `OOMPolicy=kill` proved atomic group OOM and
  neighbour/agent/recovery isolation on both hosts, but host-2 missed the 30s terminal-
  state bound because `watchCHExit` waits on a lingering `systemd-run --scope` wrapper.
  Challenger reverted and both hosts recovery-gated at `git:4809f66d1886`; next fix is
  direct underlying-CH death detection, then repeat cross-host proof. A pidfd/exact-VMM
  challenger cut death-to-publication to 57ms and held 3/4 runs (12.3–28.7s), but one
  host-2 run crossed 30s because the OOM itself occurred at 30.995s; it was reverted.
  A cold 1x-cap challenger produced zero OOM in the fixed guard and was also reverted.
  BENCH_VERSION 21 now publishes fault→allocator, allocator→OOM, and OOM→state while
  preserving the unchanged 30s end-to-end gate. One live run per host measured
  allocator→OOM at 12.6s/23.5s and OOM→state at 0.7s/0.2s, with zero neighbour failures,
  host-agent survival, same-host recovery, and clean teardown. Both correctly remained
  red because group=0. Champion is non-atomic `memory.oom.group=0`; rejected challengers
  are `OOMPolicy=kill`, exact-VMM/pidfd death detection, and the cold 1x-RAM cap across
  cycles 20–22. Exact unproven invariant: deterministic allocator→OOM plus atomic group
  death and terminal victim state within 30s repeat-five on both hosts, with zero neighbour
  loss. Return only with a genuinely new trigger approach, not another rejected variant.
- ✅ Repair the watchdog's current Bun FFI type contract (`Library`, not removed
  `DynamicLibrary`); API typecheck and watchdog unit tests pass without runtime changes.
- ✅ F1 process-scoped S3 outage and retry delivery: BENCH_VERSION 22 faults only one
  host-agent endpoint and keeps CP/guest traffic intact. The first real outage exposed
  same-command retries being ACKed but deduped by command id; `git:04157e8572ff` keys
  delivery by `command_id:attempts`. Exact-SHA workflow `31621573296` rolled both hosts.
  Cross-host reports held all 3/3 archive executions, fresh heartbeat, 0/11 neighbour
  failures, local and restored byte fidelity, 24.8–25.1s S3 recovery, and clean teardown.
- ✅ Snapshot/fork persistent state fidelity: the original `/tmp` oracle contradicted the
  documented disk-only contract because guest `/tmp` is tmpfs. With both assertions on
  `/root`, snapshot rollback and fork inheritance/isolation held 5/5 live runs (43/1 each;
  the sole failure was independent G2 preview reachability).
- ✅ G2 preview URL reachability: flat + regional DNS now terminate trusted TLS on the
  CP and forward a signed owner route to either host edge. The no-`-k` marker guard passed
  5/5 in `reports/agent1/verify/2026-08-12T06-16-17-145Z-deep.json`.
- ✅ CP watchdog: systemd `Type=notify` + 30s application-backed pulses now replace an
  alive-but-unserving SIGSTOPped CP. Three identical live guards self-healed without the
  45s rescue; public health RTO 27.9–33.2s and create→exec→delete RTO 30.3–37.8s.
- ✅ stop_start "bug" was a benchmark measurement error (REST wants query params) — fixed + guarded (cycle 1)
- ✅ Post-saturation recovery failure → root-caused to ext4 full-copy → fixed with XFS reflink; knee 12→24/s (cycles 2–5)
- ✅ C1/F2 physical-host loss: second protected host + CAS-portable template; real metal power-off restored signed bytes on survivor (RTO 620.1s / RPO 5.5s)
- ✅ Tighten C1 RTO safely: provider-terminal `stopped` fast path reduced real-metal RTO 620.1s → 38.3–40.9s while ambiguous silence remains conservative; source bridge readiness guarded
- ✅ Agent-1 CI deployment proof: Environment now owns verified `CP_HOSTS`, pinned host
  keys, lane deploy key and smoke token; smoke uses canonical `agent1-api`. Exact-SHA
  workflow 31570356505 passed tests, blue-green deploy, version proof, public/auth smoke;
  independent create→exec→delete liveness passed.
- ✅ DB PITR / WAL archive: BENCH_VERSION 15 keeps continuous agent1-only S3 WAL plus
  daily base backups and passed three named-target restores (RTO 3.558–3.824s, RPO 0
  for the benchmark stream, pre-target retained/post-target excluded, no cleanup leak).
- ✅ C6 disk-fill spawn guardrail: fresh statfs now reaches the scheduler every heartbeat;
  BENCH_VERSION 16 held three identical placement-aware runs with disk-pressure detection
  10.6–15.6s, exact clean 503 refusal, existing-guest byte/exec fidelity, same-host
  recovery 9.2–10.5s, and no fill/sandbox/capacity leak.
- ✅ DB outage graceful-refusal and ambiguous-write containment are locked; automatic
  failover/standby remains queued. Alert independence and Caddy/DNS remain queued.
- ⏳ Close the platform↔public gap (the CF→origin 525 under bursty concurrency)
