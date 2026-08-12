# agent1 — Full Handoff

> **You are taking over `agent1`: a standalone, production-parallel "agent environment"
> for Platinum, operated 24/7 by a self-improving coding-agent loop whose single job is to
> make Platinum a verifiably competitive, most-reliable-possible AI-agent sandbox cloud —
> so anyone can switch from Daytona / e2b / Modal with 100% verification it's the most
> reliable option.** Stability and robustness are the core; everything else is a subgoal.

This document is the **entry point**. It gives you the whole picture, how to run it, what's
been proven, what's still open, and the decisions waiting on a human. The living detail is
in `agent1/memory/` (the repo is the source of truth) — this file tells you how it all fits
together and where to look.

- **Branch:** `agent1` (PR #605 toward `main`). **Worktree:** `/Users/markokraemer/Projects/kortix/platinum-agentenv`.
  (The normal Platinum worktree is `…/kortix/platinum` on `main`; agent1 has its own checkout.)
- **Status as of handoff (2026-08-12):** loop **stopped cleanly** for handoff (`agent1/state/STOP` present).
  33 cycles in the latest generation, ~18h autonomous, **§4 flow coverage 41/54 (76%), 0 missing, 13 partial.**
  Everything committed and pushed; tree clean; branch in sync with `origin/agent1`.

---

## 0. Take over in 10 minutes (quickstart)

```sh
cd /Users/markokraemer/Projects/kortix/platinum-agentenv     # the agent1 worktree
git branch --show-current                                    # → agent1
git log --oneline -5                                          # newest work

# READ THE BRAIN (in this order) — this is how every cycle boots:
#   agent1/memory/MEMORY.md      (hub + index + protocol)
#   agent1/memory/RULES.md       (Marko's standing directives = the goal)
#   agent1/memory/HISTORY.md     (every ask, in order)
#   agent1/memory/SEMANTIC.md    (durable truth: every benchmark baseline + exact numbers)
#   agent1/memory/DECISIONS.md   (decisions + why + status)
#   agent1/memory/TASKS.md       (everything asked + build status)
#   agent1/memory/PROCEDURAL.md  (runbooks + the ~60 gotchas — READ before touching infra)
#   .kortix/memory/agent1/objectives.md  (the ranked work backlog the loop pulls from)

# WATCH THE LOOP (when running):
pgrep -f goal-loop.sh                                         # is it alive?
tail -f agent1/state/goal-loop/goal-loop.log                 # ✓/✗ per cycle
ls agent1/state/goal-loop/cycle-*.log                        # per-cycle Codex transcripts

# START / STOP THE LOOP:
rm -f agent1/state/STOP
nohup bash agent1/bootstrap/goal-loop.sh > agent1/state/goal-loop/supervisor.out 2>&1 &   # start (forever)
touch agent1/state/STOP                                       # stop after the current cycle

# HIT THE LIVE LANE:
curl -fsS https://agent1-api.platinum.dev/health             # API health
ssh agent1-cp    'journalctl -u platinum-control-plane@* -n 50'   # CP logs (root)
ssh agent1-host  'systemctl status platinum-host-agent'          # sandbox host (ubuntu+sudo)

# RUN THE BENCHMARK:
export PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN)
bun agent1/bench/run.ts --lane agent1 --layer liveness        # 30s create→exec→delete gate
bun agent1/bench/run.ts --lane agent1 --layer l1              # perf + scale ramp → knee
```

**The two decisions waiting on a human are in §11.** The most urgent: **rotate the leaked
Scaleway/Cloudflare credentials** (they were redacted from the working tree but remain in
`agent1` git history).

---

## 1. What this is and why it exists

Platinum is a self-hosted AI-agent **sandbox cloud** — hardware-isolated microVMs (one Cloud
Hypervisor VM per sandbox) on our **own bare metal**, a competitor to e2b / Daytona / Modal
(who run on hyperscalers). The thesis: we win on **honest, reproducible, adversarially-verified
reliability numbers nobody else publishes** (failover RTO/RPO, fork-under-load, end-to-end
cold start under churn), not marketing best-case latencies.

`agent1` is a **fourth environment** alongside dev / staging / prod — a *fully isolated,
production-parallel cell* with its own Scaleway org/project, control plane, sandbox hosts,
Postgres, S3, domain, and dotenvx keypair. It exists so an autonomous agent can **do whatever
it wants** (stress it, break it, chaos-inject it, redeploy it) with **zero blast radius** to
real environments, 24/7, chasing one goal.

The design implements the **Continual Harness** paper (arXiv:2605.09998): a reset-free loop
that improves a harness = (prompt, subagents, skills, memory), with a Refiner that periodically
improves the harness itself. Kortix ships this pattern natively; we also run a local **Codex
goal-loop** as the always-on driver.

---

## 2. The one goal (verbatim, never changes)

> **Make Platinum a verifiably competitive, on-scale, most-reliable-possible AI-agent sandbox
> cloud — such that anyone can switch from Daytona/e2b/Modal and have 100% verification it is
> the most reliable thing possible. Stability and robustness are the core.**

The loop maximizes a **reliability-dominant objective vector** (see `SEMANTIC.md §1`):

```
maximize   Σ frontier_metrics   (knees, p99 tails, RTO/RPO, density, $/task)
subject to ZERO regression on any locked metric
           every invariant (zero-lost / zero-corrupted / zero-phantom) HELD under chaos
weighted   reliability >> speed  (a speed win that breaks an invariant = NEGATIVE reward)
```

The forever-question each cycle asks: *does this change move a frontier toward its
competitor-beating top-mark, verifiably, without regressing anything or breaking an invariant?*
That is the only reward.

---

## 3. The agent1 cell (live infrastructure)

**Everything is a separate, paid, isolated Scaleway footprint.** Full runbook: `docs/agent1.md`.

| Component | Detail |
|---|---|
| Scaleway org | `7813896c-acac-415f-9c6a-0eabe9388530` (separate from dev/prod org) |
| Scaleway project | `platinum-agent1` = `6a1011c6-2601-4385-ae30-c78f0e7ce38f` |
| Control plane | `agent1-cp` STANDARD3-X4C-16G @ **51.159.141.137** (fr-par-2). Bun+Hono CP + on-box Postgres 16 `platinum_agent1` + Caddy (Cloudflare Origin cert). |
| Sandbox host 1 | `agent1-host` EM-B130E-NVMe-64G @ **51.159.202.234** (bare metal, KVM, Cloud Hypervisor fork, XFS reflink data dir, S3) |
| Sandbox host 2 | `agent1-host-2` EM-B130E-NVMe-64G @ **51.159.202.237** (protected same-family recovery peer — enables C1 failover + warm migration) |
| Frontend | `https://agent1.platinum.dev` (standalone Vercel project `platinum-agent1`) |
| API | `https://agent1-api.platinum.dev` ⚠️ **NOT** `api-agent1` — that label is *poisoned* in the CF zone (resolves empty) |
| Sandboxes | `*.sbx-agent1.platinum.dev` and `*.eu-west.sbx-agent1.platinum.dev` → CP preview gateway → HMAC-signed route hint → owning host's edge proxy |
| Object storage | Scaleway S3 bucket `platinum-agent1` @ `s3.fr-par.scw.cloud` (WAL archive + backups + CAS) |
| DNS | Cloudflare zone `b9ed80acd771ba9ca848f1545cccd4f9` |
| Secrets | dotenvx-encrypted `apps/api/.env.agent1` (commit ciphertext only); keyring `PT_SECRETS_ACTIVE_KID=K1` |
| Admin login | `marko@kortix.ai` at `agent1.platinum.dev` |
| SSH | `ssh agent1-cp` (root) · `ssh agent1-host` (ubuntu+sudo) · key `~/.ssh/platinum_agent1_ed25519` |

**Split-box topology (why two boxes):** Scaleway instances don't expose nested KVM, so the
sandbox host must be **bare-metal** (for Cloud Hypervisor); the CP is a cheap instance. The
host talks to the CP **directly** via an `/etc/hosts` pin (Cloudflare resets long-poll /
heartbeat), over a vsock-proxy RPC on `:18048`. This split, and its many first-boot gotchas,
is documented in `docs/agent1.md §4b` and `PROCEDURAL.md` "Gotchas."

---

## 4. The 24/7 loop (the driver)

Two layers: a **local Codex goal-loop** (the always-on driver you'll interact with day to day)
and a **Kortix colony** (the cloud-native version that goes live on merge to `main`).

### 4a. The local Codex goal-loop — `agent1/bootstrap/`

- **`goal-loop.sh`** — a *supervisor* `while` loop (NOT one long run, so a crash in one cycle
  never kills the loop). Each cycle runs `codex exec` on the goal-prompt against this worktree,
  logs to `agent1/state/goal-loop/cycle-<n>.log`, then sleeps and repeats forever.
  - **Kill switch:** `touch agent1/state/STOP` (halts after the current cycle; STOP-responsive
    even mid-backoff).
  - **Resilience (added this session):** a cycle that fails — nonzero exit, an OpenAI
    stream-disconnect, or a suspiciously-fast <90s run that did no real work — triggers
    **exponential backoff (30s → 15min cap)** instead of a tight spin, and auto-resumes when
    the upstream recovers. A *recovered* mid-cycle disconnect on an exit-0 cycle is correctly
    treated as **success**, not failure. (See §9 for why this exists.)
  - Env knobs: `MAX_CYCLES` (0=unbounded), `SLEEP_BETWEEN`, `MIN_CYCLE_SEC`, `BACKOFF_CAP`, `CODEX_MODEL`.
- **`goal-prompt.md`** — the single prompt every cycle runs. It tells the agent to (1) load
  memory in order, (2) do **ONE** highest-leverage thing end-to-end (measure / break / fix /
  harden the benchmark), (3) obey hard guardrails (agent1-lane-only, never main/prod, evidence
  over claims), (4) close the cycle by documenting to BUILD-LOG / TASKS / DECISIONS / objectives,
  and (5) **not grind** — park a case after 3+ rejected challengers across 2+ cycles and move to
  an unopened frontier (the anti-grind rule, added this session — see §9).
- **`provision-agent1.sh`** — one-command Scaleway cell provisioner (recreates the whole lane).

**A "cycle"** ≈ 8–120 min and ~200k–560k Codex tokens. It reads memory, picks one objective
from `.kortix/memory/agent1/objectives.md`, runs a champion/challenger experiment (change →
deploy to agent1 → benchmark → **keep or revert**), and commits with evidence. Reverts are
normal and are data — the loop is disciplined about not keeping unproven changes.

### 4b. The Kortix colony — `.kortix/`

The cloud-native harness (goes live once `agent1` merges to `main`, because Kortix triggers
read the default branch):

- **Agents** (`.kortix/opencode/agents/`): `harness` (fix), `adversary` (break — smartest
  models, ONLY job is to break it), `harness-reflector` (refine the harness + re-rank
  objectives), `session-reviewer` (review). Deny-by-default grants; **agent1 secrets only**.
- **Triggers** (`kortix.yaml`): `agent1-cycle` (2h), `agent1-adversary` (hourly),
  `agent1-reflect` (nightly).
- **Skills** (`.kortix/opencode/skills/`): `agent1-ops`, `platinum-verify`.

The full colony design (goal-keeper / adversary swarm / error-ingestion responder / fixer /
benchmark-maintainer / verifier) is in `SEMANTIC.md §2`.

### 4c. The codex skill — `~/.claude/skills/codex/SKILL.md`

A skill so Claude can programmatically drive `codex exec` and `claude -p` as steerable
sub-agents (delegate → capture → **independently verify**). This is how you spin up or steer
sub-agents from a Claude session.

---

## 5. The benchmark (the measure) — `agent1/bench/`

**There is no 0–100 score** (the old `100/100` scorecard was deliberately deleted — it measured
nothing about scale/load/failure). The measure is a **capacity profile**: knees, tails
(p50→p99.99→max), recovery times, RTO/RPO, cost-per-task. Three layers:

- **L1 Performance** — latency profiles + scale ramp to the knee (ComputeSDK/Alchemy method).
- **L2 Adversarial (tenant-side)** — saturate past the knee; attempt escape / cross-org /
  noisy-neighbour under load.
- **L3 Chaos (host-side)** — **we** drain / migrate / retire / kill nodes, fill disks, lose
  regions, **under load**, asserting the zero-lost invariant, and publish RTO/RPO (nobody else does).

**Rigor rules (enforced in code, non-negotiable):** open-loop load generation,
coordinated-omission correction (latency from *scheduled* send time), tails not means,
find-the-knee, everything-under-load-edge-included, reproducible substrate, **publish your
losses**. Never add a mean-based metric.

- **Spec + the exhaustive ~70-flow catalog:** `agent1/bench/BENCHMARK.md` (**§4** = every case:
  datacenter loss, node death, warm migration, flaky node, disk fill, region loss, …). Every
  §4 flow is simultaneously a benchmark case AND a work item.
- **Engine:** `hdr.ts` (tail histograms) · `driver.ts` (open-loop, CO-corrected) · `provider.ts`
  (Provider interface + `PlatinumProvider`) · `workload.ts` · `layer1.ts` (perf→knee) ·
  `chaos.ts` (host-side faults) · `durability.ts` · `watchdog.ts` · `postgresPitr.ts` ·
  `warmMigration.ts` · `liveness.ts` · `run.ts`. Verification corpora via `agent1/run-verify.ts`.
- **How to run every layer/case:** `PROCEDURAL.md` "Run the benchmark" (copy-paste commands).
- **Output:** `reports/agent1/bench/*.json` and `reports/agent1/verify/*.json` — every "fixed"
  links a before/after run; unproven cases are retained red, never hidden.

**Competitive bars to beat** (`SEMANTIC.md §6`): Northflank 100k concurrent in 24s / P99 alloc
566ms (the measured one to beat) · Cloudflare p95 23.9s (the blown-tail opening) · e2b ~717ms /
Daytona ~742ms measured cold start. **Our first honest baseline (1 host):** cold_spawn p50
602ms/p99 762ms, exec_rtt p50 67ms (beats Runloop 100ms), fork p50 125ms, **scale knee 16
creates/sec**, host-agent-kill RTO 3.7s / 0 lost. The scale story is horizontal (add hosts) +
efficiency (the reflink fix).

---

## 6. The memory system (the source of truth) — `agent1/memory/`

Adopted from the sibling `sessionboard` repo's pattern. **The git repo is THE source of truth;
digest everything immediately; never end a cycle with undocumented work.**

| File | Type | Holds |
|---|---|---|
| `MEMORY.md` | hub | index + the protocol; read first |
| `RULES.md` | procedural | Marko's standing directives, numbered + amendable (17 rules) |
| `HISTORY.md` | narrative | every ask, in order (31 entries) |
| `PROMPTS.md` | raw | every human message verbatim (regen: `node agent1/scripts/extract-prompts.mjs`; **auto-redacts secrets**) |
| `DECISIONS.md` | semantic | every decision · why · status (✅ kept / ↩️ reversed) |
| `SEMANTIC.md` | semantic | durable truth: the objective, the colony, the benchmark, **every baseline with exact numbers** |
| `BUILD-LOG.md` | episodic | what actually happened, every cycle, append-only |
| `PROCEDURAL.md` | how-to | runbooks + ~60 hard-won gotchas |
| `TASKS.md` | tracker | everything asked + status (✅🔨⏳💤) |
| `SESSIONS.md` | registry | session IDs → transcripts (feeds PROMPTS.md regen) |

**If you read only two files, read `SEMANTIC.md` (what's true + every number) and
`PROCEDURAL.md` (how + every gotcha).** They are extraordinarily detailed and current.

---

## 7. What's been PROVEN (the reliability ledger)

Every item below has linked benchmark/verify JSON evidence in `reports/agent1/` and a
`BENCH_VERSION` recorded in `SEMANTIC.md §6`. **Flow coverage: 41/54 (76%), 0 missing, 13 partial.**

**Capabilities / failure-flows proven with evidence:**

- **Drop-in vendor compatibility (the headline):** agent1 speaks e2b's and Daytona's own API
  dialects, verified by running the **real vendor SDKs unmodified** — `@daytona/sdk@0.199.0`
  **36/36** + `e2b@2.35.0` **9/9** assertions, **5/5 consecutive runs, no flake**
  (`apps/api/src/compat/daytona/router.ts`, `verify/compat/`). This is the literal
  "anyone can switch from Daytona/e2b" claim, made verifiable.
- **Warm stateful migration (B2):** live-migrate a running sandbox host→host, guest stays
  byte-correct — migration 9.8–46.5s, **downtime 10.6–47.6s** (p50 ~15s), 0/340 neighbour
  failures, 5/5. The 47.6s tail is retained as the current frontier (not averaged away).
- **Physical-host failover (C1):** real Scaleway power-off of the source host → survivor
  auto-restores the Ed25519-**signed** guest bytes. Provider-fenced champion: detection
  ~28–36s, **RTO ~38–41s**, RPO 3.4–5.5s.
- **Control-plane self-heal (D2 watchdog):** systemd `Type=notify` + `WatchdogSec=30`, pulsing
  only after a DB-backed health endpoint succeeds (a bare timer is insufficient for the
  "alive-but-unserving" incident class). SIGSTOP wedge → process replaced, **public health RTO
  ~28–33s**, live sandboxes survive the bounce.
- **Remote backup durability (F2):** backup→VM-loss→signed-restore, RTO ~10–14s, RPO 3.5–4.7s,
  placement-aware across both hosts.
- **Postgres PITR (E3):** continuous WAL archive to S3 + daily base backup; named-target restore
  drills into disposable clusters, RTO 3.5–3.8s, RPO 0.
- **Disk-pressure admission (C6):** host cordons at 92% in 10.6–15.6s, exact HTTP 503
  `no capacity` refusal, existing guest survives, auto-uncordon + recover.
- **Recurring host heartbeats:** silently-dead host detected (a wire-contract bug where a Go nil
  slice encoded as JSON `null` and got the whole heartbeat rejected — found + fixed).
- **Saturation recovery (H1) root-cause + fix:** post-knee collapse was **ext4 full-copy
  amplification** (968 clone attempts → full 1 GiB copies), NOT CPU. Fix = XFS reflink data dir
  → **knee 12→24/s, recovery >133s→~15s, clone p50 4.4s→1.2s**.
- **Public preview reliability (G2):** two-host preview gateway with browser-trusted DNS-01 TLS +
  `EDGE_HINT_SECRET` distribution — was never serving a valid preview URL, now 5/5.
- **HTTPS webhook delivery/retry, active rate-limiting (enforce mode), file streaming (ranged +
  SSE), ephemeral lifecycle, pause/resume + resize, snapshot-clone fidelity, F1 scoped S3
  outage, E1 Postgres-outage graceful refusal** — all locked with repeat-5 evidence.
- **Corpus determinism:** the smoke / CAS / perf / stress-isolation / stability verification
  suites were flaky (deterministically 2-pass/24-fail from prod-only fixtures); each was
  root-caused and locked so the *measure itself* is trustworthy before frontier claims.

---

## 8. What's OPEN (honest gaps — not faked)

The loop leaves cases it can't prove **explicitly red/partial** rather than papering over them.
Current open frontiers (see `SEMANTIC.md` + `objectives.md`):

- **H3 — VM-cgroup guest-OOM containment (partial, known-hard).** Atomic guest-OOM containment
  (`memory.oom.group=1` + deterministic allocator→OOM within a 30s gate on both hosts) is
  **unproven**. Multiple challengers (VMM-death detection via pidfd, cold RAM caps, `OOMPolicy=kill`)
  were tried and **reverted**; the current champion isolates neighbours but isn't atomic. Root
  characterization done: the variable is memory-pressure time *before* the kernel OOM (12.6–23.5s),
  not state publication after (sub-second). **Parked** under the anti-grind rule; return only with
  a genuinely new architecture. Full detail in `SEMANTIC.md`.
- **E2 — Postgres automatic standby promotion (partial).** The live DB is a sole primary (no
  standby, no Patroni/repmgr). The E2 guard correctly **refuses to manufacture a failover claim**
  and stays red until a real distinct-failure-domain standby + fencing exists.
- **Saturation-recovery RTO under continued customer load** — improved massively (reflink) but
  the "recover within tolerance under sustained past-knee load" bound is the active L1 frontier.
- **C1 RTO tightening** — provider-fenced path is ~40s; the older policy path was ~620s
  (dominated by the intentional 5-min loss detector). Tighten *without* weakening false-kill
  protection.
- **HTTPS webhook DNS TOCTOU** — a documented residual DNS-validation-to-connect race until a
  custom hostname-SNI-capable pinned connector exists.
- **13 partial flows total**, ~13 flows not yet at top-mark. `objectives.md` ranks them.

**Queued build items** (`TASKS.md`): Better Stack webhook → **error-ingestion session** that
resolves prod errors e2e (highest-leverage unbuilt piece); competitor drivers (e2b/Modal/Daytona)
+ SWE-bench anchor + a public reproducible harness/dashboard for credibility; fold remaining
bring-up fixes into the provisioner for true one-shot replication; agent2..N cell replication.

---

## 9. What happened this session (the narrative)

The loop had been running for many cycles and landed real wins (the stop_start measurement fix,
the XFS reflink saturation fix, host-agent S3 durability, and the first physical-host failover
proof). Then this session:

1. **The loop was found tight-spinning** (cycles exiting 1 every ~60s with empty progress). Root
   cause: **an OpenAI backend outage** — Codex started each cycle but the API stream disconnected
   mid-turn (`stream disconnected before completion … chatgpt.com/backend-api/codex/responses`),
   exhausted its 5 retries, and died in ~28s; the supervisor re-fired endlessly. **Not our code,
   not quota.** The big win (C1 physical-host failover, `7a53270d`) had already committed safely.
2. **Hardened the loop** (`dceb252e`) — failure classification + exponential backoff +
   circuit-breaker + STOP-responsive sleep, so a degraded upstream backs off instead of spinning.
   Later a long cycle **rode through 7 live stream-disconnects and completed clean** — the fix
   proven under exactly the condition that caused the spin.
3. **Fixed a false-positive classifier** (`4ba252e2`) — a *recovered* mid-cycle blip on an exit-0
   cycle was wrongly tagged FAILED; now a recovered blip is a success.
4. **Closed a real security exposure** (`4c940f30`) — verbatim prompt capture had committed real
   Scaleway access/secret keys + a Cloudflare API key into `PROMPTS.md` (CI Secret Scan was
   failing on them). Redacted in place; taught `extract-prompts.mjs` to auto-redact secret
   shapes on every regeneration. **The secrets remain in git history — rotation is pending (§11).**
   The loop later generalized this and taught `run-verify.ts` to redact bearer tokens too (`d1c00312`).
5. **The loop then climbed the catalog** on its own: e2b+Daytona compat proven → CP self-heal →
   PITR → disk-pressure → heartbeats → warm migration → webhooks → rate-limiting → DB-outage
   refusal → … (all in §7), each with evidence, reverting what didn't prove out.
6. **Anti-grind steering** (`c93cc500`) — the loop spent 3 cycles (~1.5M tokens) grinding H3
   guest-OOM (4+ challengers, all reverted) because the reflector kept re-ranking it #1. Acting as
   the paper's **Refiner**, a general rule was added to the goal-prompt (now also `RULES.md §17`):
   park a case after 3+ rejected challengers across 2+ cycles, mark it documented-open, and move
   to an unopened frontier. The loop immediately diversified into F1/warm-migration/etc.
7. **Stopped cleanly for this handoff** (`agent1/state/STOP`).

The blow-by-blow (every cycle, every finding, every revert) is in `BUILD-LOG.md`; the exact
numbers are in `SEMANTIC.md`; Marko's directives that drove it are in `RULES.md` / `HISTORY.md`.

---

## 10. Operating the lane (runbook)

```sh
# --- The loop ---
rm -f agent1/state/STOP && nohup bash agent1/bootstrap/goal-loop.sh \
  > agent1/state/goal-loop/supervisor.out 2>&1 &     # start forever
touch agent1/state/STOP                               # stop after current cycle
tail -f agent1/state/goal-loop/goal-loop.log          # watch ✓/✗ per cycle

# --- Deploy (blue-green) ---
git push origin agent1                                # CI blue-green deploy of the CP
infra/deploy-bundle.sh agent1-cp                      # or deploy a bundle directly
# Host rolls use the `Agent-1` GitHub Environment (HOSTS = the two host IPs); a watched roll
# must finish green and live host rows must report the dispatched SHA before benchmarking.

# --- Env / secrets (dotenvx; commit ciphertext only) ---
bash infra/env.sh get agent1 <KEY>
bash infra/env.sh set agent1 <KEY> <VALUE>
bash infra/env.sh render agent1
bash infra/env.sh check                               # enforces 4-lane isolation

# --- Health / logs / SSH ---
curl -fsS https://agent1-api.platinum.dev/health
ssh agent1-cp   'journalctl -u platinum-control-plane@* -n 100'
ssh agent1-host 'systemctl status platinum-host-agent'

# --- Benchmark (see PROCEDURAL.md for the full list) ---
export PT_TOKEN=$(bash infra/env.sh get agent1 ADMIN_TOKEN)
bun agent1/bench/run.ts --lane agent1 --layer liveness
bun agent1/bench/run.ts --lane agent1 --layer l1
bun agent1/bench/run.ts --lane agent1 --layer chaos --case disk-pressure
bun agent1/run-verify.ts --lane agent1 --suite smoke --repeat 5

# --- Re-provision the whole cell (careful) ---
bash agent1/bootstrap/provision-agent1.sh
```

**Hard guardrails (from `RULES.md §11`):** agent1 lane ONLY for anything destructive; prod is
observed + human-gated, never self-mutated; agents open CRs but never merge their own; no
secrets in any file; **never push to `main`/`staging`/`prod`.**

**Before touching infra, read `PROCEDURAL.md` "Gotchas"** — it will save you from relearning
~60 hard-won lessons (the poisoned `api-agent1` label, cookie domain, vsock `:18048` nft drift,
ext4-vs-XFS reflink, secure-mode host auth, CAS-chunkify before a second host is useful, etc.).

---

## 11. Decisions waiting on a human

1. **⚠️ Rotate the leaked credentials (do this).** The Scaleway secret key
   (`80946e5f-…`), Scaleway access key (`SCW…`), and Cloudflare Global API key were committed
   verbatim to `PROMPTS.md` earlier and are **still in `agent1` git history** (redacted only in
   the current tree). Best practice: mint new Scaleway keys + rotate the CF key, re-encrypt
   `apps/api/.env.agent1`, and roll the host env. This can be scripted end-to-end on request.
   (A true history scrub would require a `filter-repo` rewrite of the branch — decide whether
   that's worth it vs. rotation, given the branch is unmerged and isolated.)
2. **Whether/when to PR `agent1` → `main`.** It's ~130 agent1-specific work commits deep (PR
   #605 exists). Merging also **activates the Kortix colony** (triggers read the default branch).
   Decide: keep running isolated on `agent1`, or land it. Note the branch also carries product
   fixes that benefit prod (XFS reflink migration, host-agent S3 endpoint normalization, systemd
   watchdog, heartbeat wire-contract fix, migration/drain guards).

---

## 12. Where everything lives (file map)

```
agent1/
  HANDOFF.md              ← this file (entry point)
  METHOD.md               ← champion/challenger autoresearch method
  memory/                 ← THE SOURCE OF TRUTH (see §6)
    MEMORY RULES HISTORY PROMPTS DECISIONS SEMANTIC BUILD-LOG PROCEDURAL TASKS SESSIONS .md
  bench/                  ← the benchmark (BENCHMARK.md = spec + §4 catalog; *.ts = engine)
  run-verify.ts           ← verification-corpus runner (smoke/cas/perf/stability/…)
  bootstrap/
    goal-loop.sh          ← the 24/7 supervisor loop (kill: touch ../state/STOP)
    goal-prompt.md        ← the one prompt every cycle runs
    provision-agent1.sh   ← one-command Scaleway cell provisioner
  scripts/extract-prompts.mjs  ← regenerates PROMPTS.md from SESSIONS.md (auto-redacts secrets)
  state/goal-loop/        ← run log + per-cycle Codex transcripts (gitignored runtime state)
.kortix/
  opencode/agents/        ← harness · adversary · harness-reflector · session-reviewer
  opencode/skills/        ← agent1-ops · platinum-verify
  memory/agent1/objectives.md  ← the ranked work backlog the loop pulls from
kortix.yaml               ← colony agents + triggers (agent1-cycle/adversary/reflect)
docs/agent1.md            ← lane bring-up runbook + split-box gotchas (§4b)
apps/api/.env.agent1      ← dotenvx-encrypted lane profile (ciphertext)
infra/env.sh              ← lane env management + isolation check
reports/agent1/           ← all benchmark + verify evidence JSON
~/.claude/skills/codex/   ← the codex skill (drive codex/claude CLIs as sub-agents)
```

**Reading order for a new owner:** this file → `SEMANTIC.md` → `PROCEDURAL.md` → `objectives.md`
→ `BENCHMARK.md §4` → `RULES.md`/`HISTORY.md` (the human's intent). Then start the loop and watch.

---

*Handoff prepared 2026-08-12. Loop stopped clean, tree clean, pushed to `origin/agent1`.
The system is self-sustaining: it survives its own dependency failing, reverts what it can't
prove, documents everything, and won't grind. Resume it with `rm -f agent1/state/STOP &&
nohup bash agent1/bootstrap/goal-loop.sh &`.*
