# EPISODIC — build log (what happened, in order)

Append-only. One entry per notable action: build, run, finding, incident, fix, revert.
Newest at the bottom. Every entry: date · what · why · outcome/evidence.

Format:
```
### YYYY-MM-DD HH:MM · <short title>
what: …   why: …   outcome: …   evidence: <path / commit / number>
```

---

### 2026-08-11 · Session 1 — stood up the entire agent1 from zero

A single long session took agent1 from an idea to a live, isolated, benchmarked
sandbox-cloud lane. Condensed episodes:

**Design + harness**
- Mapped the Platinum monorepo (CP, host-agent, invm-agent, infra, verify corpus).
- Read the Continual Harness paper (arXiv:2605.09998) + Kortix's native
  `kortix-harness-refinement` protocol — decided to run the harness Kortix-native.
- Built the harness: `.kortix/opencode/agents/{harness,harness-reflector,session-reviewer}.md`,
  `kortix.yaml` triggers (2h cycle + nightly reflect), skills (`platinum-verify`,
  `agent1-ops`), objective backlog. Deny-by-default grants (agent1 secrets only).
  *evidence:* commit `1cf6e7cf`.

**The agent1 lane (branch renamed agent1/main → `agent1`)**
- Added the `agent1` env lane like dev/staging/prod: `apps/api/.env.agent1` (fresh
  dotenvx keypair, all ciphertext), `env.sh`/`deploy-bundle`/`deploy-cp`/`smoke` wired,
  `Agent-1` GitHub Environment created. `env.sh check` proves 4-lane isolation.
  *evidence:* commits `1cf33203`, `14a2e86a`; `docs/agent1.md`.

**Provisioned real Scaleway infra (bought)**
- Separate org/project `platinum-agent1`. CP instance STANDARD3-X4C-16G @ 51.159.141.137,
  bare-metal host EM-B130E-NVMe-64G @ 51.159.202.234, S3 bucket, DNS. One-command
  provisioner `agent1/bootstrap/provision-agent1.sh`.
- Bootstrapped CP (Postgres, Bun, Caddy), blue-green deployed, joined the sandbox host.
  *evidence:* live health 200; `provision-agent1.sh`.

**Real bugs found + fixed bringing it up e2e** (the make-it-fail payoff):
- `host-install.sh` `obs_emit` returned 1 on empty value → `set -e` aborted the whole
  install when no Sentry DSN. FIXED (`return 0`). Latent on every lane without a DSN.
- `env.sh` aborted on first-ever deploy (missing `/etc/platinum.env` under `set -e`). FIXED.
- Split-box: host must reach CP DIRECTLY (Cloudflare resets long-poll/heartbeat) →
  `/etc/hosts` pin + trust Caddy CA. Secure-mode host auth (shared admin token refused).
  `PT_VSOCK_PROXY_CA` is a FILE PATH not content (ENAMETOOLONG). edge-proxy needs CP DB
  access. All documented in `docs/agent1.md §4b`.
- Caddy `tls internal` caused intermittent Cloudflare 525 → switched to a Cloudflare
  Origin Certificate.
- Login "nothing happens" → `PT_COOKIE_DOMAIN` was `agent1.platinum.dev` (sibling to the
  API host) so the browser dropped the session; set to `.platinum.dev`. FIXED.
- Secrets "not enabled" → CP had no keyring; set `PT_SECRETS_ACTIVE_KID=K1` + key. FIXED.

**Proved it works e2e**: real Debian microVM spawns on the bare-metal host, exec runs
through the split-box vsock path — verified through the public SDK (create → running →
exec → delete). Admin login works (marko@kortix.ai).

**Research (3 parallel deep sweeps)**: competitor scale numbers, rigorous benchmarking
methodology, and what makes a scale claim credible. → distilled into `SEMANTIC.md §6/§7`
and `bench/BENCHMARK.md`.

**Nuked the fake 100/100 bench; rebuilt PlatinumBench for real**:
- `bench/BENCHMARK.md` — 3-layer spec + rigor rules + §4 exhaustive ~70-flow catalog
  (datacenter loss, node death→S3-failover, warm migration, flaky node, disk fill,
  region loss, …) + competitor anchors + proof artifacts.
- Engine: `hdr.ts` (tail histogram), `driver.ts` (open-loop, coordinated-omission
  corrected), `provider.ts` (fixed interface for competitor drivers), `workload.ts`
  (agent trace + leak tracker), `layer1.ts` (perf → capacity profile), `chaos.ts` (L3
  host-side chaos under load → RTO + zero-lost invariant), `liveness.ts`, `run.ts`.
  *evidence:* commit rebuilding `agent1/bench/`.
- **First honest L1 vs agent1:** cold_spawn p50 602ms/p99 762ms (vs e2b ~717ms measured),
  exec_rtt p50 67ms (beats Runloop 100ms marketed), fork p50 125ms, **scale knee 16
  creates/sec**, clean collapse past it. Found a real bug: `stop_start` 3/3 errors;
  confirmed reflink-full-copy caps the knee.
  *evidence:* `reports/agent1/bench/*-l1.json`.
- **First L3 chaos vs agent1:** host-agent-kill under load → **RTO 3.7s, 0 requests lost,
  zero-lost invariant HELD** — the RTO/RPO number the market doesn't publish.
  *evidence:* `reports/agent1/bench/*-chaos.json`.

**Designed the 24/7 loop** (prime-agent RLM + Continual Harness; colony of roles; reward =
verified frontier movement; saturate-then-advance; Better Stack error-ingestion; never-stop
mechanics). → `SEMANTIC.md §1–§8`.

**Built this memory structure** (`agent1/memory/`: MEMORY/INTENT/SEMANTIC/EPISODIC/PROCEDURAL).

Open threads carried forward → `../../.kortix/memory/agent1/objectives.md`:
the saturation-recovery RTO, reflink data dir, CP watchdog, DB PITR, and the
next builds (Better Stack ingestion, adversary swarm, remaining §4 chaos cases,
competitor drivers + SWE-bench anchor).

<!-- APPEND NEW ENTRIES BELOW THIS LINE -->

### 2026-08-11 · Built the core memory structure + the adversary
what: created `agent1/memory/` (MEMORY/INTENT/SEMANTIC/EPISODIC/PROCEDURAL), wired the
harness + `.kortix/memory` + AGENTS.md to read/append it every cycle. Added the
**`adversary`** agent (`.kortix/opencode/agents/adversary.md`) + hourly trigger
`agent1-adversary` — its only job is to break agent1 (L1/L2/L3, §4 catalog) and turn
every break into a reproducible finding; it never fixes.
why: Marko — persist everything to memory + run an autonomous adversarial loop with the
smartest models to attack the system in every aspect for absolute robustness/stability.
outcome: `kortix validate` green; loop now has harness (fix) + adversary (break) +
reflector (refine) — the colony from SEMANTIC.md §2. Goes live on merge to `main`.
evidence: kortix.yaml agents.adversary + triggers.agent1-adversary; this commit.

### 2026-08-12 · Corrected and locked the waited stop/start benchmark probe
what: ran the full live L1 profile on agent1, reproduced `stop_start` at 0/4, then
traced the provider against the REST route. The benchmark sent SDK-style
`waitForStopped`/`waitTimeoutMs` JSON fields, while the API only accepts
`wait_for_state`/`wait_timeout_ms` query parameters. `/stop` therefore returned
`stopping` immediately and the next `/start` deterministically raced into 409. Changed
the provider to use the REST query contract, require the exact terminal states, and
added two regression tests. No service deploy was needed because the defect was wholly
in the local benchmark driver.
why: this was the ranked top finding and a false platform failure corrupts the capacity
profile, sends the goal loop toward the wrong fix, and weakens every reliability claim.
outcome: kept. Before L1: stop/start 0/4, error rate 1.0. After identical L1: 4/4,
p50 1056.77ms, p99 1351.68ms; scale knee remained 16 creates/sec. The saturation ramp
left one teardown item which the benchmark reaped; a post-run live create→exec→delete
liveness check passed. Lane remained usable.
evidence: command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer l1`; before
`reports/agent1/bench/2026-08-11T23-08-22-815Z-l1.json`; after
`reports/agent1/bench/2026-08-11T23-12-21-893Z-l1.json`; `bun test
agent1/bench/provider.test.ts` = 2 pass / 0 fail; commit `70426ef9`.

### 2026-08-12 · Made public-edge failures provable; retired 525 and exposed recovery decay
what: the live baseline reached a 12/s knee but the rewritten benchmark only counted
anonymous errors; it could not prove whether the ranked 525 finding still existed.
Added a no-retry, low-cardinality failure census to every open-loop stage and every raw
provider request: exact HTTP status plus bounded semantic code, timeout, network, or
unknown. Added seven regression assertions and documented the anti-retry rigor rule.
Ran three identical full L1 profiles back-to-back through `agent1-api.platinum.dev`.
why: an anonymous error count cannot distinguish an edge TLS defect from honest
capacity refusal, so it cannot support a reliability claim or point the fixer at the
right layer.
outcome: kept. The 525 did not reproduce: all 750 failed requests were HTTP 503
capacity refusals; no 525/network/timeout occurred. Runs 1–3 had knees 12/12/8 creates/s,
8/s p99 2.392/2.867/7.111s, and leaked/reaped counts 0/1/1. This retired the stale 525
objective and promoted incomplete post-saturation recovery as the top finding. A final
create→exec→delete liveness check passed, so agent1 remained usable.
evidence: pre-hardening `reports/agent1/bench/2026-08-11T23-21-06-042Z-l1.json`;
classified runs `2026-08-11T23-26-19-283Z-l1.json`,
`2026-08-11T23-28-30-565Z-l1.json`, `2026-08-11T23-30-47-236Z-l1.json`;
`bun test agent1/bench` = 7 pass / 0 fail; commit `7c963405`.

### 2026-08-12 01:49 · Turned saturation recovery into a measured RTO and proved the 120s bound fails
what: bumped PlatinumBench to BENCH_VERSION 2 and added an H1 recovery phase after the
past-knee ramp. It repeatedly sustains the last healthy pre-knee rate without an idle
cooldown and only declares recovery when p99 and goodput return within 25% of baseline
and error rate is no worse than baseline. The raw report records every window, failure reason, and either
RTO or an explicit timeout. Added invariant tests and upgraded the H1 coverage entry
from a thin verify probe to a benchmark measurement.
why: three earlier back-to-back runs showed a degrading knee, but a later low-rate
liveness pass could not quantify full capacity recovery or bound the failure. Reliability
claims need an RTO under continued customer load, not merely proof that one request works.
outcome: benchmark hardening kept; platform finding remains open. The live public-edge
run reached a 12/s knee with an error-free 8/s baseline (p99 3.768s, goodput 6.20/s).
All six 8/s recovery windows failed the fixed envelope through the 120s bound; the last
ended at 121.7s with p99 5.079s versus a 4.710s limit, while the worst hit p99 16.515s,
goodput 3.26/s, and six graceful 503s. The run reaped one teardown item. Independent
create→exec→delete liveness passed and public `/health` returned 200, so agent1 remained
usable. `bun test agent1/bench` passed 9/9 and the runner compiled.
evidence: command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer l1`; report
`reports/agent1/bench/2026-08-11T23-44-40-884Z-l1.json`; liveness command with
`--layer liveness` = PASS; commit `dd20e0a8`.

