#!/usr/bin/env bun
// PlatinumBench — deterministic benchmark/eval of a Platinum lane against THE
// BAR defined in spec.ts. Produces a 0–100 scorecard the continual harness
// treats as its ground-truth progress signal.
//
//   PT_TOKEN=… bun agentenv/bench/bench.ts --lane agent1
//   … --json out.json          # also written to reports/agent-env/bench/ always
//   … --gate                   # exit 1 on regression vs agentenv/bench/baseline.json
//   … --save-baseline          # stamp the current scorecard as the baseline
//
// Requires a lane API token in PT_TOKEN (a tenant key, not the admin token).
// Every sandbox this run creates is tagged bench-<runid> and deleted in a
// finally block — a bench that leaks capacity is itself a failed bench.

import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execSync } from "node:child_process";
import { Platinum } from "../../packages/sdk-ts/src/index.ts";
import { BENCH_VERSION, METRICS, TEMPLATE, REGION, BENCH_IMAGE, type MetricSpec } from "./spec.ts";

const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");

const LANES: Record<string, string> = {
  agent1: "https://api-agent1.platinum.dev",
  dev: "https://api-dev.platinum.dev",
  staging: "https://api-staging.platinum.dev",
  local: process.env.PT_API_URL ?? "http://127.0.0.1:3000",
};

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const flag = (n: string) => args.includes(`--${n}`);
const laneName = opt("lane");
if (!laneName || !LANES[laneName]) {
  console.error(`usage: PT_TOKEN=… bun agentenv/bench/bench.ts --lane <${Object.keys(LANES).join("|")}> [--json out] [--gate] [--save-baseline]`);
  process.exit(2);
}
if (!process.env.PT_TOKEN) { console.error("PT_TOKEN is required (lane tenant API key)"); process.exit(2); }

const pt = new Platinum({ url: LANES[laneName!], token: process.env.PT_TOKEN });
const runId = `bench-${Date.now().toString(36)}`;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p95 = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]; };

type Sample = { ms?: number; ok: boolean; note?: string };
const values: Record<string, { value: number; samples: Sample[] }> = {};
const created: Array<{ delete(): Promise<void> }> = [];

