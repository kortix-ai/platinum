// E1 — bounded live PostgreSQL outage on the agent1 control plane.
//
// The fault stops only the lane-local PostgreSQL cluster. Before the stop, an
// independent transient systemd timer is armed on agent1-cp to start PostgreSQL
// again even if the benchmark runner disappears. No configuration file or
// durable unit is changed.

import { randomUUID } from "node:crypto";
import type { Provider } from "./provider.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type ProbeCounts = {
  attempts: number;
  statuses: Record<string, number>;
  codes: Record<string, number>;
};

export interface PostgresOutageReport {
  benchVersion: 31;
  layer: "L3-chaos";
  case: "e1-postgres-outage";
  lane: "agent1";
  startedAt: string;
  faultDurationSec: number | null;
  alertDetectionSec: number | null;
  alertDbUnreachableHeld: boolean;
  alertBlindnessMessageHeld: boolean;
  rollbackTimerArmed: boolean;
  health: ProbeCounts;
  authenticatedReads: ProbeCounts;
  existingGuestExec: ProbeCounts;
  createAttempts: ProbeCounts;
  gracefulCreateRefusalHeld: boolean;
  successfulCreatesDuringFault: number;
  phantomSandboxesAfterRecovery: number;
  recoverySec: number | null;
  existingGuestMarkerHeld: boolean;
  postRecoveryLivenessHeld: boolean;
  cleanupHeld: boolean;
  invariantHeld: boolean;
  notes: string[];
}

export function gracefulDatabaseRefusal(counts: ProbeCounts): boolean {
  if (counts.attempts === 0) return false;
  if (Object.keys(counts.statuses).some((status) => status !== "503")) return false;
  return counts.codes.database_unavailable === counts.attempts;
}

function blankCounts(): ProbeCounts {
  return { attempts: 0, statuses: {}, codes: {} };
}

function bump(counts: ProbeCounts, status: number | string, code?: string): void {
  counts.attempts++;
  const statusKey = String(status);
  counts.statuses[statusKey] = (counts.statuses[statusKey] ?? 0) + 1;
  if (code) counts.codes[code] = (counts.codes[code] ?? 0) + 1;
}