### 2026-08-12 02:10 · Instrumented H1 and attributed the failed recovery to ext4 full-copy amplification
what: added non-scoring 2s diagnostics to every L1 scale/recovery report: capacity
tickets, sandbox states, host-command concurrency, and real host CPU/load, phase-tagged
and stripped of public IPs, tenant IDs, and audit details. Ran the exact live L1 command
on agent1 and correlated the report with the agent1 host journal and filesystem.
why: the prior run proved recovery exceeded 120s but could not distinguish leaked
capacity from slow create/delete work or real host pressure. Fixing without that
attribution would be guesswork and could move the wrong mechanism.
outcome: instrumentation kept; platform finding remains open with a concrete challenger.
The run again reached a 12/s knee from an error-free 8/s baseline (p99 4.358s,
goodput 6.22/s), then failed five continued-load windows; the last ended at 133.1s
with p99 20.185s. Telemetry recorded up to 60/60 tickets and 62 create commands in
progress with only 0–4 sandboxes running, while real CPU peaked at 43.2%. The host is
ext4 and logged 968 failed reflinks/full 1 GiB copies (p50 4.406s, p95 14.922s, max
17.855s). This rules out CPU saturation and post-completion ticket leakage: concurrent
full-copy provisioning occupies the ticket pool and amplifies its own storage tail.
Post-run create→exec→delete liveness passed; metrics returned zero pending/in-progress
commands and zero running sandboxes; public health returned 200, so agent1 is usable.
evidence: command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer l1`; report
`reports/agent1/bench/2026-08-11T23-58-58-233Z-l1.json`; `bun test agent1/bench` =
10 pass / 0 fail; host `findmnt -T /var/platinum/data` = `/dev/md1 ext4`; commit this cycle.

### 2026-08-12 02:22 · Replaced ext4 full copies with XFS reflinks and closed H1 recovery
what: quiesced the zero-VM agent1 host, created an 840 GiB loop-backed XFS filesystem
with `reflink=1` on its stock RAID1/ext4 root, staged and verified the existing data,
installed the durable fstab mount, and restarted the host-agent. Kept the original
435 MiB ext4 tree hidden beneath the mount plus an fstab backup for immediate rollback.
Added the same fail-closed populated-tree migration to `infra/01-bootstrap.sh` so an
older host cannot silently hide its data when adopting the fallback.
why: the instrumented champion proved every 1 GiB clone fell back to a full copy and
kept all 60 capacity tickets occupied for longer than the 120s recovery bound. H1's
zero-corruption plus bounded-recovery invariant could not be claimed on ext4.
outcome: kept after three identical public-edge BENCH_VERSION 2 runs. All three moved
the knee from 12/s to 24/s and recovered sustained 16/s load in 15.4s / 15.2s / 15.2s;
all 776 overload failures were graceful HTTP 503s. Across 3,420 host clone samples,
p50/p95/max fell from 4.406s/14.922s/17.855s to 1.242s/3.913s/4.341s with zero reflink
refusals. The final liveness probe passed; public health was 200; host-agent was active;
zero VM dirs and zero hypervisors remained. `bun test agent1/bench` passed 10/10.
evidence: before `reports/agent1/bench/2026-08-11T23-58-58-233Z-l1.json`; after
`reports/agent1/bench/2026-08-12T00-11-43-600Z-l1.json`,
`2026-08-12T00-15-10-433Z-l1.json`, and `2026-08-12T00-18-25-389Z-l1.json`;
mount `/dev/loop0 xfs reflink=1`; commit this cycle.

### 2026-08-12 02:47 · Enabled remote durability and locked signed backup→loss→restore RTO/RPO
what: proved the control plane had all six lane-scoped `PT_S3_*` values while the
agent1 host had none, then forwarded only those entries through an SSH stdin pipe
without printing values. The unchanged host-agent still rejected the documented
HTTP(S) endpoint because MinIO accepts only `host[:port]`; added strict endpoint
normalization plus eight regression cases, built/tested on the Linux host, and
deployed the challenger to agent1. Added a BENCH_VERSION 3 `durability` layer that
backs up a running guest to S3, kills its Cloud Hypervisor process, restores it,
and verifies Ed25519-signed rootfs bytes while measuring backup, detection, RTO,
and a conservative pre-backup-marker RPO upper bound.
why: local XFS reflinks protect performance, not data. Before this cycle a physical
host failure destroyed the only copy, so C1/F2 reliability could not be claimed.
outcome: kept. Before, live `POST /backup` ended in `backup_state=error` and the
host logged `needs PT_S3_* configured`. After, the boot probe proved S3 readable.
Three identical public-edge runs all held the signed-byte invariant: backup
5.2/4.6/2.9s, detection 3.7/3.8/3.9s, RTO 9.0/7.9/9.1s, conservative RPO
≤5.8/5.2/3.5s. Two earlier guard runs correctly failed on benchmark mistakes
(camelCase detail response; ephemeral `/tmp` marker) and remain as negative
evidence. Whole-physical-host C1 remains open because the cell has one host.
Final liveness passed; public health, host-agent, and S3 probe were healthy; zero
VMs remained.
evidence: command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer durability`; held reports
`reports/agent1/bench/2026-08-12T00-45-51-300Z-durability.json`,
`2026-08-12T00-46-21-631Z-durability.json`,
`2026-08-12T00-46-36-151Z-durability.json`; failed guard reports
`2026-08-12T00-42-54-499Z`, `00-44-05-232Z`, `00-45-21-652Z`; commit this cycle.

### 2026-08-12 03:56 · Added a second recovery host and proved real physical-host C1 failover
what: provisioned and protected `agent1-host-2`, an identical lane-isolated
EM-B130E-NVMe-64G survivor, then installed the current host agent, Cloud Hypervisor
fork, XFS reflink data dir, S3 credentials, secure per-host identity, direct CP route,
trusted vsock/sealing channel, and edge proxy. The first survivor liveness attempt
found a legacy base template pinned to `agent1-host`; chunkified that template into
the lane S3 CAS and proved create→exec with the source host agent stopped. Added
BENCH_VERSION 4 `physical-host-loss`: signed guest backup → real Scaleway source
server stop → production loss detector/reconciler → automatic restore on survivor →
signed-byte verification → source power-on cleanup.
why: VM-process loss proved the restore code but not loss of a disk/server. A real C1
claim required a separate physical target and provider-level source power removal.
outcome: kept. The real power-off run held the hard invariant: backup 5.4s, host-loss
detection 318s, automatic restore-to-exec RTO 620.1s, RPO 5.5s, signed marker verified,
and placement moved from `host_01KZSS3M…` to `host_01KZRWCBE…`. The source server was
powered on; after one provider reboot cycle it reconverged `ready`, and both hosts were
active with zero sandboxes. Final public create→exec and `/health` passed. The next
frontier is safely reducing the policy-dominated ~10-minute RTO. A preflight negative
result is retained: before chunkify, stopping the source agent yielded an honest 503
with `pinned_host`; after chunkify the identical probe passed on the survivor.
Fresh-host verification also reproduced an installer-ordering gotcha: bootstrap's
nftables reload replaced the earlier iptables-nft :18048 allow rule, leaving host-2
heartbeat-ready but `proxy_reachable=false` after reboot. Persisting a CP-IP allow rule
in `inet platinum_filter input` restored the control channel; this remains a ranked
one-shot-provisioner fix rather than being hidden as a successful bring-up.
The same post-power-cycle audit caught `pt-br0` absent while the agent still reported
ready; the selected create failed cleanly at `setupTAP`. Running `03-network.sh` and
enabling `platinum-network` restored the persistent bridge, and an identical public
create→exec liveness probe passed. This installer gap is documented and ranked.
evidence: command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer physical-host-loss`; held report
`reports/agent1/bench/2026-08-12T01-33-25-904Z-physical-host-loss.json`; failed
injection-transport guard `2026-08-12T01-32-56-897Z-physical-host-loss.json` (no fault
issued); `bun test agent1/bench` = 10 pass / 0 fail; final liveness PASS; commit this cycle.

### 2026-08-12 05:16 · Cut real-metal C1 RTO to ~40s and made source network recovery honest
what: added a fail-closed provider-fencing fast path: after 20s heartbeat silence the CP
asks Scaleway, but demotes/fails over early only on terminal `stopped`. Provider `ready`,
`stopping`, malformed/missing identity, API failures, and unconfirmed fleet-wide blindness
retain the conservative path. Backfilled the two agent1 hosts' provider identities, deployed
CP commit `dc23fca1`, and ran three identical real-metal power-off experiments. The final
usability gate then found host-1 heartbeat-ready without `pt-br0`; fixed `03-network.sh` to
create a missing forward chain before installing the persistent unit, repaired host-1, and
hardened BENCH_VERSION 5 to reject source recovery unless `pt-br0` and `platinum-network`
are present/enabled/active. A post-fix fourth real-metal run held.
why: the 620.1s baseline was policy-dominated, but simply shortening heartbeat timers would
risk split-brain during network/DB blindness. Provider terminal state is independent fencing.
Also, heartbeat/proxy readiness is not enough when a host cannot start VMs after reboot.
outcome: kept. The three initial held runs measured detection 35.6/35.7/27.9s, RTO
40.8/40.9/38.3s, RPO 4.4/5.5/3.4s, and verified signed guest bytes. One intentionally
retained BENCH_VERSION 5 negative report caught a benchmark scoping bug (`beforeHosts is
not defined`), not a platform failure; fixed immediately. The post-fix run measured 35.6s
detection, 40.8s RTO, 3.4s RPO, signed bytes, survivor placement, and persistent source
network readiness. Two final create→exec liveness probes passed after a forced network-unit
restart; both hosts are ready/proxy-reachable with zero sandboxes; public health is 200.
Focused provider/reconciler + bench tests passed 27/27; TypeScript compiled. The broad local
API suite was not green (2131 pass / 411 fail / 57 errors) due an unmigrated ambient DB and
unrelated stale mocks/exports, so no broad-suite claim is made and corpus drift is ranked next.
evidence: before `reports/agent1/bench/2026-08-12T01-33-25-904Z-physical-host-loss.json`;
after `2026-08-12T02-36-04-511Z`, `02-41-13-384Z`, `02-46-32-674Z`, and post-fix
`03-07-33-174Z-physical-host-loss.json`; negative guard `02-58-10-841Z`; commits
`dc23fca1`, `3db3b62f`, `32b917d4`; deployed exact CP SHA `git:dc23fca1bdc8`.

### 2026-08-12 06:25 · Hardened the first repeat-five verification slice and reproduced the CP wedge class
what: ran the lane-aware smoke suite five times unchanged. All five were identically
red (2 pass / 24 fail) because the script assumed prod-only `kortix-computer`/`pt-base`
fixtures, fixed resource shapes, and enabled signup/share/volume routes, then cascaded
empty sandbox ids into false 404s. Made the suite discover a ready lane template and its
minimum shape, use portable shell run-code, skip only explicitly disabled surfaces,
issue restore/archive mutations exactly once, require all ten below-knee creates, and
bound/parallelize cleanup. The first corrected run was 22/0 but its old duplicate
restore/unbounded cleanup wedged the active CP: health timed out with 68 in-flight while
RSS stayed ~0.21 GiB and CPU low. Recovered agent1 with a controlled service restart and
proved public liveness. The first repeat-five challenger then flaked once at pause; host
logs showed the remote S3 stop snapshot took ~44s, exceeding the corpus's 30s assumption,
so both stop waits now use the existing 120s operation bound. Repeated the full fixed
sequence and deleted six exact run-owned sandboxes stranded by the earlier wedge.
why: objective #1 requires a release corpus that distinguishes actual platform failures
from stale fixtures and timing guesses, without retries. The verifier itself must also
be unable to cause or conceal an availability incident.
outcome: kept. Final five verdicts were pass/pass/pass/pass/pass; every run passed all
22 supported flows with zero failures and explicitly skipped the same 9 disabled flows.
Durations were 60/87/76/63/71s; every below-knee burst created 10/10. Public `/health`,
direct CP health, and independent create→exec→delete liveness passed; both hosts were
ready and the post-cleanup audit found zero active sandboxes. Objective #1 remains open
for the other suites. The live active/listening-but-wedged reproduction raises the CP
watchdog objective with a current signature.
evidence: before `reports/agent1/verify/2026-08-12T03-35-10-716Z-smoke.json` (0/5
script passes; every run 2/24); first corrected green
`2026-08-12T04-00-33-203Z-smoke.json`; retained flake
`2026-08-12T04-11-49-629Z-smoke.json` (pass/fail/pass/pass/pass); final
`2026-08-12T04-24-55-656Z-smoke.json` (5/5, no flakes). Commands:
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/run-verify.ts --lane
agent1 --suite smoke --repeat 5` and the same token with
`bun agent1/bench/run.ts --lane agent1 --layer liveness`; commit this cycle.

### 2026-08-12 07:18 · Hardened deep verification and exposed three stable platform failures
what: ran the unchanged deep suite five times, proving a deterministic prod-fixture
failure (`kortix-computer` missing). Ported the suite to discover the lane's ready
template/default legal shape, use the agent1 database and host alias, skip only disabled
share surfaces, bound mutation clients, parallelize/limit cleanup, and retain enough JSON
output to preserve assertion failures. The first hardcoded 8 GiB challenger reproduced
the alive-but-unserving CP wedge at 51 in-flight requests; stopped the run, performed a
controlled agent1 CP restart, and deleted only its 12 metadata-owned sandboxes. Corrected
the preview probe's signed-query path construction after adversarial review, then ran the
identical final repeat-five measure and an independent liveness gate.
why: objective #1 requires repeatable verification that cannot confuse fixture drift or
its own unsafe load shape with platform reliability. Once the verifier is trustworthy,
supported-flow reds must remain visible rather than being skipped or weakened.
outcome: verifier hardening kept; deep remains honestly red. All five final runs completed
without health loss or leaked sandboxes in 54/102/64/62/71s. Each reproduced the same
three supported-flow failures: snapshot restore omitted a file written before snapshot,
fork omitted a file written before fork, and the signed preview URL returned no marker
even with the path correctly placed before `?t=`. Runs reported 40–41 passes, 3 failures,
and 4 disabled-share skips; the pass-count variation is the documented same-host placement
skip, not verdict flakiness. Final public/direct health were 200, zero run-owned sandboxes
remained, and create→exec→delete liveness passed. `bash -n`, runner compile, and diff checks
passed. The CP watchdog, A5/A6 fidelity, and G2 preview findings are ranked next.
evidence: before `reports/agent1/verify/2026-08-12T04-32-57-168Z-deep.json` (0/5,
fixture failure); bounded diagnostic canaries `04-49-57-125Z` and `04-51-29-856Z`;
pre-query-fix repeat-five `04-56-45-803Z`; final command `PT_TOKEN=$(bash infra/env.sh
get agent1 ADMIN_TOKEN) bun agent1/run-verify.ts --lane agent1 --suite deep --repeat 5`,
report `reports/agent1/verify/2026-08-12T05-04-28-105Z-deep.json`; independent command
with `bun agent1/bench/run.ts --lane agent1 --layer liveness` = PASS; commit this cycle.

