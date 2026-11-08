// The S3 sweep's revalidation between full reads reads only the snapshots
// published since its previous read (casGC.ts liveSnapsSince), through
// sandboxes_snap_refs_uploaded_idx instead of a sequential scan of the whole
// sandboxes heap (prod 2026-11-05: 75% of the database's disk reads while the
// sweep ran).
//
// What must hold for that to be safe: everything a full read would call NEW
// since the previous read is in the delta. These tests pin the three ways a
// row gets in (stamped after `since`, stamped within the slack before it, no
// stamp at all), that an older stamp is the only thing left out, and that the
// planner can actually use the index for the query the sweep sends.
import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { liveManifestKeysClocked, liveManifestKeysSince, liveSnapsSince, REVALIDATE_DELTA_SLACK_MIN } from './casGC';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const ids: string[] = [];
const FILLER = `sbx_delta_${process.pid}_`;

async function snapshotted(stampSql: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  ids.push(id);
  await pg!.unsafe(`UPDATE sandboxes
                       SET snap_refs_bucket = 'b', snap_refs_rootfs_key = 'vms/${id}/rootfs.manifest',
                           snap_refs_mem_key = 'vms/${id}/mem.manifest', snap_refs_uploaded_at = ${stampSql},
                           stopped_at = now() - interval '2 hours'
                     WHERE id = '${id}'`);
  return id;
}
const keysOf = (ms: { key: string }[], id: string) => ms.filter((m) => m.key.includes(id)).map((m) => m.key).sort();

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg, { hostId: HOST });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${ids}::text[]) OR id LIKE ${`${FILLER}%`}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a delta read has what was published since, within the slack, or unstamped; only older stamps are left out', async () => {
  const old = await snapshotted(`now() - interval '${REVALIDATE_DELTA_SLACK_MIN + 20} minutes'`);
  const straddling = await snapshotted(`now() - interval '${Math.max(1, REVALIDATE_DELTA_SLACK_MIN - 5)} minutes'`);
  const unstamped = await snapshotted('NULL');
  const { manifests: full, readAt } = await liveManifestKeysClocked();
  for (const id of [old, straddling, unstamped]) expect(keysOf(full, id).length).toBe(2);
  expect(Number.isNaN(Date.parse(readAt))).toBe(false);

  const after = await snapshotted('now()');
  const { manifests: delta, readAt: next } = await liveManifestKeysSince(readAt);
  expect(keysOf(delta, after).length).toBe(2);       // published since the previous read
  expect(keysOf(delta, straddling).length).toBe(2);  // a publish whose transaction straddled the previous read
  expect(keysOf(delta, unstamped).length).toBe(2);   // refs without a stamp are always read
  expect(keysOf(delta, old)).toEqual([]);            // seen by the previous read, unchanged since
  expect(Date.parse(next)).toBeGreaterThanOrEqual(Date.parse(readAt));

  // A republish of the old one moves its stamp, and the delta sees it again.
  await pg!`UPDATE sandboxes SET snap_refs_uploaded_at = now() WHERE id = ${old}`;
  expect(keysOf((await liveManifestKeysSince(next)).manifests, old).length).toBe(2);
});

dbTest('the delta query can use sandboxes_snap_refs_uploaded_idx', async () => {
  // Rows that a delta leaves out, as on prod. On a near-empty table every index
  // of live rows ties at the same cost and the newest one wins, which says
  // nothing about the index this query is meant to read.
  await pg!.unsafe(`
    INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime,
                           snap_refs_bucket, snap_refs_rootfs_key, snap_refs_uploaded_at)
    SELECT '${FILLER}' || g, '${ORG}', '${TPL}', '${HOST}', 'stopped', 1, 512, 2, now(), 'microvm',
           'b', 'vms/filler/rootfs.manifest', now() - interval '30 days'
      FROM generate_series(1, 3000) g`);
  await pg!.unsafe('ANALYZE sandboxes');
  const [{ t }] = await pg!`SELECT now()::text AS t` as any[];
  const plan = await pg!.begin(async (tx: any) => {
    await tx`SET LOCAL enable_seqscan = off`;
    return tx`EXPLAIN ${liveSnapsSince(tx, t, null)}`;
  }) as any[];
  const text = plan.map((r: any) => r['QUERY PLAN']).join('\n');
  expect(text).toContain('sandboxes_snap_refs_uploaded_idx');
});
