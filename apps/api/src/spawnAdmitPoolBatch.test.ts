// sandbox_spawn_admit_pool_batch (drizzle 0284) counts the org with a copy of the statement
// sandbox_spawn_check_pool runs. A later migration that changes what the admission counts (a new state,
// a new column, as 0239 and 0262 did) must change both, or the set-wise batch would admit by the old
// count while lone admissions use the new one. This compares the newest definition of each.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { K, REGISTRY } from './config';

const DIR = join(import.meta.dir, '..', 'drizzle', 'migrations');

/** The newest migration's body of `fn` (CREATE OR REPLACE FUNCTION fn( ... END $$). */
function newestBody(fn: string): { file: string; body: string } {
  const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files.reverse()) {
    const text = readFileSync(join(DIR, f), 'utf8');
    const at = text.indexOf(`CREATE OR REPLACE FUNCTION ${fn}(`);
    if (at < 0) continue;
    const end = text.indexOf('END $$', at);
    return { file: f, body: text.slice(at, end) };
  }
  throw new Error(`no migration defines ${fn}`);
}

/** The count: from the box CTE to its INTO, without comments or layout. */
function countStatement(body: string): string {
  const from = body.indexOf('WITH box AS (');
  const to = body.indexOf('INTO n, u_cpu, u_ram, u_disk;', from);
  if (from < 0 || to < 0) throw new Error('no count statement');
  return body.slice(from, to).replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();
}

test('the set-wise admission counts the org with the statement sandbox_spawn_check_pool runs', () => {
  const check = newestBody('sandbox_spawn_check_pool');
  const batch = newestBody('sandbox_spawn_admit_pool_batch');
  expect(batch.file).toBe('0284_spawn_admit_pool_batch.sql');
  expect(countStatement(batch.body)).toBe(countStatement(check.body));
  // ... after the org's lock, and with the same commit setting as sandbox_spawn_admit_pool.
  expect(batch.body.indexOf("pg_advisory_xact_lock(hashtext('sbx-admit:' || p_org))")).toBeLessThan(batch.body.indexOf('WITH box AS ('));
  expect(batch.body).toContain("set_config('synchronous_commit', 'off', true)");
});

test('each refusal is sandbox_spawn_check_pool\'s condition, per item, and the admission row is sandbox_spawn_admit_pool\'s', () => {
  const check = newestBody('sandbox_spawn_check_pool').body;
  const batch = newestBody('sandbox_spawn_admit_pool_batch').body;
  const conds = [...check.matchAll(/IF (.+?) THEN/g)].map((m) => m[1]!.trim());
  expect(conds.length).toBe(4);
  // check_pool's scalar parameters are the batch's arrays, indexed by the item.
  const perItem = (c: string) => c.replace(/\bp_cap\b/g, 'p_caps[i]')
    .replace(/\b(p_cpu|p_ram_mb|p_disk_gb|p_max_cpu|p_max_ram_mb|p_max_disk_gb)\b/g, '$1[i]');
  conds.forEach((c, i) => expect(batch).toContain(`${i === 0 ? 'IF' : 'ELSIF'} ${perItem(c)} THEN`));
  const admit = newestBody('sandbox_spawn_admit_pool').body;
  const cols = (b: string) => b.match(/INSERT INTO sandbox_spawn_admissions \(([^)]*)\)/)?.[1]?.replace(/\s+/g, ' ').trim();
  expect(cols(batch)).toBe(cols(admit));
  expect(cols(batch)).toBeTruthy();
});

test('the refusals are judged in sandbox_spawn_check_pool order: in-flight, then cpu, RAM, disk', () => {
  const batch = newestBody('sandbox_spawn_admit_pool_batch').body;
  const at = (s: string) => batch.indexOf(s);
  const order = ["'inflight'", "'cpu'", "'ram_mb'", "'disk_gb'"].map(at);
  for (const i of order) expect(i).toBeGreaterThan(0);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

test('flags.create_admit_setwise is a boolean, off by default', () => {
  expect(K.CREATE_ADMIT_SETWISE).toBe('flags.create_admit_setwise');
  expect(REGISTRY[K.CREATE_ADMIT_SETWISE]?.type).toBe('boolean');
  expect(REGISTRY[K.CREATE_ADMIT_SETWISE]?.default).toBe(false);
});
