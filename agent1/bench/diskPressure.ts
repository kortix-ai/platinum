// C6 disk-fill guard: pressure one real agent1 host while preserving a running
// guest, prove that new placement is refused cleanly on that host, then remove
// the fault and prove the same host admits work again. The generic chaos driver
// cannot prove this in a multi-host cell: a create on the healthy peer is not
// recovery of the pressured host.

import type { Provider } from "./provider.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const FILL_PATH = "/var/platinum/data/.pt-bench-c6-fill";
const TARGET_USED_PCT = 92;

type Host = {
  id: string;
  state: string;
  public_ip?: string;
  proxy_reachable?: boolean;
  metadata?: Record<string, any>;
};

export interface DiskPressureReport {
  benchVersion: 16;
  layer: "L3-chaos";
  case: "c6-disk-pressure";
  lane: string;
  startedAt: string;
  targetHostId: string | null;
  targetUsedPct: number;
  observedUsedPct: number | null;
  detectionSec: number | null;
  refusalSec: number | null;
  refusalStatus: number | null;
  refusalCode: string | null;
  refusalError: string | null;
  existingGuestReachable: boolean;
  hostCordoned: boolean;
  recoverySec: number | null;
  recoveryPlacedOnTarget: boolean;
  cleanupHeld: boolean;
  invariantHeld: boolean;
  notes: string[];
}

