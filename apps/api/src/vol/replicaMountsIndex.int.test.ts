// Every read of a replica's live attachments goes along volume_mounts_live_replica_idx
// (migrations/2026-11-13-volume-mounts-live-replica-index.sql), not the volume's live mounts or the
// table. One volume, 10,000 live node attachments over 100 replicas on 100 hosts, plus 5,000 ended
// ones, beside another volume's 20,000 live private mounts: without the index each read below walked
// every live mount of the volume, or every live mount of every volume.
//
// Real Postgres, under the generic plan a prepared statement ends up with. Each statement is the
// reader's own: the raw SQL from the source, the drizzle ones built from the same schema objects.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import type postgres from 'postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { db } from '../db/client';
import { sandboxes, volumeMounts } from '../db/schema';

const INDEX = 'volume_mounts_live_replica_idx';
const tag = `${process.pid}_${Date.now().toString(36)}`;
const ORG = `org_ridx_${tag}`;
const VOL = `vol_ridx_${tag}`;
const OTHER = `vol_ridx_o_${tag}`;
const TPL = `tpl_ridx_${tag}`;
const HOSTS = 100;
const PER_REPLICA = 100; // 10,000 live attachments
const rep = (h: number) => `vnr_ridx${tag}_${h}`;
let pg: ReturnType<typeof postgres> | null = null;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1); // the plan_cache_mode SET and the PREPARE share one connection
  await pg`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${ORG}, 'ridx', ${ORG}, now())`;
  await pg`INSERT INTO templates (id, name, version, kernel_path, rootfs_path, default_cpu, default_ram_mb, default_disk_gb, state, created_at)
           VALUES (${TPL}, ${TPL}, 'v1', '/x/vmlinux', '/x/rootfs.ext4', 1, 512, 2, 'ready', now())`;
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat, created_at)
           SELECT ${`host_ridx_${tag}_`} || h, 'test-dc', 'tz', '203.0.113.97', 'draining', 0, 0, 0, now(), now()
             FROM generate_series(1, ${HOSTS}) h`;
  for (const v of [VOL, OTHER]) {
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
             VALUES (${v}, ${ORG}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2)`;
  }
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, state, updated_at)
           SELECT ${`vnr_ridx${tag}_`} || h, ${VOL}, ${ORG}, ${`host_ridx_${tag}_`} || h, 'open', now() - interval '5 minutes'
             FROM generate_series(1, ${HOSTS}) h`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at)
           SELECT ${`sbx_ridx_${tag}_`} || g, ${ORG}, ${TPL}, ${`host_ridx_${tag}_`} || (1 + g % ${HOSTS}), 'running', 1, 512, 2, now()
             FROM generate_series(1, ${HOSTS * PER_REPLICA}) g`;
  // Live node attachments, PER_REPLICA on each host's replica; then ended ones (kept 30 days).
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, host_id, state, share_requested, share_effective, replica_id)
           SELECT ${`vm_ridx_${tag}_`} || g, ${VOL}, ${ORG}, ${`sbx_ridx_${tag}_`} || g, '/data', ${`host_ridx_${tag}_`} || (1 + g % ${HOSTS}),
                  'mounted', 'node', 'node', ${`vnr_ridx${tag}_`} || (1 + g % ${HOSTS})
             FROM generate_series(1, ${HOSTS * PER_REPLICA}) g`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, host_id, state, share_requested, share_effective, replica_id, unmounted_at)
           SELECT ${`vm_ridx_${tag}_e`} || g, ${VOL}, ${ORG}, ${`sbx_ridx_${tag}_`} || g, '/data', ${`host_ridx_${tag}_`} || (1 + g % ${HOSTS}),
                  'unmounted', 'node', 'node', ${`vnr_ridx${tag}_`} || (1 + g % ${HOSTS}), now() - interval '1 day'
             FROM generate_series(1, ${HOSTS * PER_REPLICA / 2}) g`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, host_id, state, share_effective)
           SELECT ${`vm_ridx_${tag}_p`} || g, ${OTHER}, ${ORG}, ${`sbx_ridx_${tag}_p`} || g, '/p', ${`host_ridx_${tag}_`} || (1 + g % ${HOSTS}),
                  'mounted', 'private'
             FROM generate_series(1, 20000) g`;
  await pg.unsafe('ANALYZE volume_mounts');
  await pg.unsafe('ANALYZE volume_node_replicas');
  await pg.unsafe('ANALYZE sandboxes');
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe('RESET plan_cache_mode').catch(() => {});
  await pg`DELETE FROM volume_mounts WHERE volume_id IN (${VOL}, ${OTHER})`.catch(() => {});
  await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${VOL}`.catch(() => {});
  await pg`DELETE FROM volumes WHERE id IN (${VOL}, ${OTHER})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id LIKE ${`host_ridx_${tag}_%`}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`.catch(() => {});
  await pg.end();
});

