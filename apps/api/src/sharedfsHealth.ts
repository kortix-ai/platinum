// Shared-volume health, for alert-cron (scripts/alert-cron.ts).
//
// Two sources, every alert-cron tick:
//   1. hosts   : each ready host that serves shared volumes (sharedfsV >= 1)
//                reports sharedfsHealth in its heartbeat (host-agent
//                sharedfs_health.go): client restarts in the last hour,
//                volumes whose client has not been mounted for over a minute,
//                volumes whose mounted client has not answered for as long,
//                acknowledged ops lost in the last 24 h, and whether metad
//                answers a connect from the host.
//   2. metad   : the /stats of each metad named in PT_ALERT_SHAREDFS_METAD_STATS
//                (comma list of URLs, e.g. http://10.0.0.5:7601/stats; private
//                network only; https:// is TLS pinned to PT_SHAREDFS_TLS_PINS,
//                vol/sharedfsTls.ts). Unset: only the host side is checked.
//
// Pages:
//   sharedfs_metad_down:<addr>        a configured /stats did not answer (critical)
//   sharedfs_metad_unreachable        hosts cannot connect to metad (critical when none can)
//   sharedfs_s3_pending_growing:<addr> chunks waiting for S3 keep growing (warning; s3_stuck critical)
//   sharedfs_chunk_disk_low:<addr>    the chunk disk is near full (critical once metad refuses chunks)
//   sharedfs_error_rate:<addr>        ops answered EIO, or lease renewals failing (warning; critical >= 10%)
//   sharedfs_lost_ops:<host>          a client recorded LOST n ACKNOWLEDGED OPS (critical)
//   sharedfs_client_restart_loop:<host> a client keeps exiting and being started (warning; critical >= 10/h)
//   sharedfs_kv_slow:<addr>           metad's metadata store (FDB) is slow: commit latency EWMA
//                                     (/stats live.commit_ewma_us) or the median read-version wait
//                                     (txn.grv.p50_us, FDB's throttle shows here first) at or past
//                                     its threshold while transactions ran (warning; critical 5x)
//   sharedfs_mount_down:<host>        a volume an attachment names is not mounted (critical)
//   sharedfs_mount_hung:<host>        a volume's client is mounted and does not answer (critical)
//
// A planned metad restart holds back the metad-is-away alerts for a bounded
// window (MAINTENANCE_STATE_KEY below).
//
// The rates (s3_pending, EIO) are measured against a baseline sample kept in
// region_state ('alert.sharedfs_metad'), re-based once it is WINDOW_MS old,
// so a slope covers 10-20 minutes, not one tick. Never throws.
import type postgres from 'postgres';
import { sfsUpgradeUrl, sharedfsTlsFor } from './vol/sharedfsTls';

type Severity = 'critical' | 'warning';
export interface SharedfsAlert { key: string; severity: Severity; message: string; count: number }

export interface SharedfsHostHealth {
  restarts: number; unmounted: number; hung?: number; serving?: number; lost: number; metadUp: boolean; at: number;
}
export interface SharedfsHostRow { id: string; health: SharedfsHostHealth | null }

/** The numbers alerting reads from a metad /stats. */
export interface MetadSample {
  at: number; // ms
  s3Pending: number; s3Stuck: number; opsTotal: number; eio: number; renewErrors: number;
  diskFree: number; diskTotal: number; diskLow: boolean;
  /** KV backend timing (absent from a metad that predates it, or on a backend that does not fill it). */
  kvUpdates?: number; commitEwmaUs?: number; grvP50Us?: number;
}

/** sharedfs_kv_slow thresholds (ms); 5x either is critical. */
export interface KvLimits { commitMs: number; grvMs: number }
export const SHAREDFS_KV_DEFAULTS: KvLimits = { commitMs: 100, grvMs: 50 };
export const SHAREDFS_KV_CRIT_X = 5;

