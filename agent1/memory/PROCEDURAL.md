# PROCEDURAL — how-to (runbooks + gotchas)

How to do the recurring things. Update when a procedure changes or a gotcha is learned.

## Run the benchmark (against agent1)

```sh
export PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN)   # lane admin token
bun agent1/bench/run.ts --lane agent1 --layer liveness                 # 30s create→exec→delete gate
bun agent1/bench/run.ts --lane agent1 --layer l1 --samples 8 --hold 12 # L1 perf + scale ramp → knee
bun agent1/bench/run.ts --lane agent1 --layer l1 --recovery-timeout 120 # includes H1 recovery RTO
bun agent1/bench/run.ts --lane agent1 --layer durability                # C1/F2 S3 backup → VM loss → signed restore
bun agent1/bench/run.ts --lane agent1 --layer physical-host-loss        # C1 real metal power-off → survivor restore
bun agent1/bench/run.ts --lane agent1 --layer watchdog                  # D2 SIGSTOP → CP self-replacement + liveness RTO
bun agent1/bench/run.ts --lane agent1 --layer postgres-pitr             # E3 named-target WAL restore in disposable cluster
bun agent1/bench/run.ts --lane agent1 --layer warm-migration --source-index 0 # B2 stateful migration; run 0+1
bun agent1/bench/run.ts --lane agent1 --layer chaos --case disk-pressure # C6 one-host pressure/refusal/survival/recovery
bun agent1/bench/run.ts --lane agent1 --layer chaos --case postgres-failover # E2 fail-closed HA topology + failover proof
bun agent1/bench/run.ts --lane agent1 --layer chaos --case vm-cgroup-oom --target-index 0 # H3 exact-host memcg OOM containment
bun agent1/bench/run.ts --lane agent1 --layer chaos --case host-agent-kill --rate 2 --duration 120
bun agent1/run-verify.ts --lane agent1 --suite smoke --repeat 5             # requires PT_TOKEN
bun agent1/run-verify.ts --lane agent1 --suite stressIsolation --repeat 5   # bounded H4/G8 + auth corpus
bun agent1/run-verify.ts --lane agent1 --suite casStress --repeat 5         # bounded two-host CAS corpus
bun agent1/run-verify.ts --lane agent1 --suite perf --repeat 5              # bounded public-edge create/exec corpus
bun agent1/run-verify.ts --lane agent1 --suite stability --repeat 5         # D3/B4/single-CH death stability corpus
bun agent1/run-verify.ts --lane agent1 --suite filesStreaming --repeat 5    # ranged reads + SSE ready/change corpus
bun agent1/run-verify.ts --lane agent1 --suite lifecycleResize --repeat 5   # A7/A8 aliases + resize topology/fidelity
bun agent1/run-verify.ts --lane agent1 --suite cloneSnapshot --repeat 5     # A5 explicit named-snapshot clone fidelity
```
- Output is a **capacity profile** (tails + knee + RTO), never a score → `reports/agent1/bench/*.json`.
- L1 reports retain failures without retry at two levels: stage `errorKinds` (failed
  operations) and `requestFailures` (raw HTTP/transport failures). Treat `http_525`,
  `network`, and `timeout` as edge-path findings; semantic 503 capacity refusal remains
  a measured saturation result, never a reason to hide or rerun a sample.
- BENCH_VERSION 2 measures H1 recovery after the past-knee ramp by repeatedly sustaining
  the last healthy pre-knee rate. Recovery requires p99 and goodput within 25% of their
  pre-knee values and an error rate no worse than baseline. `recovery.rtoSec=null` means
  the invariant was not proven before `recovery.timeoutSec`; a passing liveness probe
  afterward proves usability, not full capacity recovery.
