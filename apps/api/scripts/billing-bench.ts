#!/usr/bin/env bun
// Billing storage + latency evidence, reproducible.
//
// The acceptance numbers quoted in docs/billing-compact-usage-internal.md were
// measured with throwaway scripts that never reached the tree, so nobody could
// re-run them on a different fleet shape or check whether they still hold. This
// is that measurement, committed.
//
//   DATABASE_URL=… bun scripts/billing-bench.ts            # one sample
//   DATABASE_URL=… bun scripts/billing-bench.ts --watch 30 # a sample every 30s until ^C
//
// READ-ONLY. It runs no settlement and writes nothing: point it at a rig while
// a control plane is settling against that rig, and it reports what that real
// workload is doing. Anything that needed to WRITE to be measured would change
// the thing being measured.
//
// The HOT ratio is the number to watch. Every settlement updates
// sandbox_billing_watermark and each open segment; none of the columns they
// write is indexed, so those updates are HOT-ELIGIBLE and a low ratio means
// only one thing -- pages with no free space. That is the difference between a
// table whose size tracks the live fleet and one whose size tracks elapsed
// time, which is the entire premise of the compact representation.
import postgres from 'postgres';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required'); process.exit(2); }
const watchIdx = process.argv.indexOf('--watch');
const everySec = watchIdx > 0 ? Math.max(5, Number(process.argv[watchIdx + 1] ?? 30)) : 0;

const pg = postgres(url, { max: 2, onnotice: () => {} });
const previous = new Map<string, { upd: number; hot: number }>();

const TABLES = [
  'billing_events', 'billing_usage_segments', 'sandbox_billing_watermark',
  'billing_usage_period_org', 'billing_usage_period_user',
  'billing_request_watermarks', 'credit_ledger',
];

async function sample() {
  const stats = await pg`
    SELECT c.relname,
           s.n_live_tup, s.n_dead_tup, s.n_tup_ins, s.n_tup_upd, s.n_tup_hot_upd,
           s.last_autovacuum, s.last_autoanalyze,
           c.reloptions, c.relpages,
           pg_relation_size(c.oid)       AS heap_bytes,
           pg_total_relation_size(c.oid) AS total_bytes
      FROM pg_class c
      JOIN pg_stat_user_tables s ON s.relid = c.oid
     WHERE c.relname = ANY(${TABLES})
     ORDER BY s.n_tup_upd DESC` as any[];

  const [conns] = await pg`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE state = 'active')::int AS active,
           (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') AS max
      FROM pg_stat_activity WHERE datname = current_database()` as any[];

  // Open segments must track the LIVE fleet (running x 2 resources + stopped
  // with a disk), never the number of cycles that have run. A count that climbs
  // with time is the defect this table exists to remove, and it is visible here
  // before it is visible in anyone's disk graph.
  const [seg] = await pg`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE ended_at IS NULL)::int AS open,
           count(*) FILTER (WHERE close_reason = 'cap')::int AS capped,
           count(*) FILTER (WHERE ended_at IS NULL AND bill_state = 'compute')::int AS open_compute,
           count(*) FILTER (WHERE ended_at IS NULL AND bill_state = 'storage')::int AS open_storage
      FROM billing_usage_segments` as any[];

  const [live] = await pg`
    SELECT count(*) FILTER (WHERE state = 'running')::int AS running,
           count(*) FILTER (WHERE state = 'stopped')::int AS stopped
      FROM sandboxes WHERE deleted_at IS NULL` as any[];

  const rows = stats.map((r: any) => {
    // Deltas against the previous sample, not the cumulative counters.
    //
    // pg_stat_user_tables counts since the last stats reset, so on a table whose
    // fillfactor was changed after it already had traffic -- exactly the case
    // the watermark migration warns about -- every future sample stays polluted
    // by the pre-change updates and the ratio looks stuck. The cumulative number
    // is still printed, because it is the one that answers "what has this table
    // done in total"; the delta is the one that answers "is the fix working".
    const prev = previous.get(r.relname);
    const dUpd = prev ? Number(r.n_tup_upd) - prev.upd : null;
    const dHot = prev ? Number(r.n_tup_hot_upd) - prev.hot : null;
    previous.set(r.relname, { upd: Number(r.n_tup_upd), hot: Number(r.n_tup_hot_upd) });
    return {
    table: r.relname,
    live: Number(r.n_live_tup), dead: Number(r.n_dead_tup),
    upd: Number(r.n_tup_upd), hot: Number(r.n_tup_hot_upd),
    hot_pct: Number(r.n_tup_upd) > 0
      ? +((Number(r.n_tup_hot_upd) / Number(r.n_tup_upd)) * 100).toFixed(1) : null,
    pages: Number(r.relpages),
    heap_mb: +(Number(r.heap_bytes) / 1048576).toFixed(2),
    total_mb: +(Number(r.total_bytes) / 1048576).toFixed(2),
    fillfactor: (r.reloptions ?? []).find((o: string) => o.startsWith('fillfactor=')) ?? 'default(100)',
    last_autovacuum: r.last_autovacuum ? new Date(r.last_autovacuum).toISOString() : null,
    since_last_sample: dUpd == null ? null : {
      upd: dUpd, hot: dHot,
      hot_pct: dUpd > 0 ? +(((dHot as number) / dUpd) * 100).toFixed(1) : null,
    },
    };
  });

  console.log(JSON.stringify({
    at: new Date().toISOString(),
    fleet: { running: Number(live.running), stopped: Number(live.stopped) },
    segments: {
      total: Number(seg.total), open: Number(seg.open), capped: Number(seg.capped),
      open_compute: Number(seg.open_compute), open_storage: Number(seg.open_storage),
      // What `open` SHOULD be if row count tracks the fleet rather than time.
      expected_open_upper_bound: Number(live.running) * 2 + Number(live.stopped),
    },
    connections: { total: Number(conns.total), active: Number(conns.active), max: Number(conns.max) },
    tables: rows,
  }));
}

await sample();
if (everySec > 0) {
  console.error(`[bench] sampling every ${everySec}s; ^C to stop`);
  for (;;) { await Bun.sleep(everySec * 1000); await sample(); }
}
await pg.end();
process.exit(0);
