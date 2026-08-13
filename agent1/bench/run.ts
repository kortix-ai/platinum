#!/usr/bin/env bun
// PlatinumBench runner. Output is a capacity profile (tails + knee + recovery),
// never a 0–100 score. See BENCHMARK.md.
//
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer liveness
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer l1 [--samples 8] [--hold 12]
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer chaos --case host-agent-kill
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer chaos --case vm-cgroup-oom [--target-index 0]
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer chaos --case s3-outage [--target-index 0]
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer chaos --case postgres-outage
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer chaos --case postgres-failover
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer durability
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer physical-host-loss
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer watchdog
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer postgres-pitr
//   PT_TOKEN=… bun agent1/bench/run.ts --lane agent1 --layer warm-migration [--source-index 0]
//
// PT_TOKEN is a lane API token (admin token works). PT_API_URL overrides the lane URL.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PlatinumProvider } from "./provider.ts";
import { liveness } from "./liveness.ts";
import { runLayer1 } from "./layer1.ts";

const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const LANES: Record<string, string> = {
  agent1: "https://agent1-api.platinum.dev",
  dev: "https://api-dev.platinum.dev",
  local: process.env.PT_API_URL ?? "http://127.0.0.1:3000",
};

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const lane = arg("lane") ?? "agent1";
const layer = arg("layer") ?? "liveness";
const api = process.env.PT_API_URL ?? LANES[lane];
if (!api) { console.error(`unknown lane ${lane}`); process.exit(2); }
if (!process.env.PT_TOKEN) { console.error("PT_TOKEN required (lane API token)"); process.exit(2); }

const p = new PlatinumProvider(api, process.env.PT_TOKEN);
const outDir = join(ROOT, "reports", "agent1", "bench");
mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const write = (name: string, obj: unknown) => { const f = join(outDir, `${stamp}-${name}.json`); writeFileSync(f, JSON.stringify(obj, null, 2)); console.error(`\n→ ${f}`); return f; };