- L1 raw JSON includes `diagnostics.samples` every 2s during the scale/recovery
  phases. These samples are non-scoring and deliberately omit public IPs, tenant IDs,
  and audit details; use ticket allocation + sandbox state + host-command concurrency
  + real CPU/load to distinguish admission leakage from slow in-flight provisioning.
  Correlate storage hypotheses with the agent1 host journal's `rootfs reflink REFUSED`
  durations and `findmnt -T /var/platinum/data`; never infer the bottleneck from CPU
  tickets alone.
- Chaos cases: `host-agent-kill`, `vsock-partition`, `cp-restart`, `disk-pressure`,
  `node-reboot`, `host-agent-restart`. Chaos is **agent1-only by construction** (injects
  real host faults). Add new cases in `bench/chaos.ts` `FAULTS`.
- C6 disk-pressure is a dedicated placement-aware guard, not a generic load fault. It
  temporarily quarantines only peer hosts to force target placement, fills a fixed file
  to 92%, waits for fresh statfs plus `cordonReason=disk_pressure`, requires exact HTTP
  503 `error=no capacity` / `code=unavailable`, and verifies an existing persistent marker
  before removal and same-host recovery. Set cleanup authority before `fallocate`: any
  later diagnostic failure must still delete the fill. Never infer recovery from a peer.
- H3 `vm-cgroup-oom` is agent1-only and destructive only to its verifier-owned victim.
  Run `--target-index 0` and `1` to cover both ready hosts. It joins a bounded allocator
  to the victim's actual `pt-vm-*` scope and requires atomic `memory.oom.group=1`, a
  positive `oom_kill` delta, terminal victim state within 30s measured concurrently from
  fault initiation, zero colocated-neighbour marker failures, the same host-agent PID,
  same-host create/exec recovery, and cleanup. Do not infer prompt death from an inactive
  systemd scope: `launchCH` returns the `systemd-run --scope` wrapper process, and
  `watchCHExit` currently blocks on that wrapper's `cmd.Wait()`. A wrapper can linger after
  its Cloud Hypervisor child is gone and delay the CP's synthetic `failed-start` publish.
  An exact API-socket/pidfd watcher proved that subproblem can fall to 57ms, but do not
  keep it on that fact alone: the scored clock starts at allocator fault initiation, and
  a repeated run still missed 30s because kernel OOM began at 30.995s. A cold 1x-RAM cap
  also failed to trigger OOM in the fixed window. Future instrumentation should retain
  allocator-start, kernel OOM/CH death, host publication, and CP state timestamps as
  separate diagnostics while leaving the end-to-end 30s pass condition unchanged.
  BENCH_VERSION 21 does this by streaming `ALLOCATOR_STARTED` and the cgroup
  `OOM_KILL_AFTER` edge over the existing SSH channel while public victim/neighbour probes
  continue concurrently. Keep late terminal observations as diagnostics, but calculate
  `victimConvergenceBoundHeld` only from fault initiation against the fixed 30s bound;
  missing or out-of-order causal timestamps stay null. The first cross-host samples show
  allocator→OOM dominates (12.6s/23.5s) while OOM→state is sub-second (0.7s/0.2s).
- The `durability` layer is agent1-only and destructive to its own sandbox. It
  proves remote backup/restore byte fidelity with an Ed25519 marker and publishes
  backup time, VM-loss detection, restore-to-exec RTO, and a conservative RPO
  upper bound. It kills one Cloud Hypervisor process, not the physical host; do
  not promote that result to whole-node C1 failover proof.
- The `physical-host-loss` layer is agent1-only and controls only the two
  protected Elastic Metal servers in `platinum-agent1`. It requires both hosts
  ready/proxy-reachable, takes a signed backup, powers off the actual source,
  waits through the production 5-minute loss detector and host-loss reaper,
  verifies signed bytes on the survivor, then powers the source back on. The
  current measured policy RTO is about 620s; do not shorten safety grace periods
  inside a benchmark run.
