// Archiving a sandbox must not destroy its explicit snapshots.
//
// PROD DATA LOSS, found 2026-08-11. snapshotOrphanSweep reused the JAILDIR reap
// verdict for the snapshots/<id> namespace. reapDisk deliberately does not keep
// an archived sandbox:
//
//   hosts.ts:  AND NOT (state = 'archived' AND archive_s3_key IS NOT NULL)
//
// justified there by "a later /start re-fetches from S3". That is true of
// vms/<id>, which sandbox.archive uploads. It is VACUOUS for snapshots/<id>,
// which archive never uploads (main.go tars and removes only vms/<id>) and
// which exists nowhere else — an explicit snapshot's manifest key is a local://
// path, and casGC only protects templates.manifest_s3_key and snap_refs_*.
//
// So archiving — the DEFAULT, automatic after 7 idle days and escalated under
// disk pressure — made every explicit snapshot of that sandbox eligible for
// os.RemoveAll. Measured on prod .121: all three archived sandboxes carrying
// snapshot rows had their snapshot dirs ALREADY GONE, while the rows survived —
// so GET /v1/sandboxes/:id/snapshots kept listing them as restorable and the
// loss only surfaced when a restore/clone/fork finally failed with
// "read snapshot config: no such file or directory".
//
// The authority is the snapshots TABLE, not sandbox state: a snapshot dir is
// owned by its rows.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
const HOST = 'host_reapsnap_h1';
const PREFIX = 'sbx_reapsnap_';
let ORG = '';
let TPL = '';

/**
 * The production predicate, mirrored: a candidate is reaped only when the
 * jaildir verdict says reap AND no snapshots row points at it.
 */
async function reapSnapshotsFor(ids: string[]): Promise<string[]> {
  const arrLit = `{${ids.join(',')}}`;
  const keepRows = await pg!`
    SELECT id FROM sandboxes
     WHERE id = ANY(${arrLit}::text[]) AND host_id = ${HOST}
       AND deleted_at IS NULL
       AND NOT (state = 'archived' AND archive_s3_key IS NOT NULL)`;
  const keep = new Set((keepRows as any[]).map(r => r.id));
  const reapDisk = ids.filter(d => !keep.has(d));
  const snapRows = await pg!`
    SELECT DISTINCT sandbox_id AS id FROM snapshots WHERE sandbox_id = ANY(${arrLit}::text[])`;
  const hasRows = new Set((snapRows as any[]).map(r => r.id));
  return reapDisk.filter(d => !hasRows.has(d));
}

async function seed(id: string, o: { state: string; archived?: boolean; snapshots?: number }) {
  const { state, archived = false, snapshots = 0 } = o;
  await pg!`DELETE FROM snapshots WHERE sandbox_id = ${id}`;
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg!`
    INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb,
                           region, archive_s3_key, created_at)
    VALUES (${id}, ${ORG}, ${TPL}, ${HOST}, ${state}, 1, 512, 2, 'test-dc',
            ${archived ? 'prod/archives/x.tar.zst' : null}, NOW())`;
  for (let i = 0; i < snapshots; i++) {
    await pg!`
      INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature,
                             size_bytes, unique_bytes, created_at)
      VALUES (${`snap_${id}_${i}`}, ${id},
              ${`local:///var/platinum/data/snapshots/${id}/snap_${i}`},
              'sig', 1024, 1024, NOW())`;
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await makeHost(pg, { id: HOST, state: 'ready' });
  ORG = await makeOrg(pg, { id: 'org_reapsnap' });
  TPL = await makeTemplate(pg, { id: 'tpl_reapsnap' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM snapshots WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});
beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM snapshots WHERE sandbox_id LIKE ${PREFIX + '%'}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${PREFIX + '%'}`;
});

dbTest('THE DATA LOSS: an ARCHIVED sandbox with snapshots is never reaped', async () => {
  const id = `${PREFIX}archived_with_snaps`;
  await seed(id, { state: 'archived', archived: true, snapshots: 2 });
  expect(await reapSnapshotsFor([id])).toEqual([]);
});

dbTest('the jaildir verdict still says reap for that same sandbox', async () => {
  // Proves the two questions genuinely differ — otherwise the test above could
  // pass because nothing was reapable, not because snapshots are protected.
  const id = `${PREFIX}proof`;
  await seed(id, { state: 'archived', archived: true, snapshots: 1 });
  const keepRows = await pg!`
    SELECT id FROM sandboxes WHERE id = ${id} AND deleted_at IS NULL
       AND NOT (state = 'archived' AND archive_s3_key IS NOT NULL)`;
  expect(keepRows.length).toBe(0); // reapDisk WOULD have deleted it
  expect(await reapSnapshotsFor([id])).toEqual([]); // reapSnapshots does not
});

dbTest('an archived sandbox with NO snapshot rows is still reclaimable', async () => {
  // The sweep must not become a no-op: orphan dirs still need collecting, which
  // is the whole reason it exists (disk pressure).
  const id = `${PREFIX}archived_no_snaps`;
  await seed(id, { state: 'archived', archived: true, snapshots: 0 });
  expect(await reapSnapshotsFor([id])).toEqual([id]);
});

dbTest('a dir with no sandbox row at all is reaped', async () => {
  expect(await reapSnapshotsFor([`${PREFIX}ghost`])).toEqual([`${PREFIX}ghost`]);
});

dbTest('a RUNNING sandbox is never reaped, with or without snapshots', async () => {
  const a = `${PREFIX}running_snaps`, b = `${PREFIX}running_bare`;
  await seed(a, { state: 'running', snapshots: 1 });
  await seed(b, { state: 'running', snapshots: 0 });
  expect(await reapSnapshotsFor([a, b])).toEqual([]);
});

dbTest('a hard-deleted sandbox takes its snapshot rows with it, and the dir IS reaped', async () => {
  // snapshots.sandbox_id is ON DELETE CASCADE, so a hard-deleted sandbox cannot
  // leave orphan rows behind. That makes the reap correct here — there is
  // nothing left that could reference the dir — and it is worth pinning,
  // because it is exactly the case where "protect anything with rows" would
  // otherwise look like it leaks disk forever.
  const id = `${PREFIX}hard_deleted`;
  await seed(id, { state: 'archived', archived: true, snapshots: 1 });
  await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
  const left = await pg!`SELECT id FROM snapshots WHERE sandbox_id = ${id}`;
  expect(left.length).toBe(0);              // cascaded
  expect(await reapSnapshotsFor([id])).toEqual([id]);
});

dbTest('mixed batch: only the genuinely orphaned dirs come back', async () => {
  const keepArch = `${PREFIX}m_arch_snap`;
  const reapArch = `${PREFIX}m_arch_bare`;
  const keepRun = `${PREFIX}m_running`;
  const reapGhost = `${PREFIX}m_ghost`;
  await seed(keepArch, { state: 'archived', archived: true, snapshots: 3 });
  await seed(reapArch, { state: 'archived', archived: true, snapshots: 0 });
  await seed(keepRun, { state: 'running', snapshots: 0 });
  const got = (await reapSnapshotsFor([keepArch, reapArch, keepRun, reapGhost])).sort();
  expect(got).toEqual([reapArch, reapGhost].sort());
});
