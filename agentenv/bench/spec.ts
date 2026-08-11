// PlatinumBench spec — THE BAR, versioned and deterministic.
//
// This file is the single source of truth for what "an e2b/Daytona-worthy
// sandbox cloud" means, as numbers. The runner (bench.ts) measures each metric
// with the exact fixed workload described here and scores it against `target`;
// the weighted sum is the PlatinumBench score (0–100).
//
// Determinism rules (all enforced by the runner):
//   - fixed workloads: sample counts, payload sizes, and command lines are
//     defined HERE, never chosen at runtime;
//   - medians over fixed sample counts, never single shots;
//   - the determinism metric runs IDENTICAL golden-path runs and requires
//     identical verdicts — one divergent verdict zeroes it (a flake is a bug,
//     not noise);
//   - the scorecard stamps bench_version + git SHA + template, so two runs are
//     comparable only when all three match.
//
// Changing a target or workload is a semver bump to BENCH_VERSION and a
// baseline reset — never edit silently.

export const BENCH_VERSION = "1.0.0";

// The bench ships its OWN image as an inline declarative spec: Platinum
// derives `inline-<hash>` deterministically and dedupes identical specs to one
// cached template, so the workload image is part of this versioned spec and
// identical on every lane — no per-lane template slugs. The runner does one
// unmeasured warmup create first: the first-ever run on a lane pays the image
// build there, and every measured create hits the cached template.
// PT_BENCH_TEMPLATE overrides with a named template (then determinism across
// lanes is on you).
export const BENCH_IMAGE = {
  base_image: "docker.io/library/debian:bookworm-slim",
  default_cpu: 1,
  default_ram_mb: 1024,
  default_disk_gb: 5,
} as const;
export const TEMPLATE = process.env.PT_BENCH_TEMPLATE ?? "";
export const REGION = process.env.PT_BENCH_REGION ?? "";

export type MetricKind = "latency_ms" | "rate"; // rate: 0..1, higher is better

export interface MetricSpec {
  id: string;
  kind: MetricKind;
  /** latency: median must be <= target for full marks. rate: value >= target. */
  target: number;
  /** contribution to the 0–100 total; weights sum to 1 */
  weight: number;
  /** fixed sample count for this workload */
  samples: number;
  description: string;
}

export const METRICS: MetricSpec[] = [
  {
    id: "determinism",
    kind: "rate",
    target: 1.0,
    weight: 0.2,
    samples: 5,
    description:
      "N identical golden-path runs (create → exec → file read → delete) must produce identical verdicts. Any divergence scores 0 — flakiness is disqualifying, not averaged away.",
  },
  {
    id: "spawn_cold_ms",
    kind: "latency_ms",
    target: 2000,
    weight: 0.15,
    samples: 5,
    description: "create()+waitRunning median, fresh sandboxes (the e2b headline number).",
  },
  {
    id: "fork_warm_ms",
    kind: "latency_ms",
    target: 1000,
    weight: 0.1,
    samples: 5,
    description: "fork() median from a running sandbox (CoW snapshot fast path).",
  },
  {
    id: "exec_roundtrip_ms",
    kind: "latency_ms",
    target: 150,
    weight: 0.1,
    samples: 20,
    description: "exec(['true']) median on a warm sandbox — vsock + agent overhead.",
  },
  {
    id: "file_read_1mb_ms",
    kind: "latency_ms",
    target: 500,
    weight: 0.05,
    samples: 5,
    description: "files.read() of a 1 MiB file written in-VM, median.",
  },
  {
    id: "snapshot_ms",
    kind: "latency_ms",
    target: 5000,
    weight: 0.05,
    samples: 3,
    description: "snapshot() median on a warm sandbox.",
  },
  {
    id: "stop_start_ms",
    kind: "latency_ms",
    target: 4000,
    weight: 0.1,
    samples: 3,
    description: "stop(wait) + start(wait) round trip median — the pause/resume story.",
  },
  {
    id: "burst_success",
    kind: "rate",
    target: 1.0,
    weight: 0.15,
    samples: 10,
    description: "10 concurrent create()s: fraction that reach running and clean up. Scheduler + capacity behavior under a thundering herd.",
  },
  {
    id: "burst_p95_ms",
    kind: "latency_ms",
    target: 6000,
    weight: 0.1,
    samples: 10,
    description: "p95 spawn latency inside the 10-wide burst — fairness under contention.",
  },
];

// Sanity: weights must sum to 1 (checked at import time — a spec that lies
// about its own arithmetic scores nothing).
const sum = METRICS.reduce((a, m) => a + m.weight, 0);
if (Math.abs(sum - 1) > 1e-9) throw new Error(`spec weights sum to ${sum}, expected 1`);
