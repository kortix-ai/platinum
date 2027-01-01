// Volume API health as each control plane sees it, for alert-cron.
//
// Two front doors, counted in this process per minute:
//   - the volume S3 API (api/volumeS3.ts): every answer, its 5xx (a throttle's
//     503 SlowDown and a 501 NotImplemented are the client's, not counted),
//     and the latency of a small GET/HEAD/PUT (at most LAT_MAX_BYTES; a big
//     object's time is its size, not our health) as a fixed-bucket histogram;
//   - the shared volume file API (vol/sharedfsFiles.ts call/usageFetch): each
//     call that reached an answer, could not reach the service (connect
//     failure or timeout), got a service failure, or was refused "volume is
//     busy".
//
// alert-cron runs in its own process, so each control plane writes its last
// RING_MIN minutes into ONE region_state row (STATS_KEY), under its own
// instance id, once a minute. An instance not heard from for INSTANCE_TTL_MS
// is dropped by the next write. The row is bounded by live instances times
// RING_MIN buckets; nothing here grows with traffic.
//
// alert-cron (volApiHealthCheck) sums the buckets of the last N minutes across
// instances and pages:
//   vol_s3_5xx_rate        5xx share of S3 answers
//   vol_s3_latency_p95     p95 of small GET/HEAD/PUT
//   vol_sharedfs_api_failing  share of file API calls that failed or timed out
//   vol_sharedfs_busy      share of file API calls refused "volume is busy"
//
// No database import: alert-cron reads this module, and the control plane
// passes its own client to flushVolApiStats.
import type postgres from 'postgres';

type Severity = 'critical' | 'warning';
export interface VolApiAlert { key: string; severity: Severity; message: string; count: number }

export const STATS_KEY = 'alert.vol_api_stats';
/** Minutes each instance keeps and writes; the longest window alert-cron can read. */
export const RING_MIN = 15;
export const INSTANCE_TTL_MS = 60 * 60_000;
export const FLUSH_EVERY_MS = 60_000;
/** Only a GET/HEAD/PUT of at most this many bytes counts toward latency. */
export const LAT_MAX_BYTES = 8 * 1024 * 1024;
/** Upper edges (ms) of the latency buckets; one more bucket holds everything above the last. */
export const LAT_EDGES_MS = [25, 50, 100, 250, 500, 1000, 2000, 5000, 10_000, 30_000, 60_000] as const;

/** One minute of one instance. */
export interface Bucket {
  m: number; // unix minute
  s3: number; s3err: number; lat: number[];
  sfs: number; sfsFail: number; sfsBusy: number;
}

const ring: Bucket[] = [];
/** Since this process started, for /metrics (monotonic counters). */
const totals = { s3: 0, s3err: 0, sfsOk: 0, sfsUnreachable: 0, sfsFailed: 0, sfsBusy: 0 };
export function volApiTotals(): Readonly<typeof totals> { return totals; }

function bucketAt(now: number): Bucket {
  const m = Math.floor(now / 60_000);
  let b = ring[ring.length - 1];
  if (!b || b.m !== m) {
    b = { m, s3: 0, s3err: 0, lat: new Array(LAT_EDGES_MS.length + 1).fill(0), sfs: 0, sfsFail: 0, sfsBusy: 0 };
    ring.push(b);
    while (ring.length > RING_MIN) ring.shift();
  }
  return b;
}

export function latBucket(ms: number): number {
  const i = LAT_EDGES_MS.findIndex((e) => ms <= e);
  return i < 0 ? LAT_EDGES_MS.length : i;
}

/** An S3 status that is our failure: a 5xx but a throttle (503 SlowDown) or an op we do not serve (501). */
export function s3StatusIsError(status: number, throttled: boolean): boolean {
  return status >= 500 && status !== 501 && !throttled;
}

/** One S3 answer. latencyMs null: not a small GET/HEAD/PUT, no latency sample. */
export function recordS3Answer(status: number, throttled: boolean, latencyMs: number | null, now = Date.now()): void {
  const b = bucketAt(now);
  b.s3++; totals.s3++;
  if (s3StatusIsError(status, throttled)) { b.s3err++; totals.s3err++; }
  if (latencyMs !== null && !throttled && Number.isFinite(latencyMs)) b.lat[latBucket(latencyMs)]!++;
}

/**
 * How one file API call ended: 'ok' (an answer, a refusal that is the
 * caller's included), 'unreachable' (no answer: connect failure or timeout),
 * 'failed' (the service answered a failure), 'busy' (volume_busy), or
 * 'stopped' (the caller aborted it; not counted).
 */
export type SfsOutcome = 'ok' | 'unreachable' | 'failed' | 'busy' | 'stopped';