export async function runDiskPressure(
  p: Provider,
  lane: string,
  api: string,
  token: string,
): Promise<DiskPressureReport> {
  if (lane !== "agent1") throw new Error(`disk-pressure harness is agent1-only (got lane=${lane})`);
  const report: DiskPressureReport = {
    benchVersion: 16, layer: "L3-chaos", case: "c6-disk-pressure", lane,
    startedAt: new Date().toISOString(), targetHostId: null,
    targetUsedPct: TARGET_USED_PCT, observedUsedPct: null, detectionSec: null,
    refusalSec: null, refusalStatus: null, refusalCode: null, refusalError: null,
    existingGuestReachable: false, hostCordoned: false, recoverySec: null,
    recoveryPlacedOnTarget: false, cleanupHeld: false, invariantHeld: false,
    notes: [
      "one host is pressured; peers are temporarily quarantined only during target-placement assertions",
      "success requires clean capacity refusal, uninterrupted existing-guest exec, automatic uncordon, and same-host recovery",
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
  const hosts = async (): Promise<Host[]> => {
    const response = await request("GET", "/v1/admin/hosts");
    if (!response.ok || !Array.isArray(response.data)) throw new Error(`host inventory returned ${response.status}`);
    return response.data;
  };
  const setHostState = async (id: string, state: string) => {
    const response = await request("POST", `/v1/admin/hosts/${id}/state`, { state });
    if (!response.ok) throw new Error(`set host ${id} state=${state} returned ${response.status}`);
  };
  const ssh = async (ip: string, script: string, timeoutMs = 60_000) => {
    if (!/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ip)) throw new Error("unsafe agent1 host IP");
    const proc = Bun.spawn([
      "ssh", "-i", `${process.env.HOME}/.ssh/platinum_agent1_ed25519`,
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
      `ubuntu@${ip}`, "sudo", "bash", "-s",
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(script);
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    const output = (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text());
    const code = await proc.exited;
    clearTimeout(timer);
    if (code !== 0) throw new Error(`host fault command failed (${code}): ${output.trim().slice(0, 240)}`);
    return output.trim();
  };
  const usedPct = (host: Host): number | null => {
    const disk = host.metadata?.diskUsage;
    const total = Number(disk?.fsTotalBytes ?? 0);
    const avail = Number(disk?.fsAvailBytes ?? 0);
    return total > 0 && avail >= 0 ? ((total - avail) / total) * 100 : null;
  };
  const waitFor = async <T>(timeoutMs: number, probe: () => Promise<T | null>): Promise<T | null> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe().catch(() => null);
      if (value !== null) return value;
      await sleep(1_000);
    }
    return null;
  };

  let originalHosts: Host[] = [];
  let target: Host | null = null;
  const owned = new Set<string>();
  let fillCreated = false;
  const restoreStates = async () => {
    for (const host of originalHosts) {
      if (["ready", "draining", "quarantined"].includes(host.state)) {
        await setHostState(host.id, host.state).catch((error) => report.notes.push(`state restore ${host.id}: ${error.message}`));
      }
    }
  };

  try {
    originalHosts = await hosts();
    const ready = originalHosts.filter((host) => host.state === "ready" && host.proxy_reachable && host.public_ip);
    if (ready.length < 2) throw new Error("C6 guard requires two ready, proxy-reachable agent1 hosts");
    target = ready[0];
    report.targetHostId = target.id;
    if (target.metadata?.cordoned === "true") throw new Error("target host is already cordoned");

    const templates = await request("GET", "/v1/templates");
    const template = Array.isArray(templates.data) ? templates.data.find((item: any) => item.state === "ready") : null;
    if (!template?.name) throw new Error("no ready lane template");
    const createBody = {
      template: template.name, type: "ephemeral",
      cpu: Math.max(1, Number(template.defaultCpu ?? 1)),
      ram_mb: Math.max(256, Number(template.defaultRamMb ?? 1024)),
      disk_gb: Math.max(2, Number(template.defaultDiskGb ?? 5)),
      metadata: { bench: "c6-disk-pressure", run: report.startedAt },
    };
    const quarantinePeers = async () => {
      for (const host of originalHosts) if (host.id !== target!.id && host.state === "ready") await setHostState(host.id, "quarantined");
    };
    const restorePeers = async () => {
      for (const host of originalHosts) if (host.id !== target!.id && host.state === "ready") await setHostState(host.id, "ready");
    };
    const createOnTarget = async (): Promise<string> => {
      const created = await request("POST", "/v1/sandboxes", createBody);
      if (!created.ok || !created.data?.id) throw new Error(`target create returned ${created.status}`);
      owned.add(created.data.id);
      const placed = created.data.host_id ?? created.data.hostId;
      if (placed !== target!.id) throw new Error(`expected placement on ${target!.id}, got ${placed ?? "unknown"}`);
      const readyState = await waitFor(120_000, async () => (await p.state(created.data.id)) === "running" ? true : null);
      if (!readyState) throw new Error(`sandbox ${created.data.id} did not reach running`);
      return created.data.id;
    };

    await quarantinePeers();
    const victim = await createOnTarget();
    const seeded = await p.exec(victim, ["sh", "-c", "printf c6-survivor > /root/.c6-survivor; sync; cat /root/.c6-survivor"]);
    if (seeded.code !== 0 || seeded.stdout.trim() !== "c6-survivor") throw new Error("failed to seed existing-guest oracle");
    await restorePeers();

    const faultAt = Date.now();
    // From this point cleanup must assume the file may exist even if the remote
    // command fails after fallocate (for example while printing diagnostics).
    fillCreated = true;
    const fillOutput = await ssh(target.public_ip!, `set -euo pipefail
rm -f ${FILL_PATH}
read -r total avail < <(df --output=size,avail -B1 /var/platinum/data | tail -1)
reserve=$((total * (100 - ${TARGET_USED_PCT}) / 100))
bytes=$((avail - reserve))
test "$bytes" -gt 0
fallocate -l "$bytes" ${FILL_PATH}
sync
df --output=pcent /var/platinum/data | tail -1
`);
    report.notes.push(`host fill command reported ${fillOutput.replace(/\s+/g, " ").trim()}`);

    const pressure = await waitFor(30_000, async () => {
      const current = (await hosts()).find((host) => host.id === target!.id);
      if (!current) return null;
      const pct = usedPct(current);
      if (pct !== null) report.observedUsedPct = Math.round(pct * 10) / 10;
      if (current.metadata?.cordoned === "true" && current.metadata?.cordonReason === "disk_pressure") {
        report.hostCordoned = true;
      }
      return pct !== null && pct > 90 && report.hostCordoned ? current : null;
    });
    if (!pressure) throw new Error("control plane did not observe >90% disk use within 30s");
    report.detectionSec = Math.round((Date.now() - faultAt) / 100) / 10;

    const existing = await p.exec(victim, ["sh", "-c", "cat /root/.c6-survivor"]);
    report.existingGuestReachable = existing.code === 0 && existing.stdout.trim() === "c6-survivor";

    await quarantinePeers();
    const refusalAt = Date.now();
    const refused = await request("POST", "/v1/sandboxes", createBody, 30_000);
    report.refusalSec = Math.round((Date.now() - refusalAt) / 100) / 10;
    report.refusalStatus = refused.status;
    report.refusalCode = typeof refused.data?.code === "string" ? refused.data.code
      : typeof refused.data?.error === "string" ? refused.data.error : null;
    report.refusalError = typeof refused.data?.error === "string" ? refused.data.error : null;
    if (refused.data?.id) owned.add(refused.data.id);
    await restorePeers();

    const recoveryAt = Date.now();
    await ssh(target.public_ip!, `rm -f ${FILL_PATH}\nsync\n`);
    fillCreated = false;
    const recovered = await waitFor(90_000, async () => {
      const current = (await hosts()).find((host) => host.id === target!.id);
      const pct = current ? usedPct(current) : null;
      return current && pct !== null && pct < 82 && current.metadata?.cordoned !== "true" ? current : null;
    });
    if (!recovered) throw new Error("target did not publish <82% and auto-uncordon within 90s");
    report.recoverySec = Math.round((Date.now() - recoveryAt) / 100) / 10;

    await quarantinePeers();
    const recoveredGuest = await createOnTarget();
    const recoveredExec = await p.exec(recoveredGuest, ["sh", "-c", "printf c6-recovered"]);
    report.recoveryPlacedOnTarget = recoveredExec.code === 0 && recoveredExec.stdout === "c6-recovered";
    await restorePeers();

    const cleanRefusal = report.refusalStatus === 503 && !refused.data?.id &&
      String(report.refusalError ?? "").toLowerCase() === "no capacity" &&
      ["unavailable", "no_capacity"].includes(String(report.refusalCode ?? "").toLowerCase());
    report.invariantHeld = cleanRefusal && report.existingGuestReachable && report.hostCordoned &&
      report.recoveryPlacedOnTarget && report.recoverySec !== null;
  } catch (error: any) {
    report.notes.push(`failure: ${error?.message ?? String(error)}`);
  } finally {
    if (fillCreated && target?.public_ip) {
      await ssh(target.public_ip, `rm -f ${FILL_PATH}\nsync\n`).catch((error) => report.notes.push(`fill cleanup: ${error.message}`));
    }
    await restoreStates();
    await Promise.allSettled([...owned].map((id) => p.destroy(id)));
    if (target?.public_ip) {
      const fillAbsent = await ssh(target.public_ip, `test ! -e ${FILL_PATH}\n`, 20_000).then(() => true).catch(() => false);
      const targetHealthy = await waitFor(90_000, async () => {
        const current = (await hosts()).find((host) => host.id === target!.id);
        const pct = current ? usedPct(current) : null;
        return current?.state === "ready" && current.proxy_reachable && current.metadata?.cordoned !== "true" &&
          pct !== null && pct < 82 ? true : null;
      });
      report.cleanupHeld = fillAbsent && targetHealthy === true;
    }
    if (!report.cleanupHeld) report.invariantHeld = false;
  }
  return report;
}
