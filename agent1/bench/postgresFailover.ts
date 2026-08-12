// E2 — fail-closed PostgreSQL failover readiness and live-drill guard.
//
// The current agent1 cell has historically run a single PostgreSQL primary on
// agent1-cp. This guard first proves that a distinct streaming standby and a
// failover controller exist. It will never stop the only primary. A future HA
// implementation must extend the guarded section with its architecture-specific
// fenced promotion before E2 can become green.

export interface PostgresFailoverReport {
  benchVersion: 32;
  layer: "L3-chaos";
  case: "e2-postgres-failover";
  lane: "agent1";
  startedAt: string;
  primaryInRecovery: boolean | null;
  streamingStandbys: number | null;
  remoteStreamingStandbys: number | null;
  synchronousStandbys: number | null;
  replicationSlots: number | null;
  patroniActive: boolean;
  repmgrActive: boolean;
  haControllerPresent: boolean;
  distinctStandbyPresent: boolean;
  preconditionsHeld: boolean;
  faultInjected: false;
  requestsAttemptedDuringFailover: 0;
  requestsLostDuringFailover: null;
  ambiguousMutations: null;
  rtoSec: null;
  rpoSec: null;
  fencedPromotionHeld: false;
  connectionPoolRecovered: false;
  invariantHeld: false;
  notes: string[];
}

type Topology = {
  primaryInRecovery: boolean;
  streamingStandbys: number;
  remoteStreamingStandbys: number;
  synchronousStandbys: number;
  replicationSlots: number;
  patroniActive: boolean;
  repmgrActive: boolean;
};

export function failoverPreconditions(topology: Topology): boolean {
  return !topology.primaryInRecovery
    && topology.streamingStandbys >= 1
    && topology.remoteStreamingStandbys >= 1
    && topology.synchronousStandbys >= 1
    && topology.replicationSlots >= 1
    && (topology.patroniActive || topology.repmgrActive);
}

export async function runPostgresFailover(lane: string): Promise<PostgresFailoverReport> {
  if (lane !== "agent1")
    throw new Error(`PostgreSQL failover harness is agent1-only (got lane=${lane})`);

  const report: PostgresFailoverReport = {
    benchVersion: 32,
    layer: "L3-chaos",
    case: "e2-postgres-failover",
    lane: "agent1",
    startedAt: new Date().toISOString(),
    primaryInRecovery: null,
    streamingStandbys: null,
    remoteStreamingStandbys: null,
    synchronousStandbys: null,
    replicationSlots: null,
    patroniActive: false,
    repmgrActive: false,
    haControllerPresent: false,
    distinctStandbyPresent: false,
    preconditionsHeld: false,
    faultInjected: false,
    requestsAttemptedDuringFailover: 0,
    requestsLostDuringFailover: null,
    ambiguousMutations: null,
    rtoSec: null,
    rpoSec: null,
    fencedPromotionHeld: false,
    connectionPoolRecovered: false,
    invariantHeld: false,
    notes: [
      "the guard inspects only the agent1 PostgreSQL topology and emits no connection strings or credentials",
      "fault injection is forbidden unless a synchronous streaming standby, replication slot, and supported failover controller are all proven",
      "E2 stays red until a live primary fault under load proves fenced promotion, bounded RTO/RPO, pool recovery, and zero lost or ambiguous mutations",
    ],
  };

  const script = `set -euo pipefail
test "$(hostname)" = agent1-cp
grep '^PT_PUBLIC_API_URL=' /etc/platinum.env | grep -q 'agent1-api.platinum.dev'
systemctl is-active --quiet postgresql@16-main.service
in_recovery="$(sudo -u postgres psql -AtXqc 'select pg_is_in_recovery()')"
streaming="$(sudo -u postgres psql -AtXqc \"select count(*) from pg_stat_replication where state = 'streaming'\")"
remote_streaming="$(sudo -u postgres psql -AtXqc \"select count(*) from pg_stat_replication where state = 'streaming' and client_addr is not null\")"
synchronous="$(sudo -u postgres psql -AtXqc \"select count(*) from pg_stat_replication where state = 'streaming' and sync_state in ('sync', 'quorum')\")"
slots="$(sudo -u postgres psql -AtXqc 'select count(*) from pg_replication_slots')"
patroni=false
repmgr=false
systemctl is-active --quiet patroni.service 2>/dev/null && patroni=true || true
systemctl is-active --quiet repmgrd.service 2>/dev/null && repmgr=true || true
printf 'primary_in_recovery=%s\\n' "$in_recovery"
printf 'streaming_standbys=%s\\n' "$streaming"
printf 'remote_streaming_standbys=%s\\n' "$remote_streaming"
printf 'synchronous_standbys=%s\\n' "$synchronous"
printf 'replication_slots=%s\\n' "$slots"
printf 'patroni_active=%s\\n' "$patroni"
printf 'repmgr_active=%s\\n' "$repmgr"`;

  const proc = Bun.spawn(["ssh", "agent1-cp", "bash", "-s"], {
    stdin: new Blob([script]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), 15_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0)
    throw new Error(`agent1 PostgreSQL failover preflight failed (${code}): ${stderr.trim().slice(-400)}`);

  const values = Object.fromEntries(stdout.trim().split("\n").map((line) => {
    const split = line.indexOf("=");
    if (split < 1) throw new Error(`invalid PostgreSQL failover preflight line: ${line}`);
    return [line.slice(0, split), line.slice(split + 1)];
  }));
  const integer = (key: string): number => {
    const value = Number(values[key]);
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`invalid PostgreSQL failover preflight value for ${key}`);
    return value;
  };
  const boolean = (key: string): boolean => {
    if (values[key] === "true" || values[key] === "t") return true;
    if (values[key] === "false" || values[key] === "f") return false;
    throw new Error(`invalid PostgreSQL failover preflight value for ${key}`);
  };

  const topology: Topology = {
    primaryInRecovery: boolean("primary_in_recovery"),
    streamingStandbys: integer("streaming_standbys"),
    remoteStreamingStandbys: integer("remote_streaming_standbys"),
    synchronousStandbys: integer("synchronous_standbys"),
    replicationSlots: integer("replication_slots"),
    patroniActive: boolean("patroni_active"),
    repmgrActive: boolean("repmgr_active"),
  };
  report.primaryInRecovery = topology.primaryInRecovery;
  report.streamingStandbys = topology.streamingStandbys;
  report.remoteStreamingStandbys = topology.remoteStreamingStandbys;
  report.synchronousStandbys = topology.synchronousStandbys;
  report.replicationSlots = topology.replicationSlots;
  report.patroniActive = topology.patroniActive;
  report.repmgrActive = topology.repmgrActive;
  report.haControllerPresent = topology.patroniActive || topology.repmgrActive;
  report.distinctStandbyPresent = topology.remoteStreamingStandbys >= 1;
  report.preconditionsHeld = failoverPreconditions(topology);

  if (!report.preconditionsHeld) {
    report.notes.push("safe preconditions were absent, so the sole live primary was not faulted");
    return report;
  }

  report.notes.push("HA prerequisites were visible, but no architecture-specific fenced fault adapter is implemented; fail closed without mutation");
  return report;
}
