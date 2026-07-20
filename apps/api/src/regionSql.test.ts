// Fence for the region-scoped-reconciler safety argument (2026-07-20). The whole
// case for shipping the reconciler/probe region scoping BEFORE US bring-up is
// that on a single-region fleet it's a byte-identical no-op: PT_REGION unset →
// myDatacenters() = null → regionScope() must render to exactly `true`, so every
// scoped query is unchanged. If that ever regresses (e.g. a refactor makes the
// null branch emit `region = ANY(ARRAY[]::text[])`, which matches NOTHING), the
// reconciler would silently stop reaping/draining the only region — this fence
// catches that.
import { test, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { regionScope } from './regionSql';

const dialect = new PgDialect();
const render = (frag: any) => dialect.sqlToQuery(frag).sql;

test('single-region (PT_REGION unset) → regionScope is a no-op `true`', () => {
  // No env manipulation: the test runner has no PT_REGION, so this is the exact
  // path prod/dev take today.
  expect(render(regionScope(sql`h.region`))).toBe('true');
  expect(render(regionScope(sql`region`))).toBe('true');
  expect(render(regionScope(sql`rh.region`))).toBe('true');
});

test('multi-region branch builds an `= ANY(ARRAY[...]::text[])` predicate', () => {
  // The non-null branch is gated on PT_REGION (module-load const) so we fence it
  // at the source level rather than mutating import-time env.
  const SRC = readFileSync(join(import.meta.dir, 'regionSql.ts'), 'utf8');
  expect(SRC.includes('myDatacenters()'), 'derives the DC set from myDatacenters()').toBe(true);
  expect(/if \(!dcs\) return sql`true`/.test(SRC), 'null DC set collapses to true').toBe(true);
  expect(/= ANY\(ARRAY\[[\s\S]*\]::text\[\]\)/.test(SRC), 'active branch is a region = ANY(...) filter').toBe(true);
});
