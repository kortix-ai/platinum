// Custom domain alerts for Platinum — the checks no off-the-shelf tool can
// write, because they need to know what a "stuck sandbox" or a "silent host" is.
//
// Runs on the control-plane host on a systemd timer (see
// infra/systemd/platinum-alert-cron.*). Each run queries Postgres for a small
// set of high-signal anomalies and, if any threshold is breached, POSTs a
// summary to PT_ALERT_WEBHOOK_URL (a Better Stack incident webhook or a Slack
// webhook — the body carries both a `text` and a structured `alerts` array).
//
// Idempotent and cheap: indexed count queries, no writes. No webhook set → it
// prints the findings and exits 0, so an operator can dry-run it by hand.
//
// The checks are deliberately the ones backed by RELIABLE timestamps, so they
// don't cry wolf:
//   - stuck_provisioning : created_at is exactly the state-entry time here.
//   - host_silent        : last_heartbeat is authoritative.
//   - queue_backlog      : a pending command older than N min isn't being picked.
//   - failed_commands    : finished_at bounds a recent failure burst.
//   - host_disk          : allocation vs capacity, a capacity early-warning.

import postgres from 'postgres';

export type Severity = 'critical' | 'warning';

export interface Alert {
  key: string;
  severity: Severity;
  message: string;
  count: number;
}

export interface Config {
  stuckProvisioningMin: number;
  hostSilentMin: number;
  queueBacklogMin: number;
  failedWindowMin: number;
  failedCountThreshold: number;
  diskFullPct: number;
  webhookUrl: string;
}

export function readConfig(env: Record<string, string | undefined> = process.env): Config {
  const num = (k: string, d: number) => {
    const v = Number(env[k]);
    // floor: several of these are bound into make_interval(mins => …), whose
    // arg is a Postgres integer — a fractional value (e.g. "2.5") would throw
    // and abort the whole run.
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : d;
  };
  return {
    stuckProvisioningMin: num('PT_ALERT_STUCK_PROVISIONING_MIN', 3),
    hostSilentMin:        num('PT_ALERT_HOST_SILENT_MIN', 3),
    queueBacklogMin:      num('PT_ALERT_QUEUE_BACKLOG_MIN', 2),
    failedWindowMin:      num('PT_ALERT_FAILED_WINDOW_MIN', 5),
    failedCountThreshold: num('PT_ALERT_FAILED_COUNT', 5),
    diskFullPct:          num('PT_ALERT_DISK_FULL_PCT', 90),
    webhookUrl:           env.PT_ALERT_WEBHOOK_URL ?? '',
  };
}

// Raw metrics gathered from the DB — separated from evaluation so evaluate() is
// pure and unit-testable without a database.
export interface Metrics {
  stuckProvisioning: number;
  silentHosts: number;
  queueBacklog: number;
  failedCommands: number;
  fullHosts: number;
  // Added after the 2026-07-21 archive storm (invisible for 90 min):
  hostErrorSpike: number;   // max error host_events on ANY single host in 5 min
  cordonedOrDiskCrit: number; // hosts auto-cordoned or actually >92% disk-used
}

