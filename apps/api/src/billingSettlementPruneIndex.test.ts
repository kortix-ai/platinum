import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Settlement retention finds its rows by created_at, oldest first. Filtering on
// shipped_at alone (no index holds it) was a sequential scan of the whole outbox
// per batch: prod 2026-11-03, 1.17 GB, 11-20 s each. The integration suite
// (billingSettlementShip.int.test.ts) cannot see a plan, so pin the pairing.

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), 'utf8');

test('the retention read walks created_at oldest first, which billing_settlement_outbox_created_idx holds', () => {
  const src = read('billingSettlementShip.ts');
  const body = src.slice(src.indexOf('export async function pruneShippedSettlements'), src.indexOf('const TICK_MS'));
  expect(body).toMatch(/WHERE created_at < now\(\) - make_interval\(days => \$\{days\}\)\s+AND shipped_at IS NOT NULL AND shipped_at < now\(\) - make_interval\(days => \$\{days\}\)\s+ORDER BY created_at\s+LIMIT \$\{batch\}/);
  const m = read('../migrations/2026-11-03-billing-settlement-outbox-created-index.sql');
  expect(m).toContain("to_regclass('billing_settlement_outbox_created_idx')");
  expect(m).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_settlement_outbox_created_idx\n    ON billing_settlement_outbox (created_at);');
});
