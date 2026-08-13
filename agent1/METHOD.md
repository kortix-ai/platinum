# The method — autoresearch for infrastructure

High-level methodology of [karpathy/autoresearch](https://github.com/karpathy/autoresearch)
applied to making Platinum a 100% prod-ready e2b/Daytona competitor: an
autonomous loop that proposes one change at a time, measures it against a
fixed deterministic eval, and keeps or reverts it on the number — never on
vibes.

| autoresearch | here |
| --- | --- |
| `train.py` (the one editable surface) | the product on the `agent1` branch — `apps/`, `hosts/`, `infra/` |
| `val_bpb` (one deterministic metric) | PlatinumBench total (`agent1/bench/`), determinism weighted so ANY flake costs up to 20 points |
| fixed 5-min budget | fixed bench workloads (BENCHMARK.md) + fixed cycle turn budget |
| keep or discard by the metric | champion/challenger via the lane deploy (below) |
| `prepare.py` + `program.md` (fixed, human-owned) | `agent1/bench/BENCHMARK.md`, this file, and the harness guardrails — editable ONLY via a reviewed `harness:` CR with a `BENCH_VERSION` bump. The agent never moves its own goalposts silently. |

## The loop (one experiment = one cycle)

1. **Champion** = current `agent1` branch tip, deployed on the lane, with its
   committed `baseline.json`.
2. **Propose** ONE change (a fix, an optimization, a robustness patch) —
   motivated by the previous cycle's failures, the coverage gaps
   (`bench/coverage.ts`), or a limits-suite finding.
3. **Deploy the challenger** to the lane (blue-green; a challenger that can't
   even pass the health gate auto-rolls back and scores as a failed
   experiment).
4. **Measure**: `run.ts --lane agent1 --layer l1`, plus the verify suites the
   change touches (`run-verify.ts`), each with `--repeat` where flakiness is
   suspected.
5. **Keep or revert**: score improved (or equal with a real robustness win,
   proven by a limits/fault suite) → merge the CR and record the new capacity profile.
   Regressed → revert the commit, and the failed experiment gets a one-line
   entry in the cycle log — negative results are data.
6. Every F cycles: harness refinement (the continual-harness outer loop) and
   objective re-ranking by measured score deltas.

## Make it fail — the limits contract

A lane that is always green is under-tested, not healthy. Each week of cycles
must include experiments whose PURPOSE is failure:

- **Saturation**: push spawn/exec/burst load until the first refusal; the bar
  is *graceful, honest refusal* (clean 503/queue, no corruption, no phantom
  sandboxes, full recovery after) — verified by the deep/adversarial suites
  immediately after the storm.
- **Fault injection**: kill the CP mid-burst, kill a host-agent mid-exec,
  fill the data disk, partition vsock, stall S3 — every injected fault must
  map to a detected alert + a bounded recovery time, or it becomes a finding.
- **Chaos on deploy**: run zdt-probe through every challenger deploy; a
  single dropped request during blue-green is a regression.

Findings from limits runs feed the coverage matrix, and coverage %
(implemented probes / enumerated flows) is reported with every bench run —
the harness's standing job is driving it to 100%: **every flow, every case,
on scale and on load.**

## Self-deception guards

- The measure is frozen per experiment (bench version pinned; changing spec
  = new version + new baseline + reviewed CR — never inside an experiment).
- Medians over fixed sample counts; identical-run determinism scored
  all-or-nothing; the gate refuses cross-version comparisons.
- The harness never merges its own CRs, and the reflector's refinements ride
  a separate reviewed CR — the entity changing the rules is never the entity
  scored by them.
- Cycle logs record reverts and failed experiments with the same fidelity as
  wins; the reflector ranks by measured cost, not by narrative.
