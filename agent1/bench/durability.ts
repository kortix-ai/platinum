// C1/F2 durability probe: capture a running sandbox to remote object storage,
// kill its VM, restore from that backup, and verify cryptographically signed
// guest bytes. This is deliberately agent1-only because it SIGKILLs a real VM.

import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type { Provider } from "./provider.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface DurabilityReport {
  benchVersion: 18;
  layer: "L3-durability";
  case: "c1-f2-backup-restore";
  lane: string;
  startedAt: string;
  sandboxId: string | null;
  sourceHostId: string | null;
  backupSec: number | null;
  detectionSec: number | null;
  rtoSec: number | null;
  rpoSec: number | null;
  restoredState: string | null;
  signedMarkerVerified: boolean;
  invariantHeld: boolean;
  notes: string[];
}

export interface PhysicalHostLossReport {
  benchVersion: 5;
  layer: "L3-durability";
  case: "c1-physical-host-loss";
  lane: string;
  startedAt: string;
  sandboxId: string | null;
  sourceHostId: string | null;
  survivorHostId: string | null;
  backupSec: number | null;
  detectionSec: number | null;
  rtoSec: number | null;
  rpoSec: number | null;
  signedMarkerVerified: boolean;
  sourcePoweredOff: boolean;
  restoredOnSurvivor: boolean;
  invariantHeld: boolean;
  sourceRecovered: boolean;
  notes: string[];
}

type DurabilityHost = {
  id: string;
  state?: string;
  public_ip?: string;
  proxy_reachable?: boolean;
};

export function resolveDurabilityFaultHost(detail: any, hosts: DurabilityHost[]): DurabilityHost {
  const hostId = detail?.host_id ?? detail?.hostId;
  if (typeof hostId !== "string" || !/^host_[A-Za-z0-9]+$/.test(hostId)) {
    throw new Error(`sandbox detail has no safe placement host id (got ${String(hostId ?? "missing")})`);
  }
  const host = hosts.find((candidate) => candidate.id === hostId);
  if (!host) throw new Error(`placement host ${hostId} is absent from authenticated agent1 inventory`);
  if (host.state !== "ready" || host.proxy_reachable !== true) {
    throw new Error(`placement host ${hostId} is not ready and proxy-reachable`);
  }
  if (!host.public_ip || !/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(host.public_ip)) {
    throw new Error(`placement host ${hostId} has no safe public IP`);
  }
  return host;
}

async function killPlacedVm(host: DurabilityHost, sandboxId: string): Promise<void> {
  const proc = Bun.spawn([
    "ssh", "-i", `${process.env.HOME}/.ssh/platinum_agent1_ed25519`,
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
    `ubuntu@${host.public_ip}`, "sudo", "bash", "-s", "--", sandboxId,
  ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(`set -euo pipefail
sandbox_id="$1"
pid=""
for exe in /proc/[0-9]*/exe; do
  test "$(basename "$(readlink "$exe" 2>/dev/null || true)")" = cloud-hypervisor || continue
  candidate="\${exe#/proc/}"
  candidate="\${candidate%/exe}"
  if tr '\\0' ' ' < "/proc/$candidate/cmdline" | grep -F -- "$sandbox_id" >/dev/null; then
    pid="$candidate"
    break
  fi
done
test -n "$pid"
kill -9 "$pid"
`);
  proc.stdin.end();
  const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  const code = await proc.exited;
  if (code !== 0) throw new Error(`VM fault injection on ${host.id} failed (${code}): ${output.trim().slice(0, 160)}`);
}

const AGENT1_PHYSICAL_HOSTS: Record<string, string> = {
  host_01KZRWCBE59HRWFZ2YQ6DCGS52: "08128ad1-cf5e-4e3c-a581-994beacefbcf",
  host_01KZSS3M1RRAT1K0E2XDVDE0GE: "4560ffb2-f731-4073-960a-ed2a38d76e10",
};

async function scalewayHostAction(serverId: string, action: "start" | "stop"): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(serverId)) throw new Error("unsafe Scaleway server id");
  const proc = Bun.spawn(["bash", "-c",
    `set -euo pipefail; ` +
    `export SCW_ACCESS_KEY="$(bash infra/env.sh get agent1 SCW_ACCESS_KEY)"; ` +
    `export SCW_SECRET_KEY="$(bash infra/env.sh get agent1 SCW_SECRET_KEY)"; ` +
    `export SCW_DEFAULT_PROJECT_ID="$(bash infra/env.sh get agent1 SCW_PROJECT_ID)"; ` +
    `export SCW_DEFAULT_ORGANIZATION_ID="$(bash infra/env.sh get agent1 SCW_ORG_ID)"; ` +
    `scw baremetal server ${action} ${serverId} zone=fr-par-2 >/dev/null`,
  ], { stdout: "pipe", stderr: "pipe" });
  const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  if (await proc.exited !== 0) throw new Error(`Scaleway ${action} failed: ${output.trim().slice(0, 200)}`);
}

