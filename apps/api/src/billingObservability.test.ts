// The billing gauges, checked for the property that makes them safe to ship:
// bounded cardinality. A metric labelled by organization or by sandbox looks
// harmless on a three-tenant dev fleet and takes the scrape target down at a
// thousand, and by then the dashboards depend on it.
import { test, expect } from 'bun:test';

const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
const metricsFn = src.slice(src.indexOf("app.get('/metrics'"), src.indexOf("app.get('/metrics'") + 40_000);

// Every platinum_billing_* / request_meter / spend_gate line this change adds.
const added = [...metricsFn.matchAll(/`(platinum_(?:billing|request_meter|spend_gate)[a-z_]*)(\{[^`]*\})?\s/g)];

test('the billing gauges are emitted at all', () => {
  const names = new Set(added.map((m) => m[1]));
  for (const n of ['platinum_billing_oldest_unsettled_compute_s', 'platinum_request_meter_backlog',
                   'platinum_spend_gate_entries', 'platinum_billing_ledger_guard',
                   'platinum_billing_table_bytes']) {
    expect(names, `${n} must be exposed`).toContain(n);
  }
});

test('no billing gauge is labelled by a tenant, a user or a sandbox', () => {
  for (const [, name, labels] of added) {
    if (!labels) continue;
    // Label KEYS only: a value like state="blocking" is fine, a key like
    // org="org_x" is not.
    const keys = [...labels.matchAll(/([a-z_]+)=/g)].map((m) => m[1]);
    for (const k of keys) {
      expect(['org', 'org_id', 'organization', 'user', 'user_id', 'sandbox', 'sandbox_id', 'tenant'],
        `${name} is labelled by ${k} — unbounded cardinality`).not.toContain(k);
    }
  }
});

// A count(*) over billing_events is a full scan of the largest table in the
// database, on whatever interval the scraper chooses.
test('table growth is read from planner estimates, never counted', () => {
  const q = metricsFn.slice(metricsFn.indexOf('billing_events_rows_est') - 600,
                            metricsFn.indexOf('credit_ledger_rows_est') + 200);
  expect(q).toContain('reltuples');
  expect(/count\(\*\)[^)]*FROM\s+billing_events/i.test(metricsFn)).toBe(false);
  // reltuples is -1 on a never-analysed relation since PG14; a gauge reporting
  // -1 rows reads as a broken exporter rather than as "not yet known".
  expect(q).toContain('GREATEST');
});

// The guard's report is a cache with a 60s TTL that only the Stripe money path
// refreshes. Reading it without driving the probe would pin the gauge to
// whatever was true at boot.
test('the ledger-guard gauge drives its own probe rather than serving a boot-time cache', () => {
  const i = metricsFn.indexOf('const guard = ledgerGuardReport();');
  expect(i).toBeGreaterThan(-1);
  expect(metricsFn.slice(Math.max(0, i - 500), i)).toContain('await ledgerDedupReady()');
});
