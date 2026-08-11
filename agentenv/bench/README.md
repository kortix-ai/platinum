# PlatinumBench — the deterministic eval

One number, 0–100, answering "is Platinum an e2b/Daytona-worthy sandbox cloud
today?" — measured, not vibes. `spec.ts` is the bar (metrics, fixed workloads,
targets, weights); `bench.ts` drives the real SDK against a lane and emits a
scorecard; `baseline.json` is the committed reference the gate compares to.

```sh
PT_TOKEN=… bun agentenv/bench/bench.ts --lane agent1                 # score the lane
PT_TOKEN=… bun agentenv/bench/bench.ts --lane agent1 --save-baseline # stamp reference
PT_TOKEN=… bun agentenv/bench/bench.ts --lane agent1 --gate          # CI/cycle gate: fail on regression
```

## Why the harness needs this

The continual-harness loop (arXiv:2605.09998) scores every cycle with a
process reward whose dominant component (0.4) is *progress*. PlatinumBench is
that component's ground truth: **progress = bench score delta**, and the
nightly reflector ranks objectives by which ones move the score. Determinism
is weighted at 0.2 on its own and scores 0 on ANY divergence between
identical runs — a flake can cost up to 20 points, which is the point.

## Determinism contract

- Workloads are fixed in `spec.ts` (sample counts, payload sizes, commands).
  The runner takes no knobs that change the workload — only the lane.
- Latency metrics are medians (p95 where the spec says so) over the fixed
  sample count.
- The `determinism` metric repeats an identical golden-path run and demands
  identical verdicts. Behavior, not timing.
- The scorecard stamps `bench_version` + git SHA + template; the gate refuses
  to compare across bench versions. Changing spec.ts bumps `BENCH_VERSION`
  and resets the baseline in the same commit.
- Every sandbox is created as `ephemeral` with a run-id name and deleted in a
  `finally`; a bench that leaks capacity has failed regardless of its score.
  (Fork twins fall back to ephemeral auto-stop if the API lacks `get` — the
  harness's backlog includes tightening that.)

## Scoring

- latency metric: `score = clamp(target / measured, 0, 1)` — at/below target
  is full marks, 2× target is half marks.
- rate metric: `score = clamp(value / target, 0, 1)`.
- total = `100 × Σ weight·score`. Weights sum to 1, enforced at import.

Gate policy: fail on total dropping > 2 points vs baseline, any metric score
dropping > 0.1, or a fatal mid-run error. `reports/agent-env/bench/` keeps
every scorecard; the trend line IS the product's reliability story — publish
it when it's worth bragging about.
