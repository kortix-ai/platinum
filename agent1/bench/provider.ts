// Provider driver interface — the fixed contract every sandbox cloud implements
// so the SAME workload runs against us AND e2b/Daytona/Modal through one harness.
// This is the structural defense against "you sandbagged our config": a
// competitor can PR their own driver behind this interface.
//
// Raw fetch, not the SDK — a benchmark must own its own timing and add zero
// client-side overhead into the measured path.

import { errorKind } from "./driver.ts";

export interface SandboxSpec {
  cpu?: number;
  ram_mb?: number;
  disk_gb?: number;
  image?: { base_image: string; default_cpu?: number; default_ram_mb?: number; default_disk_gb?: number };
  template?: string;
}

export interface DiagnosticSnapshot {
  observedAt: string;
  cluster: {
    cpuAllocated: number;
    ramAllocatedMb: number;
    diskAllocatedGb: number;
    runningSandboxes: number;
    recentNoCapacity: number;
  };
  sandboxStates: Record<string, number>;
  commands: { pending: number; inProgress: number; failed: number; oldestInProgressAgeSec: number };
  hosts: Array<{
    id: string;
    state: string;
    cpuTotal: number;
    cpuAllocated: number;
    ramAllocatedMb: number;
    diskAllocatedGb: number;
    cpuUsedPct: number | null;
    load1: number | null;
    heartbeatAgeSec: number | null;
  }>;
}

export interface Provider {
  readonly name: string;
  /** Create a sandbox and (optionally) wait until it can accept a command. Returns a handle id. */
  create(spec: SandboxSpec, opts?: { waitReady?: boolean; timeoutMs?: number }): Promise<string>;
  /** Poll a sandbox's state. */
  state(id: string): Promise<string>;
  /** Run a command; returns exit code + stdout. */
  exec(id: string, cmd: string[]): Promise<{ code: number; stdout: string }>;
  /** Fork/clone a running sandbox → new handle id (or null if unsupported). */
  fork(id: string): Promise<string | null>;
  /** Snapshot → opaque snapshot id (or null). */
  snapshot(id: string): Promise<string | null>;
  /** Stop then start (pause/resume round-trip). */
  stopStart(id: string): Promise<void>;
  /** Destroy + reclaim. */
  destroy(id: string): Promise<void>;
  /** List live sandbox ids (for leak/invariant checks). */
  list(): Promise<string[]>;
  /** Cluster health snapshot — hosts + capacity (for chaos invariants; null if not exposed). */
  hosts?(): Promise<Array<{ id: string; state: string; cpu_total?: number; hb_age_s?: number }>>;
  /** Raw failed HTTP/transport requests observed by the driver, never retried. */
  failureCensus?(): Record<string, number>;
  /** Non-scoring operator telemetry used to root-cause a frontier failure. */
  diagnostics?(): Promise<DiagnosticSnapshot>;
}

const DEBIAN = { base_image: "docker.io/library/debian:bookworm-slim", default_cpu: 1, default_ram_mb: 1024, default_disk_gb: 5 };

export class PlatinumProvider implements Provider {
  readonly name = "platinum";
  private requestFailureKinds: Record<string, number> = {};
  constructor(private api: string, private token: string) {}

  failureCensus(): Record<string, number> { return { ...this.requestFailureKinds }; }
  private recordFailure(kind: string): void {
    this.requestFailureKinds[kind] = (this.requestFailureKinds[kind] ?? 0) + 1;
  }
  private responseFailureKind(status: number, body: any): string {
    const code = typeof body?.code === "string" ? body.code :
      body?.error === "no capacity" ? "no_capacity" : undefined;
    const safeCode = code?.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
    return safeCode ? `http_${status}_${safeCode}` : `http_${status}`;
  }