const spec = (id: string): MetricSpec => METRICS.find((m) => m.id === id)!;
// Metric isolation: one failing workload must not shadow the metrics after it
// (a v1.0.0 run lost burst entirely because stop/start threw first). The
// failure is recorded as that metric's own zero-scored sample and the run
// continues; `fatal` is reserved for failures outside any metric.
const attempt = async (ids: string[], fn: () => Promise<void>) => {
  try {
    await fn();
  } catch (e: any) {
    const note = String(e?.code ?? e?.message ?? e);
    for (const id of ids) if (!values[id]) values[id] = { value: Number.POSITIVE_INFINITY, samples: [{ ok: false, note }] };
    console.error(`  ✗ ${ids.join("+")} failed: ${note}`);
  }
};
const imageOrTemplate = TEMPLATE ? { template: TEMPLATE } : { image: BENCH_IMAGE };
// Transient edge failures (Cloudflare 5xx like 502/520/525, or a dropped
// socket) are NOT platform latency — retrying the create a few times keeps one
// flaky handshake from zeroing an entire bench run. The retry is logged and
// counted as a `edge_retry` sample so the flakiness stays visible, not hidden.
let edgeRetries = 0;
const isTransient = (e: any) => {
  const s = e?.status ?? 0;
  return s === 502 || s === 503 || s === 520 || s === 521 || s === 522 || s === 525 ||
    /socket|ECONNRESET|handshake|closed unexpectedly/i.test(String(e?.message ?? ""));
};
const createOne = async (label: string, waitTimeoutMs = 120_000) => {
  const t0 = performance.now();
  let lastErr: any;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const sbx = await pt.sandboxes.create(
        { ...imageOrTemplate, type: "ephemeral", name: `${runId}-${label}`, ...(REGION ? { region: REGION } : {}) } as any,
        { waitForRunning: true, waitTimeoutMs },
      );
      created.push(sbx);
      return { sbx, ms: performance.now() - t0 };
    } catch (e) {
      lastErr = e;
      if (!isTransient(e) || attempt === 4) throw e;
      edgeRetries++;
      console.error(`  edge retry ${attempt} on ${label}: ${e?.status ?? ""} ${String(e?.message ?? "").slice(0, 60)}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw lastErr;
};

// Unmeasured warmup: the first-ever run on a lane builds the inline template
// here (minutes, cache-miss); after this every measured create is a cache hit.
async function warmup() {
  const { sbx, ms } = await createOne("warmup", 600_000);
  console.log(`warmup create ${Math.round(ms)}ms (template ${TEMPLATE || "inline:" + BENCH_IMAGE.base_image} ${ms > 60_000 ? "built" : "cached"})`);
  await sbx.delete().catch(() => {});
}

// ── workloads (fixed shapes; counts come from spec.ts) ───────────────────────

async function goldenPath(): Promise<string> {
  // One golden-path run; returns a VERDICT STRING that must be identical
  // across repeats. Timings deliberately excluded — determinism is about
  // behavior, not speed.
  const { sbx } = await createOne("det");
  try {
    const r: any = await sbx.exec(["sh", "-c", "echo platinum-bench && uname -m"]);
    const out = String(r?.stdout ?? "").trim().split("\n")[0];
    const code = r?.exit_code ?? r?.exitCode ?? 0;
    await sbx.exec(["sh", "-c", "printf deterministic > /tmp/bench.txt"]);
    const bytes = await sbx.files.read("/tmp/bench.txt");
    const fileOk = new TextDecoder().decode(bytes) === "deterministic";
    return `exec=${code}/${out};file=${fileOk}`;
  } finally {
    await sbx.delete().catch(() => {});
  }
}

async function runDeterminism() {
  const n = spec("determinism").samples;
  const verdicts: string[] = [];
  for (let i = 0; i < n; i++) verdicts.push(await goldenPath().catch((e) => `error:${e?.code ?? e?.message ?? "unknown"}`));
  const allSame = new Set(verdicts).size === 1 && !verdicts[0].startsWith("error:");
  values.determinism = { value: allSame ? 1 : 0, samples: verdicts.map((v) => ({ ok: allSame, note: v })) };
}

async function runSpawnAndFriends() {
  // spawn_cold: fresh creates, sequential (concurrency is burst's job).
  const spawnSamples: Sample[] = [];
  let warm: any = null;
  for (let i = 0; i < spec("spawn_cold_ms").samples; i++) {
    const { sbx, ms } = await createOne(`cold${i}`);
    spawnSamples.push({ ms, ok: true });
    if (warm) await sbx.delete().catch(() => {});
    else warm = sbx; // keep the first one as the warm workhorse
  }
  values.spawn_cold_ms = { value: median(spawnSamples.map((s) => s.ms!)), samples: spawnSamples };

  await attempt(["exec_roundtrip_ms"], async () => {
    const execSamples: Sample[] = [];
    for (let i = 0; i < spec("exec_roundtrip_ms").samples; i++) {
      const t0 = performance.now();
      await warm.exec(["true"]);
      execSamples.push({ ms: performance.now() - t0, ok: true });
    }
    values.exec_roundtrip_ms = { value: median(execSamples.map((s) => s.ms!)), samples: execSamples };
  });

  await attempt(["file_read_1mb_ms"], async () => {
    await warm.exec(["sh", "-c", "dd if=/dev/zero of=/tmp/1mb.bin bs=1024 count=1024 2>/dev/null"]);
    const readSamples: Sample[] = [];
    for (let i = 0; i < spec("file_read_1mb_ms").samples; i++) {
      const t0 = performance.now();
      const b = await warm.files.read("/tmp/1mb.bin");
      readSamples.push({ ms: performance.now() - t0, ok: b.byteLength === 1024 * 1024 });
    }
    values.file_read_1mb_ms = { value: median(readSamples.map((s) => s.ms!)), samples: readSamples };
  });

  await attempt(["fork_warm_ms"], async () => {
    const forkSamples: Sample[] = [];
    for (let i = 0; i < spec("fork_warm_ms").samples; i++) {
      const t0 = performance.now();
      const fork: any = await warm.fork();
      forkSamples.push({ ms: performance.now() - t0, ok: true });
      const twin = pt.sandboxes.get ? await pt.sandboxes.get(fork.id ?? fork.sandbox_id) : null;
      if (twin) await (twin as any).delete?.().catch(() => {});
    }
    values.fork_warm_ms = { value: median(forkSamples.map((s) => s.ms!)), samples: forkSamples };
  });

  await attempt(["snapshot_ms"], async () => {
    const snapSamples: Sample[] = [];
    for (let i = 0; i < spec("snapshot_ms").samples; i++) {
      const t0 = performance.now();
      await warm.snapshot();
      snapSamples.push({ ms: performance.now() - t0, ok: true });
    }
    values.snapshot_ms = { value: median(snapSamples.map((s) => s.ms!)), samples: snapSamples };
  });

  await attempt(["stop_start_ms"], async () => {
    const ssSamples: Sample[] = [];
    for (let i = 0; i < spec("stop_start_ms").samples; i++) {
      const t0 = performance.now();
      await warm.stop({ waitForStopped: true, waitTimeoutMs: 120_000 });
      await warm.start({ waitForRunning: true, waitTimeoutMs: 120_000 });
      ssSamples.push({ ms: performance.now() - t0, ok: true });
    }
    values.stop_start_ms = { value: median(ssSamples.map((s) => s.ms!)), samples: ssSamples };
  });

  await warm.delete().catch(() => {});
}

async function runBurst() {
  const n = spec("burst_success").samples;
  const results = await Promise.all(
    Array.from({ length: n }, (_, i) =>
      createOne(`burst${i}`).then(
        async ({ sbx, ms }) => { await sbx.delete().catch(() => {}); return { ms, ok: true } as Sample; },
        (e) => ({ ok: false, note: String(e?.code ?? e?.message ?? e) } as Sample),
      ),
    ),
  );
  const oks = results.filter((r) => r.ok);
  values.burst_success = { value: oks.length / n, samples: results };
  values.burst_p95_ms = { value: oks.length ? p95(oks.map((r) => r.ms!)) : Number.POSITIVE_INFINITY, samples: oks };
}

// ── scoring ──────────────────────────────────────────────────────────────────

const scoreMetric = (m: MetricSpec, value: number): number => {
  if (!Number.isFinite(value)) return 0;
  if (m.kind === "rate") return Math.max(0, Math.min(1, value / m.target));
  return Math.max(0, Math.min(1, m.target / Math.max(value, 1))); // latency: at/below target = 1, degrade proportionally
};

// ── main ─────────────────────────────────────────────────────────────────────

const startedAt = new Date().toISOString();
let fatal: string | null = null;
try {
  await warmup();
  await attempt(["determinism"], runDeterminism);
  await attempt(["spawn_cold_ms"], runSpawnAndFriends);
  await attempt(["burst_success", "burst_p95_ms"], runBurst);
} catch (e: any) {
  fatal = String(e?.stack ?? e);
} finally {
  await Promise.all(created.map((s) => s.delete().catch(() => {})));
}

const sha = (() => { try { return execSync("git rev-parse --short=12 HEAD", { cwd: ROOT }).toString().trim(); } catch { return "unknown"; } })();
const metrics = METRICS.map((m) => {
  const v = values[m.id]?.value ?? Number.POSITIVE_INFINITY;
  const s = scoreMetric(m, v);
  return { id: m.id, kind: m.kind, value: Number.isFinite(v) ? Math.round(v * 100) / 100 : null, target: m.target, weight: m.weight, score: Math.round(s * 1000) / 1000, samples: values[m.id]?.samples ?? [] };
});
const total = Math.round(metrics.reduce((a, m) => a + m.score * m.weight, 0) * 1000) / 10;

const scorecard = {
  bench_version: BENCH_VERSION,
  lane: laneName,
  api: LANES[laneName!],
  template: TEMPLATE || `inline:${BENCH_IMAGE.base_image}`,
  git: sha,
  startedAt,
  finishedAt: new Date().toISOString(),
  total, // 0–100
  fatal,
  edgeRetries, // transient CF/edge 5xx retried during the run — a reliability signal, not latency
  metrics: metrics.map(({ samples, ...m }) => ({ ...m, n: samples.length })),
  detail: Object.fromEntries(metrics.map((m) => [m.id, m.samples])),
};

const outDir = join(ROOT, "reports", "agent-env", "bench");
mkdirSync(outDir, { recursive: true });
const outPath = opt("json") ?? join(outDir, `${startedAt.replace(/[:.]/g, "-")}-${laneName}.json`);
writeFileSync(outPath, JSON.stringify(scorecard, null, 2));

console.log(`\nPlatinumBench ${BENCH_VERSION} — lane ${laneName} — git ${sha}`);
for (const m of scorecard.metrics) {
  console.log(`  ${m.score >= 1 ? "✓" : m.score > 0.5 ? "~" : "✗"} ${m.id.padEnd(18)} ${String(m.value ?? "—").padStart(10)}  (target ${m.target}, weight ${m.weight}, score ${m.score})`);
}
console.log(`  TOTAL ${total}/100 → ${outPath}`);
if (fatal) console.error(`\nFATAL during run (scorecard partial):\n${fatal}`);

const baselinePath = join(ROOT, "agentenv", "bench", "baseline.json");
if (flag("save-baseline")) {
  writeFileSync(baselinePath, JSON.stringify({ bench_version: BENCH_VERSION, lane: laneName, total, metrics: scorecard.metrics, git: sha, savedAt: scorecard.finishedAt }, null, 2));
  console.log(`baseline saved → ${baselinePath}`);
}
if (flag("gate")) {
  if (!existsSync(baselinePath)) { console.error("gate: no baseline.json — run with --save-baseline first"); process.exit(2); }
  const base = JSON.parse(readFileSync(baselinePath, "utf8"));
  if (base.bench_version !== BENCH_VERSION) { console.error(`gate: baseline is bench ${base.bench_version}, this is ${BENCH_VERSION} — re-baseline`); process.exit(2); }
  const drop = base.total - total;
  const failed = scorecard.metrics.filter((m) => { const b = base.metrics.find((x: any) => x.id === m.id); return b && m.score < b.score - 0.1; });
  if (fatal || drop > 2 || failed.length) {
    console.error(`gate: REGRESSION — total ${base.total} → ${total}${failed.length ? `; degraded: ${failed.map((m) => m.id).join(", ")}` : ""}${fatal ? "; fatal error" : ""}`);
    process.exit(1);
  }
  console.log(`gate: ok (baseline ${base.total} → ${total})`);
}
process.exit(fatal ? 1 : 0);
