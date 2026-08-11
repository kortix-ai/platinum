// Layer 1 — Performance. Two parts:
//   (a) Latency profiles: cold spawn / exec / fork / snapshot / stop-start / file I/O
//       as FULL distributions (p50/p99/p99.9/max), each sampled N times.
//   (b) Scale ramp: open-loop create-to-ready at increasing arrival rates until
//       the knee (p99 crosses SLO or errors climb), then past it.
// Output is a capacity profile — tails + knee — never a 0–100 score.

import { Hist, line } from "./hdr.ts";
import type { Provider } from "./provider.ts";
import { Fleet, ops } from "./workload.ts";
import { ramp } from "./driver.ts";

export interface Layer1Report {
  layer: "L1-performance";
  provider: string;
  lane: string;
  startedAt: string;
  profiles: Record<string, ReturnType<Hist["summary"]>>;
  scale: { rates: number[]; kneeRate: number | null; stages: Array<{ rate: number; goodput: number; p50: number; p99: number; p999: number; max: number; errors: number; errorKinds: Record<string, number>; maxInflight: number }> };
  requestFailures: Record<string, number>;
  leaked: number;
}

async function measure(n: number, fn: () => Promise<number>): Promise<Hist> {
  const h = new Hist();
  for (let i = 0; i < n; i++) {
    try { h.record(await fn()); } catch { h.recordError(); }
  }
  return h;
}
const now = () => performance.now();

export async function runLayer1(p: Provider, lane: string, opts: { samples?: number; rampRates?: number[]; holdSec?: number; sloP99Ms?: number }): Promise<Layer1Report> {
  const fleet = new Fleet(p);
  const N = opts.samples ?? 8;
  const profiles: Record<string, ReturnType<Hist["summary"]>> = {};
  const log = (s: string) => console.error(s);

  // Warm one sandbox so template build / image pull is paid once, out of band.
  log("warmup (pays template build once)…");
  const warm = fleet.track(await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 600_000 }));

  // (a) latency profiles
  log(`profiling latency (${N} samples each)…`);
  const cold = await measure(N, async () => {
    const t = now(); const id = fleet.track(await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 120_000 }));
    const dt = now() - t; p.destroy(id).catch(() => {}); fleet.untrack(id); return dt;
  });
  profiles.cold_spawn_ms = cold.summary(); log(line("cold_spawn", cold));

  const exec = await measure(N * 4, async () => { const t = now(); await p.exec(warm, ["true"]); return now() - t; });
  profiles.exec_rtt_ms = exec.summary(); log(line("exec_rtt", exec));

  const fork = await measure(N, async () => {
    const t = now(); const f = await p.fork(warm); const dt = now() - t;
    if (f) { fleet.track(f); p.destroy(f).catch(() => {}); fleet.untrack(f); } return dt;
  });
  profiles.fork_ms = fork.summary(); log(line("fork", fork));

  const snap = await measure(Math.max(3, N / 2), async () => { const t = now(); await p.snapshot(warm); return now() - t; });
  profiles.snapshot_ms = snap.summary(); log(line("snapshot", snap));

  await p.exec(warm, ["sh", "-c", "dd if=/dev/zero of=/tmp/1mb bs=1024 count=1024 2>/dev/null"]).catch(() => {});
  const io = await measure(N, async () => { const t = now(); await p.exec(warm, ["sh", "-c", "cat /tmp/1mb >/dev/null"]); return now() - t; });
  profiles.file_read_1mb_ms = io.summary(); log(line("file_read_1mb", io));

  const ss = await measure(Math.max(3, N / 2), async () => { const t = now(); await p.stopStart(warm); return now() - t; });
  profiles.stop_start_ms = ss.summary(); log(line("stop_start", ss));

  await p.destroy(warm).catch(() => {}); fleet.untrack(warm);

  // (b) scale ramp — open-loop create-to-ready, find the knee
  const rates = opts.rampRates ?? [1, 2, 4, 8, 12, 16, 24, 32];
  const sloP99 = opts.sloP99Ms ?? 5000;
  log(`\nscale ramp (create→ready, open-loop, SLO p99<${sloP99}ms):`);
  const o = ops(fleet);
  const { stages, kneeRate } = await ramp({
    rates, holdSec: opts.holdSec ?? 12, op: o.createReady(), sloP99Ms: sloP99, maxErrorRate: 0.1,
    onStage: (s) => {
      const kinds = Object.entries(s.errorKinds).map(([kind, count]) => `${kind}:${count}`).join(",") || "none";
      log(`  ${String(s.rate).padStart(3)}/s → goodput=${String(s.goodput).padStart(6)}/s p50=${String(s.lat.p50).padStart(7)}ms p99=${String(s.lat.p99).padStart(8)}ms max=${String(s.lat.max).padStart(8)}ms err=${s.errors} [${kinds}] inflight=${s.maxInflight}`);
    },
  });

  const leaked = await fleet.reap();
  return {
    layer: "L1-performance", provider: p.name, lane, startedAt: new Date().toISOString(),
    profiles,
    scale: {
      rates, kneeRate,
      stages: stages.map((s) => ({ rate: s.rate, goodput: s.goodput, p50: s.lat.p50, p99: s.lat.p99, p999: s.lat.p999, max: s.lat.max, errors: s.errors, errorKinds: s.errorKinds, maxInflight: s.maxInflight })),
    },
    requestFailures: p.failureCensus?.() ?? {},
    leaked,
  };
}
