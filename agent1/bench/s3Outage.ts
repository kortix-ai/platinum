// F1 process-scoped object-storage outage guard. The fault changes only the
// selected host-agent's PT_S3_ENDPOINT through a transient /run systemd
// drop-in. It does not touch host networking, the durable host.env, or the
// control-plane channel. An independent systemd timer removes the fault even
// if this benchmark process disappears.

import { randomUUID } from "node:crypto";
import type { Provider } from "./provider.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const DROP_IN =
  "/run/systemd/system/platinum-host-agent.service.d/90-pt-bench-s3-outage.conf";

type Host = {
  id: string;
  state: string;
  public_ip?: string;
  proxy_reachable?: boolean;
  last_heartbeat?: string;
  metadata?: Record<string, any>;
};

type Command = {
  id?: string;
  op?: string;
  status?: string;
  sandboxId?: string;
  sandbox_id?: string;
  errorMessage?: string;
  error_message?: string;
  attempts?: number;
  maxAttempts?: number;
  max_attempts?: number;
  createdAt?: string;
  created_at?: string;
};

export interface S3OutageReport {
  benchVersion: 22;
  layer: "L3-chaos";
  case: "f1-s3-outage";
  lane: string;
  startedAt: string;
  targetHostId: string | null;
  targetIndex: number;
  sandboxId: string | null;
  neighbourId: string | null;
  faultDetectedSec: number | null;
  archiveFailureSec: number | null;
  archiveFailureStatus: string | null;
  archiveFailureClass: string | null;
  archiveAttemptsObserved: number | null;
  archiveMaxAttempts: number | null;
  retryExecutionHeld: boolean;
  hostHeartbeatHeld: boolean;
  neighbourProbeAttempts: number;
  neighbourProbeFailures: number;
  neighbourMarkerHeld: boolean;
  localDataHeldDuringOutage: boolean;
  recoverySec: number | null;
  archiveAfterRecoverySec: number | null;
  restoredMarkerHeld: boolean;
  cleanupHeld: boolean;
  rollbackTimerArmed: boolean;
  invariantHeld: boolean;
  notes: string[];
}