- `postgres-pitr` is agent1-only and non-destructive to the live primary: the remote
  guard takes a physical base backup, creates pre/post transactions around a named
  restore point, forces WAL archival, then restores into a temporary data directory on
  port 55432 over a private Unix socket. A green run requires the pre-target row and
  excludes the post-target row. The EXIT trap must use script-global cleanup paths;
  Bash function-local variables are unset before an EXIT trap runs under `set -u`.
  `pg_ctl -w` can return at recovery consistency before a `hot_standby=off` cluster
  accepts clients, so separately wait on `pg_isready` through target promotion.
- E2 `postgres-failover` must never turn a missing standby into a database outage. Its
  preflight requires the exact agent1 CP, a distinct synchronous streaming standby, at
  least one replication slot, and an active supported HA controller. If any prerequisite
  is absent, retain the red JSON with `faultInjected=false` and stop. Adding HA later
  still does not make the case green: extend the adapter to prove fenced promotion under
  load, request/ambiguous-mutation counts, pool recovery, and RTO/RPO first.
- Rigor is enforced in code: driver is open-loop + coordinated-omission corrected; hdr
  reports tails. Never add a mean-based metric.
- `warm-migration` is agent1-only. It requires two ready/proxy/S3-capable hosts with the
  same non-empty family and exact CPU-model key, quarantines only the target while placing
  two verifier guests on the source, then restores the target before invoking public
  admin migration. Run source indices 0 and 1. The migrated guest's persistent marker,
  exact target placement, zero neighbour failures, cleanup, and public exec recovery
  within 60s are mandatory. Always stop/await background probe loops in `finally`; a red
  migration must not leave the runner alive or hosts quarantined. EPYC 4245P is 4005
  Grado/Zen 5 (`amd-grado-<region>`), not 4004 Raphael or 8xxx Siena.
- `filesStreaming` must discover a legal live template and use one bounded sandbox per
  iteration. Ranged-read proof includes a page boundary and short EOF page; body equality
  alone is insufficient without `x-total-bytes` and `x-pt-eof`. Start the SSE stream and
  wait for its `ready` baseline before mutating, otherwise a cold initial touch can make
  the test file older than the watch watermark and manufacture a missed change.
- `verify/e2e-30.sh` must discover a ready lane template and honor its minimum
  CPU/RAM/disk shape; agent1 does not carry prod's historical `pt-base` or
  `kortix-computer` names. Feature-gated 404 namespaces (currently volumes and
  virtio-fs share) are explicit skips, not failures. Never issue a mutation once
  for its response body and again for its HTTP code: capture both from one curl.
  Stop/pause includes remote S3 durability work; the live first-write path has
  taken ~44s, so use the fixed 120s bound. Cleanup uses unique non-empty IDs,
  concurrent deletes, and a 15s client deadline; an unbounded serial cleanup can
  turn a corpus failure into a CP availability incident.
- `verify/e2e-deep.sh` is a correctness corpus, not a capacity test. Discover a ready
  lane template and use its legal default shape; repeating its races at a hardcoded
  8 GiB shape reproduced the CP wedge at 51 in-flight requests. The runner must provide
  the lane DB name and optional host alias, disabled share flows are explicit skips,
  mutation calls are bounded, and cleanup is concurrent with a 15s deadline. Retain at
  least 120 output lines in JSON because cleanup can otherwise push the failure summary
  out of the log tail. A red deep verdict currently means the stable G2 preview platform
  finding, not fixture, cleanup, or `/tmp` persistence drift.
- D2 watchdog pulses must depend on the active color's private DB-backed HTTP endpoint,
  not a bare timer: the known incident class leaves the process alive while the request
  path is unserving. The live guard uses SIGSTOP plus an independent 45s PID-specific
  rescue; any rescue use fails the run. Measure recovery through public
  create→exec→delete because `/health` returned before placement reconverged on the first run.