const ROLLBACK = new Error('rollback');

/** EXPLAIN ANALYZE under a forced generic plan, in a transaction rolled back after (the writers write). */
async function plan(q: { sql: string; params: unknown[] }) {
  const args = q.params.map((p) => (typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`)).join(', ');
  let out: { nodes: any[]; buffers: number } | null = null;
  await pg!.begin(async (tx: any) => {
    await tx.unsafe('SET LOCAL plan_cache_mode = force_generic_plan');
    await tx.unsafe(`PREPARE ridx_plan AS ${q.sql}`);
    let row: any;
    try {
      [row] = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ridx_plan${args ? `(${args})` : ''}`) as any[];
    } finally {
      await tx.unsafe('DEALLOCATE ridx_plan').catch(() => {}); // a prepared statement outlives the rollback
    }
    const top = row['QUERY PLAN'][0].Plan;
    const nodes: any[] = [];
    (function walk(n: any) { nodes.push(n); (n.Plans ?? []).forEach(walk); })(top);
    out = { nodes, buffers: (top['Shared Hit Blocks'] ?? 0) + (top['Shared Read Blocks'] ?? 0) };
    throw ROLLBACK;
  }).catch((e: unknown) => { if (e !== ROLLBACK) throw e; });
  return out!;
}

const drizzle = (b: { toSQL(): { sql: string; params: unknown[] } }) => b.toSQL();
const raw = (s: SQL) => new PgDialect().sqlToQuery(s);
const live = isNull(volumeMounts.unmountedAt);
const someReplicas = () => Array.from({ length: 64 }, (_, i) => rep(i + 1));

/** A function's raw SQL from the source, with its interpolations filled in. */
async function fromSource(file: string, fn: string, re: RegExp, fill: Record<string, string>): Promise<string> {
  const src = await Bun.file(new URL(file, import.meta.url)).text();
  const m = src.slice(src.indexOf(fn)).match(re);
  expect(m, `${fn} no longer has its statement`).not.toBeNull();
  let s = m![1];
  for (const [k, v] of Object.entries(fill)) s = s.replaceAll(k, v);
  expect(s).not.toContain('${');
  return s;
}

