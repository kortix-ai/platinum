// C1/F2 durability probe: capture a running sandbox to remote object storage,
// kill its VM, restore from that backup, and verify cryptographically signed
// guest bytes. This is deliberately agent1-only because it SIGKILLs a real VM.

import { generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import type { Provider } from "./provider.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface DurabilityReport {
  layer: "L3-durability";
  case: "c1-f2-backup-restore";
  lane: string;
  startedAt: string;
  sandboxId: string | null;
  backupSec: number | null;
  detectionSec: number | null;
  rtoSec: number | null;
  rpoSec: number | null;
  restoredState: string | null;
  signedMarkerVerified: boolean;
  invariantHeld: boolean;
  notes: string[];
}

export async function runDurability(
  p: Provider,
  lane: string,
  api: string,
  token: string,
): Promise<DurabilityReport> {
  if (lane !== "agent1") throw new Error(`durability harness is agent1-only (got lane=${lane})`);

  const report: DurabilityReport = {
    layer: "L3-durability",
    case: "c1-f2-backup-restore",
    lane,
    startedAt: new Date().toISOString(),
    sandboxId: null,
    backupSec: null,
    detectionSec: null,
    rtoSec: null,
    rpoSec: null,
    restoredState: null,
    signedMarkerVerified: false,
    invariantHeld: false,
    notes: [
      "fault scope: Cloud Hypervisor process kill on the single agent1 host; remote-backup recovery is proven, whole-physical-host failover remains a separate C1 step",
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
    const proc = Bun.spawn(["ssh", "agent1-host",
      `set -e; pid=$(pgrep -f 'cloud-hypervisor.*${report.sandboxId}' | head -1); ` +
      `[ -n "$pid" ]; sudo kill -9 "$pid"`,
    ], { stdout: "pipe", stderr: "pipe" });
    const faultOutput = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    if (await proc.exited !== 0) throw new Error(`VM fault injection failed: ${faultOutput.trim().slice(0, 160)}`);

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