async function verifyRecoveredHostNetwork(hostIp: string): Promise<void> {
  // Physical power-on is not recovery if the host advertises `ready` without
  // its persistent VM bridge. The 2026-08-12 third C1 repetition exposed that
  // exact false-green: C1 restored on the survivor, but the returned source
  // accepted the next create and failed setupTAP because pt-br0 was absent.
  if (!/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(hostIp)) throw new Error("unsafe recovered host IP");
  const proc = Bun.spawn([
    "ssh", "-i", `${process.env.HOME}/.ssh/platinum_agent1_ed25519`,
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
    `ubuntu@${hostIp}`, "ip link show pt-br0 >/dev/null && systemctl is-enabled --quiet platinum-network && systemctl is-active --quiet platinum-network",
  ], { stdout: "pipe", stderr: "pipe" });
  const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
  if (await proc.exited !== 0) throw new Error(`recovered source networking is not persistent: ${output.trim().slice(0, 200)}`);
}

export async function runPhysicalHostLoss(
  p: Provider,
  lane: string,
  api: string,
  token: string,
): Promise<PhysicalHostLossReport> {
  if (lane !== "agent1") throw new Error(`physical-host-loss harness is agent1-only (got lane=${lane})`);
  const report: PhysicalHostLossReport = {
    benchVersion: 5, layer: "L3-durability", case: "c1-physical-host-loss", lane,
    startedAt: new Date().toISOString(), sandboxId: null, sourceHostId: null,
    survivorHostId: null, backupSec: null, detectionSec: null, rtoSec: null,
    rpoSec: null, signedMarkerVerified: false, sourcePoweredOff: false,
    restoredOnSurvivor: false, invariantHeld: false,
    sourceRecovered: false,
    notes: [
      "fault scope: real Scaleway Elastic Metal power-off; recovery target is the second agent1 host",
      "RPO is the age at power-off of a timestamp synchronously persisted immediately before backup submission",
    ],
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const request = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(api + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    let data: any;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${JSON.stringify(data).slice(0, 180)}`);
    return data;
  };
  const hosts = async (): Promise<any[]> => request("GET", "/v1/admin/hosts");
  let poweredOffServerId: string | null = null;
  try {
    const beforeHosts = await hosts();
    if (beforeHosts.filter((h) => h.state === "ready" && h.proxy_reachable).length < 2) {
      throw new Error("physical-host-loss requires two ready, proxy-reachable agent1 hosts");
    }
    report.sandboxId = await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 180_000 });
    const afterCreate = await hosts();
    const source = afterCreate.find((h) =>
      (h.sandbox_count ?? 0) > (beforeHosts.find((b) => b.id === h.id)?.sandbox_count ?? 0));
    if (!source || !AGENT1_PHYSICAL_HOSTS[source.id]) throw new Error("could not identify the physical source host");
    const survivor = afterCreate.find((h) => h.id !== source.id && h.state === "ready" && h.proxy_reachable);
    if (!survivor) throw new Error("no ready survivor host after source placement");
    report.sourceHostId = source.id;
    report.survivorHostId = survivor.id;

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const marker = Buffer.from(JSON.stringify({ run: report.startedAt, nonce: randomUUID() }));
    const signature = sign(null, marker, privateKey);
    const seed = await p.exec(report.sandboxId, ["sh", "-c",
      `printf %s '${marker.toString("base64")}' | base64 -d > /root/.pt-c1-marker; ` +
      `printf %s '${signature.toString("base64")}' | base64 -d > /root/.pt-c1-marker.sig; ` +
      "date +%s%3N > /root/.pt-c1-clock; sync",
    ]);
    if (seed.code !== 0) throw new Error("failed to persist C1 signed marker");
    const backupStarted = Date.now();
    await request("POST", `/v1/sandboxes/${report.sandboxId}/backup`);
    const backupDeadline = Date.now() + 180_000;
    let backupState = "";
    while (Date.now() < backupDeadline) {
      const detail = await request("GET", `/v1/sandboxes/${report.sandboxId}`);
      backupState = detail?.backupState ?? detail?.backup_state ?? "";
      if (backupState === "completed" || backupState === "error") break;
      await sleep(1_000);
    }
    if (backupState !== "completed") throw new Error(`backup ended in ${backupState || "timeout"}`);
    report.backupSec = Math.round((Date.now() - backupStarted) / 100) / 10;

    const faultAt = Date.now();
    poweredOffServerId = AGENT1_PHYSICAL_HOSTS[source.id];
    await scalewayHostAction(poweredOffServerId, "stop");
    report.sourcePoweredOff = true;
    const deadline = faultAt + 15 * 60_000;
    let detectedAt: number | null = null;
    while (Date.now() < deadline) {
      const fleet = await hosts();
      const src = fleet.find((h) => h.id === source.id);
      if (!detectedAt && src?.state === "lost") detectedAt = Date.now();
      const detail = await request("GET", `/v1/sandboxes/${report.sandboxId}`);
      const dst = fleet.find((h) => h.id === survivor.id);
      if (detail?.state === "running" && (dst?.sandbox_count ?? 0) > (beforeHosts.find((h) => h.id === survivor.id)?.sandbox_count ?? 0)) {
        report.restoredOnSurvivor = true;
        break;
      }
      await sleep(5_000);
    }
    if (detectedAt) report.detectionSec = Math.round((detectedAt - faultAt) / 100) / 10;
    if (!report.restoredOnSurvivor) throw new Error("automatic restore did not reach running on survivor within 15 minutes");

    const read = await p.exec(report.sandboxId, ["sh", "-c",
      "base64 /root/.pt-c1-marker | tr -d '\\n'; echo; " +
      "base64 /root/.pt-c1-marker.sig | tr -d '\\n'; echo; cat /root/.pt-c1-clock",
    ]);
    if (read.code !== 0) throw new Error("restored sandbox could not read C1 evidence");
    const [markerB64, sigB64, clockRaw] = read.stdout.trim().split("\n");
    const restoredMarker = Buffer.from(markerB64 ?? "", "base64");
    report.signedMarkerVerified = restoredMarker.equals(marker) &&
      verify(null, restoredMarker, publicKey, Buffer.from(sigB64 ?? "", "base64"));
    const clock = Number(clockRaw);
    if (Number.isFinite(clock) && clock > 0 && clock <= faultAt) report.rpoSec = Math.round((faultAt - clock) / 100) / 10;
    report.rtoSec = Math.round((Date.now() - faultAt) / 100) / 10;
    report.invariantHeld = report.sourcePoweredOff && report.restoredOnSurvivor &&
      report.signedMarkerVerified && report.rpoSec !== null;
  } catch (error: any) {
    report.notes.push(`failure: ${error?.message ?? String(error)}`);
  } finally {
    if (poweredOffServerId) {
      try {
        await scalewayHostAction(poweredOffServerId, "start");
        const recoverDeadline = Date.now() + 8 * 60_000;
        let lastReadinessFailure: string | null = null;
        while (Date.now() < recoverDeadline) {
          const fleet = await hosts().catch(() => []);
          const source = fleet.find((h) => h.id === report.sourceHostId);
          if (source?.state === "ready" && source?.proxy_reachable) {
            try {
              await verifyRecoveredHostNetwork(source.public_ip ?? "");
              report.sourceRecovered = true;
            } catch (error: any) {
              lastReadinessFailure = error?.message ?? String(error);
            }
            if (report.sourceRecovered) break;
          }
          await sleep(5_000);
        }
        if (!report.sourceRecovered) {
          if (lastReadinessFailure) report.notes.push(`source readiness rejected: ${lastReadinessFailure}`);
          report.notes.push("source did not reconverge ready/proxy-reachable within 8 minutes after power-on");
          report.invariantHeld = false;
        }
      } catch (error: any) {
        report.notes.push(`source power-on failed: ${error?.message ?? String(error)}`);
        report.invariantHeld = false;
      }
    }
    if (report.sandboxId) await p.destroy(report.sandboxId).catch((error) => {
      report.notes.push(`cleanup failed: ${error?.message ?? String(error)}`);
      report.invariantHeld = false;
    });
  }
  return report;
}

export async function runDurability(
  p: Provider,
  lane: string,
  api: string,
  token: string,
): Promise<DurabilityReport> {
  if (lane !== "agent1") throw new Error(`durability harness is agent1-only (got lane=${lane})`);

  const report: DurabilityReport = {
    benchVersion: 18,
    layer: "L3-durability",
    case: "c1-f2-backup-restore",
    lane,
    startedAt: new Date().toISOString(),
    sandboxId: null,
    sourceHostId: null,
    backupSec: null,
    detectionSec: null,
    rtoSec: null,
    rpoSec: null,
    restoredState: null,
    signedMarkerVerified: false,
    invariantHeld: false,
    notes: [
      "fault scope: Cloud Hypervisor process kill on the sandbox's authenticated live placement host; remote-backup recovery is proven, whole-physical-host failover remains a separate C1 step",
      "RPO is a conservative upper bound: age at fault time of a timestamp synchronously persisted immediately before backup submission",
    ],
  };

  const request = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(api + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    let data: any;
    try { data = JSON.parse(text); } catch { data = text; }
    if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}: ${JSON.stringify(data).slice(0, 160)}`);
    return data;
  };

  const waitFor = async (states: string[], timeoutMs: number): Promise<{ state: string; detail: any }> => {
    const deadline = Date.now() + timeoutMs;
    let detail: any = {};
    while (Date.now() < deadline) {
      detail = await request("GET", `/v1/sandboxes/${report.sandboxId}`);
      if (states.includes(detail?.state)) return { state: detail.state, detail };
      await sleep(500);
    }
    throw new Error(`timed out waiting for sandbox state ${states.join("|")}; last=${detail?.state ?? "unknown"}`);
  };

  try {
    report.sandboxId = await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 120_000 });
    if (!/^sbx_[A-Za-z0-9]+$/.test(report.sandboxId)) throw new Error("provider returned an unsafe sandbox id");
    const placementDetail = await request("GET", `/v1/sandboxes/${report.sandboxId}`);
    const hostInventory = await request("GET", "/v1/admin/hosts");
    if (!Array.isArray(hostInventory)) throw new Error("authenticated agent1 host inventory is not an array");
    const sourceHost = resolveDurabilityFaultHost(placementDetail, hostInventory);
    report.sourceHostId = sourceHost.id;

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const marker = Buffer.from(JSON.stringify({ run: report.startedAt, nonce: randomUUID() }));
    const signature = sign(null, marker, privateKey);
    const markerB64 = marker.toString("base64");
    const signatureB64 = signature.toString("base64");
    const seed = await p.exec(report.sandboxId, ["sh", "-c",
      `set -e; printf %s '${markerB64}' | base64 -d > /root/.pt-durability-marker; ` +
      `printf %s '${signatureB64}' | base64 -d > /root/.pt-durability-marker.sig; ` +
      "date +%s%3N > /root/.pt-rpo-clock",
    ]);
    if (seed.code !== 0) throw new Error("failed to seed signed marker and RPO clock");
    await sleep(500);
    const seeded = await p.exec(report.sandboxId, ["sh", "-c",
      "test -s /root/.pt-durability-marker && " +
      "test -s /root/.pt-durability-marker.sig && " +
      "test -s /root/.pt-rpo-clock",
    ]);
    if (seeded.code !== 0) throw new Error("signed marker or RPO clock was not durable before backup");

    const backupStarted = Date.now();
    const submitted = await request("POST", `/v1/sandboxes/${report.sandboxId}/backup`);
    if (submitted?.backup_state !== "pending") throw new Error(`backup submit returned ${submitted?.backup_state ?? "unknown"}`);
    let backupDetail: any = {};
    const backupDeadline = Date.now() + 180_000;
    while (Date.now() < backupDeadline) {
      backupDetail = await request("GET", `/v1/sandboxes/${report.sandboxId}`);
      const backupState = backupDetail?.backupState ?? backupDetail?.backup_state;
      if (backupState === "completed" || backupState === "error") break;
      await sleep(500);
    }
    const backupState = backupDetail?.backupState ?? backupDetail?.backup_state;
    if (backupState !== "completed") throw new Error(`backup ended in ${backupState ?? "timeout"}`);
    report.backupSec = Math.round((Date.now() - backupStarted) / 100) / 10;

    const faultAt = Date.now();
    await killPlacedVm(sourceHost, report.sandboxId);

    const failed = await waitFor(["failed-start", "stopped"], 30_000);
    report.detectionSec = Math.round((Date.now() - faultAt) / 100) / 10;
    report.notes.push(`control plane observed VM loss as ${failed.state}`);

    await request("POST", `/v1/sandboxes/${report.sandboxId}/restore-from-backup`);
    const restored = await waitFor(["running", "failed-start"], 120_000);
    report.restoredState = restored.state;
    if (restored.state !== "running") throw new Error(`restore ended in ${restored.state}`);

    const read = await p.exec(report.sandboxId, ["sh", "-c",
      "for f in /root/.pt-durability-marker /root/.pt-durability-marker.sig; do " +
      "if test -s \"$f\"; then base64 \"$f\" | tr -d '\\n'; else printf MISSING; fi; echo; done; " +
      "if test -s /root/.pt-rpo-clock; then cat /root/.pt-rpo-clock; else printf MISSING; fi; true",
    ]);
    if (read.code !== 0) throw new Error("restored sandbox could not read durability evidence");
    const [restoredMarkerB64, restoredSignatureB64, restoredClockRaw] = read.stdout.trim().split("\n");
    if (restoredMarkerB64 === "MISSING" || restoredSignatureB64 === "MISSING" || restoredClockRaw === "MISSING") {
      throw new Error(`restored evidence missing: marker=${restoredMarkerB64 === "MISSING"} signature=${restoredSignatureB64 === "MISSING"} rpo_clock=${restoredClockRaw === "MISSING"}`);
    }
    const restoredMarker = Buffer.from(restoredMarkerB64 ?? "", "base64");
    const restoredSignature = Buffer.from(restoredSignatureB64 ?? "", "base64");
    report.signedMarkerVerified = restoredMarker.equals(marker) &&
      verify(null, restoredMarker, publicKey, restoredSignature);
    const restoredClock = Number(restoredClockRaw);
    if (Number.isFinite(restoredClock) && restoredClock > 0 && restoredClock <= faultAt) {
      report.rpoSec = Math.round((faultAt - restoredClock) / 100) / 10;
    }
    report.rtoSec = Math.round((Date.now() - faultAt) / 100) / 10;
    report.invariantHeld = report.signedMarkerVerified && report.restoredState === "running" && report.rpoSec !== null;
  } catch (error: any) {
    report.notes.push(`failure: ${error?.message ?? String(error)}`);
  } finally {
    if (report.sandboxId) await p.destroy(report.sandboxId).catch((error) => {
      report.notes.push(`cleanup failed: ${error?.message ?? String(error)}`);
      report.invariantHeld = false;
    });
  }

  return report;
}