export const SHAREDFS_WINDOW_MS = 10 * 60_000;
/** Chunks waiting for S3 below which growth is not news (one big write is thousands of 1 MiB chunks). */
export const SHAREDFS_PENDING_MIN = 2000;
export const SHAREDFS_DISK_WARN_FREE_PCT = 10;
export const SHAREDFS_EIO_WARN_PCT = 1;
export const SHAREDFS_EIO_CRIT_PCT = 10;
/** Ops in the window below which a rate is not computed. */
export const SHAREDFS_EIO_MIN_OPS = 200;
export const SHAREDFS_RESTARTS_WARN = 3;
export const SHAREDFS_RESTARTS_CRIT = 10;
/** A heartbeat's health older than this is not read (the host-silent alert covers a silent host). */
export const SHAREDFS_HEALTH_MAX_AGE_S = 300;

const STATE_KEY = 'alert.sharedfs_metad';

export function metadStatsUrls(env: Record<string, string | undefined> = process.env): string[] {
  return (env.PT_ALERT_SHAREDFS_METAD_STATS ?? '').split(',').map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s))
    .map((s) => sfsUpgradeUrl(s, env)); // with pins configured, /stats is read over TLS too
}

/** host:port of a stats URL, for the alert key. */
export function metadAddr(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

export function parseMetadStats(j: any, at: number): MetadSample | null {
  if (!j || typeof j !== 'object' || !j.chunks || typeof j.chunks !== 'object') return null;
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const c = j.chunks;
  return {
    at,
    s3Pending: n(c.s3_pending), s3Stuck: n(c.s3_stuck),
    opsTotal: n(j.ops_total), eio: n(j.eio), renewErrors: n(j.live?.renew_errors),
    diskFree: n(c.disk_free), diskTotal: n(c.disk_total), diskLow: n(c.disk_low) > 0,
    kvUpdates: n(j.txn?.updates), commitEwmaUs: n(j.live?.commit_ewma_us), grvP50Us: n(j.txn?.grv?.p50_us),
  };
}

/** Alerts from the hosts' heartbeats. */
export function sharedfsHostAlerts(rows: SharedfsHostRow[], nowS: number): SharedfsAlert[] {
  const out: SharedfsAlert[] = [];
  const fresh = rows.filter((r) => r.health && nowS - r.health.at <= SHAREDFS_HEALTH_MAX_AGE_S);
  for (const r of fresh) {
    const h = r.health!;
    if (h.lost > 0) {
      out.push({ key: `sharedfs_lost_ops:${r.id}`, severity: 'critical', count: h.lost,
        message: `host ${r.id}: shared-volume clients recorded ${h.lost} acknowledged op(s) that metad will never apply in the last 24 h `
          + '(LOST n ACKNOWLEDGED OPS in the client log; the ops are in <dataRoot>/sharedfs/<volume>/cache/lost/*.jsonl). '
          + 'A sandbox saw those writes succeed. Read the records and the client log, and tell the volume owners.' });
    }
    if (h.restarts >= SHAREDFS_RESTARTS_WARN) {
      out.push({ key: `sharedfs_client_restart_loop:${r.id}`, severity: h.restarts >= SHAREDFS_RESTARTS_CRIT ? 'critical' : 'warning', count: h.restarts,
        message: `host ${r.id}: shared-volume clients were started again ${h.restarts} time(s) in the last hour (a client keeps exiting). `
          + 'Read <dataRoot>/sharedfs/<volume>/client.log on the host and `journalctl -u platinum-host-agent | grep sharedfs`.' });
    }
    if (h.unmounted > 0) {
      out.push({ key: `sharedfs_mount_down:${r.id}`, severity: 'critical', count: h.unmounted,
        message: `host ${r.id}: ${h.unmounted} shared volume(s) its sandboxes mount have had no mounted client for over a minute; `
          + 'their mounts serve nothing. Check metad is reachable from the host and the client log.' });
    }
    if ((h.hung ?? 0) > 0) {
      out.push({ key: `sharedfs_mount_hung:${r.id}`, severity: 'critical', count: h.hung!,
        message: `host ${r.id}: the client of ${h.hung} shared volume(s) is mounted and has not answered for over a minute, though metad can be reached; `
          + 'every program that touches such a volume there waits. Read <dataRoot>/sharedfs/<volume>/client.log; the host agent starts a client again once its process is killed. '
          + 'If the log of the host agent says that nothing shows that the client served mount M, connection C, the agent leaves it: look who serves it, then write 1 to /sys/fs/fuse/connections/C/abort.' });
    }
  }
  const down = fresh.filter((r) => !r.health!.metadUp);
  if (down.length > 0) {
    const all = down.length === fresh.length;
    out.push({ key: 'sharedfs_metad_unreachable', severity: all ? 'critical' : 'warning', count: down.length,
      message: `${down.length} of ${fresh.length} shared-volume host(s) cannot connect to metad (PT_SHAREDFS_METAD): ${down.map((r) => r.id).join(', ')}. `
        + (all ? 'Every shared volume is down: check the metad service and its database.' : 'Check the network between those hosts and metad.') });
  }
  return out;
}

/** Alerts from one metad's sample against its baseline. */
export function sharedfsMetadAlerts(addr: string, cur: MetadSample, base: MetadSample | undefined, kv: KvLimits = SHAREDFS_KV_DEFAULTS): SharedfsAlert[] {
  const out: SharedfsAlert[] = [];
  // Both numbers are sticky on an idle metad (an EWMA, a ring of the last
  // transactions), so they are read only when transactions ran since the baseline.
  const ran = base !== undefined && (cur.kvUpdates ?? 0) > (base.kvUpdates ?? 0);
  const commitMs = (cur.commitEwmaUs ?? 0) / 1000, grvMs = (cur.grvP50Us ?? 0) / 1000;
  if (ran && (commitMs >= kv.commitMs || grvMs >= kv.grvMs)) {
    const crit = commitMs >= kv.commitMs * SHAREDFS_KV_CRIT_X || grvMs >= kv.grvMs * SHAREDFS_KV_CRIT_X;
    out.push({ key: `sharedfs_kv_slow:${addr}`, severity: crit ? 'critical' : 'warning', count: Math.round(Math.max(commitMs, grvMs)),
      message: `metad ${addr}: its metadata store is slow: commit latency EWMA ${commitMs.toFixed(1)} ms (threshold ${kv.commitMs} ms), `
        + `median read-version wait ${grvMs.toFixed(1)} ms (threshold ${kv.grvMs} ms). Every shared-volume op waits on it, `
        + 'and metad answers "volume is busy" once it backs up. Check the FDB cluster (fdbcli status: ratekeeper, storage queues) and metad /stats txn.' });
  }
  if (cur.diskTotal > 0) {
    const freePct = (cur.diskFree / cur.diskTotal) * 100;
    if (cur.diskLow || freePct < SHAREDFS_DISK_WARN_FREE_PCT) {
      const gb = (b: number) => (b / 1024 ** 3).toFixed(1);
      out.push({ key: `sharedfs_chunk_disk_low:${addr}`, severity: cur.diskLow ? 'critical' : 'warning', count: Math.round(100 - freePct),
        message: `metad ${addr}: the chunk disk has ${gb(cur.diskFree)} GiB free of ${gb(cur.diskTotal)} GiB`
          + (cur.diskLow ? '; below its reserve, metad refuses new chunks (writes fail ENOSPC).' : '.')
          + ' Chunks S3 holds are evicted first; check s3_pending (chunks not yet in S3 cannot be evicted) and grow the disk.' });
    }
  }
  if (cur.s3Stuck > 0) {
    out.push({ key: `sharedfs_s3_pending_growing:${addr}`, severity: 'critical', count: cur.s3Stuck,
      message: `metad ${addr}: ${cur.s3Stuck} chunk(s) failed every S3 upload attempt (s3_stuck), ${cur.s3Pending} waiting. `
        + 'Until they land, they exist on this disk only. GET /chunks/s3status on metad lists the last errors.' });
  } else if (base && cur.at - base.at >= 2 * 60_000 && cur.s3Pending >= SHAREDFS_PENDING_MIN && cur.s3Pending > base.s3Pending) {
    const min = Math.round((cur.at - base.at) / 60_000);
    out.push({ key: `sharedfs_s3_pending_growing:${addr}`, severity: 'warning', count: cur.s3Pending,
      message: `metad ${addr}: ${cur.s3Pending} chunks wait for S3, up from ${base.s3Pending} ${min} min ago. `
        + 'Uploads are not keeping up (S3 slow or refusing); the chunks are on this disk only until they land.' });
  }
  // A metad restart resets its counters: no rate across it.
  if (base && cur.opsTotal >= base.opsTotal && cur.eio >= base.eio) {
    const ops = cur.opsTotal - base.opsTotal;
    const eio = cur.eio - base.eio;
    const pct = ops > 0 ? (eio / ops) * 100 : 0;
    const renew = cur.renewErrors >= base.renewErrors ? cur.renewErrors - base.renewErrors : 0;
    if ((ops >= SHAREDFS_EIO_MIN_OPS && pct >= SHAREDFS_EIO_WARN_PCT) || renew > 0) {
      out.push({ key: `sharedfs_error_rate:${addr}`, severity: pct >= SHAREDFS_EIO_CRIT_PCT && ops >= SHAREDFS_EIO_MIN_OPS ? 'critical' : 'warning',
        count: Math.max(Math.round(pct), renew > 0 ? 1 : 0),
        message: `metad ${addr}: ${eio} of ${ops} ops answered EIO (${pct.toFixed(1)}%)`
          + (renew > 0 ? `, ${renew} lease renewal(s) failed` : '')
          + ` in the last ${Math.round((cur.at - base.at) / 60_000)} min. Failing renewals lose leases, and a lost lease loses acknowledged ops: check metad's log and its database.` });
    }
  }
  return out;
}

/** The baseline to keep: the old one until it is WINDOW_MS old, then the current sample. */
export function nextBaseline(cur: MetadSample, base: MetadSample | undefined): MetadSample {
  if (!base || cur.at - base.at >= SHAREDFS_WINDOW_MS || cur.opsTotal < base.opsTotal) return cur;
  return base;
}

async function fetchStats(url: string, timeoutMs: number): Promise<any> {
  // an https:// /stats URL is TLS pinned to PT_SHAREDFS_TLS_PINS (throws without them: metad down, not read in clear)
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...sharedfsTlsFor(url) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export interface SharedfsCheckDeps {
  urls?: string[];
  kv?: KvLimits;
  fetchStats?: (url: string) => Promise<any>;
  now?: () => number;
}

/**
 * A planned metad restart or cutover (region_state 'alert.sharedfs_maintenance',
 * value {"until": "<ISO time>", "reason": "..."}): until then the alerts that
 * only say metad is away (MAINTENANCE_KEYS) are logged, not raised. A window
 * ends at most MAINTENANCE_MAX_MS after the row was written (updated_at), so a
 * row with a far `until` cannot hide an outage for long; past its end the row
 * is inert. Everything else
 * (lost ops, chunk disk, S3, error rates) still pages. Runbook:
 * docs/internal/sharedfs-deploy.md "Silencing a planned metad restart".
 */
export const MAINTENANCE_STATE_KEY = 'alert.sharedfs_maintenance';
export const MAINTENANCE_MAX_MS = 2 * 60 * 60_000;
const MAINTENANCE_KEYS = /^(sharedfs_metad_unreachable|sharedfs_metad_down:|sharedfs_mount_down:)/;

/** The end of the maintenance window a region_state row names (written at `setAt`, ms), if it is open at `now`; else null. */
export function maintenanceUntil(value: unknown, setAt: number, now: number): number | null {
  const until = Math.min(Date.parse(String((value as any)?.until ?? '')), setAt + MAINTENANCE_MAX_MS);
  return Number.isFinite(until) && until > now ? until : null;
}

/** The alerts a maintenance window holds back, and the rest. */
export function splitMaintenance(alerts: SharedfsAlert[]): { held: SharedfsAlert[]; raised: SharedfsAlert[] } {
  return { held: alerts.filter((a) => MAINTENANCE_KEYS.test(a.key)), raised: alerts.filter((a) => !MAINTENANCE_KEYS.test(a.key)) };
}

/** Every shared-volume alert for this tick, less those a maintenance window holds. Never throws. */
export async function sharedfsHealthCheck(sql: postgres.Sql, deps: SharedfsCheckDeps = {}): Promise<SharedfsAlert[]> {
  const out = await sharedfsChecks(sql, deps);
  const now = (deps.now ?? Date.now)();
  let until: number | null = null;
  let reason = '';
  try {
    const rows = await sql`SELECT value, updated_at FROM region_state WHERE key = ${MAINTENANCE_STATE_KEY}`;
    const v = (rows as any)?.[0]?.value;
    until = maintenanceUntil(v, new Date((rows as any)?.[0]?.updated_at ?? NaN).getTime(), now);
    reason = String(v?.reason ?? '').slice(0, 200);
  } catch (e) {
    console.error('[alert-cron] sharedfs maintenance window unreadable:', (e as Error)?.message ?? e);
  }
  if (until === null) return out;
  const { held, raised } = splitMaintenance(out);
  if (held.length) {
    console.log(`[alert-cron] sharedfs maintenance until ${new Date(until).toISOString()} (${reason || 'no reason given'}): held ${held.map((a) => a.key).join(', ')}`);
  }
  return raised;
}

async function sharedfsChecks(sql: postgres.Sql, deps: SharedfsCheckDeps): Promise<SharedfsAlert[]> {
  const now = (deps.now ?? Date.now)();
  const urls = deps.urls ?? metadStatsUrls();
  const get = deps.fetchStats ?? ((u: string) => fetchStats(u, 5000));
  const out: SharedfsAlert[] = [];
  try {
    const rows = await sql`SELECT id, metadata->'sharedfsHealth' AS health FROM hosts
      WHERE state = 'ready' AND (metadata->>'sharedfsV') ~ '^[0-9]+$' AND (metadata->>'sharedfsV')::int >= 1
        AND last_heartbeat > now() - interval '5 minutes'`;
    out.push(...sharedfsHostAlerts((rows as any[]).map((r) => ({ id: String(r.id), health: r.health ?? null })), Math.floor(now / 1000)));
  } catch (e) {
    console.error('[alert-cron] sharedfs host health unreadable:', (e as Error)?.message ?? e);
  }
  if (urls.length === 0) return out;
  let state: Record<string, MetadSample> = {};
  try {
    const rows = await sql`SELECT value FROM region_state WHERE key = ${STATE_KEY}`;
    const v = (rows as any)?.[0]?.value;
    if (v && typeof v === 'object') state = v;
  } catch (e) {
    console.error('[alert-cron] sharedfs metad baseline unreadable:', (e as Error)?.message ?? e);
  }
  const next: Record<string, MetadSample> = {};
  await Promise.all(urls.map(async (url) => {
    const addr = metadAddr(url);
    let cur: MetadSample | null = null;
    let why = '';
    try {
      cur = parseMetadStats(await get(url), now);
      if (!cur) why = 'its /stats has no chunk store section';
    } catch (e) {
      why = (e as Error)?.message ?? String(e);
    }
    if (!cur) {
      out.push({ key: `sharedfs_metad_down:${addr}`, severity: 'critical', count: 1,
        message: `metad ${addr} did not answer ${url}: ${why.slice(0, 160)}. Shared volumes served by it may be down; check the metad service on its host.` });
      if (state[addr]) next[addr] = state[addr];
      return;
    }
    out.push(...sharedfsMetadAlerts(addr, cur, state[addr], deps.kv));
    next[addr] = nextBaseline(cur, state[addr]);
  }));
  try {
    await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES (${STATE_KEY}, ${sql.json(next as any)}, 'alert-cron')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'alert-cron'`;
  } catch (e) {
    console.error('[alert-cron] could not persist the sharedfs metad baseline:', (e as Error)?.message ?? e);
  }
  return out;
}