export async function runS3Outage(
  p: Provider,
  lane: string,
  api: string,
  token: string,
  targetIndex: number,
): Promise<S3OutageReport> {
  if (lane !== "agent1")
    throw new Error(`S3 outage harness is agent1-only (got lane=${lane})`);
  if (!Number.isInteger(targetIndex) || targetIndex < 0)
    throw new Error("target-index must be a non-negative integer");

  const report: S3OutageReport = {
    benchVersion: 22,
    layer: "L3-chaos",
    case: "f1-s3-outage",
    lane,
    startedAt: new Date().toISOString(),
    targetHostId: null,
    targetIndex,
    sandboxId: null,
    neighbourId: null,
    faultDetectedSec: null,
    archiveFailureSec: null,
    archiveFailureStatus: null,
    archiveFailureClass: null,
    archiveAttemptsObserved: null,
    archiveMaxAttempts: null,
    retryExecutionHeld: false,
    hostHeartbeatHeld: false,
    neighbourProbeAttempts: 0,
    neighbourProbeFailures: 0,
    neighbourMarkerHeld: false,
    localDataHeldDuringOutage: false,
    recoverySec: null,
    archiveAfterRecoverySec: null,
    restoredMarkerHeld: false,
    cleanupHeld: false,
    rollbackTimerArmed: false,
    invariantHeld: false,
    notes: [
      "fault scope is one host-agent S3 endpoint; host networking and the durable host.env are unchanged",
      "a host-local rollback timer removes the transient drop-in after 180 seconds even if the runner dies",
      "success requires honest archive failure, live CP heartbeats, neighbour service, local-byte survival, and S3 archive/restore fidelity after recovery",
    ],
  };

  const request = async (
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 60_000,
  ) => {
    const response = await fetch(api + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: response.status, ok: response.ok, data };
  };
  const hosts = async (): Promise<Host[]> => {
    const response = await request("GET", "/v1/admin/hosts");
    if (!response.ok || !Array.isArray(response.data))
      throw new Error(`host inventory returned ${response.status}`);
    return response.data;
  };
  const detail = async (id: string) => {
    const response = await request("GET", `/v1/sandboxes/${id}`);
    if (!response.ok)
      throw new Error(`sandbox detail ${id} returned ${response.status}`);
    return response.data;
  };
  const setHostState = async (id: string, state: string) => {
    const response = await request("POST", `/v1/admin/hosts/${id}/state`, {
      state,
    });
    if (!response.ok)
      throw new Error(
        `set host ${id} state=${state} returned ${response.status}`,
      );
  };
  const waitFor = async <T>(
    timeoutMs: number,
    probe: () => Promise<T | null>,
  ): Promise<T | null> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await probe().catch(() => null);
      if (value !== null) return value;
      await sleep(500);
    }
    return null;
  };
  const ssh = async (
    ip: string,
    script: string,
    args: string[] = [],
    timeoutMs = 60_000,
  ) => {
    if (!/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(ip))
      throw new Error("unsafe agent1 host IP");
    if (
      !args.every(
        (arg) =>
          /^[A-Za-z0-9_.-]+$/.test(arg) ||
          /^\/run\/pt-bench-s3-rollback-[A-Za-z0-9]+\.sh$/.test(arg),
      )
    )
      throw new Error("unsafe host command argument");
    const proc = Bun.spawn(
      [
        "ssh",
        "-i",
        `${process.env.HOME}/.ssh/platinum_agent1_ed25519`,
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        `ubuntu@${ip}`,
        "sudo",
        "bash",
        "-s",
        "--",
        ...args,
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    proc.stdin.write(script);
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    const output = (stdout + stderr).trim();
    if (code !== 0)
      throw new Error(`host command failed (${code}): ${output.slice(0, 240)}`);
    return output;
  };
  const stopWaited = async (id: string) => {
    const response = await request(
      "POST",
      `/v1/sandboxes/${id}/stop?wait_for_state=stopped&wait_timeout_ms=120000`,
      {},
      150_000,
    );
    if (!response.ok || response.data?.state !== "stopped") {
      throw new Error(
        `waited stop returned ${response.status}/${response.data?.state ?? "unknown"}`,
      );
    }
  };
  const startWaited = async (id: string) => {
    const response = await request(
      "POST",
      `/v1/sandboxes/${id}/start?wait_for_state=running&wait_timeout_ms=120000`,
      {},
      150_000,
    );
    if (!response.ok || response.data?.state !== "running") {
      throw new Error(
        `waited start returned ${response.status}/${response.data?.state ?? "unknown"}`,
      );
    }
  };
  const latestArchiveCommand = async (
    id: string,
    afterMs: number,
  ): Promise<Command | null> => {
    const response = await request(
      "GET",
      `/internal/admin/commands.json?limit=100&q=${encodeURIComponent(id)}`,
    );
    if (!response.ok) return null;
    const rows: Command[] = Array.isArray(response.data?.rows)
      ? response.data.rows
      : [];
    return (
      rows.find((row) => {
        const created = Date.parse(row.createdAt ?? row.created_at ?? "");
        return (
          row.op === "sandbox.archive" &&
          (row.sandboxId ?? row.sandbox_id) === id &&
          created >= afterMs - 2_000
        );
      }) ?? null
    );
  };

  let originalHosts: Host[] = [];
  let target: Host | null = null;
  const owned = new Set<string>();
  const runKey = randomUUID().replaceAll("-", "");
  const rollbackUnit = `pt-bench-s3-rollback-${runKey}`;
  const rollbackScript = `/run/${rollbackUnit}.sh`;
  const restoreStates = async () => {
    for (const host of originalHosts) {
      if (["ready", "draining", "quarantined"].includes(host.state)) {
        await setHostState(host.id, host.state).catch((error) =>
          report.notes.push(`state restore ${host.id}: ${error.message}`),
        );
      }
    }
  };
  const rollback = async () => {
    if (!target?.public_ip) return;
    await ssh(
      target.public_ip,
      `set -euo pipefail
unit="$1"
script="$2"
systemctl stop "$unit.timer" >/dev/null 2>&1 || true
systemctl stop "$unit.service" >/dev/null 2>&1 || true
rm -f "${DROP_IN}"
rm -f "$script"
systemctl daemon-reload
systemctl restart platinum-host-agent
`,
      [rollbackUnit, rollbackScript],
      60_000,
    );
  };

  try {
    originalHosts = await hosts();
    const ready = originalHosts
      .filter(
        (host) =>
          host.state === "ready" &&
          host.proxy_reachable &&
          host.public_ip &&
          host.metadata?.s3Configured === true,
      )
      .sort((a, b) => a.id.localeCompare(b.id));
    if (ready.length < 2)
      throw new Error(
        "F1 guard requires two ready, proxy-reachable, S3-capable agent1 hosts",
      );
    if (targetIndex >= ready.length)
      throw new Error(
        `target-index ${targetIndex} exceeds ready host count ${ready.length}`,
      );
    target = ready[targetIndex];
    report.targetHostId = target.id;

    const templates = await request("GET", "/v1/templates");
    const template = Array.isArray(templates.data)
      ? templates.data.find((item: any) => item.state === "ready")
      : null;
    if (!template?.name) throw new Error("no ready lane template");
    const createBody = {
      template: template.name,
      type: "ephemeral",
      cpu: Math.max(1, Number(template.defaultCpu ?? 1)),
      ram_mb: Math.max(256, Number(template.defaultRamMb ?? 1024)),
      disk_gb: Math.max(2, Number(template.defaultDiskGb ?? 5)),
      metadata: { bench: "f1-s3-outage", run: report.startedAt },
    };
    const quarantinePeers = async () => {
      for (const host of originalHosts)
        if (host.id !== target!.id && host.state === "ready")
          await setHostState(host.id, "quarantined");
    };
    const restorePeers = async () => {
      for (const host of originalHosts)
        if (host.id !== target!.id && host.state === "ready")
          await setHostState(host.id, "ready");
    };
    const createOnTarget = async () => {
      const created = await request(
        "POST",
        "/v1/sandboxes?wait_for_state=running&wait_timeout_ms=120000",
        createBody,
        150_000,
      );
      if (!created.ok || !created.data?.id)
        throw new Error(`target create returned ${created.status}`);
      owned.add(created.data.id);
      const placed = created.data.host_id ?? created.data.hostId;
      if (placed !== target!.id)
        throw new Error(
          `expected placement on ${target!.id}, got ${placed ?? "unknown"}`,
        );
      return created.data.id as string;
    };

    await quarantinePeers();
    report.sandboxId = await createOnTarget();
    report.neighbourId = await createOnTarget();
    await restorePeers();
    const marker = `f1-${runKey}`;
    const seed = await p.exec(report.sandboxId, [
      "sh",
      "-c",
      `printf %s ${marker} > /root/.pt-f1-marker; sync; cat /root/.pt-f1-marker`,
    ]);
    const neighbourSeed = await p.exec(report.neighbourId, [
      "sh",
      "-c",
      `printf %s ${marker} > /root/.pt-f1-neighbour; sync; cat /root/.pt-f1-neighbour`,
    ]);
    if (
      seed.code !== 0 ||
      seed.stdout !== marker ||
      neighbourSeed.code !== 0 ||
      neighbourSeed.stdout !== marker
    ) {
      throw new Error("failed to seed F1 byte-fidelity markers");
    }
    await stopWaited(report.sandboxId);

    const beforeHeartbeat = Date.parse(target.last_heartbeat ?? "");
    const faultAt = Date.now();
    await ssh(
      target.public_ip!,
      `set -euo pipefail
unit="$1"
script="$2"
drop_in="${DROP_IN}"
test ! -e "$drop_in"
cat > "$script" <<'ROLLBACK'
#!/bin/bash
set -euo pipefail
rm -f "${DROP_IN}"
systemctl daemon-reload
systemctl restart platinum-host-agent
ROLLBACK
chmod 700 "$script"
systemd-run --quiet --unit="$unit" --on-active=180s /bin/bash "$script"
mkdir -p "$(dirname "$drop_in")"
printf '%s\n' '[Service]' 'ExecStart=' 'ExecStart=/usr/bin/env PT_S3_ENDPOINT=http://127.0.0.1:9 /usr/local/bin/host-agent' > "$drop_in"
systemctl daemon-reload
systemctl restart platinum-host-agent
`,
      [rollbackUnit, rollbackScript],
      60_000,
    );
    report.rollbackTimerArmed = true;

    const faultHost = await waitFor(30_000, async () => {
      const host = (await hosts()).find((item) => item.id === target!.id);
      const heartbeat = Date.parse(host?.last_heartbeat ?? "");
      return host?.state === "ready" &&
        host.proxy_reachable === true &&
        host.metadata?.s3Configured === false &&
        Number.isFinite(heartbeat) &&
        (!Number.isFinite(beforeHeartbeat) || heartbeat > beforeHeartbeat)
        ? host
        : null;
    });
    if (!faultHost)
      throw new Error(
        "host did not advertise S3 degradation while retaining a fresh heartbeat",
      );
    report.faultDetectedSec = Math.round((Date.now() - faultAt) / 100) / 10;
    report.hostHeartbeatHeld = true;

    const probeUntil = Date.now() + 3_000;
    while (Date.now() < probeUntil) {
      report.neighbourProbeAttempts++;
      const result = await p
        .exec(report.neighbourId, ["sh", "-c", "cat /root/.pt-f1-neighbour"])
        .catch(() => null);
      if (!result || result.code !== 0 || result.stdout !== marker)
        report.neighbourProbeFailures++;
      await sleep(250);
    }

    const archiveAt = Date.now();
    const archiveResponse = await request(
      "POST",
      `/v1/sandboxes/${report.sandboxId}/archive`,
      {},
    );
    if (!archiveResponse.ok)
      throw new Error(`archive submission returned ${archiveResponse.status}`);
    const failedCommand = await waitFor(120_000, async () => {
      const command = await latestArchiveCommand(report.sandboxId!, archiveAt);
      return command?.status === "failed" ? command : null;
    });
    if (!failedCommand)
      throw new Error(
        "archive did not exhaust its retries within 120 seconds of the scoped S3 outage",
      );
    report.archiveFailureSec = Math.round((Date.now() - archiveAt) / 100) / 10;
    report.archiveFailureStatus = failedCommand.status ?? null;
    report.archiveAttemptsObserved = Number(failedCommand.attempts ?? 0);
    report.archiveMaxAttempts = Number(
      failedCommand.maxAttempts ?? failedCommand.max_attempts ?? 0,
    );
    // attempts counts executions when completion is recorded, so max_attempts=3
    // terminalizes with attempts=3. The first two failures are re-enqueued.
    // The pre-fix host ACKed the first retry but suppressed its execution, leaving
    // the row in_progress at attempts=1 for the 1,800-second visibility timeout.
    report.retryExecutionHeld =
      report.archiveMaxAttempts >= 2 &&
      report.archiveAttemptsObserved === report.archiveMaxAttempts;
    const failure =
      failedCommand.errorMessage ?? failedCommand.error_message ?? "";
    report.archiveFailureClass = /archive s3 upload/i.test(failure)
      ? "archive_s3_upload"
      : "unexpected";
    if (/cannot\s+stat|data\s*lost/i.test(failure))
      throw new Error(
        "retryable S3 failure carried a destructive data-loss marker",
      );
    const stopped = await waitFor(30_000, async () =>
      (await detail(report.sandboxId!)).state === "stopped" ? true : null,
    );
    if (!stopped)
      throw new Error("failed archive did not converge back to stopped");

    await startWaited(report.sandboxId);
    const localRead = await p.exec(report.sandboxId, [
      "sh",
      "-c",
      "cat /root/.pt-f1-marker",
    ]);
    report.localDataHeldDuringOutage =
      localRead.code === 0 && localRead.stdout === marker;
    await stopWaited(report.sandboxId);

    const recoveryAt = Date.now();
    await rollback();
    report.rollbackTimerArmed = false;
    const recoveredHost = await waitFor(90_000, async () => {
      const host = (await hosts()).find((item) => item.id === target!.id);
      return host?.state === "ready" &&
        host.proxy_reachable === true &&
        host.metadata?.s3Configured === true
        ? host
        : null;
    });
    if (!recoveredHost)
      throw new Error("host S3 capability did not recover within 90 seconds");
    report.recoverySec = Math.round((Date.now() - recoveryAt) / 100) / 10;

    report.neighbourProbeAttempts++;
    const finalNeighbour = await p
      .exec(report.neighbourId, ["sh", "-c", "cat /root/.pt-f1-neighbour"])
      .catch(() => null);
    if (
      !finalNeighbour ||
      finalNeighbour.code !== 0 ||
      finalNeighbour.stdout !== marker
    )
      report.neighbourProbeFailures++;
    report.neighbourMarkerHeld =
      report.neighbourProbeAttempts > 0 && report.neighbourProbeFailures === 0;

    const archiveRecoveryAt = Date.now();
    const recoveredArchive = await request(
      "POST",
      `/v1/sandboxes/${report.sandboxId}/archive`,
      {},
    );
    if (!recoveredArchive.ok)
      throw new Error(
        `recovery archive submission returned ${recoveredArchive.status}`,
      );
    const archived = await waitFor(180_000, async () =>
      (await detail(report.sandboxId!)).state === "archived" ? true : null,
    );
    if (!archived)
      throw new Error("archive did not reach archived after S3 recovery");
    report.archiveAfterRecoverySec =
      Math.round((Date.now() - archiveRecoveryAt) / 100) / 10;

    await startWaited(report.sandboxId);
    const restoredRead = await p.exec(report.sandboxId, [
      "sh",
      "-c",
      "cat /root/.pt-f1-marker",
    ]);
    report.restoredMarkerHeld =
      restoredRead.code === 0 && restoredRead.stdout === marker;
    report.invariantHeld =
      report.archiveFailureClass === "archive_s3_upload" &&
      report.retryExecutionHeld &&
      report.hostHeartbeatHeld &&
      report.neighbourMarkerHeld &&
      report.localDataHeldDuringOutage &&
      report.recoverySec !== null &&
      report.archiveAfterRecoverySec !== null &&
      report.restoredMarkerHeld;
  } catch (error: any) {
    report.notes.push(`failure: ${error?.message ?? String(error)}`);
  } finally {
    if (report.rollbackTimerArmed) {
      await rollback()
        .then(() => {
          report.rollbackTimerArmed = false;
        })
        .catch((error) => {
          report.notes.push(
            `fault rollback failed: ${error?.message ?? String(error)}`,
          );
          report.invariantHeld = false;
        });
    }
    await restoreStates();
    await Promise.allSettled([...owned].map((id) => p.destroy(id)));
    const live = await p.list().catch(() => []);
    report.cleanupHeld = ![...owned].some((id) => live.includes(id));
    if (!report.cleanupHeld || report.rollbackTimerArmed)
      report.invariantHeld = false;
  }
  return report;
}
