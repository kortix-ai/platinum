// Fence for the PT_ROUTE_AUTOSIZE-gated auto_rootfs_sizing predicate in
// pickHealthyBuildHost (2026-07-25). This is P8's build-routing half: fully
// INERT by default. As of this change zero host-agents report
// auto_rootfs_sizing (the column only just landed — see the 0024 migration),
// so a fail-closed `auto_rootfs_sizing = true` filter left permanently on
// would exclude every build host — a total build outage. These tests pin:
//   - default (env unset/anything but '1'): predicate is a no-op — behavior
//     is byte-for-byte what it was before this change.
//   - PT_ROUTE_AUTOSIZE=1: the query actually gains the fail-closed filter.
//
// Harness: call the exported pickHealthyBuildHost directly (no HTTP layer
// needed) over a stubbed DB, rendering the SQL it issues via drizzle's
// PgDialect (same idiom as templates.cancel.test.ts) so we assert on the
// REAL query text, not a reimplementation of it.

import { test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
function renderSql(q: any): string {
  try { return dialect.sqlToQuery(q).sql; } catch { return ''; }
}

const executed: any[] = [];
mock.module('../db/client', () => {
  const db = {
    execute: async (q: any) => { executed.push(q); return [{ id: 'host_1', region: 'fr-par' }]; },
  };
  return { db, sql: {}, url: '' };
});

const { pickHealthyBuildHost } = await import('./templates');

const ORIGINAL_FLAG = process.env.PT_ROUTE_AUTOSIZE;
beforeEach(() => { executed.length = 0; });
afterEach(() => {
  if (ORIGINAL_FLAG === undefined) delete process.env.PT_ROUTE_AUTOSIZE;
  else process.env.PT_ROUTE_AUTOSIZE = ORIGINAL_FLAG;
});

test('default (env unset) never filters on auto_rootfs_sizing — fully inert', async () => {
  delete process.env.PT_ROUTE_AUTOSIZE;
  const host = await pickHealthyBuildHost(null, null);
  expect(host).toEqual({ id: 'host_1', region: 'fr-par' });
  expect(executed.length).toBe(1);
  expect(renderSql(executed[0])).not.toContain('auto_rootfs_sizing');
});

test('PT_ROUTE_AUTOSIZE=0 (explicitly off) also never filters', async () => {
  process.env.PT_ROUTE_AUTOSIZE = '0';
  await pickHealthyBuildHost(null, null);
  expect(renderSql(executed[0])).not.toContain('auto_rootfs_sizing');
});

test('PT_ROUTE_AUTOSIZE=1 adds a FAIL-CLOSED auto_rootfs_sizing = true filter', async () => {
  process.env.PT_ROUTE_AUTOSIZE = '1';
  await pickHealthyBuildHost(null, null);
  const sql = renderSql(executed[0]);
  expect(sql).toContain('auto_rootfs_sizing');
  expect(sql).toContain('= true');
  // Fail-closed means NULL/false hosts are excluded, not defaulted to pass —
  // there must be no COALESCE(..., true)-style opt-out hiding in the predicate.
  expect(sql.toLowerCase()).not.toContain('coalesce');
});

test('the flag composes with an existing region filter without disturbing it', async () => {
  process.env.PT_ROUTE_AUTOSIZE = '1';
  await pickHealthyBuildHost('eu-west', null);
  const sql = renderSql(executed[0]);
  expect(sql).toContain('auto_rootfs_sizing');
  expect(sql).toContain('region');
});