### 2026-08-12 07:19 · Retired false A5/A6 findings with contract-correct state guards
what: traced the deep suite's two apparent data-loss failures through the live report,
host snapshot code, product docs, and guest image mounts. Both markers were under `/tmp`,
but user snapshot/restore and one-shot fork are explicitly disk-only and the guest mounts
`/tmp` as tmpfs. Changed only the A5/A6 oracles to persistent `/root`, bumped the benchmark
contract to BENCH_VERSION 6, and repeated the identical live deep suite five times.
why: a verifier that asks a disk-only cold boot to retain tmpfs bytes manufactures a false
reliability incident and directs fixes at working platform code. The invariant must measure
promised persistent state while still failing closed on any missing or shared bytes.
outcome: kept. Snapshot rollback and fork inheritance plus parent/child CoW isolation held
5/5. Every run reported 43 passes and one failure; the only red was the independently known
G2 preview URL, again reproduced 5/5. Durations were 59/62/56/56/70s. The suite cleaned all
run-owned sandboxes, public and direct health returned 200, host commands had zero pending/
in-progress rows, and independent create→exec→delete liveness passed. Coverage remained
29/52 (56%); benchmark unit tests passed 10/10. Direct :3000 health was 200 and the live
blue-green `platinum-control-plane@green` unit was active.
evidence: before `reports/agent1/verify/2026-08-12T05-04-28-105Z-deep.json` (A5/A6/G2
red 5/5); after command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite deep --repeat 5`, report
`reports/agent1/verify/2026-08-12T05-15-15-090Z-deep.json`; independent command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane
agent1 --layer liveness` = PASS; implementation/evidence commit `6fcd60a1` pushed to
`origin/agent1`. Exact-SHA PR checks were queued/running at cycle close; no deployment
claim is made because this benchmark-only change did not require a lane application roll.

