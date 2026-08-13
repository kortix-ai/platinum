// B2 stateful cross-host migration guard. This is deliberately agent1-only:
// it temporarily quarantines one peer to force source placement, then invokes
// the public admin migration endpoint while continuously probing the guest.

import { randomUUID } from "node:crypto";
import type { Provider } from "./provider.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type MigrationHost = {
  id: string;
  state: string;
  proxy_reachable?: boolean;
  family?: string;
  metadata?: Record<string, any>;
};

export function compatibleMigrationTargets(hosts: MigrationHost[]): MigrationHost[] {
  const ready = hosts
    .filter((host) => host.state === "ready" && host.proxy_reachable === true)
    .sort((a, b) => a.id.localeCompare(b.id));
  if (ready.length < 2) throw new Error("warm migration requires two ready, proxy-reachable hosts");
  for (const host of ready) {
    if (!host.family) throw new Error(`host ${host.id} is unclassified (family is empty)`);
    if (!host.metadata?.cpuModel) throw new Error(`host ${host.id} has no cpuModel compatibility key`);
    if (host.metadata?.s3Configured !== true) throw new Error(`host ${host.id} is not S3-capable`);
  }
  if (new Set(ready.map((host) => host.family)).size !== 1) {
    throw new Error("ready hosts do not share a snapshot-compatibility family");
  }
  if (new Set(ready.map((host) => host.metadata!.cpuModel)).size !== 1) {
    throw new Error("ready hosts do not share an exact CPU-model compatibility key");
  }
  return ready;
}

export const WARM_MIGRATION_DOWNTIME_BOUND_SEC = 60;
export function migrationDowntimeHeld(value: number | null, bound = WARM_MIGRATION_DOWNTIME_BOUND_SEC): boolean {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= bound;
}

export interface WarmMigrationReport {
  benchVersion: 24;
  layer: "L3-chaos";
  case: "b2-warm-stateful-migration";
  lane: string;
  startedAt: string;
  sourceIndex: number;
  sourceHostId: string | null;
  targetHostId: string | null;
  sandboxId: string | null;
  neighbourId: string | null;
  migrationSec: number | null;
  execDowntimeSec: number | null;
  execDowntimeBoundSec: number;
  execDowntimeBoundHeld: boolean;
  probeAttempts: number;
  probeFailures: number;
  neighbourProbeAttempts: number;
  neighbourProbeFailures: number;
  targetPlacementHeld: boolean;
  markerHeld: boolean;
  neighbourHeld: boolean;
  cleanupHeld: boolean;
  invariantHeld: boolean;
  notes: string[];
}

