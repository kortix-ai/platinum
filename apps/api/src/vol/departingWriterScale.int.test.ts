// The departing-writer check of one more mount reads the volume's live writers, not its readers:
// beside 10,000 live read mounts (read-only and node-shared) it reads as many volume_mounts rows,
// in as many statements, as beside 10, through volume_mounts_live_writer_idx
// (migrations/2026-11-13-volume-mounts-live-writer-index.sql). Readers stopping all at once do not
// change that, and the one leaving writer among them is still found.
//
// Real Postgres. Every statement is recorded as sent, then replayed under EXPLAIN ANALYZE inside a
// rolled-back transaction to count the volume_mounts rows its scans read (returned plus filtered).
import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from '../test/factories';
import { db } from '../db/client';
import { departingWriterIds, prepareOne } from './mounts';
import { newCommitId, newVolumeId } from './paths';
import { createPhaseClock } from '../createPhaseClock';

const pg = intPg(1);
const tag = `${process.pid}_${Date.now().toString(36)}`;
const HOSTS = 100;
const READERS = 10_000;
const FEW = 10;
const WRITERS = 20;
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

/** n live mounts of v, one running sandbox each over HOSTS hosts: readers (half read-only, half node-shared) or writers. */
async function mounts(v: string, h: string, n: number, kind: 'reader' | 'writer', prefix: string) {
  const hostOf = sqlHostExpr();
  await pg.unsafe(`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
    SELECT '${prefix}' || g, '${org}', '${tpl}', ${hostOf}, 'running', 1, 512, 2, now() FROM generate_series(1, ${n}) g`);
  await pg.unsafe(`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id,
                                              state, read_only, share_effective)
    SELECT 'vm_${prefix}' || g, '${v}', '${org}', '${prefix}' || g, ${hostOf}, '/data', 1, '${h}', '${h}', 'mounted',
           ${kind === 'reader' ? 'g % 2 = 0' : 'false'}, ${kind === 'reader' ? "CASE WHEN g % 2 = 1 THEN 'node' END" : "'private'"}
      FROM generate_series(1, ${n}) g`);
}
const sqlHostExpr = () => `'host_dws_${tag}_' || (1 + g % ${HOSTS})`;

let many = { v: '', h: '' }, few = { v: '', h: '' };
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); tpl = await makeTemplate(pg);
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
    SELECT ${`host_dws_${tag}_`} || h, 'test-dc', 'tz', '203.0.113.97', 'draining', 0, 0, 0, now(), now() FROM generate_series(1, ${HOSTS}) h`;
  many = await volume();
  await mounts(many.v, many.h, READERS, 'reader', `sbx_dws_${tag}_mr_`);
  await mounts(many.v, many.h, WRITERS, 'writer', `sbx_dws_${tag}_mw_`);
  few = await volume();
  await mounts(few.v, few.h, FEW, 'reader', `sbx_dws_${tag}_fr_`);
  await mounts(few.v, few.h, WRITERS, 'writer', `sbx_dws_${tag}_fw_`);
  await pg.unsafe('ANALYZE volume_mounts');
  await pg.unsafe('ANALYZE sandboxes');
}, 120_000);

afterAll(async () => {
  if (DB_READY) {
    for (const v of vols) {
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
      await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await pg`DELETE FROM hosts WHERE id LIKE ${`host_dws_${tag}_%`}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

type Stmt = { sql: string; params: unknown[] };

/** Every statement fn sends through db.select or db.execute, as sent. */
async function recording<T>(fn: () => Promise<T>): Promise<{ out: T; stmts: Stmt[] }> {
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
  try { return { out: await fn(), stmts }; } finally { s.mockRestore(); e.mockRestore(); }
}

const lit = (p: unknown) => (p === null ? 'NULL' : typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`);

/**
 * volume_mounts rows a statement's scans read (returned plus filtered, x loops), and the indexes they
 * read through, apart from the prepare snapshot's live-holder read.
 */
async function mountRowsRead(q: Stmt): Promise<{ rows: number; indexes: string[] }> {
  const out = { rows: 0, indexes: [] as string[] };
  await pg.begin(async (tx: any) => {
    await tx.unsafe(`PREPARE dws_plan AS ${q.sql}`);
    try {
      const [row] = await tx.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE dws_plan${q.params.length ? `(${q.params.map(lit).join(', ')})` : ''}`) as any[];
      (function walk(x: any) {
        // The live-holder read beside it in the prepare snapshot (alias lm) is a limit of its own.
        if (x['Relation Name'] === 'volume_mounts' && !String(x['Alias'] ?? '').startsWith('lm')) {
          out.rows += ((x['Actual Rows'] ?? 0) + (x['Rows Removed by Filter'] ?? 0) + (x['Rows Removed by Index Recheck'] ?? 0)) * (x['Actual Loops'] ?? 1);
          if (x['Index Name']) out.indexes.push(x['Index Name']);
        }
        (x.Plans ?? []).forEach(walk);
      })(row['QUERY PLAN'][0].Plan);
    } finally { await tx.unsafe('DEALLOCATE dws_plan').catch(() => {}); }
    throw new Error('rollback');
  }).catch((err: Error) => { if (err.message !== 'rollback') throw err; });
  return out;
}

