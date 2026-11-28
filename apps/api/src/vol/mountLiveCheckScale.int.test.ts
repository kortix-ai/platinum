// One more mount of a volume that 10,000 sandboxes already mount asks who holds it (a root or
// exclusive mount, or any mount at all) from a bounded number of volume_mounts rows, in the same
// number of statements as a mount of a volume with 10, and every holder refusal still refuses
// with its code.
//
// Real Postgres. Every statement prepareOne sends is recorded (db.select and db.execute), then
// replayed under EXPLAIN ANALYZE inside a rolled-back transaction to count the rows each scan of
// volume_mounts returned.
import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from '../test/factories';
import { db } from '../db/client';
import { assertMountableBeside, prepareOne } from './mounts';
import { resolveVolume } from './service';
import { newCommitId, newVolumeId } from './paths';
import { createPhaseClock } from '../createPhaseClock';

const pg = intPg(1);
const tag = `${process.pid}_${Date.now().toString(36)}`;
const HOSTS = 100;
const MANY = 10_000;
const FEW = 10;
let org = '', tpl = '';
const vols: string[] = [];

async function volume(): Promise<{ v: string; h: string }> {
  const v = newVolumeId(); vols.push(v);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
    VALUES (${v}, ${org}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'c'.repeat(64)}, 2, 1)`;
  const h = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${h}, ${v}, ${org}, 1, true, 'init', 'system', ${'1'.repeat(64)}, ${'e'.repeat(64)}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${h} WHERE id = ${v}`;
  return { v, h };
}

/** n live shared mounts of v, one sandbox each, over HOSTS hosts. */
async function mounts(v: string, h: string, n: number) {
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
    SELECT ${`sbx_${v}_`} || g, ${org}, ${tpl}, ${`host_mlc_${tag}_`} || (1 + g % ${HOSTS}), 'running', 1, 512, 2, now()
      FROM generate_series(1, ${n}) g`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
    SELECT ${`vm_${v}_`} || g, ${v}, ${org}, ${`sbx_${v}_`} || g, ${`host_mlc_${tag}_`} || (1 + g % ${HOSTS}), '/data', 1, ${h}, ${h}, 'mounted'
      FROM generate_series(1, ${n}) g`;
}

let many = { v: '', h: '' }, few = { v: '', h: '' };
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); tpl = await makeTemplate(pg);
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
    SELECT ${`host_mlc_${tag}_`} || h, 'test-dc', 'tz', '203.0.113.97', 'draining', 0, 0, 0, now(), now() FROM generate_series(1, ${HOSTS}) h`;
  many = await volume(); await mounts(many.v, many.h, MANY);
  few = await volume(); await mounts(few.v, few.h, FEW);
  // Other volumes' live mounts, so the planner sees a table of many volumes, as a fleet's is.
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
    SELECT ${`vol_mlc_${tag}_`} || g, ${org}, ${`vol_mlc_${tag}_`} || g, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'c'.repeat(64)}, 2, 0
      FROM generate_series(1, 1000) g`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, state)
    SELECT ${`vm_mlc_${tag}_`} || g, ${`vol_mlc_${tag}_`} || (1 + g % 1000), ${org}, ${`sbx_mlc_${tag}_`} || g, ${`host_mlc_${tag}_`} || (1 + g % ${HOSTS}), '/other', 'mounted'
      FROM generate_series(1, 20000) g`;
  await pg.unsafe('ANALYZE volume_mounts');
  await pg.unsafe('ANALYZE sandboxes');
}, 60_000);

afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM volume_mounts WHERE id LIKE ${`vm_mlc_${tag}_%`}`;
    await pg`DELETE FROM volumes WHERE id LIKE ${`vol_mlc_${tag}_%`}`;
    for (const v of vols) {
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
      await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM hosts WHERE id LIKE ${`host_mlc_${tag}_%`}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

type Stmt = { sql: string; params: unknown[] };

/** Every statement fn sends through db.select or db.execute, as sent. */
async function recording<T>(fn: () => Promise<T>): Promise<{ out: T | Error; stmts: Stmt[] }> {
  const stmts: Stmt[] = [];
  const dialect = new PgDialect();
  const select = db.select.bind(db), execute = db.execute.bind(db);
  const wrap = (b: any): any => new Proxy(b, { get(target, key) {
    if (key === 'then') return (ok: any, bad: any) => { stmts.push(target.toSQL()); return target.then(ok, bad); };
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    return (...args: any[]) => { const next = value.apply(target, args); return next && typeof next === 'object' && 'toSQL' in next ? wrap(next) : next; };
  }});
  const s = spyOn(db, 'select').mockImplementation(((f: any) => wrap(select(f))) as any);
  const e = spyOn(db, 'execute').mockImplementation(((q: any) => { stmts.push(dialect.sqlToQuery(q)); return execute(q); }) as any);
  try {
    const out = await fn().catch((err: Error) => err);
    return { out, stmts };
  } finally { s.mockRestore(); e.mockRestore(); }
}

const lit = (p: unknown) => (p === null ? 'NULL' : typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`);

/**
 * The volume_mounts rows a statement's scans read (returned plus filtered out, x loops), under
 * EXPLAIN ANALYZE, rolled back: in all, and by the live-holder read alone (alias lm).
 */
async function mountRowsRead(q: Stmt): Promise<{ all: number; holders: number }> {
  const n = { all: 0, holders: 0 };
  await pg.begin(async (tx: any) => {
    await tx.unsafe(`PREPARE mlc_plan AS ${q.sql}`);
    try {
      const [row] = await tx.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE mlc_plan${q.params.length ? `(${q.params.map(lit).join(', ')})` : ''}`) as any[];
      (function walk(x: any) {
        if (x['Relation Name'] === 'volume_mounts') {
          const read = ((x['Actual Rows'] ?? 0) + (x['Rows Removed by Filter'] ?? 0) + (x['Rows Removed by Index Recheck'] ?? 0)) * (x['Actual Loops'] ?? 1);
          n.all += read;
          if (String(x['Alias'] ?? '').startsWith('lm')) n.holders += read;
        }
        (x.Plans ?? []).forEach(walk);
      })(row['QUERY PLAN'][0].Plan);
    } finally { await tx.unsafe('DEALLOCATE mlc_plan').catch(() => {}); }
    throw new Error('rollback');
  }).catch((err: Error) => { if (err.message !== 'rollback') throw err; });
  return n;
}

