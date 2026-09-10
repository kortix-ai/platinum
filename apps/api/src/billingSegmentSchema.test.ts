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

// The table is deliberately NOT in HOT_TABLES while it has no writer in the
// default mode: it is empty everywhere, so its indexes ship in the transactional
// migrator where they build instantly. The moment a default is chosen that
// writes segments, that stops being true and later indexes must be routed to the
// concurrent hand-applied lane instead. Stated as a test so the note cannot rot.
test('billing_usage_segments joins HOT_TABLES if the default write mode ever records segments', async () => {
  const { HOT_TABLES } = await import('./db/lint-migrations');
  const config = readFileSync(new URL('./config.ts', import.meta.url), 'utf8');
  const m = config.match(/'billing\.write_mode':\s*\{\s*type:\s*'string',\s*default:\s*'([a-z]+)'/);
  expect(m, 'billing.write_mode must have a declared default').not.toBeNull();
  const writesSegments = m![1] === 'dual' || m![1] === 'accumulators';
  if (writesSegments) {
    expect(HOT_TABLES.has('billing_usage_segments'),
      `billing.write_mode now defaults to '${m![1]}', which writes segments, so ` +
      'billing_usage_segments is a hot table and every future index on it must be built ' +
      'CONCURRENTLY from apps/api/migrations/. Add it to HOT_TABLES.').toBe(true);
  }
});
