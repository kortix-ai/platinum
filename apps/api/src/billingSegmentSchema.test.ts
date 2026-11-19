import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// THE HOT-UPDATE GUARD, enforced rather than commented.
//
// Every settlement UPDATEs the accumulated columns of each open segment, roughly
// once per open row per 60-second cycle. That is only cheap because none of
// those columns is indexed: the update is then HOT, the new tuple version goes
// on the same page, no index entry is written, and single-page pruning reclaims
// the old version in place. Measured on an isolated 700-sandbox rig: 99.8% of
// the sampler's segment updates were HOT and the heap stayed flat across 25
// cycles.
//
// Add one index touching one of these columns -- as a key, as an INCLUDE, or as
// a partial-index predicate -- and every one of those updates becomes non-HOT.
// The heap then grows by a tuple per row per cycle and all seven indexes grow
// with it, which is precisely the time-driven growth this table exists to
// remove. The damage is silent: nothing errors, the numbers stay correct, and
// the only symptom is that the table starts behaving like the one it replaced.
//
// A comment cannot stop that. This can.
const FORBIDDEN = [
  ['settledThrough', 'settled_through'],
  ['settleCount', 'settle_count'],
  ['billedSecs', 'billed_secs'],
  ['cpuSecs', 'cpu_secs'],
  ['ramGibSecs', 'ram_gib_secs'],
  ['storageGibSecs', 'storage_gib_secs'],
  ['accruedMicros', 'accrued_micros'],
] as const;

function segmentIndexDeclarations(): string[] {
  const src = readFileSync(new URL('./db/schema.ts', import.meta.url), 'utf8');
  const start = src.indexOf("export const billingUsageSegments = pgTable('billing_usage_segments'");
  expect(start, 'billingUsageSegments must exist in schema.ts').toBeGreaterThan(-1);
  const end = src.indexOf('export const ', start + 10);
  const block = src.slice(start, end === -1 ? undefined : end);
  // Index declarations only. The CHECK constraint legitimately references the
  // accumulated columns (it is what keeps them non-negative) and a CHECK does
  // not affect HOT eligibility, so it must not be swept up here.
  return block.split('\n').filter((l) => /\b(uniqueIndex|index)\s*\(/.test(l));
}

test('no index on billing_usage_segments touches an accumulated column', () => {
  const decls = segmentIndexDeclarations();
  expect(decls.length, 'the segments table should declare indexes').toBeGreaterThan(0);
  for (const line of decls) {
    for (const [camel, snake] of FORBIDDEN) {
      const hit = line.includes(`.${camel}`) || line.includes(`'${snake}'`) || line.includes(`"${snake}"`);
      expect(hit, `an index on billing_usage_segments references ${snake}, which makes every ` +
        `settlement update non-HOT: ${line.trim()}`).toBe(false);
    }
  }
});

test('the migration keeps the fillfactor that makes those updates HOT', () => {
  const sql = readFileSync(
    new URL('../drizzle/migrations/0074_compact_usage_segments.sql', import.meta.url), 'utf8');
  // Without free space on the page there is nowhere for the new tuple version to
  // go, so the FIRST update of every row goes off-page regardless of which
  // columns are indexed. The no-index rule above and this setting only work
  // together.
  expect(sql).toContain('fillfactor = 50');
  expect(sql).toContain('autovacuum_vacuum_scale_factor');
});

// The table had no writer in the default mode, so it was deliberately left out
// of the old HOT_TABLES list and its indexes shipped in the transactional
// migrator. That list is gone: the lint now holds EVERY existing table to the
// concurrent hand lane, so a later index on this one is routed there whatever
// the write mode becomes. Stated as a test so the note cannot rot.
test('a later index on billing_usage_segments is routed to the concurrent lane', async () => {
  const { lintMigrations } = await import('./db/lint-migrations');
  const p = lintMigrations([{
    path: 'apps/api/drizzle/migrations/0999_x.sql',
    sql: 'CREATE INDEX "seg_x_idx" ON "billing_usage_segments" ("org_id");',
  }]);
  expect(p.map((x) => x.rule)).toEqual(['R1']);
});
