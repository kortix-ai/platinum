import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// casGcStuckHosts counts failed and done cas.gc commands per ready host over a
// 12 h finish window. Without its own index the planner walked
// host_commands_finished_idx over every command finished in those 12 hours and
// fetched each from the heap to test op: 19.8 s on prod 2026-11-03 (43,789
// rows read to keep 30). The predicate and the partial index must keep
// matching, and the predicate must read only columns the index carries, or the
// count falls back to the heap walk. A plan cannot be seen from CI's tiny
// tables, so pin the pairing.

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), 'utf8');

function casGcStuckHostsSql(): string {
  const src = read('alert-cron.ts');
  const m = src.match(/\['casGcStuckHosts', sql`([\s\S]*?)`\]/);
  if (!m) throw new Error('casGcStuckHosts predicate not found in alert-cron.ts');
  return m[1]!;
}

test('casGcStuckHosts filters on op = cas.gc and a finished_at window', () => {
  const q = casGcStuckHostsSql();
  expect(q).toContain("c.op = 'cas.gc'");
  expect(q).toMatch(/c\.finished_at > now\(\) - interval '12 hours'/);
});

test('casGcStuckHosts reads only host_id, status and finished_at from host_commands', () => {
  // Anything else forces a heap visit per row (no longer index-only).
  const cols = [...casGcStuckHostsSql().matchAll(/\bc\.([a-z_]+)/g)].map((m) => m[1]);
  expect(new Set(cols)).toEqual(new Set(['host_id', 'op', 'finished_at', 'status']));
});

test('host_commands_cas_gc_finished_idx holds that window, partial on cas.gc', () => {
  const m = read('../migrations/2026-11-03-host-commands-cas-gc-finished-index.sql');
  expect(m).toContain("to_regclass('host_commands_cas_gc_finished_idx')");
  expect(m).toContain(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_cas_gc_finished_idx\n'
    + '    ON host_commands (finished_at) INCLUDE (host_id, status)\n'
    + " WHERE op = 'cas.gc' AND finished_at IS NOT NULL;");
});