  private async j(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<{ status: number; d: any }> {
    let r: Response;
    try {
      r = await fetch(this.api + path, {
        method,
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      this.recordFailure(errorKind(error));
      throw error;
    }
    const t = await r.text();
    let d: any; try { d = JSON.parse(t); } catch { d = t; }
    if (r.status >= 400) this.recordFailure(this.responseFailureKind(r.status, d));
    return { status: r.status, d };
  }

  async create(spec: SandboxSpec, opts?: { waitReady?: boolean; timeoutMs?: number }): Promise<string> {
    const image = spec.image ?? { ...DEBIAN, default_cpu: spec.cpu ?? 1, default_ram_mb: spec.ram_mb ?? 1024, default_disk_gb: spec.disk_gb ?? 5 };
    const body: any = spec.template ? { template: spec.template, type: "ephemeral" } : { image, type: "ephemeral" };
    const c = await this.j("POST", "/v1/sandboxes", body, opts?.timeoutMs ?? 60_000);
    if (c.status !== 201 && c.status !== 200) {
      const e: any = new Error(`create ${c.status}: ${JSON.stringify(c.d).slice(0, 120)}`); e.status = c.status; throw e;
    }
    const id = c.d?.id;
    if (!id) { const e: any = new Error(`create no id: ${JSON.stringify(c.d).slice(0, 120)}`); e.status = c.status; throw e; }
    if (opts?.waitReady) await this.waitRunning(id, opts?.timeoutMs ?? 120_000);
    return id;
  }
  private async waitRunning(id: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = await this.state(id);
      if (s === "running") return;
      if (s === "failed") throw Object.assign(new Error("sandbox failed"), { status: 599 });
      await new Promise((r) => setTimeout(r, 400));
    }
    throw Object.assign(new Error("waitRunning timeout"), { status: 598 });
  }
  async state(id: string): Promise<string> {
    const s = await this.j("GET", `/v1/sandboxes/${id}`, undefined, 15_000);
    return s.d?.state ?? "unknown";
  }
  async exec(id: string, cmd: string[]): Promise<{ code: number; stdout: string }> {
    const e = await this.j("POST", `/v1/sandboxes/${id}/exec`, { cmd }, 30_000);
    if (e.status !== 200) throw Object.assign(new Error(`exec ${e.status}`), { status: e.status });
    const r = e.d?.result ?? e.d;
    return { code: r?.exit_code ?? 0, stdout: r?.stdout ?? "" };
  }
  async fork(id: string): Promise<string | null> {
    const f = await this.j("POST", `/v1/sandboxes/${id}/fork`, {}, 60_000);
    if (f.status !== 200 && f.status !== 201) throw Object.assign(new Error(`fork ${f.status}`), { status: f.status });
    return f.d?.id ?? f.d?.sandbox_id ?? null;
  }
  async snapshot(id: string): Promise<string | null> {
    const s = await this.j("POST", `/v1/sandboxes/${id}/snapshot`, {}, 60_000);
    if (s.status !== 200 && s.status !== 202) throw Object.assign(new Error(`snapshot ${s.status}`), { status: s.status });
    return s.d?.snapshot_id ?? s.d?.id ?? null;
  }
  async stopStart(id: string): Promise<void> {
    // The public REST contract takes wait controls as query parameters. Sending
    // SDK-style camelCase fields in the JSON body makes /stop return as soon as
    // it has claimed `stopping`; the immediate /start then races that transition
    // and deterministically returns 409. That measured a client bug, not the
    // platform's waited stop/start path.
    const wait = "wait_timeout_ms=60000";
    const st = await this.j("POST", `/v1/sandboxes/${id}/stop?wait_for_state=stopped&${wait}`, {}, 70_000);
    if (st.status >= 400) throw Object.assign(new Error(`stop ${st.status}`), { status: st.status });
    if (st.d?.state !== "stopped") throw Object.assign(new Error(`stop ended in ${st.d?.state ?? "unknown"}`), { status: 598 });
    const sr = await this.j("POST", `/v1/sandboxes/${id}/start?wait_for_state=running&${wait}`, {}, 70_000);
    if (sr.status >= 400) throw Object.assign(new Error(`start ${sr.status}`), { status: sr.status });
    if (sr.d?.state !== "running") throw Object.assign(new Error(`start ended in ${sr.d?.state ?? "unknown"}`), { status: 598 });
  }
  async destroy(id: string): Promise<void> { await this.j("DELETE", `/v1/sandboxes/${id}`, undefined, 30_000); }
  async list(): Promise<string[]> {
    const l = await this.j("GET", "/v1/sandboxes?limit=1000", undefined, 20_000);
    const items = Array.isArray(l.d) ? l.d : l.d?.sandboxes ?? l.d?.items ?? [];
    return items.map((x: any) => x.id).filter(Boolean);
  }
  async hosts(): Promise<Array<{ id: string; state: string; cpu_total?: number; hb_age_s?: number }>> {
    const h = await this.j("GET", "/v1/admin/hosts", undefined, 15_000);
    const items = Array.isArray(h.d) ? h.d : h.d?.hosts ?? [];
    return items.map((x: any) => ({ id: x.id, state: x.state, cpu_total: x.cpu_total }));
  }

  async diagnostics(): Promise<DiagnosticSnapshot> {
    const [capacity, metrics] = await Promise.all([
      this.j("GET", "/internal/admin/capacity.json", undefined, 15_000),
      this.j("GET", "/metrics", undefined, 15_000),
    ]);
    if (capacity.status !== 200) throw Object.assign(new Error(`capacity diagnostics ${capacity.status}`), { status: capacity.status });
    if (metrics.status !== 200) throw Object.assign(new Error(`metrics diagnostics ${metrics.status}`), { status: metrics.status });
    return diagnosticSnapshot(capacity.d, String(metrics.d ?? ""));
  }
}

function metricValue(metrics: string, name: string, labels = ""): number {
  const escaped = `${name}${labels}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = metrics.match(new RegExp(`^${escaped}\\s+(-?[0-9]+(?:\\.[0-9]+)?)$`, "m"));
  return match ? Number(match[1]) : 0;
}

/** Reduce the operator endpoints to stable, secret-free benchmark evidence.
 * Public IPs, tenant IDs, and audit-event details are deliberately discarded. */
export function diagnosticSnapshot(capacity: any, metrics: string): DiagnosticSnapshot {
  const cluster = capacity?.cluster ?? {};
  const hosts = Array.isArray(capacity?.hosts) ? capacity.hosts : [];
  return {
    observedAt: typeof capacity?.now === "string" ? capacity.now : new Date().toISOString(),
    cluster: {
      cpuAllocated: Number(cluster.cpu_allocated ?? 0),
      ramAllocatedMb: Number(cluster.ram_allocated_mb ?? 0),
      diskAllocatedGb: Number(cluster.disk_allocated_gb ?? 0),
      runningSandboxes: Number(cluster.running_sbx ?? 0),
      recentNoCapacity: Array.isArray(capacity?.recent_no_capacity) ? capacity.recent_no_capacity.length : 0,
    },
    sandboxStates: {
      running: metricValue(metrics, "aec_sandboxes", '{state="running"}'),
      stopped: metricValue(metrics, "aec_sandboxes", '{state="stopped"}'),
      archived: metricValue(metrics, "aec_sandboxes", '{state="archived"}'),
      failedStart: metricValue(metrics, "aec_sandboxes", '{state="failed-start"}'),
    },
    commands: {
      pending: metricValue(metrics, "aec_commands", '{status="pending"}'),
      inProgress: metricValue(metrics, "aec_commands", '{status="in_progress"}'),
      failed: metricValue(metrics, "aec_commands", '{status="failed"}'),
      oldestInProgressAgeSec: metricValue(metrics, "aec_commands_oldest_in_progress_age_s"),
    },
    hosts: hosts.map((host: any) => ({
      id: String(host.id ?? "unknown"),
      state: String(host.state ?? "unknown"),
      cpuTotal: Number(host.cpuTotal ?? 0),
      cpuAllocated: Number(host.cpuAllocated ?? 0),
      ramAllocatedMb: Number(host.ramAllocatedMb ?? 0),
      diskAllocatedGb: Number(host.diskAllocatedGb ?? 0),
      cpuUsedPct: Number.isFinite(Number(host.cpuUsedPct)) ? Number(host.cpuUsedPct) : null,
      load1: Number.isFinite(Number(host.load1)) ? Number(host.load1) : null,
      heartbeatAgeSec: metricValue(metrics, "aec_host_heartbeat_age_s", `{host_id="${String(host.id ?? "unknown")}",ip="${String(host.publicIp ?? "")}"}`) || null,
    })),
  };
}
