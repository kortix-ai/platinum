// Durable fsync (milestone A): a start boots a root disk or exclusive mount
// with sandbox.create after rootVolume.ts re-pointed it (generation+1, pending,
// at head). For an fsync volume on a host at VOL_V_FSYNC that boot must carry
// the replay of the generation before, or the flushes it acknowledged after
// the head are lost with its host. Before this, only sandbox.start's re-point
// sent it, so a start never replayed.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');
const { VOL_V_FSYNC } = await import('./meta');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);
let orgId = '';
let hostId = '';
const vols: string[] = [];

async function exclusiveMount(durability: 'async' | 'fsync', generation: number): Promise<{ sandboxId: string; mountId: string }> {
  const volId = newVolumeId();
  const headId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode, temporary, durability)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, 'git', false, ${durability})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${headId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
  vols.push(volId);
  const sandboxId = `sbx_fr_${Math.random().toString(36).slice(2, 12)}`;
  const mountId = `vm_fr_${Math.random().toString(36).slice(2, 12)}`;
  // As repointExclusiveMounts leaves it for the boot: pending, at head, the next generation.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, exclusive, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mountId}, ${volId}, ${orgId}, ${sandboxId}, ${hostId}, '/work', true, ${generation}, ${headId}, ${headId}, 'pending')`;
  return { sandboxId, mountId };
}

async function bootPayload(sandboxId: string, mountId: string) {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const boot = await db.transaction((tx: any) => volMountsForCommand(tx, sandboxId, hostId, 'sandbox.create', true));
  return (boot.volMounts as Array<import('./mounts').VolMount>).find((m) => m.mountId === mountId)!;
}

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = ${VOL_V_FSYNC}, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest("a start's boot of an fsync volume's exclusive mount replays the generation before it", async () => {
  const { sandboxId, mountId } = await exclusiveMount('fsync', 5);
  const vm = await bootPayload(sandboxId, mountId);
  expect(vm.policy.durability).toBe('peer');
  expect(vm.generation).toBe(5);
  // The head is the volume's init commit (no mount cut it): the walk bound.
  expect(vm.replay).toEqual({ mountId, generation: 4, floor: 1 });
});

dbTest('the boot of an async volume, or of a first generation, carries no replay', async () => {
  const a = await exclusiveMount('async', 5);
  expect((await bootPayload(a.sandboxId, a.mountId)).replay).toBeUndefined();
  const first = await exclusiveMount('fsync', 1);
  const vm = await bootPayload(first.sandboxId, first.mountId);
  expect(vm.policy.durability).toBe('peer');
  expect(vm.replay).toBeUndefined();
});

dbTest('a mount read reports the level the mount runs at: peer on an exclusive mount, commit with a reason on an ordinary one', async () => {
  const { mountsWithNames, volumeDurabilityEffective } = await import('./mounts');
  const { volumeMounts, volumes } = await import('../db/schema');
  const { db } = await import('../db/client');
  const { eq } = await import('drizzle-orm');
  const ex = await exclusiveMount('fsync', 5);
  const [m] = await mountsWithNames(eq(volumeMounts.id, ex.mountId));
  expect([m!.durability, m!.durability_fallback_reason]).toEqual(['peer', null]);
  // The same send the boot makes.
  expect((await bootPayload(ex.sandboxId, ex.mountId)).policy.durability).toBe('peer');
  const [exVol] = await db.select().from(volumes).where(eq(volumes.id, m!.volume_id));
  expect(await volumeDurabilityEffective(exVol!)).toEqual({ durability_effective: 'fsync', durability_fallback_reason: null });

  // An ordinary writable mount of an fsync volume: one of possibly many writers.
  const shared = await exclusiveMount('fsync', 5);
  await pg`UPDATE volume_mounts SET exclusive = false, mount_path = '/data' WHERE id = ${shared.mountId}`;
  const [s] = await mountsWithNames(eq(volumeMounts.id, shared.mountId));
  expect([s!.durability, s!.durability_fallback_reason]).toEqual(['commit', 'shared_mount']);
  expect((await bootPayload(shared.sandboxId, shared.mountId)).policy.durability).toBeUndefined();
  const [sVol] = await db.select().from(volumes).where(eq(volumes.id, s!.volume_id));
  expect(await volumeDurabilityEffective(sVol!)).toEqual({ durability_effective: 'async', durability_fallback_reason: 'shared_mount' });

  // An async volume names no reason; an fsync volume with no live mount says so.
  const a = await exclusiveMount('async', 5);
  const [am] = await mountsWithNames(eq(volumeMounts.id, a.mountId));
  expect([am!.durability, am!.durability_fallback_reason]).toEqual(['commit', null]);
  await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE id = ${ex.mountId}`;
  expect(await volumeDurabilityEffective(exVol!)).toEqual({ durability_effective: null, durability_fallback_reason: 'not_mounted' });
});
