# EPISODIC — build log (what happened, in order)

Append-only. One entry per notable action: build, run, finding, incident, fix, revert.
Newest at the bottom. Every entry: date · what · why · outcome/evidence.

Format:
```
### YYYY-MM-DD HH:MM · <short title>
what: …   why: …   outcome: …   evidence: <path / commit / number>
```

---

### 2026-08-11 · Session 1 — stood up the entire agent-env from zero

A single long session took agent-env from an idea to a live, isolated, benchmarked
sandbox-cloud lane. Condensed episodes:

**Design + harness**
- Mapped the Platinum monorepo (CP, host-agent, invm-agent, infra, verify corpus).
- Read the Continual Harness paper (arXiv:2605.09998) + Kortix's native
  `kortix-harness-refinement` protocol — decided to run the harness Kortix-native.
- Built the harness: `.kortix/opencode/agents/{harness,harness-reflector,session-reviewer}.md`,
  `kortix.yaml` triggers (2h cycle + nightly reflect), skills (`platinum-verify`,
  `agent-env-ops`), objective backlog. Deny-by-default grants (agent1 secrets only).
  *evidence:* commit `1cf6e7cf`.

**The agent1 lane (branch renamed agent-env/main → `agent1`)**
- Added the `agent1` env lane like dev/staging/prod: `apps/api/.env.agent1` (fresh
  dotenvx keypair, all ciphertext), `env.sh`/`deploy-bundle`/`deploy-cp`/`smoke` wired,
  `Agent-1` GitHub Environment created. `env.sh check` proves 4-lane isolation.
  *evidence:* commits `1cf33203`, `14a2e86a`; `docs/agent-env.md`.

**Provisioned real Scaleway infra (bought)**
- Separate org/project `platinum-agent1`. CP instance STANDARD3-X4C-16G @ 51.159.141.137,
  bare-metal host EM-B130E-NVMe-64G @ 51.159.202.234, S3 bucket, DNS. One-command
  provisioner `agentenv/bootstrap/provision-agent1.sh`.
- Bootstrapped CP (Postgres, Bun, Caddy), blue-green deployed, joined the sandbox host.
  *evidence:* live health 200; `provision-agent1.sh`.

**Real bugs found + fixed bringing it up e2e** (the make-it-fail payoff):
- `host-install.sh` `obs_emit` returned 1 on empty value → `set -e` aborted the whole
  install when no Sentry DSN. FIXED (`return 0`). Latent on every lane without a DSN.
- `env.sh` aborted on first-ever deploy (missing `/etc/platinum.env` under `set -e`). FIXED.
- Split-box: host must reach CP DIRECTLY (Cloudflare resets long-poll/heartbeat) →
  `/etc/hosts` pin + trust Caddy CA. Secure-mode host auth (shared admin token refused).
  `PT_VSOCK_PROXY_CA` is a FILE PATH not content (ENAMETOOLONG). edge-proxy needs CP DB
  access. All documented in `docs/agent-env.md §4b`.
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
  *evidence:* commit rebuilding `agentenv/bench/`.
- **First honest L1 vs agent1:** cold_spawn p50 602ms/p99 762ms (vs e2b ~717ms measured),
  exec_rtt p50 67ms (beats Runloop 100ms marketed), fork p50 125ms, **scale knee 16
  creates/sec**, clean collapse past it. Found a real bug: `stop_start` 3/3 errors;
  confirmed reflink-full-copy caps the knee.
  *evidence:* `reports/agent-env/bench/*-l1.json`.
- **First L3 chaos vs agent1:** host-agent-kill under load → **RTO 3.7s, 0 requests lost,
  zero-lost invariant HELD** — the RTO/RPO number the market doesn't publish.
  *evidence:* `reports/agent-env/bench/*-chaos.json`.

**Designed the 24/7 loop** (prime-agent RLM + Continual Harness; colony of roles; reward =
verified frontier movement; saturate-then-advance; Better Stack error-ingestion; never-stop
mechanics). → `SEMANTIC.md §1–§8`.

**Built this memory structure** (`agentenv/memory/`: MEMORY/INTENT/SEMANTIC/EPISODIC/PROCEDURAL).

Open threads carried forward → `../../.kortix/memory/agent-env/objectives.md`:
the 525 edge flakiness, stop_start bug, reflink data dir, CP watchdog, DB PITR, and the
next builds (Better Stack ingestion, adversary swarm, remaining §4 chaos cases,
competitor drivers + SWE-bench anchor).

<!-- APPEND NEW ENTRIES BELOW THIS LINE -->

### 2026-08-11 · Built the core memory structure + the adversary
what: created `agentenv/memory/` (MEMORY/INTENT/SEMANTIC/EPISODIC/PROCEDURAL), wired the
harness + `.kortix/memory` + AGENTS.md to read/append it every cycle. Added the
**`adversary`** agent (`.kortix/opencode/agents/adversary.md`) + hourly trigger
`agent-env-adversary` — its only job is to break agent1 (L1/L2/L3, §4 catalog) and turn
every break into a reproducible finding; it never fixes.
why: Marko — persist everything to memory + run an autonomous adversarial loop with the
smartest models to attack the system in every aspect for absolute robustness/stability.
outcome: `kortix validate` green; loop now has harness (fix) + adversary (break) +
reflector (refine) — the colony from SEMANTIC.md §2. Goes live on merge to `main`.
evidence: kortix.yaml agents.adversary + triggers.agent-env-adversary; this commit.