const spec = (v: string, extra: object = {}) => ({ volume: v, mountPath: '/more', subdir: '', readOnly: false, ...extra });
const prepare = (v: string, extra: object = {}) => prepareOne(org, spec(v, extra), Date.now() + 2000,
  { subimageWaitMs: 0, mayCreateSubdirs: false }, createPhaseClock());

async function oneMore(v: string) {
  const { out, stmts } = await recording(() => prepare(v));
  if (out instanceof Error) throw out;
  const rows = { all: 0, holders: 0 };
  for (const q of stmts) { const r = await mountRowsRead(q); rows.all += r.all; rows.holders += r.holders; }
  return { statements: stmts.length, ...rows };
}

describe('one more mount of a volume 10,000 sandboxes mount', () => {
  dbTest('reads a bounded number of live-holder rows, in as many statements as beside 10 mounts', async () => {
    const small = await oneMore(few.v);
    const big = await oneMore(many.v);
    console.log(`[mount-live-check] one more mount: ${FEW} live -> ${small.statements} statements, ${small.holders} live-holder rows `
      + `(${small.all} volume_mounts rows in all); ${MANY} live -> ${big.statements} statements, ${big.holders} live-holder rows (${big.all} in all)`);
    expect(big.statements).toBe(small.statements);
    // Not one row per live mount: what the new mount needs is the volume's root or exclusive
    // holders (none here) and whether any mount is live (the first one answers).
    expect(big.holders).toBeLessThanOrEqual(2);
  }, 60_000);

  dbTest('every holder refusal still refuses, with its code, beside 10,000 live mounts', async () => {
    const vol = (await resolveVolume(org, many.v))!;
    const code = (p: Promise<unknown>) => p.then(() => null, (e: any) => e);
    // An exclusive request beside shared mounts: refused, naming how many.
    let e = await code(prepare(many.v, { exclusive: true }));
    expect(e?.code).toBe('volume_in_use');
    expect(e?.extra?.mounts).toBe(MANY);
    expect(String(e?.message)).toContain(`${MANY} other mount(s)`);
    e = await code(assertMountableBeside(vol, true));
    expect(e?.code).toBe('volume_in_use');
    // A shared request is not refused by shared mounts.
    expect(await code(assertMountableBeside(vol, false, db, { refuseRootUse: true }))).toBeNull();
    // An exclusive holder refuses every new mount, naming its sandbox; the pinned (ref) path too.
    await pg`UPDATE volume_mounts SET exclusive = true WHERE id = ${`vm_${many.v}_77`}`;
    try {
      for (const p of [() => prepare(many.v), () => assertMountableBeside(vol, false), () => prepare(many.v, { exclusive: true })]) {
        e = await code(p());
        expect(e?.code).toBe('volume_in_use');
        expect(String(e?.message)).toContain(`sbx_${many.v}_77`);
      }
    } finally { await pg`UPDATE volume_mounts SET exclusive = false WHERE id = ${`vm_${many.v}_77`}`; }
    // A root mount of it refuses a head mount (root_volume_in_use), not a pinned one.
    await pg`UPDATE volume_mounts SET mount_path = '/' WHERE id = ${`vm_${many.v}_78`}`;
    try {
      expect((await code(prepare(many.v)))?.code).toBe('root_volume_in_use');
      expect((await code(assertMountableBeside(vol, true, db, { refuseRootUse: true })))?.code).toBe('root_volume_in_use');
      expect(await code(assertMountableBeside(vol, false))).toBeNull();
    } finally { await pg`UPDATE volume_mounts SET mount_path = '/data' WHERE id = ${`vm_${many.v}_78`}`; }
  }, 60_000);
});
