import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The host_commands rollup finds an hour of finish time per step. Without an
// index on finished_at that window was found by scanning created_at from two
// days before it up to now, and on prod (2026-11-02 14:22 onward) every step
// was cancelled at the 30 s statement_timeout. The behavioural suite
// (internalCosts.int.test.ts) cannot see a plan, so pin the pairing.

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), 'utf8');

test('the rollup window filters on finished_at, which host_commands_finished_idx holds', () => {
  const src = read('internalCosts.ts');
  expect(src).toMatch(/AND hc\.finished_at > \$\{from\}::timestamptz AND hc\.finished_at <= \$\{to\}::timestamptz/);
  const m = read('../migrations/2026-11-03-host-commands-finished-index.sql');
  expect(m).toContain("to_regclass('host_commands_finished_idx')");
  expect(m).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_finished_idx\n    ON host_commands (finished_at)\n WHERE finished_at IS NOT NULL;');
});

test('a rollup step is at most an hour of finish time', () => {
  // A day per step was ~58k rows on prod: past the statement timeout cold.
  expect(read('internalCosts.ts')).toContain(`const MAX_WINDOW = "interval '1 hour'";`);
});

test('the billing loop catches up in bounded steps, not one unbounded call', () => {
  const billing = read('billing.ts');
  expect(billing).toContain('await catchUpHostCommandCosts()');
  expect(billing).not.toMatch(/await rollupHostCommandCosts\(/);
});