export async function runWarmMigration(
  p: Provider,
  lane: string,
  api: string,
  token: string,
  sourceIndex: number,
): Promise<WarmMigrationReport> {
  if (lane !== "agent1") throw new Error(`warm migration harness is agent1-only (got lane=${lane})`);
  if (!Number.isInteger(sourceIndex) || sourceIndex < 0) throw new Error("source-index must be a non-negative integer");

  const report: WarmMigrationReport = {
    benchVersion: 24,
    layer: "L3-chaos",
    case: "b2-warm-stateful-migration",
    lane,
    startedAt: new Date().toISOString(),
    sourceIndex,
    sourceHostId: null,
    targetHostId: null,
    sandboxId: null,
    neighbourId: null,
    migrationSec: null,
    execDowntimeSec: null,
    execDowntimeBoundSec: WARM_MIGRATION_DOWNTIME_BOUND_SEC,
    execDowntimeBoundHeld: false,
    probeAttempts: 0,
    probeFailures: 0,
    neighbourProbeAttempts: 0,
    neighbourProbeFailures: 0,
    targetPlacementHeld: false,
    markerHeld: false,
    neighbourHeld: false,
    cleanupHeld: false,
    invariantHeld: false,
    notes: [
      "fault scope is an explicit public admin migration between the two agent1 hosts",
      "the source guest is probed continuously; the colocated control guest must remain byte-correct",
      "success requires exact target placement, persistent marker fidelity, bounded customer-path downtime, and cleanup",
    ],
  };

  const request = async (method: string, path: string, body?: unknown, timeoutMs = 60_000) => {
    const response = await fetch(api + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let data: any;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, ok: response.ok, data };
  };
  const hosts = async (): Promise<MigrationHost[]> => {
    const response = await request("GET", "/v1/admin/hosts");
    if (!response.ok || !Array.isArray(response.data)) throw new Error(`host inventory returned ${response.status}`);
    return response.data;
  };
  const setHostState = async (id: string, state: string) => {
    const response = await request("POST", `/v1/admin/hosts/${id}/state`, { state });
    if (!response.ok) throw new Error(`set host ${id} state=${state} returned ${response.status}`);
  };
  const detail = async (id: string) => {
    const response = await request("GET", `/v1/sandboxes/${id}`, undefined, 15_000);
    if (!response.ok) throw new Error(`sandbox detail ${id} returned ${response.status}`);
    return response.data;
  };
  const waitFor = async <T>(timeoutMs: number, probe: () => Promise<T | null>): Promise<T | null> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe().catch(() => null);
      if (value !== null) return value;
      await sleep(500);
    }
    return null;
  };

  let originalHosts: MigrationHost[] = [];
  const owned = new Set<string>();
  let probing = false;
  let probePromises: Array<Promise<void>> = [];
  const restoreStates = async () => {
    for (const host of originalHosts) {
      if (["ready", "draining", "quarantined"].includes(host.state)) {
        await setHostState(host.id, host.state).catch((error) => report.notes.push(`state restore ${host.id}: ${error.message}`));
      }
    }
  };

  try {
    originalHosts = await hosts();
    const ready = compatibleMigrationTargets(originalHosts);
    if (sourceIndex >= ready.length) throw new Error(`source-index ${sourceIndex} exceeds ready host count ${ready.length}`);
    const source = ready[sourceIndex];
    const target = ready[(sourceIndex + 1) % ready.length];
    report.sourceHostId = source.id;
    report.targetHostId = target.id;

    const templates = await request("GET", "/v1/templates");
    const template = Array.isArray(templates.data) ? templates.data.find((item: any) => item.state === "ready") : null;
    if (!template?.name) throw new Error("no ready lane template");
    const createBody = {
      template: template.name,
      type: "ephemeral",
      cpu: Math.max(1, Number(template.defaultCpu ?? 1)),
      ram_mb: Math.max(256, Number(template.defaultRamMb ?? 1024)),
      disk_gb: Math.max(2, Number(template.defaultDiskGb ?? 5)),
      metadata: { bench: "b2-warm-migration", run: report.startedAt },
    };
    const createOnSource = async (): Promise<string> => {
      const created = await request("POST", "/v1/sandboxes", createBody);
      if (!created.ok || !created.data?.id) throw new Error(`source create returned ${created.status}`);
      owned.add(created.data.id);
      const running = await waitFor(120_000, async () => {
        const d = await detail(created.data.id);
        return d.state === "running" ? d : null;
      });
      if (!running) throw new Error(`sandbox ${created.data.id} did not reach running`);
      const placed = running.host_id ?? running.hostId;
      if (placed !== source.id) throw new Error(`expected source placement ${source.id}, got ${placed ?? "unknown"}`);
      return created.data.id;
    };

    await setHostState(target.id, "quarantined");
    const sandboxId = await createOnSource();
    const neighbourId = await createOnSource();
    report.sandboxId = sandboxId;
    report.neighbourId = neighbourId;
    await setHostState(target.id, "ready");

    const marker = `pt-b2-${randomUUID()}`;
    const neighbourMarker = `pt-b2-neighbour-${randomUUID()}`;
    const seeded = await p.exec(sandboxId, ["sh", "-c", `printf %s '${marker}' > /root/.pt-b2-marker; sync; cat /root/.pt-b2-marker`]);
    if (seeded.code !== 0 || seeded.stdout.trim() !== marker) throw new Error("failed to seed migration marker");
    const neighbourSeed = await p.exec(neighbourId, ["sh", "-c", `printf %s '${neighbourMarker}' > /root/.pt-b2-neighbour; sync; cat /root/.pt-b2-neighbour`]);
    if (neighbourSeed.code !== 0 || neighbourSeed.stdout.trim() !== neighbourMarker) throw new Error("failed to seed neighbour marker");

    probing = true;
    let lastSuccessAt = Date.now();
    let longestGapMs = 0;
    const probeLoop = async () => {
      while (probing) {
        const now = Date.now();
        report.probeAttempts++;
        const result = await p.exec(sandboxId, ["sh", "-c", "cat /root/.pt-b2-marker"]).catch(() => null);
        if (result?.code === 0 && result.stdout.trim() === marker) {
          longestGapMs = Math.max(longestGapMs, now - lastSuccessAt);
          lastSuccessAt = Date.now();
        } else {
          report.probeFailures++;
        }
        await sleep(250);
      }
    };
    const neighbourLoop = async () => {
      while (probing) {
        report.neighbourProbeAttempts++;
        const result = await p.exec(neighbourId, ["sh", "-c", "cat /root/.pt-b2-neighbour"]).catch(() => null);
        if (result?.code !== 0 || result.stdout.trim() !== neighbourMarker) report.neighbourProbeFailures++;
        await sleep(250);
      }
    };
    const sourceProbe = probeLoop();
    const neighbourProbe = neighbourLoop();
    probePromises = [sourceProbe, neighbourProbe];
    await sleep(500);
    const migrationStarted = Date.now();
    const migrated = await request("POST", `/v1/sandboxes/${sandboxId}/migrate`, { target_host_id: target.id }, 360_000);
    report.migrationSec = Math.round((Date.now() - migrationStarted) / 100) / 10;
    if (!migrated.ok || migrated.data?.ok !== true) {
      throw new Error(`migration returned ${migrated.status}: ${String(migrated.data?.error ?? "unknown").slice(0, 240)}`);
    }
    const recovered = await waitFor(60_000, async () => {
      const d = await detail(sandboxId);
      if (d.state !== "running") return null;
      const hostId = d.host_id ?? d.hostId;
      if (hostId !== target.id) return null;
      const result = await p.exec(sandboxId, ["sh", "-c", "cat /root/.pt-b2-marker"]);
      return result.code === 0 && result.stdout.trim() === marker ? d : null;
    });
    probing = false;
    await Promise.all([sourceProbe, neighbourProbe]);
    report.execDowntimeSec = Math.round(Math.max(longestGapMs, Date.now() - lastSuccessAt) / 100) / 10;
    report.execDowntimeBoundHeld = migrationDowntimeHeld(report.execDowntimeSec, report.execDowntimeBoundSec);
    if (!recovered) throw new Error("migrated guest did not recover on the target with exact bytes");
    report.targetPlacementHeld = true;
    report.markerHeld = true;
    report.neighbourHeld = report.neighbourProbeAttempts > 0 && report.neighbourProbeFailures === 0;
  } catch (error: any) {
    report.notes.push(`failure: ${error?.message ?? error}`);
  } finally {
    probing = false;
    await Promise.allSettled(probePromises);
    await restoreStates();
    for (const id of owned) await p.destroy(id).catch((error) => report.notes.push(`cleanup ${id}: ${error.message}`));
    const remaining = await p.list().catch(() => []);
    report.cleanupHeld = [...owned].every((id) => !remaining.includes(id));
  }

  report.invariantHeld = report.targetPlacementHeld && report.markerHeld && report.neighbourHeld &&
    report.cleanupHeld && report.migrationSec !== null && report.execDowntimeBoundHeld;
  return report;
}