- GitHub Environment names are exact. Agent-1 must own non-empty `CP_HOSTS`,
  `CP_KNOWN_HOSTS`, `CP_DEPLOY_SSH_KEY`, `DOTENV_PRIVATE_KEY`, and `PT_SMOKE_TOKEN`; inspect
  names/metadata without printing values. The smoke workflow must use
  `agent1-api.platinum.dev`: the `api-agent1` label is poisoned and returns 525. A run only
  counts after tests, deploy, private exact-version proof, public/auth smoke, and an
  independent liveness check all pass for the same SHA. Workflow `31570356505` is the first
  full held proof.
- Verification JSON must redact bearer material before retention. In particular,
  `/expose` query `t=` values and JSON `token` fields are credentials even when their
  TTL is short; keep the route/assertion, replace the value with `[REDACTED]`.
- Live `/exec` wraps the guest result as `{result:{ok,stdout,...}}`; verifier oracles must
  inspect `result.ok`/`result.stdout` (optionally accepting the older top-level shape).
  A live perf verifier must never share a suite with `perf-quick.sh`: that script is a
  local development utility that rewrites DB sandbox/host capacity state and is not a
  valid production-parallel lane probe.

## Operate the lane

- Deploy: push `agent1` branch (CI blue-green) or `infra/deploy-bundle.sh agent1-cp`.
- Env: `bash infra/env.sh get|set|render agent1 …` (dotenvx; commit ciphertext).
- SSH: `ssh agent1-cp` (root), `ssh agent1-host` (ubuntu+sudo). Key `~/.ssh/platinum_agent1_ed25519`.
- Health: `curl -fsS https://agent1-api.platinum.dev/health`. Logs: `journalctl -u platinum-control-plane@*` on the CP.
- Full runbook + split-box gotchas: `docs/agent1.md` (esp. §4b).

## The loop protocol (what a cycle does)

1. Read memory: `RULES.md` → `SEMANTIC.md` → tail of `BUILD-LOG.md` → this file.
2. Read the ranked backlog: `.kortix/memory/agent1/objectives.md`.
3. Pick ONE objective (highest-leverage toward the top-mark of the current metric).
4. Run the champion/challenger experiment (`METHOD.md`): change → deploy agent1 →
   benchmark → keep or revert. Adversary-verify before it counts.
5. Land via CR (never merge your own). Append an `BUILD-LOG.md` entry with evidence.
6. Refine the harness the moment a failure signature costs you twice (`kortix-harness-refinement`).

## Memory hygiene (do this every session)

- **New human directive** → append to `RULES.md` (digest + verbatim key line).
- **State changed** (build/run/finding/fix/revert/incident) → append to `BUILD-LOG.md`.
- **Durable fact / decision** → update `SEMANTIC.md`.
- **New procedure / gotcha** → update this file.
- Never end a session with undocumented work.

## Gotchas learned (don't relearn these)

- `api-agent1.platinum.dev` is **poisoned** in the Cloudflare zone (resolves empty on the
  authoritative NS). The API host is `agent1-api.platinum.dev`. Don't switch back.
- Cross-subdomain cookies need `PT_COOKIE_DOMAIN=.platinum.dev` (parent), not a sibling host.
- The sandbox host talks to the CP **directly** (`/etc/hosts` pin), never through
  Cloudflare — CF resets long-poll/heartbeat.
- `PT_VSOCK_PROXY_CA` is a **file path**, not the PEM content.
- `setup-vsock-rpc.sh` adds its :18048 allowlist through iptables-nft, but a
  later `01-bootstrap.sh` nftables reload can replace that table and its generic
  input chain drops :18048. On a freshly bootstrapped split-box host, verify from
  the CP that TCP/18048 is open and persist an `inet platinum_filter input`
  allow rule for the CP IP before treating `proxy_reachable=true` as durable.
- `host-install.sh` creates `pt-br0` imperatively but does not install the
  reboot-persistent `platinum-network` unit. On a fresh host, run
  `infra/03-network.sh` and enable `platinum-network` before advertising it;
  otherwise the post-reboot host can heartbeat ready while creates fail with
  `setupTAP ... Device does not exist`.
