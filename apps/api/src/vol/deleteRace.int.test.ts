// A volume delete racing the create (or attach) that mounts it, against a real
// schema. prepareMounts reads the volume outside the create's transaction, so a
// delete can commit between that read and the insert of the mount row. Either
// the delete wins and the create is refused (404 volume_not_found), or the
// create wins and the delete is refused (409, busy): never a mount on a deleted
// volume, and never a deadlock between the two.
import { afterAll, beforeAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let templateId = '';
const vols: string[] = [];
const sandboxesMade: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, {});
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  for (const s of sandboxesMade) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume() {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head, name: id.toLowerCase(), mountPath: null } as any;
}

async function sandbox() {
  const s = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'provisioning' });
  sandboxesMade.push(s);
  return s;
}

const code = async (p: Promise<unknown>) => p.then((r: any) => (r && typeof r === 'object' && 'busy' in r ? 'busy' : 'ok'), (e: any) => e?.code ?? String(e));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const liveMountsOnDeleted = async (vid: string) => Number((await pg`
  SELECT count(*)::int AS n FROM volume_mounts m JOIN volumes v ON v.id = m.volume_id
   WHERE v.id = ${vid} AND v.deleted_at IS NOT NULL AND m.unmounted_at IS NULL`)[0]!.n);

/** The create transaction's volume part: insert the mount row, then the single-writer check. */
async function createTx(db: any, vol: any, sbx: string, between?: () => Promise<void>) {
  const { assertSingleWriter } = await import('./rootVolume');
  return db.transaction(async (tx: any) => {
    await tx.execute(sql`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
      VALUES (${newMountId()}, ${vol.id}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${vol.head}, ${vol.head}, 'pending')`);
    if (between) await between();
    await assertSingleWriter(tx, [{ vol, mountPath: '/data', readOnly: false, subPath: '', commit: {} as any, baseCommitId: vol.head }], sbx);
  });
}

dbTest('a delete that lands between prepareMounts and the create transaction refuses the create', async () => {
  const { deleteVolume } = await import('./service');
  const { db } = await import('../db/client');
  const vol = await volume();
  const sbx = await sandbox();
  // prepareMounts already read the live volume; the delete commits now.
  expect(await code(deleteVolume(vol))).toBe('ok');
  expect(await code(createTx(db, vol, sbx))).toBe('volume_not_found');
  expect(await liveMountsOnDeleted(vol.id)).toBe(0);
});

dbTest('a delete that lands between prepareMounts and the attach transaction refuses the attach', async () => {
  const { deleteVolume } = await import('./service');
  const { assertAttachBeside } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const vol = await volume();
  expect(await code(deleteVolume(vol))).toBe('ok');
  expect(await code(db.transaction(async (tx: any) => assertAttachBeside(tx, vol)))).toBe('volume_not_found');
});

dbTest('a delete that starts after the create inserted its mount row: one of them is refused, neither deadlocks', async () => {
  const { deleteVolume } = await import('./service');
  const { db } = await import('../db/client');
  const vol = await volume();
  const sbx = await sandbox();
  let del: Promise<string> | null = null;
  const created = code(createTx(db, vol, sbx, async () => {
    // The row is in (uncommitted), the create has not taken the lock yet.
    del = code(deleteVolume(vol));
    await sleep(300);
  }));
  const [c, d] = await Promise.all([created, (async () => { while (!del) await sleep(5); return del; })()]);
  // Exactly one wins: the create (and the delete sees its mount), or the delete (and the create is refused).
  expect(['ok/busy', 'volume_not_found/ok']).toContain(`${c}/${d}`);
  expect(await liveMountsOnDeleted(vol.id)).toBe(0);
});

dbTest('a delete that starts while the create holds the lock waits for it and sees its mount (busy)', async () => {
  const { deleteVolume } = await import('./service');
  const { assertSingleWriter } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const vol = await volume();
  const sbx = await sandbox();
  let del: Promise<string> | null = null;
  const created = code(db.transaction(async (tx: any) => {
    await tx.execute(sql`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
      VALUES (${newMountId()}, ${vol.id}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${vol.head}, ${vol.head}, 'pending')`);
    await assertSingleWriter(tx, [{ vol, mountPath: '/data', readOnly: false, subPath: '', commit: {} as any, baseCommitId: vol.head }], sbx);
    del = code(deleteVolume(vol));
    await sleep(300);
  }));
  expect(await created).toBe('ok');
  expect(await del!).toBe('busy');
  expect(await liveMountsOnDeleted(vol.id)).toBe(0);
  expect((await pg`SELECT deleted_at FROM volumes WHERE id = ${vol.id}`)[0]!.deleted_at).toBeNull();
});

dbTest('a mount left lost (its host declared lost, never ended) refuses the delete until it is ended', async () => {
  const { deleteVolume } = await import('./service');
  const vol = await volume();
  const sbx = await sandbox();
  const mountId = newMountId();
  // markHostMountsLost: a host that stopped heartbeating while its VM wrote
  // into the volume. It may come back with that VM still running.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, dirty_bytes)
           VALUES (${mountId}, ${vol.id}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${vol.head}, ${vol.head}, 'lost', 65536)`;
  expect(await code(deleteVolume(vol))).toBe('busy');
  expect((await pg`SELECT deleted_at FROM volumes WHERE id = ${vol.id}`)[0]!.deleted_at).toBeNull();
  // Detached (or its sandbox deleted): the row ends and the delete goes through.
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${mountId}`;
  expect(await code(deleteVolume(vol))).toBe('ok');
});

dbTest('the temporary-volume reaper waits for a create that is mounting the volume, and keeps it', async () => {
  const { reapTemporaryVolumes } = await import('./gc');
  const { assertSingleWriter } = await import('./rootVolume');
  const { db } = await import('../db/client');
  const vol = await volume();
  // Its owner stopped heartbeating a day ago: a candidate for the reaper.
  await pg`UPDATE volumes SET temporary = true, temp_heartbeat_at = now() - interval '1 day' WHERE id = ${vol.id}`;
  const sbx = await sandbox();
  let reaped: Promise<unknown> | null = null;
  // The create's mount row is in (not yet visible to the reaper's scan) and
  // it holds the volume's lock when the reaper runs.
  const created = code(db.transaction(async (tx: any) => {
    await tx.execute(sql`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
      VALUES (${newMountId()}, ${vol.id}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${vol.head}, ${vol.head}, 'pending')`);
    await assertSingleWriter(tx, [{ vol, mountPath: '/data', readOnly: false, subPath: '', commit: {} as any, baseCommitId: vol.head }], sbx);
    reaped = reapTemporaryVolumes();
    await sleep(300);
  }));
  expect(await created).toBe('ok');
  await reaped;
  expect(await liveMountsOnDeleted(vol.id)).toBe(0);
  expect((await pg`SELECT deleted_at FROM volumes WHERE id = ${vol.id}`)[0]!.deleted_at).toBeNull();
});
