// The billing gauges, checked for the property that makes them safe to ship:
// bounded cardinality. A metric labelled by organization or by sandbox looks
// harmless on a three-tenant dev fleet and takes the scrape target down at a
// thousand, and by then the dashboards depend on it.
import { test, expect } from 'bun:test';
import { readBillingHealth, resetBillingHealthCache } from './billingHealth';

const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
// THE WINDOW ENDS AT THE NEXT ROUTE, NOT AT A CHARACTER COUNT.
//
// It used to be a fixed 40,000 characters from the start of the handler. A
// handler that grew past that length silently cut the tail off, and the
// assertions below then reported that gauges declared AFTER the cut were "not
// exposed" -- a test failing because it stopped reading, not because anything
// regressed. Anchored on the next top-level route registration instead, with
// both ends asserted so a rename fails loudly rather than widening the slice
// to the rest of the file.
const metricsStart = src.indexOf("app.get('/metrics'");
const metricsEnd = src.indexOf('\napp.', metricsStart + 20);
if (metricsStart < 0 || metricsEnd <= metricsStart) {
  throw new Error('billingObservability: could not bound the /metrics handler in server.ts');
}
const metricsFn = src.slice(metricsStart, metricsEnd);
// The health SQL itself now lives in its own module behind a TTL cache; the
// gauge LINES stay in the handler, so the two are asserted against different
// sources on purpose.
const healthSrc = await Bun.file(new URL('./billingHealth.ts', import.meta.url)).text();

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
  const q = healthSrc.slice(healthSrc.indexOf('billing_events_rows_est') - 600,
                            healthSrc.indexOf('credit_ledger_rows_est') + 200);
  expect(q).toContain('reltuples');
  expect(/count\(\*\)[^)]*FROM\s+billing_events/i.test(healthSrc)).toBe(false);
  // reltuples is -1 on a never-analysed relation since PG14; a gauge reporting
  // -1 rows reads as a broken exporter rather than as "not yet known".
  expect(q).toContain('GREATEST');
});

// The only index on billing_request_watermarks is (org_id, ts), which cannot
// serve a global MIN — so this was a sequential scan of the receipt table on
// every scrape, growing for as long as the fleet runs. It was removed rather
// than cached: receipts are export-only now and never deleted, so the age of
// the oldest one is the table's age, not a condition anyone can act on.
test('no scrape scans the receipt table for its oldest row', () => {
  // Comments are stripped first: the module explains the removed scan in prose,
  // and a doc comment describing a query must not read as the query.
  const code = (s: string) => s.replace(/^\s*(\/\/|--).*$/gm, '');
  const scan = /MIN\(\s*(\w+\.)?ts\s*\)[\s\S]{0,200}FROM\s+billing_request_watermarks/i;
  expect(scan.test(code(healthSrc))).toBe(false);
  expect(scan.test(code(metricsFn))).toBe(false);
});

// A scrape interval is chosen by whoever points a scraper at us, and there can
// be more than one. Without the TTL the accounting tables are queried at
// whatever rate that adds up to.
test('the health query is served from a TTL cache, not re-run per scrape', async () => {
  resetBillingHealthCache();
  let calls = 0;
  const ex = { execute: async () => { calls++; return [{}]; } };
  let t = 0;
  const now = () => t;

  await readBillingHealth(ex, { now });
  t = 10_000;
  await readBillingHealth(ex, { now });
  expect(calls, 'a scrape inside the TTL must be served from cache').toBe(1);
  t = 31_000;
  await readBillingHealth(ex, { now });
  expect(calls, 'a scrape past the TTL must re-probe').toBe(2);
  resetBillingHealthCache();
});

// Stale numbers beat a dashboard that drops to zero and pages someone; and a
// cached FAILURE would hold that dashboard down for a full TTL after the
// database recovered.
test('a failed probe serves the last good row and is not itself cached', async () => {
  resetBillingHealthCache();
  let fail = false;
  let calls = 0;
  const ex = { execute: async () => {
    calls++;
    if (fail) throw new Error('db down');
    return [{ credit_ledger_rows_est: 7 }];
  } };
  let t = 0;
  const now = () => t;

  expect(await readBillingHealth(ex, { now })).toEqual({ credit_ledger_rows_est: 7 });
  fail = true;
  t = 31_000;
  expect(await readBillingHealth(ex, { now })).toEqual({ credit_ledger_rows_est: 7 });
  t = 32_000;
  await readBillingHealth(ex, { now });
  expect(calls, 'the failure must not have been cached').toBe(3);
  resetBillingHealthCache();
});

// The guard's report is a cache with a 60s TTL that only the Stripe money path
// refreshes. Reading it without driving the probe would pin the gauge to
// whatever was true at boot.
test('the ledger-guard gauge drives its own probe rather than serving a boot-time cache', () => {
  const i = metricsFn.indexOf('const guard = ledgerGuardReport();');
  expect(i).toBeGreaterThan(-1);
  // The probe is one of the scrape's reads, and the report is read only after
  // those reads have all settled.
  const probe = metricsFn.search(/ledger_guard:\s*\(\)\s*=>\s*ledgerDedupReady\(\)/);
  const reads = metricsFn.indexOf('await joinInFlight(');
  expect(probe).toBeGreaterThan(reads);
  expect(reads).toBeGreaterThan(-1);
  expect(i).toBeGreaterThan(probe);
});
