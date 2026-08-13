// E2 — managed PostgreSQL HA restart/failover drill on the isolated agent1 cell.
// Provider credentials stay in /etc/platinum.env on agent1-cp. Retained output
// contains topology flags, backend identity, timings, and customer outcomes only.

import { randomUUID } from "node:crypto";
import type { Provider } from "./provider.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Counts = { attempts: number; statuses: Record<string, number>; codes: Record<string, number> };
type ManagedTopology = {
  instanceId: string;
  status: string;
  managedHa: boolean;
  encryptedAtRest: boolean;
  backupsEnabled: boolean;
  stableEndpointCount: number;
};

export interface PostgresFailoverReport {
  benchVersion: 33;
  layer: "L3-chaos";
  case: "e2-postgres-failover";
  lane: "agent1";
  startedAt: string;
  managedHa: boolean;
  encryptedAtRest: boolean;
  backupsEnabled: boolean;
  stableEndpointCount: number;
  providerControllerPresent: boolean;
  preconditionsHeld: boolean;
  preBackendIdentity: string | null;
  postBackendIdentity: string | null;
  prePostmasterStartedAt: string | null;
  postPostmasterStartedAt: string | null;
  backendChanged: boolean;
  faultInjected: boolean;
  providerReadySec: number | null;
  settlementObservationSec: number | null;
  settlementQuietSec: number | null;
  settlementHeld: boolean;
  publicOutageWindows: number;
  publicReads: Counts;
  existingGuestExec: Counts;
  createAttempts: Counts;
  successfulCreateResponses: number;
  lostSuccessfulMutations: number | null;
  ambiguousMutations: number | null;
  requestsAttemptedDuringFailover: number;
  requestsLostDuringFailover: number | null;
  initialRecoverySec: number | null;
  rtoSec: number | null;
  rpoSec: number | null;
  committedMarkerHeld: boolean;
  existingGuestMarkerHeld: boolean;
  fencedPromotionHeld: boolean;
  connectionPoolRecovered: boolean;
  cleanupHeld: boolean;
  invariantHeld: boolean;
  notes: string[];
}

export const FAILOVER_SETTLEMENT_OBSERVE_MS = 360_000;
export const FAILOVER_SETTLEMENT_QUIET_MS = 30_000;
export const FAILOVER_SETTLEMENT_TIMEOUT_MS = 480_000;

export function managedFailoverPreconditions(topology: ManagedTopology): boolean {
  return topology.status === "ready"
    && topology.managedHa
    && topology.encryptedAtRest
    && topology.backupsEnabled
    && topology.stableEndpointCount === 1;
}

function blankCounts(): Counts { return { attempts: 0, statuses: {}, codes: {} }; }
function bump(counts: Counts, status: string | number, code?: string): void {
  counts.attempts++;
  const key = String(status);
  counts.statuses[key] = (counts.statuses[key] ?? 0) + 1;
  if (code) counts.codes[code] = (counts.codes[code] ?? 0) + 1;
}