- `03-network.sh` itself used to assume `inet platinum_filter forward` existed.
  On hosts with only the newer `pt_xtenant` + `guard` base chains, it created
  the bridge/NAT then aborted before writing `platinum-network`. It now creates
  the missing priority-0 forward chain before populating it; after any physical
  reboot prove both bridge presence and unit enabled/active, not heartbeat alone.
- Provision hosts in **secure mode** (no `PT_ADMIN_TOKEN`) — shared admin token is refused for host auth.
- Caddy origin must use a **Cloudflare Origin Certificate**, not `tls internal` (525 under load).
- `/var/platinum/data` on ext4 = reflink-refused full-copy on every clone and failed H1
  recovery. On a stock whole-disk Scaleway install, drain/stop the host-agent and use
  the loop-backed XFS fallback. Stage-copy and verify any populated ext4 tree before
  mounting over it; preserve the underlying tree and fstab backup until later cleanup.
  `01-bootstrap.sh` now refuses this migration while host workloads are active or when
  both data roots are populated. Current agent1 mount: 840 GiB XFS loop, `reflink=1`.
- A second host is not useful until every active template is CAS-chunked. A
  legacy `templates.host_id` with null `manifest_s3_key` pins every create to
  the builder, making the healthy survivor return a clean `pinned_host` 503.
  Use `/internal/admin/templates/:id/chunkify`; confirm `manifest_s3_key` is set
  and `host_id` cleared, then prove create→exec with the source agent stopped.
- The documented `PT_S3_ENDPOINT` is an HTTP(S) URL, while MinIO's Go client
  accepts only `host[:port]`. Normalize the URL inside the host-agent and let an
  explicit `http`/`https` scheme control TLS; reject paths/queries rather than
  silently redirecting object namespaces.
- Public REST lifecycle waits are query parameters (`wait_for_state` and
  `wait_timeout_ms`), not SDK-style camelCase JSON fields. A body-only wait returns the
  transitional state immediately and can make the next lifecycle operation race into 409.
- `bun build <multiple files>` needs `--outdir`; compile-check files one at a time.
- Long SSH-launched jobs die on channel close despite `nohup` → use `systemd-run --unit=… --collect`.
- Consecutive no-cooldown saturation ramps can expose recovery decay that an isolated
  run misses. Preserve the sequence and report the knee/tails of every run; do not
  average them or insert an undocumented cooldown.
- Do not substitute a single low-rate liveness request for H1 recovery. A lane can pass
  create→exec→delete while its supported pre-knee load still has degraded tails or
  capacity refusals; use the L1 `recovery` windows and their explicit RTO bound.
- `aec_commands{status="in_progress"}` includes concurrently executing host commands,
  not only one active worker. Under ext4 full-copy saturation it closely tracks reserved
  CPU tickets while `aec_sandboxes{state="running"}` stays low; that pattern is a slow
  provisioning queue, not evidence that 60 guests are consuming CPU.
- A CP can be active/listening with low RSS/CPU and still be wedged: this cycle
  accumulated 68 in-flight requests while `/health` timed out because the old smoke
  cleanup held DELETEs open. Check the memory log's `inFlight` counter and direct
  `127.0.0.1:3000/health`, not systemd state alone. A graceful restart may itself
  wait for the 30s drain deadline; after recovery, prove public health plus a full
  create→exec→delete liveness and audit run-owned sandboxes by metadata.
- Do not use a heavy fixed VM shape to make a correctness suite "deep". The live deep
  script's parallel create/stop/delete races at 8 GiB drove in-flight requests from 13
  to 51 while health stopped answering; the same assertions at the discovered template's
  1 vCPU/1 GiB/5 GiB default completed repeat-five in 56–66s and left health green.
- `verify/stress-and-isolation.sh` must discover the lane template/default shape,
  feature-gate disabled share/signup surfaces, use the REST waited-stop query contract,
  and clean up unique non-empty sandbox ids concurrently with a 15s client deadline.
  Its guest memory-pressure attempt is best-effort: if it cannot provoke an OOM, record
  H3 as unproven; only neighbour survival is a held assertion. Use the dedicated
  `stressIsolation` repeat-five suite when hardening this slice so the much larger CAS
  stress script cannot blur its verdict.
