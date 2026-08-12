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
- 🔨 L3 chaos: remaining §4 cases (node-death→S3-failover, warm migration, add-node-linearity, region loss)
- ⏳ Competitor drivers (e2b/Modal/Daytona) + SWE-bench anchor + cost-per-task → publishable head-to-head
- ⏳ Public reproducible harness + dashboard (credibility artifacts)

## Memory / documentation
- ✅ agent1/memory: MEMORY (hub) · SEMANTIC · BUILD-LOG · PROCEDURAL
- ✅ Adopt sessionboard rules: RULES · DECISIONS · TASKS · HISTORY · PROMPTS/SESSIONS (this change)
- 🔨 Wire harness/adversary/goal prompts to the full document-everything protocol

## Open findings (from the loop, ranked) — mirror of .kortix/memory/agent1/objectives.md
- ✅ First verification-corpus target hardened: lane-aware smoke now passes 5/5
  identical agent1 runs (22 supported flows/run, 0 failures, no flakes); deterministic
  fixture drift, duplicate mutations, unbounded cleanup, and the 30s S3-stop timing
  assumption fixed. Remaining suites still need the same repeat-5 treatment.
- 🔨 Deep verification slice hardened: old fixture-drift baseline was 0/5; the corrected
  bounded suite completed 5/5 identically without leaks/wedges. Its false `/tmp`-based
  A5/A6 reds are retired; G2 preview reachability is now the only stable supported-flow
  failure. Deep stays red until G2 is fixed; remaining suites need repeat-five treatment.
- ✅ Snapshot/fork persistent state fidelity: the original `/tmp` oracle contradicted the
  documented disk-only contract because guest `/tmp` is tmpfs. With both assertions on
  `/root`, snapshot rollback and fork inheritance/isolation held 5/5 live runs (43/1 each;
  the sole failure was independent G2 preview reachability).
- ⏳ Preview URL reachability: deep reproduced 5/5 that `/expose` mints a URL whose
  external TLS/HTTP request returns no body even with the marker path inserted before
  the signed query token (G2 finding).
- ✅ CP watchdog: systemd `Type=notify` + 30s application-backed pulses now replace an
  alive-but-unserving SIGSTOPped CP. Three identical live guards self-healed without the
  45s rescue; public health RTO 27.9–33.2s and create→exec→delete RTO 30.3–37.8s.
- ✅ stop_start "bug" was a benchmark measurement error (REST wants query params) — fixed + guarded (cycle 1)
- ✅ Post-saturation recovery failure → root-caused to ext4 full-copy → fixed with XFS reflink; knee 12→24/s (cycles 2–5)
- ✅ C1/F2 physical-host loss: second protected host + CAS-portable template; real metal power-off restored signed bytes on survivor (RTO 620.1s / RPO 5.5s)
- ✅ Tighten C1 RTO safely: provider-terminal `stopped` fast path reduced real-metal RTO 620.1s → 38.3–40.9s while ambiguous silence remains conservative; source bridge readiness guarded
- ⏳ Repair the Agent-1 GitHub Environment selection/variables: exact-SHA deploy run
  31566760046 stopped before SSH because `CP_HOSTS` resolved empty, while direct
  agent1-only deployment succeeded. Restore CI deployment proof without touching other lanes.
- ⏳ DB PITR / WAL archive; disk-fill spawn guardrail; alert independence; codify Caddy/DNS
- ⏳ Close the platform↔public gap (the CF→origin 525 under bursty concurrency)