### 2026-08-12 07:40 · Made alive-but-unserving CPs self-heal and locked customer-path RTO
what: changed the blue/green systemd unit to `Type=notify` with `WatchdogSec=30s` and
added native `sd_notify` integration. Readiness and every watchdog pulse require this
exact color to answer its private DB-backed HTTP health endpoint, so an alive process
cannot remain supervised merely because a timer callback exists. Added BENCH_VERSION 7
`watchdog`: SIGSTOP the active agent1 CP PID, independently schedule a PID-specific 45s
rescue, require systemd to replace the process before rescue, and measure through public
create→exec→delete. Coverage moved 29/52 (56%) to 30/52 (58%).
why: two independent live workloads had wedged an active/listening CP at 68 and 51
in-flight requests until manual restart. `Restart=always` covers exit/OOM, not the
alive-but-unserving SEV-1 class, and shallow health alone proved too early for customer RTO.
outcome: kept. Direct lane-only deployment serves exact application SHA
`git:061d55a31131`. Three identical live SIGSTOP runs all replaced the PID without the
45s rescue, restored public health in 27.9/33.2/31.4s, and completed public
create→exec→delete in 30.3/37.8/33.8s. Final public health and an independent liveness
run passed; the active unit is ready with `WatchdogUSec=30s`. One pre-fault verifier run
failed because it assumed `systemctl --value` property ordering; no SIGSTOP was issued.
The first valid run self-healed at 32.6s but correctly stayed red because immediate
create saw one graceful 503 before host-placement reconvergence; this caused the guard
to define RTO by customer exec rather than `/health`. The exact-SHA GitHub workflow
31566760046 passed all code tests but stopped before SSH because the selected Agent-1
Environment exposed empty `CP_HOSTS`; it did not deploy. Direct agent1 deployment was
used and the CI environment gap is newly ranked.
evidence: command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer watchdog`; held reports
`reports/agent1/bench/2026-08-12T05-36-31-434Z-watchdog.json`,
`05-37-18-716Z-watchdog.json`, `05-38-14-531Z-watchdog.json`; partial negative
`05-34-14-979Z-watchdog.json`; focused tests 15/15, server/runner compile passed;
implementation commit `061d55a3`, guard fixes `5fa18cbc` and `89129363`.

### 2026-08-12 08:22 · Made public previews trustworthy across the two-host cell
what: traced the stable G2 deep-suite failure through DNS, TLS, the CP gateway, both
host edges, and the guest fixture. Moved flat and `eu-west` preview wildcards from
host-1 to the CP, installed a public DNS-01 certificate plus renewal hook, required and
distributed `EDGE_HINT_SECRET` to both edges, and codified the entire path in the agent1
provisioner. Replaced the verifier's nonexistent `busybox httpd` with a process-checked
core-Perl service and removed `curl -k`; bumped the contract to BENCH_VERSION 8.
why: the recovery cell can place a sandbox on either host, so host-pinned DNS is both a
single point of failure and an invalid owner route. A minted URL that needs disabled TLS
verification or whose signed CP hint is rejected by the host is not customer-reachable.
outcome: kept. Before, two retained repeat-five reports failed G2 10/10 at TLS. After TLS
was added but before the hint secret was fixed, `05-56-45-137Z` failed 5/5 with explicit
`no-such-sandbox`, proving the next boundary. The first full post-fix guard
`06-07-25-535Z` passed 5/5 with the historical `-k`; the final no-`-k` report passed 5/5 with the
exact guest marker in every run, 43–44 supported passes/run, zero failures and no flakes;
durations were 76/66/56/65/80s. Independent liveness passed, public API health was 200,
both wildcard shapes verified TLS and returned application 404 for an unknown sandbox,
18 focused tests passed, coverage held 30/52 (58%), no run-owned sandboxes or commands
remained, and the scoped-token Certbot renewal dry-run passed. The legacy global key is
absent from agent1.
During the final secret audit, the AWS/Scaleway host wrappers were also corrected to
transport bootstrap, database, edge, and observability values through an stdin-fed
root-only `/run` file rather than exposing them in SSH/local/remote process arguments.
evidence: before `reports/agent1/verify/2026-08-12T05-15-15-090Z-deep.json`; intermediate
`reports/agent1/verify/2026-08-12T05-56-45-137Z-deep.json`; final command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/run-verify.ts --lane
agent1 --suite deep --repeat 5`, report
`reports/agent1/verify/2026-08-12T06-16-17-145Z-deep.json`; independent command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane
agent1 --layer liveness` = PASS; commit this cycle.

### 2026-08-12 08:39 · Restored exact-SHA Agent-1 CI deployment proof
what: repaired only the Agent-1 GitHub Environment by adding its verified control-plane
target, pinned live SSH host keys, lane deploy-key override, and authenticated smoke token.
The first environment-repair probe crossed the former empty-`CP_HOSTS` blocker and deployed
exact SHA `b973d308121b`, then failed public smoke exactly as expected because the workflow at
that SHA still used poisoned `api-agent1.platinum.dev` (HTTP 525). Changed the shared smoke
workflow's agent1 case to the canonical `agent1-api.platinum.dev`, committed/pushed
`6c7fa56d`, and dispatched the exact-SHA workflow again.
why: direct deployment proved the application but bypassed the canonical release gate, so
the lane had no trustworthy push→tests→blue-green→exact-version→public/authenticated
deployment proof. A green deploy against a dead hostname would also be false evidence.
outcome: kept. Workflow `31570356505` completed green for full SHA
`6c7fa56d8ce78f5ca65b4f66452985f00c9d975e`: all ten test jobs, deploy, per-node exact
version, canonical public TLS/health/manifest/auth gate, and authenticated list smoke passed.
Independent audit found active blue healthy on its private port with
`git:6c7fa56d8ce7`; public health returned 200 and public create→exec→delete liveness
passed. Probe workflow `31570301662` is retained red: its deploy/version jobs passed, while
the old hostname returned 525. No dev/staging/prod configuration or host was touched.
evidence: before workflow `31566760046` (empty `CP_HOSTS`, no deploy); causal probe
`31570301662` (deploy green, old-host smoke 525); after workflow
`https://github.com/kortix-ai/platinum/actions/runs/31570356505`; command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane
agent1 --layer liveness` = PASS; implementation commit `6c7fa56d`.

### 2026-08-12 08:55 · Hardened the stress/isolation corpus without hiding the H3 gap
what: added a dedicated `stressIsolation` runner slice and made
`verify/stress-and-isolation.sh` discover a ready lane template plus its legal shape,
feature-gate disabled virtio-fs/signup surfaces, use the waited REST stop contract, and
clean unique sandbox ids concurrently with bounded clients. Bumped the verification
contract to BENCH_VERSION 9 and kept the best-effort memory OOM injection explicitly
unproven when the guest workload did not trigger it. The runner now redacts preview
bearer query tokens from retained log tails; the three cycle reports were sanitized.
why: the highest-ranked open corpus slice failed immediately on prod-only `pt-base`, so
it measured fixture drift rather than H4/G8 plus auth rejection. It also inherited serial unbounded
cleanup that had already wedged the lane in older suites. Treating a non-triggered OOM
as green would manufacture H3 evidence.
outcome: kept. The before run failed 0/1 in 0s with `no id returned`. The first challenger
passed 17/17, then five back-to-back fixed-workload runs passed 85/85 supported assertions
with no flake or leak. CPU-victim inflation was 0.94–1.07x, post-burn recovery
0.93–1.02x, memory-neighbour survival 0.92–1.12x, and all five 10-create bursts were
10/10 in 186–214ms. Both hosts ended ready/proxy-reachable with zero sandboxes; public
health and independent create→exec→delete liveness passed. H3 deterministic OOM remains
ranked work.
evidence: before report
`reports/agent1/verify/2026-08-12T06-43-31-393Z-stressIsolation.json`; first pass
`06-46-11-880Z-stressIsolation.json`; final command `PT_TOKEN=$(bash infra/env.sh get
agent1 ADMIN_TOKEN) bun agent1/run-verify.ts --lane agent1 --suite stressIsolation
--repeat 5`, report `06-53-06-555Z-stressIsolation.json`; `bash -n`, runner compile,
`git diff --check`, public health, zero-live-sandbox audit, and liveness all passed;
implementation/evidence commit `731a2995`.
Post-push CI note: Secret Scan failed on the exact cycle SHAs because its PR range includes
pre-existing generic-key findings in historical commit `aaf8c3a5`/`PROMPTS.md`; the
scanner did not attribute a finding to the cycle files. This is retained as an open CI/
secret-history finding, not misreported as a green cycle gate.

### 2026-08-12 10:30 · Locked the two-host CAS corpus and rejected an unsafe S3 challenger
what: added a dedicated `casStress` runner slice and made `verify/cas-stress.sh` accept the
runner token, discover the full ready-host inventory, reuse the lane SSH identity for each
host, resolve org-prefixed rootfs directories from the lane DB, follow actual sandbox
placement, observe fleet-wide warmer/materializer state, restart a host that actually owns
live VMs, and judge commands by `visibility_timeout_s`. Bumped the verification contract
to BENCH_VERSION 10. T12 is explicitly skipped until a safe process-scoped S3 injector exists.
why: the unchanged baseline failed 7 assertions from verifier drift before exercising CAS:
unauthorized template builds, prod-only host mappings, guessed paths, single-host evidence,
and a fixed five-minute stuck threshold. Later corrected probes exposed that the old S3
rule did not guarantee a fault. A broad fleet OUTPUT-443 challenger did create a real
outage but also severed host CP traffic, stranded cleanup, and was rejected; the rules and
20 run-owned sandboxes were removed and both hosts/liveness recovered.
outcome: kept the lane-aware corpus, rejected the unsafe fault mechanism. One corrected
run passed 39/39, then five no-cooldown runs passed 191 supported assertions with no verdict
flake or leak in 169/185/181/179/181s. Every 20-create wave was 20/20; cold-spawn p50 was
14s, p95 20s, p99 20-21s, and host-agent restarts recovered 9-12 live VMs. Both hosts ended
active with no residual fault rules or test sandboxes; independent public liveness passed.
evidence: before `reports/agent1/verify/2026-08-12T07-11-10-113Z-stress.json` (CAS 9 pass/
7 fail/7 skip); rejected challenger evidence `07-35-49-628Z` and aborted broad-fault cycle;
first corrected green `08-14-08-772Z-casStress.json`; final command `PT_TOKEN=$(bash
infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/run-verify.ts --lane agent1 --suite
casStress --repeat 5`, report `reports/agent1/verify/2026-08-12T08-29-19-881Z-casStress.json`;
`bash -n`, runner compile, `git diff --check`, zero-run-sandbox audit, both host agents,
fault-rule audit, public health, and independent liveness passed; commit this cycle.

### 2026-08-12 10:44 · Locked the lane-aware public-edge perf corpus
what: replaced `verify/perf-prod.sh`'s hardcoded `pt-base`/false-green behavior with a
lane-discovered API-only guard that uses the live template's legal shape, requires every
create to reach exec-ready, validates exact exec output, publishes fixed-workload tails,
and cleans unique ids concurrently with bounded clients. Removed the local-only
`perf-quick.sh` from the live runner because it directly rewrites sandbox rows and host
capacity using development DB credentials. Corrected the first challenger oracle to read
the live nested `/exec` result contract, bumped the verification contract to BENCH_VERSION
11, and retained the distinction between this corpus slice and open-loop L1 measurement.
why: the unchanged script failed 20/20 creates on the missing production fixture yet exited
0, while the next suite member was unsafe on a production-parallel lane. That combination
could certify no work and mutate scheduler authority.
outcome: kept. The exact before command `PT_ADMIN_TOK=$(bash infra/env.sh get agent1
ADMIN_TOKEN) API=https://agent1-api.platinum.dev bash verify/perf-prod.sh` printed 20 create
failures, deleted zero sandboxes, and returned 0. The first corrected run passed 4/4, then
five consecutive fixed-workload runs passed 20/20 aggregate assertions: 50/50 creates became
exec-ready and 100/100 execs returned the exact marker. Create p95 ranged 281–301ms,
readiness p95 278–300ms, and exec p95 279–311ms. Cleanup left zero live sandboxes; both
hosts were ready/proxy-reachable with zero allocations, and public health passed.
evidence: first corrected report
`reports/agent1/verify/2026-08-12T08-41-21-110Z-perf.json`; final command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/run-verify.ts --lane
agent1 --suite perf --repeat 5`, report
`reports/agent1/verify/2026-08-12T08-42-55-692Z-perf.json`; `bash -n`, runner compile,
`git diff --check`, public health, host inventory, and zero-leak audits passed; commit this
cycle.

### 2026-08-12 12:15 · Locked real Daytona/e2b compatibility and repaired nft self-heal
what: made the compatibility orchestrator resolve its pinned scratch-installed SDKs,
required both vendors to run live, wired the agent1 e2b wildcard and secure envd token,
added Daytona's config bootstrap, followed e2b 2.35's paginator, and made archive wait for
terminal `archived`. The first repeat-five exposed that host `51.159.202.234` had lost
`inet platinum_filter forward` while remaining ready; added runtime self-heal plus a Linux
regression guard. Enabled watched Agent-1 host workflows and stored the two-host inventory
in the GitHub Environment.
why: compatibility must be proven through the real vendor clients, and a ready host that
cannot attach tenant egress policy deterministically fails placement. The verifier also
manufactured archive failures by deleting after asynchronous acceptance, so its previous
PASS was false evidence.
outcome: kept. Before, the complete identical repeat-five was 0/5: three Daytona policy
applies failed, four e2b create/exec paths hit the broken host with HTTP 409, and seven
archive commands reported tar files changing/removal. Watched workflow `31584416393`
health-gated both hosts at exact `git:b6427e80d328`; the damaged host logged that it
restored the missing base chain. Afterward, five identical live runs were 5/5 with no
flake: Daytona 36/36 and e2b 9/9 in every run, archive reached terminal state, no test
sandbox leaked, and no new failed command appeared. Independent command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane
agent1 --layer liveness` passed create/exec on `sbx_01KZTQFBAC90QDGVKXQ44P23M3`.
evidence: baseline `reports/agent1/verify/2026-08-12T09-37-50-832Z-compat.json`;
final command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite compat --repeat 5`; final report
`reports/agent1/verify/2026-08-12T10-14-41-159Z-compat.json`; commits `95e881d2`,
`fb511814`, `244ba9f7`, `e4bc26d7`, `b6427e80`; CP workflows `31580360824`,
`31581307174`, `31581995770`; host workflow `31584416393`. Three historical archive
commands created by the rejected verifier remained inside their declared 1800-second
visibility window before the post-fix proof; no row was edited. They later converged
naturally, and the final audit found zero pending/in-progress or newly failed commands.

### 2026-08-12 14:10 · Preserved host routing identity and opened the restart/backup frontier
what: replaced the host-local stability script with an agent1-only, lane/template/placement-
aware D3/B4 guard; added bounded multi-source public-IP discovery in the host agent; and
made authenticated host re-registration preserve the database's last non-empty public IP
when transient discovery returns empty. Bumped the verification contract to BENCH_VERSION
13. Deployed exact SHA `d1f3c489e15174008ff063fef4b1cf8a44420b0b` through the Agent-1
control-plane and host workflows.
why: the unchanged stability suite could not run from the verifier workstation and assumed
production fixtures. Corrected repeats then caught host-1 re-registering as ready with
`public_ip=""`, which erased the only CP-to-host routing address and broke vsock certificate
republish. A transient external discovery failure must not destroy previously authenticated
host identity.
outcome: kept the narrow routing fix, but did not mark stability locked. API bootstrap tests
passed 33/33 and Linux host-agent build/tests passed. CP workflow `31590704673` passed all
tests, exact-SHA blue-green deployment, public TLS/health/manifest/auth, and authenticated
smoke. Host workflow `31590725668` health-gated both hosts; both subsequently reported
`git:d1f3c489e151`, ready/proxy-reachable, and their correct non-empty public IPs through
multiple agent restarts. The definitive unchanged repeat-five was 1 pass / 4 fail: run 2
had one guest exceed the serial 90s initial-ready bound; run 3 exposed three immediate
post-CP exec misses and host-agent restarts colliding with automatic backups, taking about
10 minutes across two hosts and preventing bounded recovery/fault injection; runs 4-5 saw
a transient workstation DNS resolution failure. This is a new P0 stability finding, not a
pass. Five leaked run-owned guests were recovered and explicitly deleted; zero remained.
Both hosts ended ready/proxy-reachable with zero allocated CPU, and independent public
create-to-exec liveness passed.
evidence: baseline `reports/agent1/verify/2026-08-12T10-21-09-112Z-stability.json`;
causal reports `10-36-43-332Z` and `11-07-51-760Z`; final command `PT_TOKEN=$(bash
infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/run-verify.ts --lane agent1 --suite
stability --repeat 5`, report
`reports/agent1/verify/2026-08-12T11-52-07-902Z-stability.json`; workflows
`31590704673` and `31590725668`; independent command `PT_TOKEN=$(bash infra/env.sh get
agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane agent1 --layer liveness` = PASS;
implementation commit `d1f3c489`.

follow-up gate hygiene: the exact routing commit's PR Quality run exposed an older
watchdog compile-contract error: current `bun:ffi` exports `Library`, not
`DynamicLibrary`. The type-only import correction passed `bunx tsc --noEmit` and the
watchdog unit suite (4/4); it does not change runtime behavior or the live benchmark
result. The Secret Scan remains red only on the already-ranked historical
`aaf8c3a5`/`PROMPTS.md` findings.

### 2026-08-12 14:36 · Made stability RTO wall-clock honest and locked D3/B4
what: investigated the BENCH_VERSION 13 1/5 report against retained host journals, then
changed only the stability verifier: all guest exec probes now run concurrently, each
request is capped by the remaining deadline, initial readiness is one fleet-wide 90s
bound, and CP/host recovery is timed from fault initiation rather than after the blocking
restart command returns. Bumped the verification contract to BENCH_VERSION 14.
why: the prior five-by-10s serial loop coordinated omission and could turn a stated 30s
RTO window into more than 50s per attempt; its per-guest startup loop could take 450s.
The retained journals also refuted the suspected backup collision: both implicated agent
restarts completed in 17–18s and automatic backups began minutes later.
outcome: kept. A short three-guest challenger passed at CP RTO 1.596s and host-agent RTO
20.841s. The final unchanged five-guest repeat-five passed 50/50 assertions with no flake:
initial readiness 1.473–2.211s, CP RTO 1.512–1.560s, both placement-host restart RTO
19.856–21.091s, and CH-death convergence 4.439–8.109s. Every death released exact CPU and
all neighbours survived. Cleanup left zero verifier guests; both hosts ended ready,
proxy-reachable, and zero-allocated; public health and independent create→exec→delete
passed. D3/B4 is locked at this load. Workstation DNS failures remain an explicitly ranked
transport-classification gap, not retried evidence.
evidence: before `reports/agent1/verify/2026-08-12T11-52-07-902Z-stability.json` (1/5,
serial false bounds); causal host journals for 11:40 UTC (17–18s restarts; backups from
11:44 UTC); short challenger `reports/agent1/verify/2026-08-12T12-21-28-903Z-stability.json`;
final command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite stability --repeat 5`, report
`reports/agent1/verify/2026-08-12T12-33-57-273Z-stability.json`; `bash -n`,
`git diff --check`, zero-leak/host inventory/public health audits, and independent
`bun agent1/bench/run.ts --lane agent1 --layer liveness` passed; implementation/evidence
commit `4fb19b3c`.

closeout: pushed only `agent1` through memory commit `e1fa6e54`; local HEAD and
`origin/agent1` matched exactly. Push-triggered checks were queued/running as Quality
`31597279669`, DB Migrations `31597279687`, Tests `31597279677`, and Secret Scan
`31597279713`; their eventual result is not claimed by this cycle. Public agent1 health
remained green after the push. No main/staging/prod branch or environment was touched.

### 2026-08-12 14:49 · Locked PostgreSQL WAL/PITR durability on agent1
what: baseline live PostgreSQL 16 at `agent1-cp` as `archive_mode=off`, then added a
fail-closed agent1-only WAL-G installer and BENCH_VERSION 15 E3 guard. The kept policy
derives lane S3 values on-box into root-owned configuration, continuously archives WAL,
takes daily physical base backups retained seven-deep, and is wired into one-shot cell
provisioning. The live benchmark takes a fresh base, commits a pre-target marker, creates
a named restore point, commits a post-target corruption surrogate, then restores into a
temporary second cluster/socket and requires pre present/post absent. No live row or data
directory is replaced. The first restore reached the correct target but the verifier
connected before a `hot_standby=off` recovery promoted and its EXIT trap lost function-
local cleanup paths; recovered the temporary cluster, fixed both benchmark races, and
retained that negative result as implementation evidence.
why: VM S3 backups cannot make the service reliable if the sole control-plane database
has no remote WAL or proven restore. Backup existence alone is not recovery evidence;
transaction-exact point-in-time restoration with bounded RTO/RPO is the frontier.
outcome: kept. Three consecutive final drills held the invariant. Base backups were
7.081s/8.523s/3.276s, forced-WAL archive lag 1.121s/1.112s/1.108s, restore RTO
3.824s/3.791s/3.558s, and benchmark-stream RPO 0 in every run. The primary remained
active and out of recovery; `pg_stat_archiver` ended at 19 archived segments / 0 failures;
the timer was active/enabled; zero temporary recovery directory or benchmark marker
remained. Public health/auth-gate and independent create→exec→delete passed after the
one required PostgreSQL restart. Coverage moved from 30/52 (58%) to 31/52 (60%). E2
automatic failover and F7 cross-region backup remain open and are not conflated with E3.
evidence: baseline command `ssh agent1-cp 'sudo -u postgres psql -Atqc "show archive_mode"'`
= `off`; final command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer postgres-pitr`; reports
`reports/agent1/bench/2026-08-12T12-47-08-035Z-postgres-pitr.json`,
`12-47-46-328Z`, `12-48-02-266Z`; `bun test` 12/12, runner compile, `bash -n`,
`git diff --check`, public health/auth gate, archiver/timer/cleanup audits, and final
liveness passed; implementation/evidence commit this cycle.

closeout: committed/pushed only `agent1` as `4b5c33a8`. Because the deployment workflow's
push path filter does not include benchmark/infra PITR files, explicitly dispatched the
canonical Agent-1 workflow at that exact branch head. Workflow `31598542079` passed all
ten test jobs, blue-green deploy, private exact-version proof, canonical public TLS/
health/manifest/auth gate, and authenticated smoke for full SHA
`4b5c33a87db31fbc6355fb53e7cba3405e77e086`. The post-deploy E3 drill held again at
base backup 4.416s / archive lag 1.117s / RTO 6.949s / RPO 0, report
`reports/agent1/bench/2026-08-12T12-56-34-061Z-postgres-pitr.json`; independent public
create→exec→delete passed, and the live archiver reported 27 segments / 0 failures with
no temporary cluster. Push-triggered Quality, DB Migrations, and Tests were green. Secret
Scan `31598470670` failed only on the already-ranked historical commit `aaf8c3a5` /
`PROMPTS.md` generic-key findings; it attributed nothing to this cycle's commit or files.
No main/staging/prod branch, host, API, or environment was touched.

### 2026-08-12 15:27 · Locked C6 disk-pressure admission and same-host recovery
what: ran the unchanged generic `disk-pressure` chaos case, which returned an impossible
`recovery=-17.6s` false green because its multi-host health watcher succeeded on a peer
before the hardcoded host's 20-second fault completed. Replaced it with BENCH_VERSION 16:
one placement target, peer quarantine only around placement assertions, deterministic 92%
fill, explicit fresh-statfs/disk-cordon wait, exact public refusal envelope, persistent
existing-guest marker, unconditional fault cleanup, automatic uncordon, and same-target
create/exec recovery. Split cheap statfs capacity onto every host heartbeat while retaining
the expensive recursive category scan cadence.
why: C6 was documented as accepting spawns under full-disk risk, but source already held a
90% scheduler gate whose input could be five minutes stale. The benchmark certified neither
that gate nor guest safety and could report recovery before fault completion.
outcome: kept. The false-green baseline report is
`reports/agent1/bench/2026-08-12T13-00-10-364Z-chaos.json`. A first corrected run exposed
a verifier cleanup bug after `fallocate` succeeded but invalid `df -P --output` diagnostics
failed; the fill was removed immediately and automatic uncordon held. A second run proved
the platform path but exposed the established middleware code `unavailable`; the final
oracle now requires both `error=no capacity` and `code=unavailable`. Three identical final
runs held: disk-pressure detection 10.6/12.5/15.6s, refusal HTTP 503 in 0.1s each, existing
guest byte/exec fidelity held, and same-host recovery 10.5/9.3/9.2s. Cleanup held each time.
Coverage moved 31/52 (60%) → 32/52 (62%).
evidence: implementation commits `cdd85d5f`, `1510a007`, `713bdf71`; watched Agent-1
host workflow `31600116539` rolled both hosts at exact `git:cdd85d5fb8bf`; final command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane
agent1 --layer chaos --case disk-pressure`; reports
`reports/agent1/bench/2026-08-12T13-24-43-085Z-disk-pressure.json`,
`13-25-22-418Z`, `13-25-49-182Z`. Linux host test passed, scheduler/provider tests 12/12,
runner compiled, public health passed, both hosts ended ready/proxy-reachable/uncordoned at
2.0%/3.4% used and zero allocation, zero sandboxes/fill file remained, and independent
public create→exec→delete passed. The watched roll took 11m13s, reaffirming the separately
ranked self-matching long-op detector. No main/staging/prod branch, host, API, or environment
was touched.

### 2026-08-12 15:37 · Removed phantom 300-second drains from host rolls
what: replaced `deploy-hosts.sh`'s broad `pgrep -f` long-operation search with an
executable-aware process classifier and added a fixture for both sides of the contract:
the multiline remote rollout parent must count zero, while backup tar, template bake,
`podman build`, and `podman pull` must count as interruptible work. Added both classifier
and test to the watched host-workflow paths.
why: the old bracketed regex avoided matching only the `pgrep` child itself. Because the
whole rollout program is embedded in the parent SSH shell's command line, its broad
`tar .*\.tar\.zst` alternative spanned the embedded script and scored two phantom long
operations on every idle host. The immediately preceding exact workflow therefore waited
the full 300-second bound twice and took 11m13s despite no archive or build being active.
outcome: kept. Local classifier and existing deployment-contract tests passed. Exact-SHA
Agent-1 workflow `31601961043` rolled both protected hosts at
`git:bae7a31fdadc` with every recovery/CH/secret/edge gate green. The full job took 1m48s
and its two-host roll step took 44s, versus 11m13s and 10m14s in baseline workflow
`31600116539`; neither challenger host printed a drain wait. Both live host rows then
reported ready, proxy-reachable, and the exact SHA; zero live sandboxes remained, public
health passed, and independent create→exec→delete liveness passed on
`sbx_01KZV2XYHDNTTFT0ZX62G1PHX1`.
evidence: baseline workflow `31600116539` (two `busy=2` 300-second drains; 11m13s job),
implementation commit `bae7a31f`, challenger workflow `31601961043` (1m48s job / 44s
roll step), `bash infra/test/count-host-long-ops.test.sh`,
`bash infra/test/deploy-hosts-secret-carrier.test.sh`, `bash -n`, `git diff --check`,
live host inventory, zero-sandbox audit, public health, and exact command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane
agent1 --layer liveness` = PASS. No main/staging/prod branch, host, API, or environment
was touched.

### 2026-08-12 16:19 · Rejected VM-OOM challenger; found heartbeat-blind host roll gate
what: added and ran a deterministic agent1-only H3 probe that colocated a victim and
neighbour, joined a bounded allocator to the victim's real `pt-vm-*` cgroup, and required
an OOM kill, victim convergence, uninterrupted neighbour markers, unchanged host-agent
PID, cleanup, and same-host recovery. The live champion sample had
`memory.oom.group=0`; it happened to contain one OOM without collateral damage, but did
not prove atomic cgroup containment. Challenged that gap with systemd `OOMPolicy=kill`
on VM scopes, deployed commit `1245dae2`, then reverted the full change in `9c43d873`.
Both exact host workflows passed their release gate yet, after about six five-second
heartbeat ticks, both hosts stopped advancing `last_heartbeat` and the scheduler returned
public HTTP 503 no-capacity. The failure reproduced after the source revert and with
current-source binaries built under Go 1.22.12 and 1.22.2, so it is not attributed to the
OOM diff or Go patch level. SIGQUIT showed `heartbeatLoop` waiting at its ticker; the
remaining causal boundary is the tick-six telemetry/S3-CAS-enabled path or its CP response.
why: H3 was the remaining unproved stress invariant, but keeping a challenger without a
recurring-heartbeat-safe rollout would make the cell less reliable. A release gate that
accepts initial registration/readiness while every host becomes scheduler-stale is a P0
reliability flaw and supersedes H3 until resolved.
outcome: challenger rejected and reverted; H3 remains open. Emergency lane recovery copied
the known-heartbeating pre-endpoint-normalization backup binary (SHA-256
`54dbd5f8359adabd7ce8b3211b271b9a292d766df7293f814b88c9ed67166771`) from host-1 to
both hosts and restarted sequentially. Both then advanced `last_heartbeat` every ~5s for
more than 45s, remained ready with unchanged service PIDs/restart counts, and authenticated
create→exec→delete passed. This is usable but degraded recovery, not a platform fix: the
old binary rejects the current URL-form S3 endpoint, so host archive/CAS materialization
is local-only until the heartbeat P0 is repaired and a current binary passes a >30s gate.
Zero live sandboxes remained. Coverage does not move because the H3 harness and challenger
were reverted; the benchmark report is retained as negative/baseline evidence only.
evidence: baseline report
`reports/agent1/bench/2026-08-12T13-51-13-945Z-vm-cgroup-oom.json`
(`oom_kill=1`, victim 13.1s, neighbour 0/42 failures, same PID, recovery 0.8s,
`memory.oom.group=0`); no-capacity report
`reports/agent1/bench/2026-08-12T13-55-56-630Z-vm-cgroup-oom.json`; challenger/revert
commits `1245dae2`/`9c43d873`; successful-but-insufficient workflows `31603749286` and
`31604127001`; CP heartbeat rows sampled beyond 45s after recovery; public `/health` =
ok; exact final command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer liveness` = PASS. Local HEAD and
`origin/agent1` were both `9c43d873` before this memory-only closeout. No
main/staging/prod branch, host, API, or environment was touched.

closeout: committed and pushed only `agent1` as `e0368ebc`. Local HEAD and
`origin/agent1` matched exactly; the worktree was clean. Push-triggered Quality
`31606447010`, Tests `31606446869`, Secret Scan `31606446941`, and DB Migrations
`31606446997` were queued, so their eventual result is not claimed. The change contains
only memory and retained benchmark reports and did not trigger a host/control-plane
deployment. Both emergency-recovery agents still had fresh heartbeat ages (2.7s/1.1s),
public health was green, and zero live sandboxes remained after the push.

### 2026-08-12 16:39 · Repaired recurring host heartbeats and made the release gate prove them
what: traced the P0 from retained host/CP journals and the exact tick-six code boundary.
The new per-heartbeat disk-capacity snapshot carried a nil Go slice before any slow
breakdown scan; JSON encoded `diskUsage.categories=null`, while the control plane's zod
schema requires an array. Registration and the synchronous minimal secret capability
heartbeat omitted that field and passed, but every regular heartbeat was rejected before
the authoritative timestamp write. Changed the wire value to `[]`, added bounded regular
heartbeat accepted/rejected sequence evidence, and made every host roll require an
accepted `seq>=7` beyond the scheduler's 30-second cutoff. Added an environment-scoped
authenticated public create→exec→delete step to the host workflow.
why: systemd-active, register, self-test, readiness, and a reduced-body heartbeat can all
be green while the scheduler has no fresh host. Host release truth must include the exact
recurring request body and customer path that determine schedulability.
outcome: kept. Linux/amd64 static host binaries built; shell fixture, YAML parse, bash
syntax, and diff checks passed. Exact-SHA Agent-1 workflow `31607419872` rolled both hosts
at `git:8405b2103474` in 3m05s. Host-1 and host-2 each passed the new gate at accepted
sequence 7; subsequent independent journals showed host-1 through seq 19 and host-2
through seq 13, zero service restarts, and S3 enabled. Both authoritative rows remained
ready/fresh with `s3Configured=true` and `diskUsage.categories=[]`. Workflow public
liveness passed on `sbx_01KZV6ENFDP114HYCCPF2CF3QX`; an independent identical command
passed on `sbx_01KZV6FDD3DPXD9ZYP99XPTCTB`. The degraded old binary is retired.

follow-up finding: a post-fix `durability` run proved the backup half (36,085,179 bytes
uploaded to the lane S3 namespace in 4.1s) but failed before VM loss because the verifier
always SSHes to `agent1-host` and placement selected host-2. It cleaned the sandbox and
public liveness remained green. This is retained as a red verifier portability finding,
not a restore regression; placement-aware fault routing is newly ranked.
evidence: root-cause CP log had no regular `/heartbeat` requests after the minimal startup
beat; source contract `HeartbeatBody.diskUsage.categories` requires an array; regression
test `TestScanDiskCapacityEncodesEmptyCategoriesAsArray`; implementation commit
`8405b210`; workflow `31607419872`; exact final command `PT_TOKEN=$(bash infra/env.sh get
agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane agent1 --layer liveness` = PASS; failed
verifier report `reports/agent1/bench/2026-08-12T14-37-11-358Z-durability.json`; public
`/health` = ok; zero live run-owned sandboxes remained. No main/staging/prod branch, host,
API, or environment was touched.

### 2026-08-12 16:45 · Locked placement-aware F2 durability across both hosts
what: replaced the C1/F2 verifier's fixed `agent1-host` VM-loss injection with
BENCH_VERSION 18. It reads the sandbox's authoritative `host_id`, resolves it only through
authenticated ready/proxy-reachable agent1 inventory, and SSHes to that exact public IP.
The remote selector requires an exact `cloud-hypervisor` executable plus the sandbox ID;
the first challenger exposed that `pgrep -x cloud-hypervisor` cannot match Linux's 15-byte
comm field, so the final selector walks exact `/proc/*/exe` identities without broad
self-matching. Added three fail-closed placement resolution tests.
why: the prior run successfully uploaded 36 MB in 4.1s but faulted host-1 while its guest
lived on host-2, making F2 proof dependent on scheduler luck in the production-parallel
two-host cell.
outcome: kept. The first BENCH_VERSION 18 run is retained red because of the portable
process-name finding; cleanup and lane health held. Three identical final public-edge runs
then covered host-1 once and host-2 twice. Backup was 2.9/4.1/2.9s, detection
3.9/4.2/4.0s, restore-to-exec RTO 10.9/14.0/10.3s, and conservative RPO
3.6/4.7/3.5s. Every Ed25519 marker verified and every invariant held. Zero benchmark
sandboxes remained, both hosts ended fresh/ready/proxy-reachable and uncordoned, and
independent public create→exec→delete passed. Coverage remains 32/52 (62%): this hardens
an existing F2 probe rather than claiming a new flow.
evidence: before `reports/agent1/bench/2026-08-12T14-37-11-358Z-durability.json`;
retained negative challenger `reports/agent1/bench/2026-08-12T14-43-05-684Z-durability.json`;
final command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer durability`; final reports
`reports/agent1/bench/2026-08-12T14-43-52-382Z-durability.json`,
`14-44-21-159Z`, and `14-44-41-887Z`; placement tests 3/3, combined benchmark tests 9/9,
runner compile, diff check, live host/zero-leak audit, and independent liveness passed;
implementation/evidence commit `36eb6e26`. No main/staging/prod branch, host, API, or
environment was touched.

closeout: committed/pushed only `agent1` through memory commit `35829b05`. Local HEAD
and `origin/agent1` matched exactly and the worktree was clean. Push-triggered Quality
`31608749211`, DB Migrations `31608749385`, Tests `31608750459`, and Secret Scan
`31608749318` were queued/running, so their eventual results are not claimed. Public
agent1 health remained green after the push; both hosts remained ready/proxy-reachable
at zero allocation. No runtime deployment was required because the kept change is a
benchmark/verifier guard, tests, retained evidence, and memory only.
### 2026-08-12 18:05 · Hardened H3 OOM proof and rejected unbounded atomic-containment challenger
what: restored the deterministic agent1-only VM-cgroup OOM guard as BENCH_VERSION 19,
added explicit ready-host index selection, and made `memory.oom.group=1` mandatory alongside
a real `oom_kill`, terminal victim state, continuously byte-correct colocated neighbour,
unchanged host-agent PID, same-host recovery, and cleanup. The live champion reproduced
`memory.oom.group=0`. Added only `OOMPolicy=kill` to the single-source systemd VM scope
and deployed exact `f5088bf7` to both agent1 hosts. A preliminary host-2 pass exposed that
the verifier measured terminal state only after its observer returned, so BENCH_VERSION 20
made victim-state and neighbour probes concurrent from fault initiation under a fixed 30s
wall-clock deadline. The corrected guard then found host-2's victim still non-terminal at
the deadline despite an inactive scope and atomic OOM. Retained journals attributed this
to `watchCHExit` blocking on the `systemd-run --scope` wrapper's `cmd.Wait()` until 62s
after VM launch. Reverted the product policy in `4809f66d`, retained the benchmark and all
evidence, and explicitly classified H3 as partial coverage.
why: the previous H3 attempt was fully reverted when host rolls could become scheduler-
stale. That independent P0 is now locked by recurring `seq>=7` heartbeat gates, so H3 was
safe to resume. Atomic memcg policy is a reliability improvement only if control-plane
state and capacity converge within a bounded RTO on every host; observed neighbour safety
cannot excuse a phantom-running victim.
outcome: benchmark hardening kept; product challenger rejected and reverted. Champion
baseline: group=0, OOM delta 1, victim 6.9s, neighbour 0/22 failures, same agent PID,
recovery 0.8s. Challenger host-1 held twice at 13.1s and 20.9s with group=1 and zero of
25/42 neighbour failures. Host-2 held group=1, OOM delta 3, zero of 64 neighbour failures,
same agent PID and 0.8s recovery, but violated the 30s terminal-state bound; its journal
published `failed-start` only at 62s after launch. Exact recovery workflow `31610483799`
rolled both hosts at `git:4809f66d1886`, required accepted regular heartbeat seq 7 on
each, and passed public liveness. Independent public create→exec→delete and `/health`
passed. Coverage is now honestly 32/53 (60%): the H3 gap is visible as partial rather
than hidden inside the already-held H4 fairness row.
evidence: champion report
`reports/agent1/bench/2026-08-12T14-53-54-184Z-vm-cgroup-oom.json`; preliminary
challenger reports `14-59-20-515Z` and `14-59-42-229Z`; corrected reports
`15-01-59-209Z`, red host-2 `15-02-26-809Z`, and final host-1
`15-03-38-375Z`; challenger workflow `31609479195`; recovery workflow
`31610483799`; commits `f5088bf7`, `09a91945`, `4809f66d`; Linux/amd64 host package
cross-compile, runner bundle, diff check, exact journal correlation, coverage command,
public health, and independent liveness. No main/staging/prod branch, host, API, or
environment was touched.

### 2026-08-12 18:36 · Rejected direct-VMM H3 challenger after a repeated bound miss
what: challenged BENCH_VERSION 20 with `OOMPolicy=kill` plus exact Cloud Hypervisor
death detection by VM API socket and Linux pidfd, publishing `failed-start` before
reaping a lingering `systemd-run --scope` launcher. Workflow `31616633101` rolled both
agent1 hosts at `git:0a7919481deb`. The first cross-host pair held at 12.8s/28.7s and
host-1 held again at 12.3s, but the second host-2 run missed the fixed 30s bound.
Kernel/agent timestamps proved the new watcher published 57ms after the OOM-killed VMM,
versus about 38s after VMM death in the old wrapper-waiting baseline. A follow-up cold
1x-RAM-plus-overhead challenger (`1d1f0edb`) retained restore headroom separately but
produced zero OOM kills in the unchanged guard window, so it was rejected too.
why: direct identity removes wrapper-induced phantom time, but H3 counts only if repeated
explicit runs on both hosts hold the unchanged end-to-end invariant. A causal sub-fix
cannot certify a still-flaky bound, and a memory change that stops the deterministic
guard triggering is not evidence.
outcome: no product change kept. Reverted the cold cap in `bba5816f`, then reverted the
direct watcher/policy in `c8c6319c`. Recovery workflow `31618069610` rolled the pre-cycle
product behaviour to both hosts and passed recurring heartbeat plus customer-path gates;
independent public create→exec→delete and `/health` passed. H3 remains partial at 32/53.
Next work must measure allocator→OOM separately from OOM→publication without weakening
the fixed end-to-end oracle.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer chaos --case vm-cgroup-oom --target-index N`;
reports `reports/agent1/bench/2026-08-12T16-18-11-006Z-vm-cgroup-oom.json` (held 12.8s),
`16-18-38-435Z` (held 28.7s), `16-19-19-887Z` (held 12.3s), `16-19-41-936Z` (red),
and cold-cap red `16-27-13-203Z`; commits `0a791948`, `1d1f0edb`, `bba5816f`,
`c8c6319c`; workflows `31616633101`, `31617358669`, `31617753954`, `31618069610`;
Linux container host-agent tests passed twice in 27.215s/26.980s. No main/staging/prod
branch, host, API, or environment was touched.

### 2026-08-12 18:46 · Split H3 trigger and publication latency without weakening its gate
what: hardened the placement-selectable VM-cgroup OOM guard as BENCH_VERSION 21. It now
streams an allocator-start marker and the exact cgroup `oom_kill` edge while continuing
concurrent public victim-state and neighbour probes. Reports retain fault→allocator,
allocator→OOM, OOM→terminal-state, complete victim RTO, and an explicit fixed 30s bound
verdict. Late or out-of-order observations remain diagnostic/null and cannot turn a run
green. Added focused causal-timing tests and exposed the split in runner output.
why: the rejected direct-VMM challenger proved OOM-to-publication can be 57ms, yet one
run still crossed 30s because OOM itself arrived at 30.995s. The next product experiment
needs to optimize the causal bottleneck rather than conflating kernel pressure time with
state publication or weakening the end-to-end reliability oracle.
outcome: benchmark hardening kept; no product/runtime change was made. One unchanged live
fault per agent1 host measured fault→allocator 0.7s/0.7s, allocator→OOM 12.6s/23.5s,
OOM→state 0.7s/0.2s, and complete victim RTO 14.0s/24.3s. Both had one real OOM kill,
zero of 35/50 neighbour probes fail, unchanged host-agent PIDs, same-host recovery in
0.8s/1.4s, and clean teardown. Both correctly remained red because the current champion
has `memory.oom.group=0`; H3 stays partial at 32/53. Independent public liveness passed,
public health was ok, both hosts ended ready/proxy-reachable and uncordoned at zero CPU
allocation, and zero H3-owned sandboxes remained.
evidence: exact commands `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer chaos --case vm-cgroup-oom --target-index 0`
and `--target-index 1`; reports
`reports/agent1/bench/2026-08-12T16-44-32-355Z-vm-cgroup-oom.json` and
`reports/agent1/bench/2026-08-12T16-44-59-016Z-vm-cgroup-oom.json`; causal tests 2/2,
runner bundle, diff check, authenticated fleet/zero-leak audit, public `/health`, and
exact final liveness command all passed. No main/staging/prod branch, host, API, or
environment was touched.

closeout: committed and pushed only `agent1` as `1d98ebb1`. Local HEAD and
`origin/agent1` matched exactly and the worktree was clean. Push-triggered Quality
`31619400578`, Tests `31619400524`, DB Migrations `31619400545`, and Secret Scan
`31619400568` were queued/in progress, so their eventual result is not claimed. The kept
change is benchmark instrumentation, tests, evidence, and memory only; it required no
runtime deployment. No main/staging/prod branch, host, API, or environment was touched.

### 2026-08-12 19:26 · Locked F1 scoped S3 outage and repaired retry delivery
what: added BENCH_VERSION 22 `chaos --case s3-outage`, which redirects only one selected
agent1 host-agent's S3 endpoint through a transient `/run` systemd drop-in and arms an
independent 180-second rollback timer before faulting. It requires fresh CP heartbeat,
colocated guest survival, local marker survival, every configured archive attempt to
execute, clean terminal S3 failure without a data-loss marker, S3 capability recovery,
and archive→restore byte fidelity. The first genuine outage exposed that CP retries reuse
the command ID with incremented `attempts`, while host dedupe used ID alone; the host ACKed
the retry but suppressed execution, leaving it `in_progress` until the 1,800-second archive
visibility timeout. Changed delivery identity to `command_id:attempts` and added a focused
Linux regression test.
why: F1 was missing, and the prior fleet-wide OUTPUT-443 injector could cut the host's CP
channel and strand its own cleanup. A process-scoped outage both closes the coverage gap
and tests the actual archive retry/no-loss invariant without risking the lane network.
outcome: retained four injector-development reports and the real pre-fix finding
`2026-08-12T17-02-59-033Z-s3-outage.json`. Local benchmark tests passed 17/17, the runner
production build passed, the focused Linux Go test passed, and host binaries built. Commit
`04157e85` was pushed only to `agent1`; watched Agent-1 workflow `31621573296` built that
exact SHA, rolled both hosts while preserving two resident CH processes each, and passed
authenticated liveness. A first post-fix run proved terminal 3/3 execution but exposed a
benchmark counter-oracle error; it is retained as `17-17-52-391Z` and the oracle-only fix
is commit `2c5369f0`. Unchanged final runs on host indices 0 and 1 held the invariant:
outage detection 28.3s/31.0s, terminal archive failure 48.3s/50.1s with 3/3 executions,
zero of 11 neighbour probes failed per host, heartbeat/local data held, S3 recovered in
25.1s/24.8s, restored markers matched, and cleanup held. Final public health, exact live
host version `git:04157e8572ff`, both hosts ready/proxy/S3-capable with fresh heartbeats,
zero F1 sandboxes, zero active F1 commands, and independent create→exec→delete all passed.
Coverage moved from 32/53 to 33/53 (62%). The unrelated historical Secret Scan baseline
remains red on run `31621569333`; Tests, Quality, DB Migrations, and the Agent-1 deploy
were green for the challenger SHA.
evidence: exact commands `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer chaos --case s3-outage --target-index 0` and
`--target-index 1`; reports
`reports/agent1/bench/2026-08-12T17-21-18-989Z-s3-outage.json` and
`reports/agent1/bench/2026-08-12T17-23-25-324Z-s3-outage.json`; workflow
`https://github.com/kortix-ai/platinum/actions/runs/31621573296`. No dev/staging/prod
branch, host, API, environment, secret, or deployment was touched.

### 2026-08-12 19:35 · Locked ranged reads and SSE file watches repeat-five
what: added BENCH_VERSION 23 `filesStreaming`, a lane-aware bounded public-edge suite
covering two previously missing flows. Each iteration discovers the ready template and
legal resource floor, creates one waited-running sandbox, uploads a deterministic 192 KiB
fixture, and verifies a 64 KiB first page, a 64-byte read crossing the 64 KiB boundary,
and a deliberately oversized final request that must return only the last 64 KiB with
truthful total-size/EOF headers. The same sandbox then starts an SSE watch, waits for the
server's ready watermark before mutation, and requires heartbeat plus the exact changed
path. Added the suite to the lane runner and moved only those two coverage rows.
why: file paging and change streaming were two of seven completely unprobed customer
flows. H3 had already accumulated three rejected challenger approaches across multiple
cycles, so it was marked known-hard/parked with its champion, rejected challengers, and
exact unproven invariant instead of attempting another variant.
outcome: kept as benchmark hardening; no runtime change or deployment. Five identical
agent1 public-edge runs passed 5/5 with 45/45 assertions, no differing verdict and 9–10s
duration per run. All range bytes and headers held; all watches emitted ready, heartbeat,
and the exact path. Zero `metadata.verify=files-streaming` sandboxes remained. Independent
public create→exec→delete and `/health` passed. Coverage moved 33/53 (62%) to 35/53
(66%); missing flows fell from seven to five.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite filesStreaming --repeat 5`; report
`reports/agent1/verify/2026-08-12T17-34-32-648Z-filesStreaming.json`; 45/45 assertions,
commit `bbec7358`; `bash -n`, runner production bundle, coverage calculation, diff check,
zero-leak API audit, public health, and exact final liveness command passed. No
main/staging/prod branch, host, API, environment, secret, or deployment was touched.

closeout: committed and pushed only `agent1` through memory commit `7054c798`. Local
HEAD and `origin/agent1` matched exactly and the worktree was clean. Push-triggered
Quality `31623560857` and DB Migrations `31623560902` were queued at audit time, so their
eventual result is not claimed. The kept change is verifier/benchmark code, retained
evidence, and memory only; it required no control-plane or host deployment. Public agent1
health remained green after the push. No main/staging/prod branch, host, API, environment,
secret, or deployment was touched.

### 2026-08-12 19:58 · Opened and locked B2 stateful warm migration
what: followed the breadth-before-depth directive and left known-hard H3 parked. Added
BENCH_VERSION 24 `warm-migration`, an agent1-only public-edge guard that requires two
ready/proxy/S3-capable hosts with one non-empty snapshot family and the same raw CPU-model
key. It forces source placement, continuously probes the moving guest plus a colocated
control guest, invokes the public admin migration path, and requires exact target
placement, persistent marker fidelity, clean teardown, zero neighbour failures, and
public exec recovery inside a fixed 60-second bound. The first live run failed closed
before guest creation because both identical AMD EPYC 4245P hosts advertised `family=""`.
Added exact 4004 Raphael/Zen 4 and 4005 Grado/Zen 5 generation classification, keeping
them separate from each other and from 8xxx Siena/Zen 4c.
why: B2 was an explicitly unopened §4 frontier and the only historical drain/migration
script was production-pinned. A two-host recovery cell that cannot prove planned stateful
moves is not a reliable scale-out platform. Empty family was safe but unnecessarily
disabled the feature on known-identical agent1 silicon.
outcome: kept. The fail-closed baseline is
`reports/agent1/bench/2026-08-12T17-48-23-121Z-warm-migration.json`. Commits `9f5b8ef0`
and `2a9add0f` were pushed only to `agent1`; watched Agent-1 workflow `31624527023` rolled
both hosts at exact product SHA `9f5b8ef0`, preserved resident VMs, required recurring
heartbeat and authenticated liveness, and finished green. Both hosts then reported
`amd-grado-fr-par`, identical `AMD EPYC 4245P 6-Core Processor`, fresh heartbeats, and S3
capability. Five unchanged BENCH_VERSION 24 runs alternated source directions and all held:
migration 14.8/16.3/14.3/9.8/46.5s, public exec downtime
15.6/16.8/15.6/10.6/47.6s under the fixed 60s gate, exact target and marker every time,
0/340 neighbour failures, and clean teardown. Coverage moved 35/53 (66%) to 36/54 (67%).
Final independent public create→exec→delete passed; both hosts ended ready,
proxy-reachable, unallocated, and freshly heartbeating. Quality, Tests, and DB Migrations
for `2a9add0f` are green; the already-ranked historical Secret Scan baseline remains red.
evidence: exact commands `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer warm-migration --source-index 0|1`; final reports
`reports/agent1/bench/2026-08-12T17-54-34-266Z-warm-migration.json`, `17-54-53-611Z`,
`17-55-14-542Z`, `17-55-51-205Z`, and `17-56-05-098Z`; Go family tests, 12 focused Bun
tests, runner production bundle, coverage calculation, diff check, live fleet/zero-leak
audit, workflow `https://github.com/kortix-ai/platinum/actions/runs/31624527023`, and exact
final liveness command. No main/staging/prod branch, host, API, environment, secret, or
deployment was touched.

closeout: committed and pushed only `agent1` through `06cf675d`. Local HEAD and
`origin/agent1` matched exactly and the worktree was clean. The final public
create→exec→delete gate passed again; both hosts remained ready/proxy-reachable,
S3-capable, freshly heartbeating, correctly classified, and at zero allocation.
Push-triggered closeout Quality `31625375867` and Tests `31625375909` were queued, so
their eventual result is not claimed. The exact product SHA already passed the watched
Agent-1 host deployment and all five fixed benchmark repetitions. No main/staging/prod
branch, host, API, environment, secret, or deployment was touched.

### 2026-08-12 20:15 · Locked A9 abandoned-sandbox lifecycle repeat-five
what: added BENCH_VERSION 25 `autoLifecycle`, a lane-aware clock-driven guard for the
missing A9 flow. It creates one legal real sandbox through the public agent1 edge,
commits a persistent marker, and backdates only that row's idle/retention timestamps.
The unchanged reconciler and host-agent must then auto-stop it, release capacity,
auto-archive it to S3, and auto-delete it. The guard requires bounded terminal states,
an S3 archive key plus a completed archive command, authoritative capacity equality,
public 404 plus final soft-delete state, zero pending/in-progress commands, and zero live
verifier leak. The first repeat-five was 0/5 because three fail-closed shell oracles
expected PostgreSQL's boolean shorthand `t`; the lane returned affirmative `true`,
`true|true`, and `deleted|true` on every run. Corrected only that representation oracle
and retained the red report.
why: an abandoned workload that fails to stop/archive/delete silently consumes compute
or storage and eventually becomes a reliability incident. Waiting the public 1-minute/
1-day/30-day policy horizon in a release gate is impractical, while fake rows do not
exercise real guest stop snapshots, remote durability, or host cleanup.
outcome: benchmark hardening kept; no runtime/product change or deployment. The corrected
fixed guard passed five identical runs with 60/60 assertions and no flake. Auto-stop was
5.7–7.0s, auto-archive 11.7/12.8/12.9/25.9/73.7s, and auto-delete 3.3–7.0s. Every
capacity, S3, finality, command-quiescence, and leak invariant held. Coverage moved
36/54 (67%) to 37/54 (69%), leaving four missing flows. Independent public
create→exec→delete passed; public health was ok; both hosts ended ready,
proxy-reachable, freshly heartbeating, and at zero allocation.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite autoLifecycle --repeat 5`; retained oracle-red
report `reports/agent1/verify/2026-08-12T18-10-51-340Z-autoLifecycle.json`; final report
`reports/agent1/verify/2026-08-12T18-15-02-650Z-autoLifecycle.json`; `bash -n`, runner
production bundle, coverage calculation, diff check, authenticated live fleet audit,
public `/health`, and exact final liveness command passed. No main/staging/prod branch,
host, API, environment, secret, or deployment was touched.

closeout: committed and pushed only `agent1` as `5963863a`. Local HEAD and
`origin/agent1` matched exactly and the worktree was clean. Push-triggered Quality
`31626947809` was queued, while Tests `31626947862` and Secret Scan `31626947775`
were in progress, so their eventual result is not claimed. The kept change is a
benchmark/verifier guard, retained reports, and memory only; no runtime deployment was
required. Public agent1 health and a fresh create→exec→delete liveness run passed after
the push. No main/staging/prod branch, host, API, environment, secret, or deployment was
touched.

### 2026-08-12 20:32 · Locked A7/A8 pause/resume and resize topology repeat-five
what: added BENCH_VERSION 26 `lifecycleResize`, a bounded lane-aware public-edge guard
covering the two missing lifecycle flows together. Each iteration creates one real
persistent sandbox, commits a rootfs marker, pauses it, grows CPU/RAM/disk, pauses again,
shrinks CPU/RAM while retaining the grown disk, requires a disk-shrink request to fail
without mutation, and resumes through the alias. Every step checks guest-visible CPU,
RAM, rootfs size and marker bytes, authoritative row shape/placement, exact host CPU/RAM/
disk accounting, transition bounds, and cleanup. The first two repeat-five reports and
one single diagnostic were red only because `jq -r` appended a newline to stdout that
already had one and `tail -1` selected the resulting blank record; the retained raw
responses held exact evidence. Corrected only that parser and kept all thresholds.
why: H3 is parked after three rejected challenger approaches, while pause/resume and
resize were two of only four completely unopened catalog flows. Resize reliability is
not proven by an accepted response: guest topology, persistent data, CP state, and host
capacity must all agree, including on unsupported disk shrink.
outcome: benchmark hardening kept; no product/runtime change or deployment. Five fixed
runs passed 135/135 assertions with no flake across both hosts. CPU/RAM/disk growth was
1.612–1.650s, CPU/RAM shrink with grown disk retained was 0.640–0.689s, and final resume
was 0.435–0.510s. Exact marker/topology, row/placement, capacity reconciliation, HTTP 400
`disk_shrink_unsupported` immutability, cleanup, and zero leak held. Coverage moved
37/54 (69%) to 39/54 (72%), leaving clone-from-snapshot and webhook delivery/retry as
the only completely missing flows.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite lifecycleResize --repeat 5`; retained oracle-
red reports `reports/agent1/verify/2026-08-12T18-26-02-950Z-lifecycleResize.json` and
`18-29-23-458Z`, diagnostic `18-30-03-583Z`, final green
`reports/agent1/verify/2026-08-12T18-32-04-057Z-lifecycleResize.json`; `bash -n`, runner
production bundle, coverage calculation, diff check, and both-host placement evidence.
Independent public create→exec→delete and `/health` passed; authenticated fleet audit
showed both hosts proxy-reachable at zero CPU/RAM/disk allocation with fresh heartbeats,
and the database leak audit returned zero. No main/staging/prod branch, host, API,
environment, secret, or deployment was touched.

closeout: committed and pushed only `agent1` as `115a7007`. Local HEAD and
`origin/agent1` matched exactly and the worktree was clean. Push-triggered Tests
`31628388037`, DB Migrations `31628388140`, and Quality `31628388218` were queued;
Secret Scan `31628388165` was in progress, so their eventual results are not claimed.
The kept change is benchmark/verifier code, reports, and memory only; no runtime
deployment was required. No main/staging/prod branch, host, API, environment, secret,
or deployment was touched.

### 2026-08-12 20:43 · Locked A5 explicit clone-from-snapshot repeat-five
what: added BENCH_VERSION 27 `cloneSnapshot`, a bounded lane-aware public-edge guard for
the last missing state flow. Each run creates one legal persistent source, commits a
rootfs marker, takes and awaits a named snapshot, advances the parent state, and invokes
`/clone` with that explicit snapshot ID. It requires truthful API lineage, bounded child
readiness, exact snapshot-time bytes, exclusion of post-snapshot parent state, independent
child/parent writes, authoritative same-host placement with a fresh vsock identity and
identical shape, exact host capacity accounting, snapshot deletion, zero live verifier
rows, and reconciled fleet counters. The preliminary green repeat-five relied on EXIT-
trap cleanup that was only audited externally; the final fixed guard promotes teardown
into its own pass/fail assertion before tallying green.
why: `/fork` proves a one-shot snapshot+branch, but does not prove that an earlier named
snapshot remains a truthful selectable branch after the parent advances. Explicit clone
is a core agent tree-search primitive and was one of only two completely missing catalog
flows; known-hard H3 remains correctly parked after three rejected approaches.
outcome: benchmark hardening kept; no product/runtime change or deployment. The final
unchanged repeat-five passed 70/70 assertions without flake. Snapshot readiness was
707–720ms, clone acceptance 301–320ms, and clone-to-running 1.786–1.808s. Every state,
identity, lineage, capacity, and self-cleanup invariant held. Coverage moved 39/54 (72%)
to 40/54 (74%); webhook delivery/retry is now the sole completely missing flow. Final
public health and independent create→exec→delete passed; both hosts were ready,
proxy-reachable, freshly heartbeating, and at zero CPU/RAM/disk allocation, with zero
clone-verifier guests or snapshots retained.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite cloneSnapshot --repeat 5`; preliminary report
`reports/agent1/verify/2026-08-12T18-41-01-068Z-cloneSnapshot.json`; final strengthened
report `reports/agent1/verify/2026-08-12T18-42-38-128Z-cloneSnapshot.json`; `bash -n`,
runner production bundle, focused Bun tests 6/6, coverage calculation, diff check,
authenticated fleet/zero-leak audit, public `/health`, and exact final liveness command
all passed. No main/staging/prod branch, host, API, environment, secret, or deployment
was touched.

closeout: committed and pushed only `agent1` as `6cf8c0d3`. Local HEAD and
`origin/agent1` matched exactly and the worktree was clean. Push-triggered Secret Scan
`31629304821`, Tests `31629304796`, Quality `31629304800`, and DB Migrations
`31629304798` were in progress at audit time, so their eventual results are not claimed.
The kept change is benchmark/verifier code, retained reports, and memory only; it required
no runtime deployment. Public agent1 health remained green, both hosts remained ready/
proxy-reachable at zero allocation, and no clone-verifier guest or snapshot remained.
The local pre-commit hook reported that `gitleaks` is not installed, so secret scanning
depends on the still-running CI gate. No main/staging/prod branch, host, API, environment,
secret, or deployment was touched.

closeout: committed and pushed only `agent1` as
`74dd06880e92adbb32a22d78deb284227abede7f`; local HEAD, `origin/agent1`, and
`ls-remote` matched exactly and the worktree was clean. Push-triggered Quality
`31637186685`, Tests `31637186721`, and DB Migrations `31637186801` were still in
progress at audit time and are not claimed. Secret Scan `31637186727` failed on the
already-ranked historical scan baseline; the local hook likewise reported that gitleaks
is not installed. This commit changes verifier/report/benchmark/memory only, so no lane
deployment was required or claimed. No main/staging/prod branch, host, API, environment,
secret, or deployment was touched.

### 2026-08-12 22:18 · Hardened H6/D8 live rate-limit coverage and found log-only pre-auth
what: added BENCH_VERSION 29 `rateLimits`, a bounded agent1-only public-edge sweep.
It mints two disposable non-admin org keys without putting bearer values in command
arguments, hammers malformed spawn and an unknown mutation route, concurrently probes
public health, proves quiet-org independence, and asserts zero sandbox/fixture leakage.
A single multiplexed Bun client sends 500 concurrent unauthenticated login-tier requests
so TLS process startup cannot smear the burst below the limiter knee; the guard compares
the pre-auth Prometheus counter before/after and distinguishes active 429 enforcement,
log-only would-blocks, downstream graceful 503 shedding, and transport failures.
why: rate-limit correctness was one of 13 partial catalog flows and had only unit tests.
It directly protects graceful refusal, CP liveness, and tenant isolation under runaway
client load. H3 was deliberately not retried because it is the documented known-hard
parked case after three rejected challengers across cycles 20-22.
outcome: retained the guard and a reproducible open finding. Three identical final runs
each passed 8 assertions and failed only active pre-auth refusal, with no verdict flake.
Spawn produced 29 structured 429s per run and zero sandboxes. Org mutation produced
30/14/30 structured 429s; a separate org remained unthrottled. All 360 concurrent health
samples were HTTP 200. Across 1,500 pre-auth requests, the lane produced zero 429s while
the would-block counter rose 91/109/93; 100/84/73 requests were gracefully shed later as
Retry-After 503 by the auth semaphore. Every run removed all verifier keys, audit rows,
orgs, and guests. This proves the current lane is live and degrades gracefully, but its
pre-auth gate is observability-only and H6/D8 remains partial. No environment change was
made; `PT_PREAUTH_MODE=enforce` is the next measured challenger, not a claimed fix.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite rateLimits --repeat 3`; report
`reports/agent1/verify/2026-08-12T20-17-37-009Z-rateLimits.json`. Preliminary retained
reports `20-10-51-654Z`, `20-13-24-278Z`, and `20-15-01-053Z` document verifier cleanup,
load-shape, and evidence-classification corrections. Independent exact command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane
agent1 --layer liveness` passed create→exec→delete. Public `/health` was ok; both agent1
hosts were ready/proxy-reachable with fresh heartbeats and zero CPU/RAM/disk allocation;
database audit was `0|0|0` for verifier keys/audits/orgs. No dev/staging/prod branch,
host, API, environment, secret, or deployment was touched.

### 2026-08-12 21:58 · Repaired and locked public HTTPS webhook retry repeat-five
what: added BENCH_VERSION 28 `webhookRetry`, a lane-aware live guard for the catalog's
sole remaining missing flow. It exposes a bounded local receiver through a disposable
authenticated ngrok HTTPS tunnel, registers `sandbox.created`, creates one real agent1
guest, returns deliberate HTTP 503 to the initial attempt, and requires automatic retry
to HTTP 204. The scored contract includes persisted first-failure evidence, one stable
delivery identity, retry attempt 1 within 100s, exactly two receiver attempts, HMAC-SHA256
validation over both raw bodies, semantic event/payload fidelity, and teardown of the
subscription, delivery history, and trigger guest. The final verifier correction sorts
JSON object keys before comparing `.data`; the retained 13/14 report proves the raw retry
bodies were semantically equal but serialized in different key order.
why: webhook delivery/retry was the only completely unprobed §4 coverage flow after
BENCH_VERSION 27. Initial real HTTPS probes also found a product defect: the emitter
rewrote hostname URLs to their resolved IP and expected Bun `fetch` `tls.serverName` to
override SNI, so valid hostname certificates failed before the receiver was reached.
The kept product fix resolves and rejects blocked DNS answers on every attempt, keeps
redirects disabled, pins plain HTTP to the vetted IP, and retains HTTPS hostnames for
certificate/SNI correctness. The remaining DNS validation-to-connect race is explicitly
open until a custom connector can combine IP pinning with hostname SNI.
outcome: product fix kept as agent1 commit `a16b127e8d5c9ba34379b4cc3b2ac10084d778ed`.
Canonical Agent-1 workflow `31633212571` passed every blocking test, blue-green rollout,
exact-version proof, public TLS/health/manifest/auth gate, and authenticated smoke for
that SHA. The fixed final verifier passed five identical runs, 70/70 assertions without
flake: retry RTO 48.473–60.733s, attempt 1 HTTP 204, 2/2 valid HMACs each run, stable
failed-to-success identity/payload, and `0|0|0` cleanup. Coverage moved 40/54 (74%) to
41/54 (76%): zero missing and 13 partial flows.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/run-verify.ts --lane agent1 --suite webhookRetry --repeat 5`; final report
`reports/agent1/verify/2026-08-12T19-56-24-199Z-webhookRetry.json`; green diagnostic
`2026-08-12T19-50-55-565Z`; verifier-ordering red `19-48-54-924Z`; product-red reports
from `19-16-03-962Z` through `19-30-47-388Z`; focused Bun tests 41/41, API build,
runner bundle, shell syntax, diff check, and coverage calculation passed. Independent
`bun agent1/bench/run.ts --lane agent1 --layer liveness` returned create→exec→delete
PASS. Public `/health` was ok; both hosts were ready/proxy-reachable with fresh 20:00:49Z/
20:00:50Z heartbeats and zero CPU/RAM/disk allocation; database audit was `0|0|0` for
webhook-retry guests/ngrok webhooks/deliveries; the verifier lock was absent and no
receiver/ngrok process remained. No main/staging/prod branch, host, API, environment,
secret, or deployment was touched.

closeout: committed and pushed only `agent1` as `e0b487a7`. Local HEAD and
`origin/agent1` matched exactly and the worktree was clean. Push-triggered Quality
`31635594293`, DB Migrations `31635594305`, Tests `31635594313`, and Secret Scan
`31635594319` were in progress at audit time, so their eventual results are not claimed.
The product-bearing commit remains the independently deployed and exact-SHA-proven
`a16b127e`; this closeout commit contains verifier/report/benchmark/memory changes only.
The local pre-commit hook reported that `gitleaks` is not installed, so secret scanning
depends on the still-running CI gate. No main/staging/prod branch, host, API, environment,
secret, or deployment was touched.

### 2026-08-12 22:40 · Locked H6/D8 active pre-auth refusal on agent1
what: challenged the deployed log-only champion by adding encrypted
`PT_PREAUTH_MODE=enforce` only to `.env.agent1` and pushing agent1 commit `a51b11da`.
The fixed BENCH_VERSION 29 before report stayed the measure; after the exact deployment,
the unchanged guard ran five times. BENCH_VERSION 30 records the held configuration and
promotes the coverage row from partial to verified. No rate threshold, workload, or
pass condition changed during the experiment.
why: the prior three-run live baseline proved spawn/org-mutation containment and health,
but all 1,500 login-tier requests passed the earliest ingress gate despite 293 would-block
events. Downstream 503 shedding protected liveness but still admitted expensive auth work.
outcome: kept. Agent-1 workflow `31637619757` passed all blocking tests, blue-green
deployment, private exact-version proof, public TLS/health/manifest/auth gate, and
authenticated smoke for `git:a51b11da0454`. The unchanged rate-limit repeat-five passed
45/45 assertions: per-run pre-auth 429s were 101/94/117/108/87 out of 500 and matched
their counters exactly; spawn and org-mutation 429s, quiet-org isolation, all 600
concurrent health probes, and `0|0|0` teardown held. The separate smoke repeat-five
passed 110/110 supported flows in 60–84s. Independent create→exec→delete passed; both
hosts were ready/proxy-reachable with 2s-old heartbeats, zero sandboxes and zero CPU/RAM/
disk allocation; the active CP had zero restarts and reported the exact deployed SHA.
Coverage moved 41/54 (76%) to 42/54 (78%), with 12 partial and zero missing flows.
evidence: before `reports/agent1/verify/2026-08-12T20-17-37-009Z-rateLimits.json`;
after `reports/agent1/verify/2026-08-12T20-32-37-349Z-rateLimits.json`; regression
`reports/agent1/verify/2026-08-12T20-39-08-992Z-smoke.json`; exact commands
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/run-verify.ts --lane
agent1 --suite rateLimits --repeat 5`, the same with `--suite smoke --repeat 5`, and
`bun agent1/bench/run.ts --lane agent1 --layer liveness`. No dev/staging/prod branch,
host, API, environment, secret, or deployment was touched.

closeout: committed and pushed only `agent1` through `7a439cdb`. The product-bearing
environment commit remains exact-SHA deployed and proven as `a51b11da`; the closeout
commit contains benchmark classification, retained reports, and synchronized memory.
The local pre-commit hook reported that `gitleaks` is not installed, so the push-triggered
CI Secret Scan remains authoritative. No main/staging/prod branch, host, API, environment,
secret, or deployment was touched.

### 2026-08-12 23:00 · Opened and reproduced E1 PostgreSQL-outage reliability frontier
what: added BENCH_VERSION 31 `chaos --case postgres-outage`, a bounded agent1-only live
guard. It verifies the exact CP identity and local PostgreSQL 16 topology, creates a
persistent guest marker, arms an independent transient 90-second systemd rollback timer,
stops only `postgresql@16-main.service`, starts the installed alert immediately, and
probes public health, authenticated reads, existing-guest exec, and 12 idempotent creates.
It inspects only sanitized alert-journal facts, restores PostgreSQL, measures public
recovery, identifies create rows that materialized without a successful client response,
requires marker fidelity plus fresh create→exec→delete liveness, and rescans cleanup
through a five-second quiet window so delayed commits cannot become benchmark residue.
why: E1 DB-unreachable was one of 12 partial §4 flows and had only static alert code; E2
automatic failover was ranked but there was no live fault contract measuring what a
customer actually sees. H3 remained parked as directed after three rejected approaches.
outcome: benchmark hardening kept and the unchanged live champion is reproducibly red.
Run 1 detected `db_unreachable` plus the explicit blindness message in 4.149s and restored
public DB service in 2.948s, but its 12 creates returned 6 HTTP 500/internal plus 6 client
timeouts; four later existed despite no successful response. The first cleanup pass found
and deleted four, then an independent audit found one still-later running fixture and
deleted it. Cleanup was strengthened without changing the platform oracle. Run 2 repeated
the same product failure: alert 4.152s, recovery 3.119s, 8 HTTP 500/internal plus 4
timeouts, zero successful responses, and one delayed materialization. The strengthened
quiet-window cleanup held. Existing marker bytes and post-recovery liveness held in both.
CP journals attribute the generic failures to unclassified `ECONNREFUSED 127.0.0.1:5432`;
the server's transient-DB branch covers pooler reset/timeout codes but not connection
refusal. Journals also show timed-out creates returning HTTP 201 6.7–15.7s later after
PostgreSQL recovered, proving outcome ambiguity rather than a verifier census error.
Coverage moved 42/54 (78%) to 43/54 (80%), with 11 partial and zero missing flows. E1 is
now a real red regression guard; it is not claimed fixed and E2 standby failover remains
open.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer chaos --case postgres-outage`; reports
`reports/agent1/bench/2026-08-12T20-52-11-954Z-postgres-outage.json` and
`reports/agent1/bench/2026-08-12T20-53-45-515Z-postgres-outage.json`. All 22 benchmark
unit tests passed, the runner bundled, and the coverage calculation reported 43/54.
After the final run, PostgreSQL was active and accepting, the CP and alert timer were
active, zero rollback timers or `dbout-*` guests remained, both hosts were ready and
proxy-reachable, and an independent public create→exec→delete liveness run passed. No
dev/staging/prod branch, host, API, environment, secret, or deployment was touched.

closeout: committed and pushed only `agent1` as `6681675b`. Local HEAD,
`origin/agent1`, and `ls-remote` matched exactly after the push. Push-triggered Tests
`31640199475` and Quality `31640199515` were queued, while DB Migrations `31640199413`
and Secret Scan `31640199487` were in progress, so their eventual results are not
claimed. The pre-commit hook reported that local `gitleaks` is not installed; CI remains
the authoritative secret gate. This commit adds a benchmark guard, retained red evidence,
and synchronized memory only; no runtime deployment was required or claimed. No
main/staging/prod branch, host, API, environment, secret, or deployment was touched.

### 2026-08-12 23:25 · Locked E1 graceful PostgreSQL-outage refusal and zero-ambiguity repeat-five
what: challenged the BENCH_VERSION 31 red champion with one product change. Direct
PostgreSQL endpoint reachability errors (`ECONNREFUSED`, host/network unreachable,
timeout) now use the existing transient database classifier and return HTTP 503
`database_unavailable`. The first hard endpoint failure also opens a short rolling,
process-local mutation circuit: POST/PUT/PATCH/DELETE are refused before entering
postgres-js while GET/HEAD remain recovery probes. Pooler idle-connection errors remain
per-request 503s and do not open the global circuit. Added focused classification and
gate tests. During repetition, a mistakenly still-running shell loop overlapped a fresh
manual run and its older final recovery call raced the new fault stop. The lane was
immediately restored; the red liveness report is retained. The verifier was hardened
with a CP-global `/run/pt-bench-db-outage.lock`, refusal when any old rollback timer
exists, and scored release of timer/script/lock so concurrent database faults fail closed.
why: the before guard proved every outage-time create either returned generic 500/timed
out or could materialize later without a successful response. Client timeout is not query
cancellation; refusing unsafe mutations at admission after the first hard failure removes
the reconnect queue that caused unknown outcomes while preserving recovery visibility.
outcome: kept. Agent1 product commit `d40ce2f22559` deployed through exact-SHA workflow
`31640732647`; every blocking test, blue-green deployment, exact-version, public/auth,
and authenticated smoke gate passed. Five clean sequential unchanged E1 runs passed:
60/60 creates were exact HTTP 503 `database_unavailable`, zero succeeded or materialized
later, alert detection was 4.148–4.152s, recovery was 2.884–7.430s, and every existing
marker, post-recovery create→exec→delete, cleanup, rollback-timer, and fault-lock invariant
held. A final smoke run passed 22/22 supported assertions in 61s and independent liveness
passed. An earlier interrupted repeat-five had pass/red/red before interruption; the red
runs were contaminated by the overlapping fault process and the retained journals prove
the collision. No dev/staging/prod branch, host, API, environment, secret, or deployment
was touched.
evidence: before reports `reports/agent1/bench/2026-08-12T20-52-11-954Z-postgres-outage.json`
and `2026-08-12T20-53-45-515Z-postgres-outage.json`; clean after reports
`2026-08-12T21-12-02-031Z`, `21-12-39-150Z`, `21-13-16-185Z`, `21-13-48-259Z`, and
`21-14-18-202Z-postgres-outage.json`; contaminated retained report
`21-09-36-411Z-postgres-outage.json`; smoke
`reports/agent1/verify/2026-08-12T21-23-56-701Z-smoke.json`; exact chaos command
`PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun agent1/bench/run.ts --lane
agent1 --layer chaos --case postgres-outage`; focused tests 43/43, server bundle, chaos
unit tests 2/2, benchmark bundle, diff check, public health, PostgreSQL active, zero
rollback timers/lock, and public liveness passed.

closeout: product commit `d40ce2f2` remains the exact deployed SHA. Benchmark/report/
memory closeout commit `9f147d54` was pushed only to `agent1`; local HEAD,
`origin/agent1`, and `ls-remote` matched, and the worktree was clean before this final
append. Push-triggered Quality `31642528106`, Tests `31642528082`, DB Migrations
`31642528068`, and Secret Scan `31642528065` were queued and are not claimed. The
product commit's separate Quality, Tests, and DB Migrations checks passed; its Secret
Scan failed on the already-ranked historical baseline, not a newly accepted clean scan.
The local pre-commit hook also reports gitleaks is not installed. No main/staging/prod
branch, host, API, environment, secret, or deployment was touched.

### 2026-08-12 23:34 · Opened E2 PostgreSQL failover frontier without risking the sole primary
what: added BENCH_VERSION 32 `chaos --case postgres-failover`, a fail-closed agent1-only
live topology and future failover guard. It verifies the exact CP identity and inspects
only sanitized PostgreSQL/HA facts. Before any destructive action it requires a distinct
synchronous streaming standby, replication slot, and active Patroni or repmgr controller.
The retained report reserves explicit fields for fault injection, under-load requests,
lost/ambiguous mutations, fenced promotion, pool recovery, and RTO/RPO; it cannot green
from topology presence alone. Added focused precondition tests and an explicit coverage
row.
why: E2 was the highest-ranked database reliability frontier after E1 was locked, but it
was absent from the machine-checkable 54-flow matrix and no safe command could distinguish
real failover from restarting the sole primary. H3 remained parked as known-hard after
three rejected challengers, so no fourth variant was attempted.
outcome: benchmark hardening kept and E2 is honestly red. The exact live preflight proved
PostgreSQL 16.14 is a primary with zero streaming standbys, zero synchronous standbys,
zero replication slots, and no Patroni/repmgr. The guard correctly set
`faultInjected=false`; RTO/RPO, request loss, mutation fidelity, fenced promotion, and
pool recovery remain unproven. Coverage is now 43/55 fully covered (78%), 12 partial,
zero missing; E2 is explicit partial coverage. No service, configuration, or infrastructure
was changed. Public health and independent create→exec→delete passed afterward, proving
the lane remained usable.
evidence: exact command `PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN) bun
agent1/bench/run.ts --lane agent1 --layer chaos --case postgres-failover`; retained report
`reports/agent1/bench/2026-08-12T21-34-15-993Z-postgres-failover.json`; all benchmark
tests 24/24 across nine files, runner bundle, coverage calculation, and `git diff --check`
passed. Exact independent liveness command with the same agent1 token passed; public
`https://agent1-api.platinum.dev/health` returned `status=ok`. No main/staging/prod
branch, host, API, environment, secret, or deployment was touched.

closeout: committed and pushed only `agent1` as `d3255db3`. Local HEAD,
`origin/agent1`, and `ls-remote` matched exactly and the worktree was clean before this
append. Push-triggered Quality `31643178310` and Tests `31643178369` were queued; DB
Migrations `31643178371` and Secret Scan `31643178311` were in progress. Their eventual
results are not claimed. The local pre-commit hook reported that `gitleaks` is not
installed, so CI remains the authoritative secret gate. This commit adds only benchmark,
retained red evidence, and synchronized memory; no runtime deployment was needed or
claimed. No main/staging/prod branch, host, API, environment, secret, or deployment was
touched.