- `verify/cas-stress.sh` must receive `ADMIN_TOKEN` plus the lane CP/host aliases from
  the runner, discover all ready hosts from the authenticated API, and use the lane DB's
  authoritative org-prefixed rootfs directory. Placement observations follow the sandbox's
  actual host, while warmer/singleflight evidence is fleet-wide. A command is stuck only
  after its `visibility_timeout_s`, not a fixed five minutes. Do not inject S3 failure with
  a broad OUTPUT :443 reject: host-agent heartbeat/command traffic also uses :443 and the
  fault can strand its own cleanup. Use BENCH_VERSION 22 `chaos --case s3-outage`: it
  replaces only the selected host-agent `ExecStart` with a transient process-level
  `PT_S3_ENDPOINT`, arms an independent rollback timer first, and requires recurring
  heartbeat, neighbour/local-byte survival, all configured retry executions, capability
  recovery, and archive→restore fidelity. CP retries reuse the command ID while incrementing
  `attempts`; host dedupe must key on both fields or an ACKed retry can wait 1,800 seconds.
- Snapshot and one-shot fork are disk-only contracts. Guest `/tmp` is mounted as tmpfs,
  so it is an invalid byte-fidelity oracle: a cold restore/fork correctly starts with a
  fresh `/tmp`. Put persistence markers on `/root` (or another rootfs path), then assert
  rollback/inheritance and parent-child CoW divergence there.
- Multi-host preview DNS belongs on the CP gateway, not a sandbox host. Cover both
  `*.sbx-<lane>` and `*.<public-region>.sbx-<lane>` with browser-trusted DNS-01 TLS;
  host edges remain plain HTTP :80 behind the CP. Every edge must carry the same
  `EDGE_HINT_SECRET` as the CP or it rejects the signed owner route and falls back to a
  DB lookup that cannot see CP-local Postgres (`no-such-sandbox`). With Caddy `admin off`,
  activation/renewal hooks must restart Caddy: `systemctl reload` cannot reach :2019.
- Preview verification must not use `curl -k`, and its guest fixture must prove the
  server process stayed alive. The lane template has core Perl but no BusyBox; an
  unconditional `echo READY` after `busybox httpd` manufactures a routing failure.
- Real vendor SDKs installed in a scratch directory must run from drivers copied beside
  that installation; Node ESM ignores `NODE_PATH`. e2b 2.35 returns a paginator from
  `Sandbox.list()` (`nextItems()` yields the page) and alternative deployments need
  `E2B_VALIDATE_API_KEY=false` while retaining the real auth header. Never count e2b as
  green when `E2B_DOMAIN` is absent.
- Daytona archive returns the sandbox in `archiving` before the host tar/upload completes.
  A verifier that deletes immediately races mutable jail files and can both corrupt its
  own measurement and accumulate retrying commands. Poll to terminal `archived` before
  cleanup; accepted/queued is not completion evidence.
- A ready host can still lack `inet platinum_filter forward`: guard and cross-tenant
  chains use separate hooks and do not prove the tenant-policy attachment point exists.
  Verify all three after nft drift or reboot. The host agent now repairs `forward` through
  `ensureEgressGuard`, including when the metadata guard kill switch is off.
- Agent-1 host rolls use the `Agent-1` GitHub Environment. It owns `HOSTS` as
  `51.159.202.234 51.159.202.237`; a watched roll must finish green and the live host rows
  must report the dispatched SHA before benchmarking. Registration/readiness is not a
  sufficient health gate: the agent now logs regular full-body heartbeat acceptance only
  after the CP response succeeds, and the rollout requires `seq>=7` beyond the scheduler's
  30s freshness cutoff before it runs authenticated create→exec→delete. Keep heartbeat
  collection fields wire-valid from the first tick: Go nil slices encode as JSON `null`,
  not `[]`, and the CP schema can reject the entire beat before `last_heartbeat` advances.
  The 2026-08-12 incident was exactly `diskUsage.categories=null`; registration and the
  minimal secret-capability beat hid it. If emergency recovery ever uses the preserved old
  binary, record its checksum/version and verify journal S3 state; that build cannot parse
  the current URL endpoint and is archive/CAS local-only, so it is degraded recovery,
  never a completed fix.
