# agent-env objective backlog

Owned by the harness; re-ranked by `harness-reflector` from cycle evidence.
One goal above all of it: **an e2b/Daytona-worthy sandbox cloud — deterministic,
reliable in prod, scales without babysitting.** Every objective cites its
evidence; close an objective only with linked proof (verify JSON, incident doc,
merged CR).

## Ranked

0. **PlatinumBench green and baselined on the lane.** `agentenv/bench/`
   (spec.ts = the bar) run on agent1, `--save-baseline` committed, `--gate`
   wired into every cycle. Bench score delta IS the cycle's progress metric;
   every other objective justifies itself by which bench metric it moves.
1. **Eliminate flakiness in the verification corpus.** Run each suite with
   `--repeat 5` on agent1; every script in the runner's flake table becomes a
   root-caused fix (race, ordering, timing assumption) — never a retry wrapper.
   Evidence: `verify/` has no flake tracking at all today.
2. **Port hardcoded scripts to lane parameters.** `infra/fault-inject.sh`,
   `infra/evidence.sh` and others pin prod host ids/aliases (`pt-h1`,
   `host_01KRH0M…`); the runner skips them as `needs-lane-param`. Ported =
   runs green on agent1 with `PT_VERIFY_LANE` set.
3. **CP watchdog.** The 2026-08-08 SEV-1 (`reports/incidents/`) wedged alive:
   `Restart=always` never fired. Add `WatchdogSec` + sd_notify to
   `platinum-control-plane@.service`, prove on agent1 with
   `infra/fault-inject.sh` (once lane-ported) that a wedged CP self-heals.
4. **Postgres durability on the lane.** Unreplicated PG, no WAL archive
   (RPO hours — prod-readiness B3). Stand up WAL archiving to the lane's S3
   namespace on agent1, prove point-in-time restore end-to-end, write the
   runbook.
5. **72h soak with zero downtime.** `infra/zdt-probe` running continuously
   against agent1 through deploys, host drains, fault injection; any blip is
   a finding.
6. **Scale envelope.** `scale` suite: find the saturation knee, tune
   `PT_CPU_OVERCOMMIT` / `PT_HOST_CPU_REFUSE_PCT` with data, document
   sandboxes-per-host at p95 targets. The claim "scales infinitely" becomes
   a measured curve plus a host-add procedure proven on the lane.
7. **Compat parity green.** `verify/compat/run.sh` (real e2b + Daytona SDKs)
   fully green on agent1; every gap becomes a compat fix proposal for `main`.
8. **Disk-fill spawn guardrail.** Documented gap: disk is tracked, not
   enforced; a full host still accepts spawns. Design + prove on agent1.
9. **Alert independence.** alert-cron runs on the box it monitors (shared
   fate — proven blind in the 2026-08-08 incident). Move lane alerting off-box.
10. **Codify Caddy/DNS.** Prod Caddyfile is hand-maintained and drifts; the
    lane's Caddyfile + DNS records live in-repo from day one — make that the
    template for every lane.

## Done

(nothing yet — entries move here with proof links)