if (layer === "liveness") {
  const r = await liveness(p);
  console.log(`liveness: ${r.ok ? "PASS" : "FAIL"} — ${r.detail}`);
  process.exit(r.ok ? 0 : 1);
} else if (layer === "l1" || layer === "l1-performance") {
  const rep = await runLayer1(p, lane, {
    samples: Number(arg("samples") ?? 8),
    holdSec: Number(arg("hold") ?? 12),
    sloP99Ms: Number(arg("slo") ?? 5000),
    recoveryTimeoutSec: Number(arg("recovery-timeout") ?? 120),
  });
  write("l1", rep);
  console.log(`\nL1 capacity profile — ${lane}`);
  console.log(`  cold_spawn p50/p99/max: ${rep.profiles.cold_spawn_ms.p50}/${rep.profiles.cold_spawn_ms.p99}/${rep.profiles.cold_spawn_ms.max} ms`);
  console.log(`  exec_rtt   p50/p99/max: ${rep.profiles.exec_rtt_ms.p50}/${rep.profiles.exec_rtt_ms.p99}/${rep.profiles.exec_rtt_ms.max} ms`);
  console.log(`  fork       p50/p99/max: ${rep.profiles.fork_ms.p50}/${rep.profiles.fork_ms.p99}/${rep.profiles.fork_ms.max} ms`);
  console.log(`  SCALE KNEE: ${rep.scale.kneeRate ? rep.scale.kneeRate + " creates/sec" : "not reached in ramp"}`);
  console.log(`  RECOVERY: ${rep.recovery.recovered ? `${rep.recovery.rtoSec}s to sustained baseline` : `NOT PROVEN${"reason" in rep.recovery ? ` (${rep.recovery.reason})` : ` within ${rep.recovery.timeoutSec}s`}`}`);
  console.log(`  request failures: ${Object.entries(rep.requestFailures).map(([kind, count]) => `${kind}:${count}`).join(", ") || "none"}`);
  console.log(`  leaked sandboxes: ${rep.leaked === 0 ? "0 (clean)" : rep.leaked + " reaped"}`);
} else if (layer === "chaos") {
  const chaosCase = arg("case") ?? "host-agent-kill";
  if (chaosCase === "disk-pressure") {
    const { runDiskPressure } = await import("./diskPressure.ts");
    const rep = await runDiskPressure(p, lane, api, process.env.PT_TOKEN);
    write("disk-pressure", rep);
    console.log(`\nL3 chaos — ${rep.case}: detection=${rep.detectionSec ?? "unbounded"}s refusal=${rep.refusalStatus ?? "none"}/${rep.refusalCode ?? "unknown"} existing-guest=${rep.existingGuestReachable ? "HELD" : "FAILED"} recovery=${rep.recoverySec ?? "unbounded"}s invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
    process.exit(rep.invariantHeld ? 0 : 1);
  }
  if (chaosCase === "vm-cgroup-oom") {
    const { runOomContainment } = await import("./oomContainment.ts");
    const rep = await runOomContainment(
      p,
      lane,
      api,
      process.env.PT_TOKEN,
      Number(arg("target-index") ?? 0),
    );
    write("vm-cgroup-oom", rep);
    console.log(`\nL3 chaos — ${rep.case}: oom-group=${rep.scopeOomGroup ?? "unproven"} oom-kill-delta=${rep.oomKillDelta ?? "unproven"} allocator→OOM=${rep.allocatorToOomSec ?? "unbounded"}s OOM→state=${rep.oomToTerminalStateSec ?? "unbounded"}s victim-RTO=${rep.victimConvergenceSec ?? "unbounded"}s/${rep.victimConvergenceBoundSec}s neighbour-failures=${rep.neighbourProbeFailures}/${rep.neighbourProbeAttempts} agent=${rep.hostAgentSurvived ? "SURVIVED" : "FAILED"} recovery=${rep.recoverySec ?? "unbounded"}s invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
    process.exit(rep.invariantHeld ? 0 : 1);
  }
  if (chaosCase === "s3-outage") {
    const { runS3Outage } = await import("./s3Outage.ts");
    const rep = await runS3Outage(p, lane, api, process.env.PT_TOKEN, Number(arg("target-index") ?? 0));
    write("s3-outage", rep);
    console.log(`\nL3 chaos — ${rep.case}: detection=${rep.faultDetectedSec ?? "unbounded"}s archive-failure=${rep.archiveFailureSec ?? "unbounded"}s/${rep.archiveFailureClass ?? "unknown"} retries=${rep.archiveAttemptsObserved ?? "unproven"}/${rep.archiveMaxAttempts ?? "unknown"} retry-execution=${rep.retryExecutionHeld ? "HELD" : "FAILED"} heartbeat=${rep.hostHeartbeatHeld ? "HELD" : "FAILED"} neighbour-failures=${rep.neighbourProbeFailures}/${rep.neighbourProbeAttempts} local-data=${rep.localDataHeldDuringOutage ? "HELD" : "FAILED"} recovery=${rep.recoverySec ?? "unbounded"}s restored-marker=${rep.restoredMarkerHeld ? "HELD" : "FAILED"} invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
    process.exit(rep.invariantHeld ? 0 : 1);
  }
  if (chaosCase === "postgres-outage") {
    const { runPostgresOutage } = await import("./postgresOutage.ts");
    const rep = await runPostgresOutage(p, lane, api, process.env.PT_TOKEN);
    write("postgres-outage", rep);
    console.log(`\nL3 chaos — ${rep.case}: alert=${rep.alertDbUnreachableHeld ? "HELD" : "FAILED"}/${rep.alertDetectionSec ?? "unbounded"}s create-refusal=${rep.gracefulCreateRefusalHeld ? "HELD" : "FAILED"} successful=${rep.successfulCreatesDuringFault} phantom=${rep.phantomSandboxesAfterRecovery} recovery=${rep.recoverySec ?? "unbounded"}s marker=${rep.existingGuestMarkerHeld ? "HELD" : "FAILED"} liveness=${rep.postRecoveryLivenessHeld ? "HELD" : "FAILED"} invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
    process.exit(rep.invariantHeld ? 0 : 1);
  }
  if (chaosCase === "postgres-failover") {
    const { runPostgresFailover } = await import("./postgresFailover.ts");
    const rep = await runPostgresFailover(p, lane, api, process.env.PT_TOKEN);
    write("postgres-failover", rep);
    console.log(`\nL3 chaos — ${rep.case}: managed-HA=${rep.managedHa ? "PRESENT" : "ABSENT"} fault=${rep.faultInjected ? "INJECTED" : "REFUSED"} backend-change=${rep.backendChanged ? "HELD" : "UNPROVEN"} outages=${rep.publicOutageWindows} settle=${rep.settlementHeld ? "HELD" : "UNPROVEN"} initial-RTO=${rep.initialRecoverySec ?? "unproven"}s final-RTO=${rep.rtoSec ?? "unproven"}s RPO=${rep.rpoSec ?? "unproven"}s lost=${rep.lostSuccessfulMutations ?? "unproven"} ambiguous=${rep.ambiguousMutations ?? "unproven"} pool=${rep.connectionPoolRecovered ? "RECOVERED" : "FAILED"} invariant=${rep.invariantHeld ? "HELD" : "UNPROVEN"}`);
    process.exit(rep.invariantHeld ? 0 : 1);
  }
  const { runChaos } = await import("./chaos.ts");
  const rep = await runChaos(p, lane, { case: chaosCase, rate: Number(arg("rate") ?? 2), durationSec: Number(arg("duration") ?? 120) });
  write("chaos", rep);
  console.log(`\nL3 chaos — ${rep.case}: recovery=${rep.recoverySec}s requests_failed_during=${rep.failedDuring} invariant(zero-lost)=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
  process.exit(rep.invariantHeld ? 0 : 1);
} else if (layer === "durability") {
  const { runDurability } = await import("./durability.ts");
  const rep = await runDurability(p, lane, api, process.env.PT_TOKEN);
  write("durability", rep);
  console.log(`\nL3 durability — ${rep.case}: backup=${rep.backupSec}s detection=${rep.detectionSec}s RTO=${rep.rtoSec}s RPO=${rep.rpoSec}s signed-marker=${rep.signedMarkerVerified ? "VERIFIED" : "FAILED"} invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
  process.exit(rep.invariantHeld ? 0 : 1);
} else if (layer === "physical-host-loss") {
  const { runPhysicalHostLoss } = await import("./durability.ts");
  const rep = await runPhysicalHostLoss(p, lane, api, process.env.PT_TOKEN);
  write("physical-host-loss", rep);
  console.log(`\nL3 durability — ${rep.case}: backup=${rep.backupSec}s detection=${rep.detectionSec}s RTO=${rep.rtoSec}s RPO=${rep.rpoSec}s survivor=${rep.restoredOnSurvivor ? "YES" : "NO"} signed-marker=${rep.signedMarkerVerified ? "VERIFIED" : "FAILED"} invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
  process.exit(rep.invariantHeld ? 0 : 1);
} else if (layer === "watchdog") {
  const { runWatchdog } = await import("./watchdog.ts");
  const rep = await runWatchdog(p, lane, api);
  write("watchdog", rep);
  console.log(`\nL3 chaos — ${rep.case}: configured=${rep.watchdogConfiguredSec}s self-healed=${rep.selfHealed ? "YES" : "NO"} RTO=${rep.rtoSec ?? "unbounded"}s liveness=${rep.livenessHeld ? "HELD" : "FAILED"} invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
  process.exit(rep.invariantHeld ? 0 : 1);
} else if (layer === "postgres-pitr") {
  const { runPostgresPitr } = await import("./postgresPitr.ts");
  const rep = await runPostgresPitr(lane);
  write("postgres-pitr", rep);
  console.log(`\nL3 durability — ${rep.case}: base-backup=${rep.baseBackupSec}s archive-lag=${rep.archiveLagSec}s RTO=${rep.rtoSec}s RPO=${rep.rpoSec}s pre-target=${rep.preTargetMarkerVerified ? "VERIFIED" : "FAILED"} post-target=${rep.postTargetMarkerExcluded ? "EXCLUDED" : "PRESENT"} invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
  process.exit(rep.invariantHeld ? 0 : 1);
} else if (layer === "warm-migration") {
  const { runWarmMigration } = await import("./warmMigration.ts");
  const rep = await runWarmMigration(p, lane, api, process.env.PT_TOKEN, Number(arg("source-index") ?? 0));
  write("warm-migration", rep);
  console.log(`\nL3 planned operation — ${rep.case}: source=${rep.sourceHostId ?? "unproven"} target=${rep.targetHostId ?? "unproven"} migration=${rep.migrationSec ?? "unbounded"}s exec-downtime=${rep.execDowntimeSec ?? "unbounded"}s/${rep.execDowntimeBoundSec}s probes=${rep.probeFailures}/${rep.probeAttempts} neighbour=${rep.neighbourProbeFailures}/${rep.neighbourProbeAttempts} marker=${rep.markerHeld ? "HELD" : "FAILED"} invariant=${rep.invariantHeld ? "HELD" : "VIOLATED"}`);
  process.exit(rep.invariantHeld ? 0 : 1);
} else {
  console.error(`unknown layer ${layer} (liveness|l1|chaos|durability|physical-host-loss|watchdog|postgres-pitr|warm-migration)`); process.exit(2);
}