// Each reader of volume_mounts.replica_id (all filter unmounted_at IS NULL).
const readers: Array<[string, () => Promise<{ sql: string; params: unknown[] }>]> = [
  ['mounts.ts affinitySnapshot: live attachments per replica (every create that mounts the volume)', async () => ({
    sql: `SELECT ${await fromSource('./mounts.ts', 'function affinitySnapshot', /return sql<VolumeAffinity>`([\s\S]*?)`;/, {
      '${orgId}': `'${ORG}'`, '${ids.join(\',\')}': `'${VOL}'`, '${replicaHostCap()}': '64' })}`, params: [] })],
  ['mounts.ts volumeAffinityHosts / nodeShareMove.ts replicaHostsOf: counts grouped by replica', async () => drizzle(
    db.select({ replicaId: volumeMounts.replicaId, n: sql<number>`count(*)::int` }).from(volumeMounts)
      .where(and(inArray(volumeMounts.replicaId, someReplicas()), live)).groupBy(volumeMounts.replicaId))],
  ['nodeReplicas.ts replicaAttachments: one replica\'s count (placement)', async () => drizzle(
    db.select({ n: sql<number>`count(*)::int` }).from(volumeMounts)
      .where(and(eq(volumeMounts.volumeId, VOL), eq(volumeMounts.replicaId, rep(7)), live)))],
  ['nodeShareMove.ts nodeServability: one replica\'s count (a move)', async () => drizzle(
    db.select({ n: sql<number>`count(*)::int` }).from(volumeMounts).where(and(eq(volumeMounts.replicaId, rep(7)), live)))],
  ['nodeReplicas.ts releaseReplica: is anything still attached (every detach)', async () => drizzle(
    db.select({ id: volumeMounts.id }).from(volumeMounts).where(and(eq(volumeMounts.replicaId, rep(7)), live)).limit(1))],
  ['nodeReplicas.ts reapIdleReplicas: replicas with no live attachment (every reaper pass)', async () => ({
    sql: await fromSource('./nodeReplicas.ts', 'export async function reapIdleReplicas', /const idle = await db\.execute\(sql`([\s\S]*?)`\)/, {}),
    params: [] })],
  ['nodeShareMove.ts rebalanceNodeShares: one replica\'s attached sandboxes', async () => drizzle(
    db.select({ s: sandboxes }).from(volumeMounts).innerJoin(sandboxes, eq(sandboxes.id, volumeMounts.sandboxId))
      .where(and(eq(volumeMounts.replicaId, rep(7)), live, isNull(sandboxes.deletedAt))))],
  ['nodeReplicas.ts open failed / hostApi.ts replica lost: end a replica\'s attachments', async () => drizzle(
    db.update(volumeMounts).set({ state: 'lost', updatedAt: new Date() })
      .where(and(eq(volumeMounts.replicaId, rep(7)), live)).returning({ id: volumeMounts.id }))],
];

describe('a replica\'s live attachments are read from volume_mounts_live_replica_idx', () => {
  dbTest('the index exists, valid, partial on live node attachments', async () => {
    const [idx] = await pg!`SELECT x.indexdef, i.indisvalid FROM pg_indexes x JOIN pg_index i ON i.indexrelid = to_regclass(x.indexname)
                             WHERE x.tablename = 'volume_mounts' AND x.indexname = ${INDEX}`;
    expect(idx?.indisvalid).toBe(true);
    expect(idx?.indexdef).toContain('USING btree (replica_id) WHERE ((unmounted_at IS NULL) AND (replica_id IS NOT NULL))');
  });

  for (const [name, statement] of readers) {
    dbTest(name, async () => {
      const { nodes, buffers } = await plan(await statement());
      // The index answers the replica, plain or as a bitmap under the heap read.
      const probes = nodes.filter((n) => n['Index Name'] === INDEX);
      expect(probes.length).toBeGreaterThan(0);
      // Each probe is the asked replicas' attachments (at most 64 replicas), never every live mount.
      for (const p of probes) expect(p['Actual Rows']).toBeLessThanOrEqual(64 * PER_REPLICA);
      // And no read of volume_mounts filters replica_id out of a wider walk (the affinity
      // read's last-host fallback reads the volume's rows by volume, not by replica).
      const own = (n: any) => JSON.stringify(n['Filter'] ?? '');
      expect(nodes.filter((n) => n['Relation Name'] === 'volume_mounts' && own(n).includes('replica_id'))).toEqual([]);
      console.log(`[replica-idx] ${name.split(':')[0]}: ${buffers} buffers`);
    });
  }
});