export async function gather(sql: postgres.Sql, cfg: Config): Promise<Metrics> {
  // Each check runs independently (allSettled): a single failing query degrades
  // just THAT metric to 0 (logged) instead of silencing every alert for the run
  // — a broken query must never hide an unrelated host_silent critical.
  const checks: [keyof Metrics, Promise<{ n: number }[]>][] = [
    // Only 'provisioning': created_at is the state-entry time for a fresh spawn.
    // 'starting' (resume/resize/unarchive) carries the row's OLD created_at, so
    // keying on it would false-critical every routine resume — excluded.
    ['stuckProvisioning', sql`SELECT count(*)::int AS n FROM sandboxes
        WHERE deleted_at IS NULL AND state = 'provisioning'
          AND created_at < now() - make_interval(mins => ${cfg.stuckProvisioningMin})`],
    ['silentHosts', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready' AND last_heartbeat < now() - make_interval(mins => ${cfg.hostSilentMin})`],
    ['queueBacklog', sql`SELECT count(*)::int AS n FROM host_commands
        WHERE status = 'pending' AND created_at < now() - make_interval(mins => ${cfg.queueBacklogMin})`],
    ['failedCommands', sql`SELECT count(*)::int AS n FROM host_commands
        WHERE status = 'failed' AND finished_at > now() - make_interval(mins => ${cfg.failedWindowMin})`],
    ['fullHosts', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready' AND disk_total_gb > 0
          AND disk_allocated_gb::float / disk_total_gb >= ${cfg.diskFullPct} / 100.0`],
    // A per-host error-event spike is the fingerprint of a host melting down
    // (the 2026-07-21 storm emitted 362 cmd_failed on one host). max-over-hosts
    // so ONE bad host trips it regardless of how healthy the rest are.
    ['hostErrorSpike', sql`SELECT COALESCE(max(cnt), 0)::int AS n FROM (
        SELECT count(*) AS cnt FROM host_events
         WHERE severity = 'error' AND ts > now() - make_interval(mins => 5)
         GROUP BY host_id) x`],
    // A host the reconciler auto-cordoned, or one whose ACTUAL disk-used (not
    // just allocation) crossed the danger band — either means it can't safely
    // take new work and a human should look.
    ['cordonedOrDiskCrit', sql`SELECT count(*)::int AS n FROM hosts
        WHERE state = 'ready'
          AND ((metadata->>'cordoned') = 'true'
               OR COALESCE((1 - (metadata->'diskUsage'->>'fsAvailBytes')::float
                              / NULLIF((metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) > 92)`],
  ];
  const m: Metrics = { stuckProvisioning: 0, silentHosts: 0, queueBacklog: 0, failedCommands: 0, fullHosts: 0, hostErrorSpike: 0, cordonedOrDiskCrit: 0 };
  const settled = await Promise.allSettled(checks.map(([, q]) => q));
  settled.forEach((r, i) => {
    const key = checks[i][0];
    if (r.status === 'fulfilled') m[key] = r.value[0].n;
    else console.error(`[alert-cron] check ${key} failed:`, (r.reason as any)?.message ?? r.reason);
  });
  return m;
}

// Pure: metrics + config → the alerts that should fire.
export function evaluate(m: Metrics, cfg: Config): Alert[] {
  const alerts: Alert[] = [];
  if (m.stuckProvisioning > 0)
    alerts.push({ key: 'stuck_provisioning', severity: 'critical', count: m.stuckProvisioning,
      message: `${m.stuckProvisioning} sandbox(es) stuck in provisioning >${cfg.stuckProvisioningMin}m (host-agent not completing spawns?)` });
  if (m.silentHosts > 0)
    alerts.push({ key: 'host_silent', severity: 'critical', count: m.silentHosts,
      message: `${m.silentHosts} ready host(s) silent >${cfg.hostSilentMin}m (no heartbeat — host down or not polling)` });
  if (m.queueBacklog > 0)
    alerts.push({ key: 'queue_backlog', severity: 'warning', count: m.queueBacklog,
      message: `${m.queueBacklog} command(s) pending >${cfg.queueBacklogMin}m unpicked (queue backing up)` });
  if (m.failedCommands >= cfg.failedCountThreshold)
    alerts.push({ key: 'failed_commands', severity: 'warning', count: m.failedCommands,
      message: `${m.failedCommands} host command(s) failed in the last ${cfg.failedWindowMin}m` });
  if (m.fullHosts > 0)
    alerts.push({ key: 'host_disk', severity: 'warning', count: m.fullHosts,
      message: `${m.fullHosts} ready host(s) at >=${cfg.diskFullPct}% disk allocation` });
  // Thresholds hardcoded (not knobs): a single host with ≥8 error events in 5m is
  // a meltdown, and ANY cordoned/disk-critical host warrants eyes. These are the
  // two that would have paged within ~1 min on 2026-07-21 instead of 90 min late.
  if (m.hostErrorSpike >= 8)
    alerts.push({ key: 'host_error_spike', severity: 'critical', count: m.hostErrorSpike,
      message: `a single host emitted ${m.hostErrorSpike} error events in 5m (host melting down — e.g. an archive/backup storm; check host_events)` });
  if (m.cordonedOrDiskCrit > 0)
    alerts.push({ key: 'host_cordoned', severity: 'critical', count: m.cordonedOrDiskCrit,
      message: `${m.cordonedOrDiskCrit} host(s) auto-cordoned or >92% disk-used — cannot safely take new work` });
  return alerts;
}

export function formatPayload(alerts: Alert[], hostname: string, iso: string) {
  const worst: Severity = alerts.some(a => a.severity === 'critical') ? 'critical' : 'warning';
  return {
    text: `🚨 Platinum ${worst} alert (${alerts.length}): ` + alerts.map(a => a.message).join(' | '),
    severity: worst,
    host: hostname,
    at: iso,
    alerts,
  };
}

async function postAlerts(url: string, payload: unknown): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`webhook POST ${res.status}`);
}

async function main() {
  const cfg = readConfig();
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) { console.error('[alert-cron] DATABASE_URL not set'); process.exit(2); }

  const sql = postgres(dbUrl, { max: 1, prepare: false, connect_timeout: 5, idle_timeout: 5 });
  try {
    const metrics = await gather(sql, cfg);
    const alerts = evaluate(metrics, cfg);
    console.log(`[alert-cron] metrics=${JSON.stringify(metrics)} alerts=${alerts.length}`);
    if (alerts.length === 0) return;

    const payload = formatPayload(alerts, process.env.HOSTNAME || 'cp', new Date().toISOString());
    if (!cfg.webhookUrl) {
      console.log('[alert-cron] PT_ALERT_WEBHOOK_URL unset — findings (dry-run):');
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    await postAlerts(cfg.webhookUrl, payload);
    console.log(`[alert-cron] posted ${alerts.length} alert(s) (${payload.severity})`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

// Only run when executed directly (not when imported by the test).
if (import.meta.main) {
  main().catch((e) => { console.error('[alert-cron] fatal:', e); process.exit(1); });
}