export function recordSfsCall(o: SfsOutcome, now = Date.now()): void {
  if (o === 'stopped') return;
  if (o === 'ok') totals.sfsOk++; else if (o === 'unreachable') totals.sfsUnreachable++; else if (o === 'failed') totals.sfsFailed++; else totals.sfsBusy++;
  const b = bucketAt(now);
  b.sfs++;
  if (o === 'unreachable' || o === 'failed') b.sfsFail++;
  if (o === 'busy') b.sfsBusy++;
}

/** This process's buckets of the last RING_MIN minutes (copies). */
export function volApiBuckets(now = Date.now()): Bucket[] {
  const from = Math.floor(now / 60_000) - RING_MIN;
  return ring.filter((b) => b.m > from).map((b) => ({ ...b, lat: [...b.lat] }));
}

export function __resetVolApiStatsForTests(): void { ring.length = 0; }

/**
 * Write this instance's buckets into the shared row (as JSON text: the
 * control plane's client serializes no objects, so no sql.json), dropping instances not
 * heard from for INSTANCE_TTL_MS, in one statement (the row lock orders
 * concurrent writers). Nothing to say: no write. Never throws.
 */
export async function flushVolApiStats(sql: postgres.Sql, instance: string, now = Date.now(), key = STATS_KEY): Promise<boolean> {
  const b = volApiBuckets(now);
  if (b.length === 0) return false;
  const entry = { [instance]: { at: now, b } };
  const cutoff = now - INSTANCE_TTL_MS;
  try {
    await sql`INSERT INTO region_state (key, value, updated_by)
      VALUES (${key}, ${JSON.stringify(entry)}::jsonb, 'cp')
      ON CONFLICT (key) DO UPDATE SET value = (
        SELECT COALESCE(jsonb_object_agg(e.k, e.v), '{}'::jsonb)
          FROM jsonb_each(region_state.value || EXCLUDED.value) AS e(k, v)
         WHERE jsonb_typeof(e.v->'at') = 'number' AND (e.v->>'at')::numeric > ${cutoff}
      ), updated_at = now(), updated_by = 'cp'`;
    return true;
  } catch (e) {
    console.warn('[vol-api-stats] could not write the volume API counters:', (e as Error)?.message ?? e);
    return false;
  }
}

/** Every 60 s, this process's counters to the shared row. Returns the stop. */
export function startVolApiStatsFlush(sql: postgres.Sql, instance: string, everyMs = FLUSH_EVERY_MS): () => void {
  const t = setInterval(() => { void flushVolApiStats(sql, instance); }, everyMs);
  (t as any).unref?.();
  return () => clearInterval(t);
}

// ── alert-cron side ─────────────────────────────────────────────────────────

export interface VolApiTotals { s3: number; s3err: number; lat: number[]; sfs: number; sfsFail: number; sfsBusy: number; minutes: number }

/** The sum, across instances, of the buckets in the last `windowMin` minutes (the current one included). */
export function sumWindow(value: unknown, windowMin: number, now: number): VolApiTotals {
  const t: VolApiTotals = { s3: 0, s3err: 0, lat: new Array(LAT_EDGES_MS.length + 1).fill(0), sfs: 0, sfsFail: 0, sfsBusy: 0, minutes: Math.min(windowMin, RING_MIN) };
  const from = Math.floor(now / 60_000) - t.minutes;
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  if (!value || typeof value !== 'object') return t;
  for (const inst of Object.values(value as Record<string, any>)) {
    for (const b of Array.isArray(inst?.b) ? inst.b : []) {
      if (!(n(b?.m) > from)) continue;
      t.s3 += n(b.s3); t.s3err += n(b.s3err);
      t.sfs += n(b.sfs); t.sfsFail += n(b.sfsFail); t.sfsBusy += n(b.sfsBusy);
      if (Array.isArray(b.lat)) for (let i = 0; i < t.lat.length; i++) t.lat[i]! += n(b.lat[i]);
    }
  }
  return t;
}

/** The p-th percentile of a bucket histogram, as its bucket's upper edge (Infinity past the last); null when empty. */
export function histPercentile(lat: number[], p: number): number | null {
  const total = lat.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const want = Math.ceil(total * p);
  let seen = 0;
  for (let i = 0; i < lat.length; i++) {
    seen += lat[i]!;
    if (seen >= want) return i < LAT_EDGES_MS.length ? LAT_EDGES_MS[i]! : Infinity;
  }
  return Infinity;
}

export interface VolApiLimits {
  windowMin: number;
  /** 5xx share (%) of S3 answers that warns; CRIT_X times it pages critical. */
  s3ErrPct: number;
  s3MinRequests: number;
  /** p95 (ms) of small GET/HEAD/PUT that warns; CRIT_X times it pages critical. */
  s3P95Ms: number;
  s3MinLatency: number;
  /** Share (%) of file API calls failed or timed out that warns. */
  sfsFailPct: number;
  /** Share (%) of file API calls refused "volume is busy" that warns. */
  sfsBusyPct: number;
  sfsMinCalls: number;
}

