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
  // The head is the volume's init commit: this mount never committed.
  expect(vm.replay).toEqual({ mountId, generation: 4, floor: 1, strict: true });
});

// Every generation since this mount's last commit may hold acknowledged
// flushes: starts that failed before their host opened them leave no trace.
dbTest('the replay reaches back to the last generation that committed, past any number of failed starts', async () => {
  const { sandboxId, mountId } = await exclusiveMount('fsync', 60);
  expect((await bootPayload(sandboxId, mountId)).replay).toEqual({ mountId, generation: 59, floor: 1, strict: true });

  const { sandboxId: s2, mountId: m2 } = await exclusiveMount('fsync', 60);
  const [v] = await pg`SELECT volume_id FROM volume_mounts WHERE id = ${m2}`;
  const commit = async (seq: number, o: { onHead?: boolean; kind?: string; by?: string; mount?: string | null; gen?: number | null }) => {
    const id = newCommitId();
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, generation, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${id}, ${v!.volume_id}, ${orgId}, ${seq}, ${o.onHead ?? true}, ${o.kind ?? 'fast'}, ${o.by ?? 'sandbox'}, ${o.mount ?? null}, ${o.gen ?? null}, ${sha('2')}, ${sha('e')}, 1073741824, true)`;
    return id;
  };
  await commit(2, { mount: m2, gen: 7 });
  const last = await commit(3, { mount: m2, gen: 9 });
  await commit(4, { mount: m2, gen: 11, onHead: false }); // never reached the head
  await commit(5, { mount: 'vm_other', gen: 30 });
  const restore = await commit(6, { kind: 'restore', by: 'user' }); // the head, cut by no mount
  await pg`UPDATE volumes SET head_commit_id = ${restore} WHERE id = ${v!.volume_id}`;
  await pg`UPDATE volume_mounts SET base_commit_id = ${restore}, mounted_commit_id = ${restore} WHERE id = ${m2}`;
  expect((await bootPayload(s2, m2)).replay).toEqual({ mountId: m2, generation: 59, floor: 9, lastCommit: last });
});

// A memory resume on the host that still held the last session's writes: it
// reopens that generation, or, when the host no longer has it, opens the next.
dbTest('the fallback of a reopened generation replays it, on an fsync volume only', async () => {
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  for (const durability of ['fsync', 'async'] as const) {
    const { sandboxId, mountId } = await exclusiveMount(durability, 5);
    await pg`UPDATE volume_mounts SET state = 'unflushed' WHERE id = ${mountId}`;
    const boot = await db.transaction((tx: any) => volMountsForCommand(tx, sandboxId, hostId, 'sandbox.start', true));
    const vm = (boot.volMounts as Array<import('./mounts').VolMount>).find((m) => m.mountId === mountId)!;
    expect([vm.reopen, vm.generation, vm.replay]).toEqual([true, 5, undefined]);
    expect(vm.fallback!.generation).toBe(6);
    expect(vm.fallback!.replay).toEqual(durability === 'fsync' ? { mountId, generation: 5, floor: 1, strict: true } : undefined);
  }
});

dbTest('the boot of an async volume, or of a first generation, carries no replay', async () => {
  const a = await exclusiveMount('async', 5);
  expect((await bootPayload(a.sandboxId, a.mountId)).replay).toBeUndefined();
  const first = await exclusiveMount('fsync', 1);
  const vm = await bootPayload(first.sandboxId, first.mountId);
  expect(vm.policy.durability).toBe('peer');
  expect(vm.replay).toBeUndefined();
});

dbTest('a mount read reports the level the mount was opened with: peer on an exclusive mount, commit with a reason on an ordinary one', async () => {
  const { mountsWithNames, volumeDurabilityEffective } = await import('./mounts');
  const { volumeMounts, volumes } = await import('../db/schema');
  const { db } = await import('../db/client');
  const { eq } = await import('drizzle-orm');
  const ex = await exclusiveMount('fsync', 5);
  // Before its boot the mount was sent nothing: it would get peer at its start.
  expect((await mountsWithNames(eq(volumeMounts.id, ex.mountId))).map((m) => [m.durability, m.durability_fallback_reason])).toEqual([['commit', 'restart_pending']]);
  expect((await bootPayload(ex.sandboxId, ex.mountId)).policy.durability).toBe('peer');
  const [m] = await mountsWithNames(eq(volumeMounts.id, ex.mountId));
  expect([m!.durability, m!.durability_fallback_reason]).toEqual(['peer', null]);
  const [exVol] = await db.select().from(volumes).where(eq(volumes.id, m!.volume_id));
  expect(await volumeDurabilityEffective(exVol!)).toEqual({ durability_effective: 'fsync', durability_fallback_reason: null });

  // An ordinary writable mount of an fsync volume: one of possibly many writers.
  const shared = await exclusiveMount('fsync', 5);
  await pg`UPDATE volume_mounts SET exclusive = false, mount_path = '/data' WHERE id = ${shared.mountId}`;
  expect((await bootPayload(shared.sandboxId, shared.mountId)).policy.durability).toBeUndefined();
  const [s] = await mountsWithNames(eq(volumeMounts.id, shared.mountId));
  expect([s!.durability, s!.durability_fallback_reason]).toEqual(['commit', 'shared_mount']);
  const [sVol] = await db.select().from(volumes).where(eq(volumes.id, s!.volume_id));
  expect(await volumeDurabilityEffective(sVol!)).toEqual({ durability_effective: 'async', durability_fallback_reason: 'shared_mount' });

  // An async volume names no reason; an fsync volume with no live mount says so.
  const a = await exclusiveMount('async', 5);
  await bootPayload(a.sandboxId, a.mountId);
  const [am] = await mountsWithNames(eq(volumeMounts.id, a.mountId));
  expect([am!.durability, am!.durability_fallback_reason]).toEqual(['commit', null]);
  await pg`UPDATE volume_mounts SET unmounted_at = now() WHERE id = ${ex.mountId}`;
  expect(await volumeDurabilityEffective(exVol!)).toEqual({ durability_effective: null, durability_fallback_reason: 'not_mounted' });
});

// A change to the setting reaches a running mount only at its next start, so
// until then every read reports the level the mount runs, not the setting.
dbTest('after the durability setting changes under a live mount, the reported level stays the running one until the mount restarts', async () => {
  const { mountsWithNames, volumeDurabilityEffective } = await import('./mounts');
  const { updateVolume } = await import('./service');
  const { volumeMounts, volumes } = await import('../db/schema');
  const { db } = await import('../db/client');
  const { eq } = await import('drizzle-orm');
  const level = async (mountId: string) => (await mountsWithNames(eq(volumeMounts.id, mountId))).map((m) => [m.durability, m.durability_fallback_reason])[0];
  const vol = async (mountId: string) => {
    const [r] = await pg`SELECT volume_id FROM volume_mounts WHERE id = ${mountId}`;
    const [v] = await db.select().from(volumes).where(eq(volumes.id, r!.volume_id));
    return v!;
  };
  // The start that applies a change: rootVolume.ts re-points the row (pending, generation+1), then the boot.
  const restart = async (sandboxId: string, mountId: string) => {
    await pg`UPDATE volume_mounts SET generation = generation + 1, state = 'pending' WHERE id = ${mountId}`;
    return bootPayload(sandboxId, mountId);
  };

  // fsync -> async: the running mount keeps peer.
  const down = await exclusiveMount('fsync', 5);
  expect((await bootPayload(down.sandboxId, down.mountId)).policy.durability).toBe('peer');
  await pg`UPDATE volume_mounts SET state = 'mounted' WHERE id = ${down.mountId}`;
  const r1 = await updateVolume(await vol(down.mountId), { durability: 'async' });
  expect(r1.durabilityChanged).toBe(true);
  expect(await level(down.mountId)).toEqual(['peer', null]);
  expect(await volumeDurabilityEffective(r1.row)).toEqual({ durability_effective: 'fsync', durability_fallback_reason: null });
  expect((await restart(down.sandboxId, down.mountId)).policy.durability).toBeUndefined();
  expect(await level(down.mountId)).toEqual(['commit', null]);
  expect(await volumeDurabilityEffective(await vol(down.mountId))).toEqual({ durability_effective: 'async', durability_fallback_reason: null });

  // async -> fsync: the running mount keeps commit, and says its restart gives it peer.
  const up = await exclusiveMount('async', 5);
  expect((await bootPayload(up.sandboxId, up.mountId)).policy.durability).toBeUndefined();
  await pg`UPDATE volume_mounts SET state = 'mounted' WHERE id = ${up.mountId}`;
  const r2 = await updateVolume(await vol(up.mountId), { durability: 'fsync' });
  expect(await level(up.mountId)).toEqual(['commit', 'restart_pending']);
  expect(await volumeDurabilityEffective(r2.row)).toEqual({ durability_effective: 'async', durability_fallback_reason: 'restart_pending' });
  expect((await restart(up.sandboxId, up.mountId)).policy.durability).toBe('peer');
  expect(await level(up.mountId)).toEqual(['peer', null]);
  expect(await volumeDurabilityEffective(await vol(up.mountId))).toEqual({ durability_effective: 'fsync', durability_fallback_reason: null });
});