- `durability` must resolve the sandbox detail's authoritative `host_id` against the
  authenticated `/v1/admin/hosts` inventory and fault only that ready/proxy-reachable
  host. Select the guest by exact `/proc/*/exe` basename `cloud-hypervisor` plus sandbox ID
  in its cmdline; `pgrep -x cloud-hypervisor` is not portable because Linux comm names are
  capped at 15 bytes, while broad `pgrep -f` can self-match an SSH wrapper. BENCH_VERSION
  18 locks both agent1 hosts with signed restore evidence.
- An empty public-IP discovery result is a transient observation, not authority to erase a
  known host route. Verify both the live `public_ip` and `proxy_reachable` after every host
  restart; BENCH_VERSION 13 guards this on agent1.
- Stability RTO must be measured from fault initiation with concurrent guest probes. A
  serial N×request-timeout loop both coordinates omission and can exceed the advertised
  wall-clock bound; likewise, per-guest startup waits multiply the fleet deadline. Retain
  host journals before attributing a slow run to continuous backups: the BENCH_VERSION 13
  suspected collision was refuted when both restarts proved 17–18s and backups began
  minutes later. Workstation DNS failures remain classified transport findings and are not
  retried away.
- Host deploy long-op detection must use
  `infra/scripts/count-host-long-ops.sh`, which classifies `ps` executable and argv fields.
  Never replace it with broad `pgrep -f`: the parent SSH shell contains the full embedded
  rollout program and detector expression. Validate both idle-wrapper exclusion and real
  tar/template/podman inclusion with `bash infra/test/count-host-long-ops.test.sh`; retain
  workflow timestamps as rollout-RTO evidence and never cancel an in-flight gated roll.
- Provider host-bootstrap secrets must travel on stdin into a mode-0600 `/run` env
  file, never as `ssh host "KEY=value ..."`; command arguments are visible to process
  inspection and shell telemetry. Base64 is framing, not secrecy.
- WAL-G reads S3 credentials from root-owned `/etc/platinum/wal-g.env` through the
  fixed wrapper; never place them in `archive_command`, systemd arguments, benchmark
  output, or retained logs. `archive_mode=on` needs one PostgreSQL restart; afterward
  verify public create→exec→delete, `pg_stat_archiver.failed_count=0`, the daily timer,
  and the absence of temporary PITR clusters/marker rows.
- `autoLifecycle` must create a real public sandbox and backdate only that row's
  lifecycle clocks in the selected lane DB; do not change the system clock or certify
  fake-row transitions. Wait for terminal `stopped` and `archived`, require an S3 key
  plus a done archive command, then require public 404, authoritative soft-delete,
  command quiescence, capacity reconciliation, and zero live leak. `psql` in unaligned
  text mode renders PostgreSQL booleans as `true`/`false`, not `t`/`f`; retain a red
  report if a fail-closed oracle gets that representation wrong.
- `lifecycleResize` is a destructive-only-to-its-own-sandbox public-edge guard. It
  pauses before each cold resize, grows CPU/RAM/disk, then shrinks CPU/RAM while
  retaining the grown disk. Require persistent bytes, exact guest CPU count,
  bounded guest RAM/disk truth, authoritative row shape/placement, and all host
  allocation counters equal the live-sandbox sums after every transition. Disk
  shrink is unsupported by design: issue it once, require HTTP 400
  `disk_shrink_unsupported`, prove the stopped row was unchanged, then resume and
  verify bytes/topology again before cleanup.