export async function runPostgresOutage(
  p: Provider,
  lane: string,
  api: string,
  token: string,
): Promise<PostgresOutageReport> {
  if (lane !== "agent1")
    throw new Error(`PostgreSQL outage harness is agent1-only (got lane=${lane})`);
  if (api !== "https://agent1-api.platinum.dev")
    throw new Error(`PostgreSQL outage harness refuses non-agent1 API ${api}`);

  const report: PostgresOutageReport = {
    benchVersion: 31,
    layer: "L3-chaos",
    case: "e1-postgres-outage",
    lane: "agent1",
    startedAt: new Date().toISOString(),
    faultDurationSec: null,
    alertDetectionSec: null,
    alertDbUnreachableHeld: false,
    alertBlindnessMessageHeld: false,
    rollbackTimerArmed: false,
    health: blankCounts(),
    authenticatedReads: blankCounts(),
    existingGuestExec: blankCounts(),
    createAttempts: blankCounts(),
    gracefulCreateRefusalHeld: false,
    successfulCreatesDuringFault: 0,
    phantomSandboxesAfterRecovery: 0,
    recoverySec: null,
    existingGuestMarkerHeld: false,
    postRecoveryLivenessHeld: false,
    cleanupHeld: false,
    invariantHeld: false,
    notes: [
      "fault scope is only postgresql@16-main.service on the exact agent1 control plane",
      "a host-local transient timer restores PostgreSQL after 90 seconds if the runner disappears",
      "a graceful refusal is fixed at HTTP 503 plus code=database_unavailable; generic 500s are red",
      "success requires the installed alert to name its blindness, zero successful or phantom creates, bounded recovery, marker fidelity, and end-to-end post-recovery liveness",
    ],
  };

  const runKey = randomUUID().replaceAll("-", "");
  const prefix = `dbout-${runKey.slice(0, 12)}`;
  const rollbackUnit = `pt-bench-db-rollback-${runKey}`;
  const rollbackScript = `/run/${rollbackUnit}.sh`;
  const owned = new Set<string>();
  let markerId: string | null = null;
  let faultAtMs: number | null = null;
  let faultActive = false;

  const request = async (
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 2_000,
    headers: Record<string, string> = {},
  ): Promise<{ status: number | "timeout" | "network"; code?: string; data?: any }> => {
    try {
      const response = await fetch(api + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      let data: any;
      try { data = JSON.parse(text); } catch { data = text; }
      const code = typeof data?.code === "string" ? data.code : undefined;
      return { status: response.status, code, data };
    } catch (error: any) {
      return {
        status: error?.name === "TimeoutError" ? "timeout" : "network",
        code: error?.cause?.code,
      };
    }
  };

  const ssh = async (action: "preflight" | "arm" | "fault" | "inspect" | "recover" | "release", epochMs = 0) => {
    if (!/^[A-Za-z0-9.-]+$/.test(rollbackUnit) || !/^\/run\/[A-Za-z0-9.-]+\.sh$/.test(rollbackScript))
      throw new Error("unsafe rollback identity");
    const script = `set -euo pipefail
action="$1"
unit="$2"
rollback="$3"
epoch_ms="$4"
pg_unit=postgresql@16-main.service
fault_lock=/run/pt-bench-db-outage.lock

identity() {
  test "$(hostname)" = agent1-cp
  grep '^PT_PUBLIC_API_URL=' /etc/platinum.env | grep -q 'agent1-api.platinum.dev'
  systemctl cat "$pg_unit" >/dev/null
}

identity
case "$action" in
  preflight)
    systemctl is-active --quiet "$pg_unit"
    systemctl is-active --quiet platinum-alert-cron.timer
    test ! -e "$fault_lock"
    test -z "$(systemctl list-timers --all 'pt-bench-db-rollback-*' --no-legend 2>/dev/null || true)"
    printf 'PREFLIGHT=ok\\n'
    ;;
  arm)
    if ! mkdir "$fault_lock"; then
      printf 'another postgres-outage guard owns %s\\n' "$fault_lock" >&2
      exit 65
    fi
    printf '%s\\n' "$unit" >"$fault_lock/owner"
    cat >"$rollback" <<'ROLLBACK'
#!/bin/bash
set -u
systemctl start postgresql@16-main.service
for _ in $(seq 1 30); do
  pg_isready -q && break
  sleep 1
done
rm -rf /run/pt-bench-db-outage.lock
rm -f "$0"
ROLLBACK
    chmod 0700 "$rollback"
    if ! systemd-run --quiet --unit="$unit" --on-active=90s --timer-property=AccuracySec=1s /bin/bash "$rollback"; then
      rm -f "$rollback"
      rm -rf "$fault_lock"
      exit 66
    fi
    systemctl is-active --quiet "$unit.timer"
    printf 'ARMED=1\\n'
    ;;
  fault)
    systemctl is-active --quiet "$unit.timer"
    systemctl stop "$pg_unit"
    ! systemctl is-active --quiet "$pg_unit"
    systemctl reset-failed platinum-alert-cron.service >/dev/null 2>&1 || true
    systemctl start --no-block platinum-alert-cron.service
    printf 'FAULT_AT_MS=%s\\n' "$(date +%s%3N)"
    ;;
  inspect)
    since="@$((epoch_ms / 1000))"
    logs="$(journalctl -u platinum-alert-cron.service --since "$since" --no-pager -o cat 2>/dev/null || true)"
    if grep -q 'db_unreachable' <<<"$logs"; then printf 'DB_ALERT=1\\n'; else printf 'DB_ALERT=0\\n'; fi
    if grep -q 'all-zero metrics mean NOTHING' <<<"$logs"; then printf 'BLINDNESS=1\\n'; else printf 'BLINDNESS=0\\n'; fi
    first="$(journalctl -u platinum-alert-cron.service --since "$since" --no-pager -o short-unix 2>/dev/null | grep 'db_unreachable' | head -n1 | awk '{print $1}' || true)"
    if test -n "$first"; then awk -v first="$first" 'BEGIN { printf "ALERT_AT_MS=%.0f\\n", first * 1000 }'; fi
    ;;
  recover)
    started="$(date +%s%3N)"
    systemctl start "$pg_unit"
    for _ in $(seq 1 30); do
      if systemctl is-active --quiet "$pg_unit" && pg_isready -q; then
        now="$(date +%s%3N)"
        printf 'RECOVERY_MS=%s\\n' "$((now - started))"
        systemctl stop "$unit.timer" >/dev/null 2>&1 || true
        systemctl reset-failed "$unit.service" >/dev/null 2>&1 || true
        rm -f "$rollback"
        exit 0
      fi
      sleep 1
    done
    exit 40
    ;;
  release)
    systemctl stop "$unit.timer" >/dev/null 2>&1 || true
    systemctl reset-failed "$unit.service" >/dev/null 2>&1 || true
    rm -f "$rollback"
    rm -rf "$fault_lock"
    printf 'RELEASED=1\\n'
    ;;
  *) exit 64 ;;
esac
`;
    const proc = Bun.spawn([
      "ssh", "-o", "BatchMode=yes", "agent1-cp", "sudo", "bash", "-s", "--",
      action, rollbackUnit, rollbackScript, String(epochMs),
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(script);
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill("SIGKILL"), 45_000);
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (code !== 0)
      throw new Error(`agent1-cp ${action} failed (${code}): ${(stdout + stderr).trim().slice(-400)}`);
    return Object.fromEntries(stdout.trim().split("\n").filter(Boolean).map((line) => {
      const at = line.indexOf("=");
      return at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at + 1)];
    }));
  };

  const listNamed = async (): Promise<Array<{ id: string; name?: string }>> => {
    const response = await request("GET", "/v1/sandboxes?limit=1000", undefined, 10_000);
    if (response.status !== 200) throw new Error(`sandbox list returned ${response.status}`);
    const items = Array.isArray(response.data)
      ? response.data
      : response.data?.sandboxes ?? response.data?.items ?? [];
    return items.filter((item: any) => typeof item?.id === "string");
  };

  const cleanup = async () => {
    if (markerId) owned.add(markerId);
    // Outage-time creates can finish their transaction after the client timed
    // out and even after PostgreSQL first recovers. Re-scan through a quiet
    // window instead of doing one eager delete: the exact E1 failure this guard
    // detects must never become benchmark residue.
    const deadline = Date.now() + 30_000;
    let quietSince = 0;
    while (Date.now() < deadline) {
      let named: Array<{ id: string; name?: string }> = [];
      try { named = (await listNamed()).filter((item) => item.name?.startsWith(prefix)); }
      catch { await sleep(500); continue; }
      for (const item of named) owned.add(item.id);
      await Promise.all([...owned].map((id) => p.destroy(id).catch(() => {})));
      if (named.length === 0) {
        if (quietSince === 0) quietSince = Date.now();
        if (Date.now() - quietSince >= 5_000) {
          report.cleanupHeld = true;
          return;
        }
      } else {
        quietSince = 0;
      }
      await sleep(500);
    }
    report.cleanupHeld = false;
  };

  try {
    await ssh("preflight");
    markerId = await p.create({
      image: {
        base_image: "docker.io/library/debian:bookworm-slim",
        default_cpu: 1,
        default_ram_mb: 1024,
        default_disk_gb: 5,
      },
    }, { waitReady: true, timeoutMs: 120_000 });
    owned.add(markerId);
    const marker = await p.exec(markerId, ["sh", "-c", `printf %s ${runKey} >/root/${prefix}.marker && cat /root/${prefix}.marker`]);
    if (marker.code !== 0 || marker.stdout.trim() !== runKey)
      throw new Error("could not establish the pre-fault guest marker");

    const armed = await ssh("arm");
    report.rollbackTimerArmed = armed.ARMED === "1";
    const fault = await ssh("fault");
    faultAtMs = Number(fault.FAULT_AT_MS);
    if (!Number.isFinite(faultAtMs)) throw new Error("fault injector returned no timestamp");
    faultActive = true;

    const background = (async () => {
      while (faultActive) {
        const [health, reads, exec] = await Promise.all([
          request("GET", "/health", undefined, 1_500),
          request("GET", "/v1/sandboxes?limit=1", undefined, 1_500),
          request("POST", `/v1/sandboxes/${markerId}/exec`, { cmd: ["sh", "-c", `cat /root/${prefix}.marker`] }, 1_500),
        ]);
        bump(report.health, health.status, health.code);
        bump(report.authenticatedReads, reads.status, reads.code);
        bump(report.existingGuestExec, exec.status, exec.code);
        await sleep(250);
      }
    })();

    const createJobs: Promise<void>[] = [];
    for (let i = 0; i < 12; i++) {
      createJobs.push((async (n: number) => {
        const name = `${prefix}-${n}`;
        const response = await request("POST", "/v1/sandboxes", {
          name,
          image: {
            base_image: "docker.io/library/debian:bookworm-slim",
            default_cpu: 1,
            default_ram_mb: 1024,
            default_disk_gb: 5,
          },
        }, 4_000, { "idempotency-key": `${prefix}-${n}-request` });
        bump(report.createAttempts, response.status, response.code);
        if (response.status === 200 || response.status === 201) {
          report.successfulCreatesDuringFault++;
          if (typeof response.data?.id === "string") owned.add(response.data.id);
        }
      })(i));
      await sleep(500);
    }

    const alertDeadline = Date.now() + 40_000;
    while (Date.now() < alertDeadline) {
      const inspection = await ssh("inspect", faultAtMs);
      report.alertDbUnreachableHeld = inspection.DB_ALERT === "1";
      report.alertBlindnessMessageHeld = inspection.BLINDNESS === "1";
      const alertAtMs = Number(inspection.ALERT_AT_MS);
      if (Number.isFinite(alertAtMs)) report.alertDetectionSec = (alertAtMs - faultAtMs) / 1000;
      if (report.alertDbUnreachableHeld && report.alertBlindnessMessageHeld) break;
      await sleep(1_000);
    }
    await Promise.all(createJobs);

    const recoverStarted = Date.now();
    const recovered = await ssh("recover");
    const serviceRecoveryMs = Number(recovered.RECOVERY_MS);
    const recoveryDeadline = Date.now() + 30_000;
    while (Date.now() < recoveryDeadline) {
      const response = await request("GET", "/v1/sandboxes?limit=1", undefined, 2_000);
      if (response.status === 200) break;
      await sleep(250);
    }
    report.recoverySec = (Date.now() - recoverStarted) / 1000;
    if (Number.isFinite(serviceRecoveryMs))
      report.notes.push(`postgres service readiness=${(serviceRecoveryMs / 1000).toFixed(3)}s`);
    faultActive = false;
    await background;
    report.faultDurationSec = (Date.now() - faultAtMs) / 1000;

    await sleep(5_000);
    const named = (await listNamed()).filter((item) => item.name?.startsWith(prefix) && item.id !== markerId);
    report.phantomSandboxesAfterRecovery = named.length;
    for (const item of named) owned.add(item.id);

    const recoveredMarker = await p.exec(markerId, ["sh", "-c", `cat /root/${prefix}.marker`]).catch(() => null);
    report.existingGuestMarkerHeld = recoveredMarker?.code === 0 && recoveredMarker.stdout.trim() === runKey;

    let liveId: string | null = null;
    try {
      liveId = await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 120_000 });
      owned.add(liveId);
      const live = await p.exec(liveId, ["sh", "-c", "echo db-recovered"]);
      report.postRecoveryLivenessHeld = live.code === 0 && live.stdout.includes("db-recovered");
    } catch (error: any) {
      report.notes.push(`post-recovery liveness: ${String(error?.message ?? error).slice(0, 160)}`);
    }

    report.gracefulCreateRefusalHeld = gracefulDatabaseRefusal(report.createAttempts);
  } finally {
    faultActive = false;
    if (faultAtMs !== null) {
      await ssh("recover").catch((error) => report.notes.push(`recovery fallback: ${error.message}`));
    }
    await cleanup().catch((error) => report.notes.push(`cleanup: ${error.message}`));
    await ssh("release").catch((error) => report.notes.push(`fault-lock release: ${error.message}`));
  }

  report.invariantHeld =
    report.rollbackTimerArmed &&
    report.alertDbUnreachableHeld &&
    report.alertBlindnessMessageHeld &&
    report.gracefulCreateRefusalHeld &&
    report.successfulCreatesDuringFault === 0 &&
    report.phantomSandboxesAfterRecovery === 0 &&
    report.recoverySec !== null && report.recoverySec <= 30 &&
    report.existingGuestMarkerHeld &&
    report.postRecoveryLivenessHeld &&
    report.cleanupHeld;
  return report;
}