async function cost<T>(fn: () => Promise<T>) {
  const { out, stmts } = await recording(fn);
  let rows = 0; const indexes: string[] = [];
  for (const q of stmts) { const r = await mountRowsRead(q); rows += r.rows; indexes.push(...r.indexes); }
  return { out, statements: stmts.length, rows, indexes };
}

const prepare = (v: string) => prepareOne(org, { volume: v, mountPath: '/more', subdir: '', readOnly: false }, Date.now() + 2000,
  { subimageWaitMs: 0, mayCreateSubdirs: false }, createPhaseClock());

describe('the departing-writer check reads the volume\'s writers, not its readers', () => {
  dbTest('beside 10,000 live readers it reads what it reads beside 10', async () => {
    const small = await cost(() => departingWriterIds(few.v));
    const big = await cost(() => departingWriterIds(many.v));
    console.log(`[departing-scale] departingWriterIds: ${FEW} readers -> ${small.rows} volume_mounts rows; ${READERS} readers -> ${big.rows} rows (${WRITERS} writers each)`);
    expect(big.out.mounts).toEqual([]);
    expect(big.statements).toBe(small.statements);
    // Each of the two walks (departing, stuck) reads the writers and no reader.
    expect(big.rows).toBeLessThanOrEqual(2 * WRITERS + 2);
    expect(big.indexes).toContain('volume_mounts_live_writer_idx');
    const ps = await cost(() => prepare(many.v));
    const pf = await cost(() => prepare(few.v));
    console.log(`[departing-scale] one more mount: ${FEW} readers -> ${pf.statements} statements, ${pf.rows} rows; ${READERS} readers -> ${ps.statements} statements, ${ps.rows} rows`);
    expect(ps.statements).toBe(pf.statements);
    expect(ps.rows).toBeLessThanOrEqual(pf.rows + 2);
    // Time of one more mount, warm, beside 10 and beside 10,000 readers.
    const time = async (v: string) => { const ts: number[] = []; for (let i = 0; i < 15; i++) { const t = performance.now(); await prepare(v); ts.push(performance.now() - t); } return ts.sort((a, b) => a - b)[7]!; };
    await time(few.v); await time(many.v);
    const tf = await time(few.v), tm = await time(many.v);
    const dtime = async (v: string) => { const ts: number[] = []; for (let i = 0; i < 15; i++) { const t = performance.now(); await departingWriterIds(v); ts.push(performance.now() - t); } return ts.sort((a, b) => a - b)[7]!; };
    await dtime(many.v);
    const df = await dtime(few.v), dm = await dtime(many.v);
    console.log(`[departing-scale] p50: departingWriterIds ${FEW} readers ${df.toFixed(1)} ms, ${READERS} readers ${dm.toFixed(1)} ms; `
      + `prepareOne ${FEW} readers ${tf.toFixed(1)} ms, ${READERS} readers ${tm.toFixed(1)} ms`);
    expect(dm).toBeLessThan(df + 5);
  }, 120_000);

  dbTest('readers stopping all at once still read as writers only, and the leaving writer is found', async () => {
    await pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now()
              WHERE id IN (SELECT sandbox_id FROM volume_mounts WHERE volume_id = ${many.v} AND unmounted_at IS NULL AND (read_only OR share_effective = 'node'))`;
    const writer = `sbx_dws_${tag}_mw_1`;
    await pg`UPDATE sandboxes SET state = 'stopping', deleted_at = now() WHERE id = ${writer}`;
    try {
      const big = await cost(() => departingWriterIds(many.v));
      expect(big.out.mounts).toEqual([`vm_${writer}`]);
      expect(big.rows).toBeLessThanOrEqual(2 * WRITERS + 2);
    } finally {
      await pg`UPDATE sandboxes SET state = 'running', deleted_at = NULL WHERE org_id = ${org}`;
    }
  }, 120_000);
});