/** The alert keys this check raises. */
export const VOL_API_ALERT = {
  s3Errors: 'vol_s3_5xx_rate', s3Latency: 'vol_s3_latency_p95', sfsFailing: 'vol_sharedfs_api_failing', sfsBusy: 'vol_sharedfs_busy',
} as const;

/** A breach this many times its threshold is critical. */
export const CRIT_X = 5;

const pct = (a: number, b: number) => (b > 0 ? (a / b) * 100 : 0);

/** The alerts the window's totals call for. Pure. */
export function volApiAlerts(t: VolApiTotals, l: VolApiLimits): VolApiAlert[] {
  const out: VolApiAlert[] = [];
  const win = `the last ${t.minutes} min`;
  const errPct = pct(t.s3err, t.s3);
  if (t.s3 >= l.s3MinRequests && errPct >= l.s3ErrPct) {
    out.push({ key: VOL_API_ALERT.s3Errors, severity: errPct >= Math.min(100, l.s3ErrPct * CRIT_X) ? 'critical' : 'warning', count: t.s3err,
      message: `volume S3 API: ${t.s3err} of ${t.s3} answers in ${win} were 5xx (${errPct.toFixed(1)}%, threshold ${l.s3ErrPct}%; throttles and 501s not counted). `
        + 'Clients writing to volumes over S3 are failing. `journalctl -u platinum-api | grep volume-s3` names each 500 and its cause.' });
  }
  const measured = t.lat.reduce((a, b) => a + b, 0);
  const p95 = histPercentile(t.lat, 0.95);
  if (measured >= l.s3MinLatency && p95 !== null && p95 >= l.s3P95Ms) {
    const shown = Number.isFinite(p95) ? `${p95} ms` : `over ${LAT_EDGES_MS[LAT_EDGES_MS.length - 1]} ms`;
    out.push({ key: VOL_API_ALERT.s3Latency, severity: p95 >= l.s3P95Ms * CRIT_X ? 'critical' : 'warning', count: Number.isFinite(p95) ? p95 : 999_999,
      message: `volume S3 API: p95 of ${measured} small GET/HEAD/PUT (<= ${LAT_MAX_BYTES / 1024 / 1024} MiB) in ${win} is ${shown} (threshold ${l.s3P95Ms} ms). `
        + 'Check the shared volume service (vol_sharedfs_* alerts, metad /stats) and the block volume path behind /v1/volumes.' });
  }
  const failPct = pct(t.sfsFail, t.sfs);
  if (t.sfs >= l.sfsMinCalls && failPct >= l.sfsFailPct) {
    out.push({ key: VOL_API_ALERT.sfsFailing, severity: failPct >= Math.min(100, l.sfsFailPct * CRIT_X) ? 'critical' : 'warning', count: t.sfsFail,
      message: `shared volume file API: ${t.sfsFail} of ${t.sfs} calls from the control plane in ${win} could not be reached, timed out or failed (${failPct.toFixed(1)}%, threshold ${l.sfsFailPct}%). `
        + 'Shared volume reads and writes over the API and S3 answer 503. Check metad (PT_SHAREDFS_FILES_URL) is up and reachable from the control plane.' });
  }
  const busyPct = pct(t.sfsBusy, t.sfs);
  if (t.sfs >= l.sfsMinCalls && busyPct >= l.sfsBusyPct) {
    out.push({ key: VOL_API_ALERT.sfsBusy, severity: busyPct >= Math.min(100, l.sfsBusyPct * CRIT_X) ? 'critical' : 'warning', count: t.sfsBusy,
      message: `shared volume file API: ${t.sfsBusy} of ${t.sfs} calls in ${win} were refused "volume is busy" (${busyPct.toFixed(1)}%, threshold ${l.sfsBusyPct}%). `
        + 'metad is backed up on those volumes; check its commit latency (sharedfs_kv_slow) and hot volumes in metad /stats.' });
  }
  return out;
}

/** alert-cron's check: read the shared row, sum the window, evaluate. Never throws. */
export async function volApiHealthCheck(sql: postgres.Sql, l: VolApiLimits, now = Date.now(), key = STATS_KEY): Promise<VolApiAlert[]> {
  try {
    const rows = await sql`SELECT value FROM region_state WHERE key = ${key}`;
    return volApiAlerts(sumWindow((rows as any)?.[0]?.value, l.windowMin, now), l);
  } catch (e) {
    console.error('[alert-cron] volume API counters unreadable:', (e as Error)?.message ?? e);
    return [];
  }
}
