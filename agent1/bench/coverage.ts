#!/usr/bin/env bun
// Coverage matrix — every flow that matters to Platinum, and what probes it.
//
//   bun agent1/bench/coverage.ts        # print coverage report + missing list
//
// Statuses:
//   bench     — measured by run.ts (scored)
//   verify    — covered by a verify/ or infra/ script (pass/fail, lane-runnable)
//   partial   — some cases covered, known gaps in the notes
//   missing   — no automated probe exists; harness backlog
//
// The bar is 100% at `bench`/`verify` with limits ("make it fail") cases per
// area. The harness expands probes cycle by cycle; entries move up only with
// a merged CR that adds the probe, never by editing the status alone.

export type Status = "bench" | "verify" | "partial" | "missing";
export interface Flow { area: string; flow: string; status: Status; probe?: string; notes?: string }

export const FLOWS: Flow[] = [
  // ── sandbox lifecycle ──
  { area: "lifecycle", flow: "create → running (cold)", status: "bench", probe: "bench:spawn_cold_ms" },
  { area: "lifecycle", flow: "exec roundtrip", status: "bench", probe: "bench:exec_roundtrip_ms" },
  { area: "lifecycle", flow: "runCode python/node/bash", status: "partial", probe: "verify/e2e-30.sh", notes: "per-lang determinism not scored" },
  { area: "lifecycle", flow: "stop/start (waited)", status: "bench", probe: "bench:stop_start_ms", notes: "2026-08-12: REST query wait contract locked; live L1 4/4 green" },
  { area: "lifecycle", flow: "pause/resume aliases", status: "verify", probe: "verify/lifecycle-resize-e2e.sh", notes: "BENCH_VERSION 26 repeat-five requires bounded alias transitions, persistent-byte fidelity, authoritative topology, and capacity reconciliation" },
  { area: "lifecycle", flow: "delete + capacity release", status: "verify", probe: "verify/e2e-deep.sh", notes: "capacity-leak checks" },
  { area: "lifecycle", flow: "auto-stop/auto-archive/auto-delete (ephemeral TTLs)", status: "verify", probe: "verify/auto-lifecycle-e2e.sh", notes: "BENCH_VERSION 25 advances only a real verifier sandbox's policy clocks and requires stop/archive/delete convergence, S3 archive completion, capacity reconciliation, command quiescence, and zero live leak" },
  { area: "lifecycle", flow: "resize cpu/ram/disk", status: "verify", probe: "verify/lifecycle-resize-e2e.sh", notes: "BENCH_VERSION 26 grows cpu/ram/disk, shrinks cpu/ram, cleanly refuses disk shrink, and checks guest/row/capacity truth" },
  // ── state & storage ──
  { area: "state", flow: "fork (warm CoW)", status: "bench", probe: "bench:fork_warm_ms + verify/e2e-deep.sh persistent-byte/isolation guard", notes: "disk-only one-shot fork excludes guest tmpfs" },
  { area: "state", flow: "snapshot", status: "bench", probe: "bench:snapshot_ms + verify/e2e-deep.sh persistent rollback guard", notes: "disk-only snapshot excludes guest tmpfs" },
  { area: "state", flow: "clone from snapshot", status: "verify", probe: "verify/clone-snapshot-e2e.sh", notes: "BENCH_VERSION 27 repeat-five requires explicit snapshot lineage, snapshot-time persistent bytes, post-snapshot exclusion, parent/child divergence, authoritative placement/identity/shape, capacity truth, bounded readiness, and clean teardown" },
  { area: "state", flow: "backup → host-loss restore", status: "bench", probe: "bench:physical-host-loss c1-physical-host-loss", notes: "real Elastic Metal power-off → automatic survivor restore with signed byte-fidelity + RTO/RPO" },
  { area: "state", flow: "snapshot signature verification", status: "partial", probe: "apps/api snapshotSig tests", notes: "no live tamper probe" },
  { area: "state", flow: "volumes create/attach/mount/detach", status: "partial", probe: "verify/p1 waves", notes: "single-attach contract; no failure-mode probe" },
  { area: "state", flow: "CAS archive/restore + GC", status: "verify", probe: "verify/cas-stress.sh", notes: "BENCH_VERSION 10 repeat-five held 191 supported assertions; S3 outage remains a missing process-scoped fault" },
  // ── files ──
  { area: "files", flow: "read (whole)", status: "bench", probe: "bench:file_read_1mb_ms" },
  { area: "files", flow: "readRange paging", status: "verify", probe: "verify/files-streaming-e2e.sh", notes: "BENCH_VERSION 23 repeat-five requires exact first/cross-boundary/short-EOF pages and authoritative range headers" },
  { area: "files", flow: "write/upload", status: "verify", probe: "verify/e2e-30.sh" },
  { area: "files", flow: "watch (SSE) ready/change", status: "verify", probe: "verify/files-streaming-e2e.sh", notes: "BENCH_VERSION 23 repeat-five requires ready-before-mutation, heartbeat, and exact change path" },
  { area: "files", flow: "path traversal defense", status: "verify", probe: "verify/e2e-deep.sh" },
  // ── templates ──
  { area: "templates", flow: "named template create", status: "verify", probe: "verify/e2e-30.sh" },
  { area: "templates", flow: "inline declarative image (dedupe to inline-<hash>)", status: "bench", probe: "bench warmup + all creates" },
  { area: "templates", flow: "template-from-docker build", status: "verify", probe: "infra/_loadtest_templates.sh" },
  { area: "templates", flow: "seed-baker warm snapshots per host", status: "partial", notes: "no direct warm-hit-rate probe" },
  // ── scale & scheduling (make it fail) ──
  { area: "scale", flow: "burst spawn (10x concurrent)", status: "bench", probe: "bench:burst_success/burst_p95_ms" },
  { area: "scale", flow: "saturation to first refusal + graceful 503 + sustained recovery", status: "bench", probe: "bench:L1 scale ramp + recovery RTO", notes: "BENCH_VERSION 3; XFS champion recovered sustained 16/s in 15.2–15.4s across three runs" },
  { area: "scale", flow: "CPU overcommit ceiling + real-CPU failsafe", status: "verify", probe: "verify/perf-overcommit.sh" },
  { area: "scale", flow: "noisy-neighbor fairness", status: "verify", probe: "verify/perf-fairness.sh, stress-and-isolation.sh", notes: "BENCH_VERSION 9 repeat-five held CPU-victim inflation 0.94–1.07x; deterministic guest OOM injection remains unproven" },
  { area: "scale", flow: "VM cgroup OOM containment", status: "partial", probe: "bench:chaos vm-cgroup-oom", notes: "BENCH_VERSION 21 splits allocator-to-OOM from OOM-to-state under the unchanged 30s gate; current champion lacks atomic memory.oom.group, while live causal samples show allocator pressure dominates the observed RTO" },
  { area: "scale", flow: "disk-fill during spawn (guardrail)", status: "bench", probe: "bench:chaos disk-pressure", notes: "BENCH_VERSION 16 deterministically pressures one host, requires explicit disk-pressure cordon + clean 503, preserves an existing guest, and proves same-host recovery" },
  { area: "scale", flow: "scheduler region routing", status: "partial", probe: "regions tests", notes: "no live cross-region probe" },
  // ── reliability (make it fail) ──
  { area: "reliability", flow: "zero-downtime blue-green deploy", status: "verify", probe: "infra/zdt-probe + cp-swap gate" },
  { area: "reliability", flow: "host drain → cold-migrate", status: "verify", probe: "infra/drain-seamless-test.sh" },
  { area: "reliability", flow: "warm stateful cross-host migration", status: "bench", probe: "bench:warm-migration", notes: "BENCH_VERSION 24 requires exact target placement, persistent bytes, zero neighbour loss, cleanup, and public exec recovery within 60s in both directions" },
  { area: "reliability", flow: "CP wedge → watchdog restart", status: "bench", probe: "bench:watchdog SIGSTOP → application-supervised replacement + public liveness RTO", notes: "BENCH_VERSION 7; independent delayed rescue fails closed and prevents a wedged lane" },
  { area: "reliability", flow: "host-agent crash → VMs survive (KillMode=process)", status: "verify", probe: "zdt-probe + verify/cas-stress.sh + verify/stability-e2e.sh", notes: "BENCH_VERSION 14 routes restarts to every actual placement host and concurrently requires all guests to recover within 30s measured from fault initiation" },
  { area: "reliability", flow: "reconciler drift healing (phantom-running reap)", status: "verify", probe: "verify/e2e-deep.sh orphan invariants" },
  { area: "reliability", flow: "DB unreachable → honest alerts + recovery", status: "bench", probe: "bench:chaos postgres-outage", notes: "BENCH_VERSION 31 faults only agent1 PostgreSQL behind an independent rollback timer and scores alert honesty, graceful refusal, phantom state, marker fidelity, and recovery RTO" },
  { area: "reliability", flow: "DB primary → standby failover", status: "partial", probe: "bench:chaos postgres-failover", notes: "BENCH_VERSION 32 fails closed before faulting unless a distinct synchronous standby, replication slot, and supported HA controller exist; current agent1 has no standby or controller, so fenced promotion, under-load RTO/RPO, pool recovery, and mutation fidelity remain unproven" },
  { area: "reliability", flow: "S3 outage during archive/restore", status: "bench", probe: "bench:chaos s3-outage", notes: "BENCH_VERSION 22 process-scopes the fault to one host-agent endpoint; every configured archive retry, CP heartbeat, neighbour service, local-byte survival, capability recovery, and archive→restore fidelity are required" },
  { area: "reliability", flow: "PG point-in-time restore", status: "bench", probe: "bench:postgres-pitr named restore point", notes: "BENCH_VERSION 15 restores into a disposable second cluster and requires pre-target retention plus post-target exclusion" },
  // ── isolation & security ──
  { area: "isolation", flow: "cross-org access denial", status: "verify", probe: "verify/e2e-deep.sh, qa-adversarial" },
  { area: "isolation", flow: "L2 anti-spoof enforce", status: "verify", probe: "infra/verify-l2-isolation.sh" },
  { area: "isolation", flow: "egress policy + org-secret injection (guest never holds secret)", status: "verify", probe: "verify/secrets-live-e2e.sh" },
  { area: "isolation", flow: "preview URL HMAC tokens", status: "verify", probe: "edge previewToken tests, stress-and-isolation.sh", notes: "BENCH_VERSION 9 repeat-five held bad-token and post-unexpose rejection" },
  { area: "isolation", flow: "rate limits (preauth/spawn/org-mut)", status: "verify", probe: "verify/rate-limit-e2e.sh", notes: "BENCH_VERSION 30 locks active pre-auth refusal plus spawn/org-mut isolation, concurrent health, and cleanup repeat-five on the deployed agent1 lane" },
  // ── compat (the competitor bar) ──
  { area: "compat", flow: "e2b SDK real-client suite", status: "verify", probe: "verify/compat/run.sh" },
  { area: "compat", flow: "Daytona SDK real-client suite", status: "verify", probe: "verify/compat/run.sh" },
  { area: "compat", flow: "SDK parity ts/py", status: "verify", probe: "verify/sdk-parity.sh" },
  { area: "compat", flow: "MCP over HTTP + OAuth provider", status: "partial", probe: "unit tests", notes: "no live agent-flow probe" },
  // ── product surface ──
  { area: "surface", flow: "auth (passkey/oauth) + signup modes", status: "partial", probe: "qa agent flowcheck", notes: "not lane-parameterized" },
  { area: "surface", flow: "billing/credits idempotency under retry", status: "partial", probe: "int tests + idempotency index", notes: "no live double-apply probe" },
  { area: "surface", flow: "webhooks delivery + retry", status: "verify", probe: "verify/webhook-retry-e2e.sh", notes: "BENCH_VERSION 28 repeat-five requires a real lifecycle event, public HTTPS delivery, persisted first 503, bounded automatic retry, stable delivery identity, valid HMAC and payload fidelity, and clean teardown" },
  { area: "surface", flow: "admin/provider provision-host endpoint", status: "partial", notes: "501 dashboard path; script path exercised manually" },
  { area: "surface", flow: "status page SLI honesty (anti sea-of-green)", status: "partial", probe: "status_samples", notes: "no induced-incident assertion" },
];

if (import.meta.main) {
  const by = (s: Status) => FLOWS.filter((f) => f.status === s);
  const covered = by("bench").length + by("verify").length;
  const pct = Math.round((covered / FLOWS.length) * 100);
  console.log(`PlatinumBench coverage: ${covered}/${FLOWS.length} flows probed (${pct}%) — bench ${by("bench").length}, verify ${by("verify").length}, partial ${by("partial").length}, missing ${by("missing").length}\n`);
  for (const s of ["missing", "partial"] as const) {
    console.log(`${s.toUpperCase()}:`);
    for (const f of by(s)) console.log(`  - [${f.area}] ${f.flow}${f.notes ? ` — ${f.notes}` : ""}`);
    console.log();
  }
}