- `cloneSnapshot` is destructive only to its two verifier-owned sandboxes and named
  snapshot. Write the rootfs oracle before snapshot, wait for the snapshot row, then
  mutate the parent before calling `/clone` with the explicit snapshot ID. Certification
  requires the child to retain snapshot-time bytes, exclude the later parent file,
  diverge without modifying the parent, and agree with authoritative lineage, fresh
  vsock identity, shape, placement, and fleet capacity. Run cleanup before printing the
  final tally and require zero live run rows, zero retained snapshots, and reconciled
  fleet counters; an EXIT trap alone is recovery, not a clean-teardown assertion.
- `webhookRetry` uses a bounded local receiver behind a disposable authenticated ngrok
  HTTPS tunnel; it requires the local `ngrok` CLI/session. Cloudflare quick-tunnel names
  did not resolve reliably from the verifier workstation, and the Platinum preview proxy
  is not a neutral raw webhook receiver. Readiness requests use a non-production event so
  they do not consume the deliberate first 503. Compare JSON payloads semantically with
  sorted keys (`jq -cS`), not byte order. Always require one stable failed-to-success row,
  attempt 1 within the fixed bound, valid signatures on both raw bodies, and scored
  cleanup of webhook, delivery history, and trigger guest. For product delivery, plain
  HTTP can be pinned to the vetted IP; HTTPS must retain the hostname in Bun fetch for
  valid certificate/SNI, while all DNS answers are rejected if any is internal, DNS is
  rechecked per attempt, and redirects stay disabled. Full HTTPS DNS TOCTOU closure needs
  a custom connector that dials a vetted IP while preserving hostname SNI.
- `rateLimits` must use disposable non-admin org/API-key fixtures because the admin token
  bypasses both spawn and org-mutation buckets. Hammer spawn with an invalid body so
  admission runs but no guest can be created; assert zero sandbox rows anyway. A curl
  process fan-out can smear the pre-auth burst below the token-bucket knee due to TLS
  setup, so use one multiplexed Bun client for that tier. Read the matching Prometheus
  counter before/after: zero 429 plus a positive counter delta means `log`, not `off`.
  Downstream auth-semaphore 503 with integer `Retry-After` is graceful shedding but does
  not satisfy active pre-auth refusal. Delete verifier audit rows before deleting their
  orgs or the audit foreign key makes cleanup fail.
- `PT_PREAUTH_MODE` is intentionally default-log when absent; `env.sh get` reports a
  missing key rather than the runtime default. An enforcement experiment therefore adds
  encrypted `PT_PREAUTH_MODE=enforce` only to `.env.agent1`, deploys that exact commit,
  and keeps it only after unchanged `rateLimits --repeat 5`, `smoke --repeat 5`, public
  liveness, exact-version, and fresh zero-allocation host-inventory proof all pass.
- A live PostgreSQL outage drill must arm an independent host-local rollback timer before
  stopping the service, prove the exact agent1 CP/domain/service identity, and inspect only
  sanitized journal facts. Client timeout is not cancellation: postgres-js requests can
  remain queued and commit after service recovery. Name and idempotency-tag every mutation,
  count rows that appear without a successful response as ambiguous/phantom outcomes, and
  cleanup by repeated prefix scans through a quiet window; one eager post-recovery list is
  insufficient. Always prove PostgreSQL readiness, zero rollback timers, zero owned rows,
  both-host readiness, and public create→exec→delete before closing the cycle.
- PostgreSQL fault drills must be globally exclusive on the CP, not merely unique by
  timer name. Acquire `/run/pt-bench-db-outage.lock` before arming the rollback timer,
  refuse preflight when any prior rollback timer exists, and score removal of both lock
  and timer after every run. A second process can otherwise stop PostgreSQL while the
  first process's final recovery call starts it, producing a false post-recovery failure
  and briefly leaving the lane down. Do not launch shell repeat loops until the prior
  benchmark process is confirmed gone.
