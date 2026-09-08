// Process wiring for shadow usage export: the delivery loop, the backlog
// sampler, and shutdown.
//
// Nothing in here participates in serving traffic. If the loop never starts,
// native billing is unaffected and the only consequence is that captured rows
// wait.

import { sql } from 'drizzle-orm';
import { cfgBool, cfgNumber, K } from '../config';
import { exportTick, sampleBacklog, type ExporterDeps } from './exporter';

// Ops-only, boot-time knobs. The endpoint is not a DB flag because pointing a
// fleet at a new aggregator mid-flight would split one period across two
// destinations. The token is env-only and never a config row: it is a secret,
// and config rows are readable from the admin surface.
const ENDPOINT = () => process.env.PT_USAGE_EXPORT_URL || null;
const TOKEN = () => process.env.PT_USAGE_EXPORT_TOKEN || null;
// Must match the aggregator's deployed dedup expiration. Read from config
// rather than hardcoded, because it is a correctness bound: it decides when a
// resend stops being idempotent.
const DEDUP_WINDOW_MS = () => Math.max(0, Number(process.env.PT_USAGE_EXPORT_DEDUP_WINDOW_HOURS || 768)) * 3600_000;

const TICK_MS = 2_000;
const SAMPLE_MS = 30_000;

let started = false;
let stopping = false;
let inFlight: Promise<unknown> | null = null;

/** Fleet-wide gauges only. Never labelled by organization, user, sandbox or
 *  tenant: a per-tenant label set on a metric is unbounded cardinality and
 *  leaks the customer list into the metrics backend. */
const gauges = { pending: 0, quarantined: 0, oldestPendingSec: 0, delivered: 0, deferred: 0 };
export const usageExportDiagnostics = () => ({ ...gauges, started, stopping });

export function makeDeps(db: ExporterDeps['db']): ExporterDeps {
  return { db, endpoint: ENDPOINT, token: TOKEN, now: () => Date.now(), fetch,
    dedupWindowMs: DEDUP_WINDOW_MS };
}

async function refreshGauges(deps: ExporterDeps): Promise<void> {
  const n = await sampleBacklog(deps);
  gauges.pending = n;
  const [row]: any = await deps.db.execute(sql`SELECT
      COUNT(*) FILTER (WHERE state = 'quarantined')::bigint AS q,
      COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE state <> 'delivered'))), 0)::bigint AS oldest
    FROM billing_usage_outbox`) as any[];
  gauges.quarantined = Number(row?.q ?? 0);
  gauges.oldestPendingSec = Number(row?.oldest ?? 0);
}

/** Start the loop. Idempotent, following the house singleton-start pattern.
 *
 * The sampler runs whenever CAPTURE is on, even with delivery paused, because
 * the backlog ceiling is what protects the settlement transaction and it must
 * not go stale just because nothing is being delivered. */
export function startUsageExport(db: ExporterDeps['db'], owner: string): void {
  if (started) return;
  started = true;
  const deps = makeDeps(db);
  console.log('[usage-export] starting (tick=' + TICK_MS + 'ms)');

  (async () => {
    let lastSample = 0;
    let throttledUntil = 0;
    while (!stopping) {
      try {
        const now = Date.now();
        if (cfgBool(K.USAGE_EXPORT_CAPTURE_ENABLED) && now - lastSample >= SAMPLE_MS) {
          lastSample = now;
          await refreshGauges(deps);
        }
        if (now >= throttledUntil) {
          const work = exportTick(deps, owner);
          inFlight = work;
          const r = await work;
          inFlight = null;
          gauges.delivered += r.delivered;
          gauges.deferred = r.deferred;
          // A throttle applies to the whole exporter, not to the rows: the
          // aggregator asked us to slow down, which is not any row's fault.
          if (r.throttledMs > 0) throttledUntil = Date.now() + r.throttledMs;
        }
      } catch (e: any) {
        inFlight = null;
        console.warn(`[usage-export] tick err: ${e?.message}`);
      }
      await Bun.sleep(TICK_MS);
    }
    console.log('[usage-export] stopped');
  })();
}

/** Stop accepting new work and let one in-flight batch finish.
 *
 * A batch abandoned mid-flight is not lost: its lease expires and another
 * worker reclaims it. Draining is about not leaving a lease held for a full
 * TTL after a clean shutdown, not about correctness. */
export async function drainUsageExport(timeoutMs = 5_000): Promise<void> {
  if (!started) return;
  stopping = true;
  if (inFlight) await Promise.race([inFlight, Bun.sleep(timeoutMs)]);
}

export function __resetRuntimeForTest(): void { started = false; stopping = false; inFlight = null; }
