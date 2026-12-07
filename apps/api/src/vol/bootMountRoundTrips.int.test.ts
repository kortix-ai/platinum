// A BOOT'S MOUNTS COST ONE ROUND TRIP OF READS AND ONE OF WRITES, HOWEVER MANY
// DRIVES THE SANDBOX HAS.
//
// volMountsForCommand builds the volMounts of a sandbox.start (and create): it
// reads the mounts, then for each one read the folder's derived image at the
// volume's head (subimageOf) and re-pointed the row (UPDATE … RETURNING), one
// drive after another. Prod 2026-11-04: Kortix's boxes mount two folder drives
// (/drives/company, /drives/me, both sub_path) and their start enqueue was
// 121-155 ms against 33 ms for a box without mounts; the per-drive round trips
// are most of that gap (~14 ms each to the database).
//
// The round trips are counted the way scripts/cp-roundtrips.ts counts a route's
// (test/roundTrips.ts): statements sent together share one, one awaited after
// another is one more.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '', hostId = '';
const vols: string[] = [];
const heads: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 14, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`; // every prod host, 2026-11-04
  for (let i = 0; i < 2; i++) {
    const v = newVolumeId(), head = newCommitId();
    vols.push(v); heads.push(head);
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
             VALUES (${v}, ${orgId}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 2, 1, 'drive')`;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${head}, ${v}, ${orgId}, 1, true, 'init', 'system', ${sha(String(i + 1))}, ${sha('e')}, 1073741824, true)`;
    await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${v}`;
  }
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_subimages WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A sandbox with Kortix's shape: two live folder-drive mounts, each at its volume's head image of that folder. */
async function sandboxWithTwoFolderDrives(state: 'mounted' | 'pending' = 'mounted'): Promise<string> {
  const sandboxId = `sbx_bootrt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const paths = [['/drives/company', '/company'], ['/drives/me', '/me']];
  for (let i = 0; i < 2; i++) {
    const [mountPath, subPath] = paths[i]!;
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
             VALUES (${vols[i]}, ${heads[i]}, ${subPath}, ${sha(String(i + 5))}, ${sha('f')}, 1048576)
             ON CONFLICT DO NOTHING`;
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, state, generation,
                                        base_commit_id, mounted_commit_id, share_requested, share_effective)
             VALUES (${`vm_bootrt_${i}_${sandboxId}`}, ${vols[i]}, ${orgId}, ${sandboxId}, ${hostId}, ${mountPath}, ${subPath},
                     ${state}, 1, ${heads[i]}, ${heads[i]}, 'private', 'private')`;
  }
  return sandboxId;
}

dbTest('a start re-points two folder drives in two round trips, not one per drive', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const { roundTrips } = await import('../test/roundTrips');
  // A first boot warms the pool and the statement cache, as on prod.
  await volMountsForCommand(db, await sandboxWithTwoFolderDrives(), hostId, 'sandbox.start', true);

  const sbx = await sandboxWithTwoFolderDrives();
  const { result, rt, stmts } = await roundTrips(() => volMountsForCommand(db, sbx, hostId, 'sandbox.start', true));
  const mounts = result.volMounts as any[];
  expect(mounts.map((m) => m.commit.subPath)).toEqual(['/company', '/me']);
  expect(mounts.map((m) => m.commit.commitId)).toEqual(heads);
  const rows = await pg`SELECT generation, state, mounted_commit_id FROM volume_mounts WHERE sandbox_id = ${sbx} ORDER BY mount_path`;
  expect(rows.map((r: any) => r.mounted_commit_id).sort()).toEqual([...heads].sort());
  expect(rows.every((r: any) => r.state === 'pending' && r.generation === 2)).toBe(true);
  console.log(`[bootrt] start: ${rt} round trips, ${stmts.length} statements`);
  expect(rt, stmts.map((s) => `${s.depth} ${s.sql}`).join('\n')).toBeLessThanOrEqual(2);
});

dbTest('a create opens two folder drives at their head images in one round trip of reads', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const { roundTrips } = await import('../test/roundTrips');
  // A create's rows are written pending on its host moments before.
  await volMountsForCommand(db, await sandboxWithTwoFolderDrives('pending'), hostId, 'sandbox.create', true);
  const sbx = await sandboxWithTwoFolderDrives('pending');
  const { result, rt, stmts } = await roundTrips(() => volMountsForCommand(db, sbx, hostId, 'sandbox.create', true));
  expect((result.volMounts as any[]).map((m) => m.commit.commitId)).toEqual(heads);
  console.log(`[bootrt] create: ${rt} round trips, ${stmts.length} statements`);
  expect(rt, stmts.map((s) => `${s.depth} ${s.sql}`).join('\n')).toBe(1);
});

// A stopped Kortix box's optional drives are PARKED and held (retry_at set):
// prod 2026-11-04, 282 of its stopped boxes' live mounts. The start makes them
// due again (state pending), one UPDATE per drive: after the folder-image
// prefetch, the Kortix start enqueue still measured 96 ms (n=21) because those
// UPDATEs were awaited one at a time.
async function sandboxWithTwoHeldDrives(): Promise<string> {
  const sandboxId = `sbx_bootrt_held_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const paths = [['/drives/company', '/company'], ['/drives/me', '/me']];
  for (let i = 0; i < 2; i++) {
    const [mountPath, subPath] = paths[i]!;
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, state, generation,
                                        base_commit_id, mounted_commit_id, share_requested, share_effective, required, retry_at)
             VALUES (${`vm_bootrt_h${i}_${sandboxId}`}, ${vols[i]}, ${orgId}, ${sandboxId}, ${hostId}, ${mountPath}, ${subPath},
                     'parked', 1, ${heads[i]}, ${heads[i]}, 'private', 'private', false, now())`;
  }
  return sandboxId;
}

dbTest('a start makes two held (parked optional) drives due in one round trip, not one per drive', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const { roundTrips } = await import('../test/roundTrips');
  await volMountsForCommand(db, await sandboxWithTwoHeldDrives(), hostId, 'sandbox.start', true);
  const sbx = await sandboxWithTwoHeldDrives();
  const { rt, stmts } = await roundTrips(() => volMountsForCommand(db, sbx, hostId, 'sandbox.start', true));
  const rows = await pg`SELECT state, host_id FROM volume_mounts WHERE sandbox_id = ${sbx}`;
  expect(rows.every((r: any) => r.state === 'pending' && r.host_id === hostId)).toBe(true);
  console.log(`[bootrt] held start: ${rt} round trips, ${stmts.length} statements`);
  expect(rt, stmts.map((s) => `${s.depth} ${s.sql}`).join('\n')).toBeLessThanOrEqual(2);
});