async function ssh(script: string, timeoutMs = 20_000): Promise<string> {
  const proc = Bun.spawn(["ssh", "agent1-cp", "bash", "-s"], {
    stdin: new Blob([script]), stdout: "pipe", stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`agent1 managed PostgreSQL command failed (${code}): ${stderr.trim().slice(-400)}`);
  return stdout.trim();
}

async function topology(): Promise<ManagedTopology> {
  const out = await ssh(`set -euo pipefail
test "$(hostname)" = agent1-cp
grep '^PT_PUBLIC_API_URL=' /etc/platinum.env | grep -q 'agent1-api.platinum.dev'
set -a
. /etc/platinum.env
set +a
/root/.bun/bin/bun - <<'JS'
const response = await fetch("https://api.scaleway.com/rdb/v1/regions/fr-par/instances", {
  headers: { "X-Auth-Token": process.env.SCW_SECRET_KEY },
});
if (!response.ok) throw new Error("managed database inventory unavailable: " + response.status);
const payload = await response.json();
const values = Array.isArray(payload) ? payload : payload.instances ?? [];
const instance = values.find((value) => value.project_id === process.env.SCW_PROJECT_ID && value.name === "agent1-postgres-ha");
if (!instance) throw new Error("agent1-postgres-ha is absent from the isolated project");
const result = {
  instanceId: instance.id,
  status: instance.status,
  managedHa: instance.is_ha_cluster === true,
  encryptedAtRest: instance.encryption?.enabled === true,
  backupsEnabled: instance.backup_schedule?.disabled === false,
  stableEndpointCount: (instance.endpoints ?? []).filter((endpoint) => endpoint.load_balancer != null).length,
};
console.log(JSON.stringify(result));
JS`);
  return JSON.parse(out);
}

async function backendIdentity(): Promise<{ address: string; postmasterStartedAt: string }> {
  const out = await ssh(`set -euo pipefail
printf '%s\n' "select inet_server_addr()::text||'|'||pg_postmaster_start_time()::text" | bash /opt/platinum/infra/psql-profile-query.sh`);
  const split = out.indexOf("|");
  if (split < 1) throw new Error("invalid managed PostgreSQL backend identity");
  return { address: out.slice(0, split), postmasterStartedAt: out.slice(split + 1) };
}

async function sql(query: string): Promise<string> {
  if (query.includes("\0")) throw new Error("invalid SQL");
  const proc = Bun.spawn(["ssh", "agent1-cp", "bash", "/opt/platinum/infra/psql-profile-query.sh"], {
    stdin: new Blob([query + "\n"]), stdout: "pipe", stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`managed SQL failed (${code}): ${stderr.trim().slice(-240)}`);
  return stdout.trim();
}

async function providerRestart(instanceId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(instanceId)) throw new Error("unsafe managed database identity");
  await ssh(`set -euo pipefail
set -a
. /etc/platinum.env
set +a
export PT_RDB_INSTANCE_ID='${instanceId}'
/root/.bun/bin/bun - <<'JS'
const response = await fetch("https://api.scaleway.com/rdb/v1/regions/fr-par/instances/" + process.env.PT_RDB_INSTANCE_ID + "/restart", {
  method: "POST",
  headers: { "X-Auth-Token": process.env.SCW_SECRET_KEY },
});
if (!response.ok) throw new Error("managed HA restart rejected: " + response.status);
console.log("accepted");
JS`, 30_000);
}

export async function runPostgresFailover(
  p: Provider,
  lane: string,
  api: string,
  token: string,
): Promise<PostgresFailoverReport> {
  if (lane !== "agent1") throw new Error(`PostgreSQL failover harness is agent1-only (got lane=${lane})`);
  if (api !== "https://agent1-api.platinum.dev") throw new Error(`PostgreSQL failover harness refuses non-agent1 API ${api}`);

  const report: PostgresFailoverReport = {
    benchVersion: 33, layer: "L3-chaos", case: "e2-postgres-failover", lane: "agent1",
    startedAt: new Date().toISOString(), managedHa: false, encryptedAtRest: false,
    backupsEnabled: false, stableEndpointCount: 0, providerControllerPresent: false,
    preconditionsHeld: false, preBackendIdentity: null, postBackendIdentity: null,
    prePostmasterStartedAt: null, postPostmasterStartedAt: null,
    backendChanged: false, faultInjected: false, providerReadySec: null,
    settlementObservationSec: null, settlementQuietSec: null, settlementHeld: false,
    publicOutageWindows: 0,
    publicReads: blankCounts(), existingGuestExec: blankCounts(), createAttempts: blankCounts(),
    successfulCreateResponses: 0, lostSuccessfulMutations: null, ambiguousMutations: null,
    requestsAttemptedDuringFailover: 0, requestsLostDuringFailover: null,
    initialRecoverySec: null, rtoSec: null, rpoSec: null,
    committedMarkerHeld: false, existingGuestMarkerHeld: false,
    fencedPromotionHeld: false, connectionPoolRecovered: false, cleanupHeld: false,
    invariantHeld: false,
    notes: [
      "the fault is a provider-controlled restart of the isolated agent1 managed PostgreSQL HA instance",
      "backend identity must change before this guard calls the event a fenced promotion",
      "provider ready is advisory; the guard observes public read and existing-guest exec for six minutes to cover delayed rolling-node disruption",
      "RPO is the committed pre-fault marker; mutation outcomes compare idempotent client responses with authoritative rows",
    ],
  };

  const topo = await topology();
  report.managedHa = topo.managedHa;
  report.encryptedAtRest = topo.encryptedAtRest;
  report.backupsEnabled = topo.backupsEnabled;
  report.stableEndpointCount = topo.stableEndpointCount;
  report.providerControllerPresent = true;
  report.preconditionsHeld = managedFailoverPreconditions(topo);
  if (!report.preconditionsHeld) {
    report.notes.push("managed HA preconditions were absent; fault refused");
    return report;
  }

  const runKey = randomUUID().replaceAll("-", "");
  const prefix = `e2ha-${runKey.slice(0, 12)}`;
  const marker = `e2-${runKey}`;
  const owned = new Set<string>();
  const successfulNames = new Set<string>();
  let markerId: string | null = null;
  let probing = true;
  let firstPublicRecoveryMs: number | null = null;
  let lastPublicRecoveryMs: number | null = null;
  let lastPublicFailureMs: number | null = null;
  let observedPublicFailure = false;
  let previousProbeHealthy = true;
  let faultAt = 0;

  const request = async (method: string, path: string, body?: unknown, timeoutMs = 2_000, headers: Record<string, string> = {}) => {
    try {
      const response = await fetch(api + path, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      let data: any; try { data = JSON.parse(text); } catch { data = text; }
      return { status: response.status as number | string, code: typeof data?.code === "string" ? data.code : undefined, data };
    } catch (error: any) {
      return { status: error?.name === "TimeoutError" ? "timeout" : "network", code: error?.cause?.code, data: null };
    }
  };

  const listNamed = async () => {
    const response = await request("GET", "/v1/sandboxes?limit=1000", undefined, 10_000);
    const items = Array.isArray(response.data) ? response.data : response.data?.sandboxes ?? response.data?.items ?? [];
    return items.filter((item: any) => typeof item?.name === "string" && item.name.startsWith(prefix));
  };

  try {
    await sql(`create schema if not exists pt_bench; create table if not exists pt_bench.failover_markers (id text primary key, created_at timestamptz not null default now()); insert into pt_bench.failover_markers(id) values ('${marker}') on conflict do nothing;`);
    const preBackend = await backendIdentity();
    report.preBackendIdentity = preBackend.address;
    report.prePostmasterStartedAt = preBackend.postmasterStartedAt;
    markerId = await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 120_000 });
    owned.add(markerId);
    const wrote = await p.exec(markerId, ["sh", "-c", `printf '%s' '${marker}' > /root/${prefix}.marker`]);
    if (wrote.code !== 0) throw new Error("existing guest marker write failed");

    faultAt = Date.now();
    const publicProbe = (async () => {
      while (probing) {
        const [read, exec] = await Promise.all([
          request("GET", "/v1/sandboxes?limit=1", undefined, 1_500),
          request("POST", `/v1/sandboxes/${markerId}/exec`, { cmd: ["sh", "-c", `cat /root/${prefix}.marker`] }, 1_500),
        ]);
        bump(report.publicReads, read.status, read.code);
        bump(report.existingGuestExec, exec.status, exec.code);
        const now = Date.now();
        const healthy = read.status === 200 && exec.status === 200;
        if (!healthy) {
          observedPublicFailure = true;
          lastPublicFailureMs = now;
          if (previousProbeHealthy) report.publicOutageWindows++;
        } else if (observedPublicFailure && !previousProbeHealthy) {
          if (firstPublicRecoveryMs === null) firstPublicRecoveryMs = now;
          lastPublicRecoveryMs = now;
        }
        previousProbeHealthy = healthy;
        await sleep(200);
      }
    })();

    await providerRestart(topo.instanceId);
    report.faultInjected = true;

    const createJobs: Promise<void>[] = [];
    for (let i = 0; i < 8; i++) {
      createJobs.push((async (n: number) => {
        const name = `${prefix}-${n}`;
        const response = await request("POST", "/v1/sandboxes", {
          name,
          image: { base_image: "docker.io/library/debian:bookworm-slim", default_cpu: 1, default_ram_mb: 1024, default_disk_gb: 5 },
        }, 6_000, { "idempotency-key": `${prefix}-${n}` });
        bump(report.createAttempts, response.status, response.code);
        if (response.status === 200 || response.status === 201) {
          report.successfulCreateResponses++;
          successfulNames.add(name);
          if (typeof response.data?.id === "string") owned.add(response.data.id);
        }
      })(i));
      await sleep(750);
    }
    await Promise.all(createJobs);

    const readyDeadline = Date.now() + 120_000;
    while (Date.now() < readyDeadline) {
      const current = await topology().catch(() => null);
      if (current?.status === "ready") {
        report.providerReadySec = (Date.now() - faultAt) / 1000;
        break;
      }
      await sleep(1_000);
    }
    const backendDeadline = Date.now() + 60_000;
    while (Date.now() < backendDeadline) {
      try {
        const postBackend = await backendIdentity();
        report.postBackendIdentity = postBackend.address;
        report.postPostmasterStartedAt = postBackend.postmasterStartedAt;
        break;
      } catch { await sleep(500); }
    }

    // Scaleway can report the HA instance ready after the first backend is
    // serving, then restart another node roughly five minutes later. The first
    // live BENCH_VERSION 32 repeats exposed SQLSTATE 57P01 in a following smoke
    // suite even though both failover reports had already exited green on pool
    // recovery. Keep customer probes active through that delayed phase and only
    // release the fault lock after a final quiet interval.
    const settlementDeadline = faultAt + FAILOVER_SETTLEMENT_TIMEOUT_MS;
    while (Date.now() < settlementDeadline) {
      const observedFor = Date.now() - faultAt;
      const quietFor = Date.now() - (lastPublicFailureMs ?? faultAt);
      if (observedFor >= FAILOVER_SETTLEMENT_OBSERVE_MS && quietFor >= FAILOVER_SETTLEMENT_QUIET_MS) {
        report.settlementHeld = true;
        break;
      }
      await sleep(500);
    }
    report.settlementObservationSec = (Date.now() - faultAt) / 1000;
    report.settlementQuietSec = (Date.now() - (lastPublicFailureMs ?? faultAt)) / 1000;
    probing = false;
    await publicProbe;
    report.initialRecoverySec = firstPublicRecoveryMs === null ? null : (firstPublicRecoveryMs - faultAt) / 1000;
    report.rtoSec = lastPublicRecoveryMs === null ? null : (lastPublicRecoveryMs - faultAt) / 1000;
    report.backendChanged = report.preBackendIdentity !== null && report.postBackendIdentity !== null && report.preBackendIdentity !== report.postBackendIdentity;
    report.fencedPromotionHeld = report.managedHa && report.backendChanged && topo.stableEndpointCount === 1;

    report.committedMarkerHeld = (await sql(`select count(*) from pt_bench.failover_markers where id='${marker}'`)) === "1";
    report.rpoSec = report.committedMarkerHeld ? 0 : null;
    const existing = await p.exec(markerId, ["sh", "-c", `cat /root/${prefix}.marker`]).catch(() => null);
    report.existingGuestMarkerHeld = existing?.code === 0 && existing.stdout.trim() === marker;

    await sleep(3_000);
    const named = await listNamed();
    const actualNames = new Set(named.map((item: any) => item.name));
    for (const item of named) if (typeof item.id === "string") owned.add(item.id);
    report.lostSuccessfulMutations = [...successfulNames].filter((name) => !actualNames.has(name)).length;
    report.ambiguousMutations = [...actualNames].filter((name) => !successfulNames.has(name)).length;
    report.requestsAttemptedDuringFailover = report.publicReads.attempts + report.existingGuestExec.attempts + report.createAttempts.attempts;
    report.requestsLostDuringFailover = report.lostSuccessfulMutations;

    let recoveryId: string | null = null;
    try {
      recoveryId = await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 120_000 });
      owned.add(recoveryId);
      const result = await p.exec(recoveryId, ["sh", "-c", "echo pool-recovered"]);
      report.connectionPoolRecovered = result.code === 0 && result.stdout.includes("pool-recovered");
    } catch (error: any) {
      report.notes.push(`post-fault pool probe: ${String(error?.message ?? error).slice(0, 160)}`);
    }
  } finally {
    probing = false;
    for (const id of owned) await p.destroy(id).catch(() => {});
    const leaked = await listNamed().catch(() => []);
    for (const item of leaked) if (typeof item.id === "string") await p.destroy(item.id).catch(() => {});
    report.cleanupHeld = (await listNamed().catch(() => [{ id: "unknown" }])).length === 0;
    await sql(`delete from pt_bench.failover_markers where id='${marker}'`).catch(() => {});
  }

  report.invariantHeld = report.preconditionsHeld
    && report.faultInjected
    && report.providerReadySec !== null && report.providerReadySec <= 120
    && report.settlementHeld
    && report.rtoSec !== null && report.rtoSec <= 60
    && report.rpoSec === 0
    && report.committedMarkerHeld
    && report.existingGuestMarkerHeld
    && report.lostSuccessfulMutations === 0
    && report.ambiguousMutations === 0
    && report.fencedPromotionHeld
    && report.connectionPoolRecovered
    && report.cleanupHeld;
  return report;
}
