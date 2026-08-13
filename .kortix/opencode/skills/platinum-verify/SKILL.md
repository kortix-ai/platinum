---
name: platinum-verify
description: "Run Platinum's verification corpus (verify/*.sh, infra fault/drain/load tests) against a lane with machine-readable results. Load when asked to run tests, stress tests, scale tests, soak tests, adversarial QA, perf baselines, or to hunt flakiness on the agent1 lane."
---

# platinum-verify — deterministic testing, stress testing, scale testing

The repo ships ~50 reproducible live-verification scripts under `verify/`
plus fault/load tooling under `infra/`. This skill is how you drive them
**against a lane, with evidence**.

## PlatinumBench first (the eval)

```sh
PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer l1
```

The bench (`agent1/bench/README.md`) is the scorecard the whole loop
optimizes: 0–100 against the versioned bar in `BENCHMARK.md`, determinism scored
as all-or-nothing, baseline committed at `agent1/bench/baseline.json`.
Run it at the START and END of any cycle that touches performance,
scheduling, or reliability — the delta is your progress number and belongs
in the cycle log. A frontier moving inward vs the last capacity profile means the previous
change regressed the lane: that finding outranks whatever you planned.

## The runner

```sh
bun agent1/run-verify.ts --lane agent1 --suite <suite> [--repeat N] [--json out.json]
```

Suites (see `agent1/run-verify.ts` for the authoritative map):

| Suite | Scripts | Use when |
| --- | --- | --- |
| `smoke` | `e2e-30.sh` | Fast golden-path gate (~5 min) — before and after every change |
| `deep` | `e2e-deep.sh` | Adversarial: state-machine violations, capacity leaks, cross-org isolation, races |
| `stress` | `stress-and-isolation.sh`, `cas-stress.sh` | Noisy-neighbor + concurrent burst + CAS churn |
| `perf` | `perf-prod.sh` (non-destructive), `perf-quick.sh` (destructive) | Latency vs `apps/api/perf-baseline.json` |
| `scale` | `perf-saturate.sh`, `perf-overcommit.sh`, `perf-fairness.sh` | Saturation, overcommit ceilings, fairness under load |
| `compat` | `verify/compat/run.sh` | Real e2b + Daytona SDKs driven at the lane — the competitor bar |
| `flake` | any suite with `--repeat N` | Same suite N times; the runner diffs pass/fail across runs and flags any test that changed verdict |

Every run writes JSON to `reports/agent1/verify/<ts>-<suite>.json`:
per-script exit codes, duration, pass/fail counts parsed from the script
tally lines, and for `--repeat`, a flakiness table (script → verdicts).
**A verdict that varies across identical runs is a flake and becomes a
finding — the race gets found and fixed; retries that hide it are refused.**

## Rules

- Always pass `--lane agent1`. The runner exports `PT_API`, `PT_CP_SSH`,
  `PT_SBX_DOMAIN` etc. for that lane and refuses to start if the resolved
  API host is not `agent1-api.platinum.dev` (guardrail — other lanes are
  out of bounds; see `agent1/run-verify.ts`).
- Destructive suites (`perf-quick`, `scale`, `stress`) are fine on agent1 —
  that is what the lane is for — but check no other suite is mid-run:
  the runner takes a lockfile at `reports/agent1/.verify.lock`.
- Some legacy scripts hardcode prod aliases (`pt-h1`, `host_01KRH0M…`).
  The runner skips them with status `needs-lane-param` — porting one to
  lane parameters is a standing objective, not something to work around
  by hand each cycle.
- Fault injection (`infra/fault-inject.sh`), drain (`infra/drain-seamless-test.sh`),
  and the zero-downtime prober (`infra/zdt-probe`) are run directly over
  SSH to the agent1 hosts, never against other lanes' hosts.
