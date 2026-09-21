import { afterAll, beforeAll, expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import type postgres from 'postgres';
import { cfgBool, cfgJson, K, loadConfig, setConfig } from '../config';
import { db } from '../db/client';
import { volumes } from '../db/schema';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { admitJuicefsSnapshot, assertJuicefsRwAttachmentCapsAfterOrgLock, lockJuicefsVolumeOrgInTransaction } from '../juicefsVolumeQuota';
import { withJuicefsWriteLease } from './juicefsVolumeFiles';
import { openJuicefsUploadSession, reapJuicefsUploadSessions } from './juicefsVolumeUploads';

// Direct writes through the host file gateway are admitted as read-write
// writers: they and RW attachments must see each other, under the same rules.

let pg: ReturnType<typeof postgres> | null = null;
let originalOverrides: Record<string, unknown> = {};
let originalMultiRw = false;
let originalSnapshots = false;
const fixtures: Array<{ orgId: string; hostId: string; templateId: string }> = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  originalOverrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  originalMultiRw = cfgBool(K.JUICEFS_MULTI_RW_ENABLED);
  originalSnapshots = cfgBool(K.JUICEFS_SNAPSHOTS_ENABLED);
  await setConfig(K.JUICEFS_MULTI_RW_ENABLED, true, 'juicefsVolumeFiles.int.test');
  await setConfig(K.JUICEFS_SNAPSHOTS_ENABLED, true, 'juicefsVolumeFiles.int.test');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  for (const f of fixtures) {
    await pg`DELETE FROM volume_write_leases WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${f.orgId})`;
    await pg`DELETE FROM volume_snapshots WHERE org_id = ${f.orgId}`;
    await pg`DELETE FROM juicefs_volume_rate_events WHERE org_id = ${f.orgId}`;
    await pg`DELETE FROM volume_attachments WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${f.orgId})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${f.orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${f.orgId}`;
    await pg`DELETE FROM templates WHERE id = ${f.templateId}`;
    await pg`DELETE FROM hosts WHERE id = ${f.hostId}`;
    await cleanupOrg(pg, f.orgId);
  }
  await setConfig(K.ORG_OVERRIDES, originalOverrides, 'juicefsVolumeFiles.int.test.restore');
  await setConfig(K.JUICEFS_MULTI_RW_ENABLED, originalMultiRw, 'juicefsVolumeFiles.int.test.restore');
  await setConfig(K.JUICEFS_SNAPSHOTS_ENABLED, originalSnapshots, 'juicefsVolumeFiles.int.test.restore');
  await loadConfig();
  await pg.end();
});

async function fixture(opts: { concurrentWriters: boolean; cap: number; rw?: number }) {
  const orgId = await makeOrg(pg!);
  const hostId = await makeHost(pg!, { state: 'ready' });
  const templateId = await makeTemplate(pg!, { id: `tpl_jf_gw_${orgId}` });
  fixtures.push({ orgId, hostId, templateId });
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, {
    ...overrides,
    [orgId]: {
      tier: 't2',
      juicefsVolumeAllowRwMount: true,
      juicefsVolumeAllowConcurrentWriters: opts.concurrentWriters,
      juicefsVolumeMaxRwAttachments: opts.cap,
      juicefsVolumeMaxMountedPerSandbox: 4,
      juicefsVolumeAllowSnapshots: true,
      juicefsVolumeMaxSnapshotsPerVolume: 5,
      juicefsSnapshotMaxTotalGiB: 10,
      juicefsSnapshotMaxTotalInodes: 100000,
      juicefsSnapshotRetentionDays: 7,
      juicefsVolumeSnapshotPerTenMinutes: 10,
      juicefsVolumeSnapshotPerDay: 10,
    },
  }, 'juicefsVolumeFiles.int.test');
  await loadConfig();
  const volumeId = `vol_jf_gw_${orgId}`;
  await pg!`INSERT INTO volumes (id, org_id, name, type, driver, size_gb, state, inode_quota, storage_config_fingerprint)
    VALUES (${volumeId}, ${orgId}, ${volumeId}, 'shared', 'juicefs', 1, 'available', 1024, ${'a'.repeat(64)})`;
  for (let i = 0; i < (opts.rw ?? 0); i++) {
    const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId });
    await pg!`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, driver, state)
      VALUES (${`vatt_jf_gw_${orgId}_${i}`}, ${volumeId}, ${sandboxId}, ${hostId}, ${`/mnt/jf-${i}`}, '', 'rw', 'juicefs', 'attached')`;
  }
  const [volume] = await db.select().from(volumes).where(eq(volumes.id, volumeId));
  return { orgId, volumeId, volume: volume! };
}

function attach(orgId: string, volumeId: string, mode: 'rw' | 'ro') {
  return db.transaction(async (tx) => {
    await lockJuicefsVolumeOrgInTransaction(tx, orgId);
    await assertJuicefsRwAttachmentCapsAfterOrgLock(tx, { orgId, attachments: [{ volumeId, mode }] });
  });
}

/** Hold a direct-write lease open until the returned release() is called. */
async function holdLease(volume: typeof volumes.$inferSelect) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const done = withJuicefsWriteLease(volume, async () => { entered(); await gate; });
  await Promise.race([inside, done]);
  return { release: async () => { release(); await done; } };
}

async function leaseCount(volumeId: string): Promise<number> {
  const [row] = await pg!`SELECT count(*)::int AS n FROM volume_write_leases WHERE volume_id = ${volumeId}`;
  return Number(row!.n);
}

dbTest('a read-write attachment blocks a direct write in a single-writer organization', async () => {
  const f = await fixture({ concurrentWriters: false, cap: 4, rw: 1 });
  await expect(withJuicefsWriteLease(f.volume, async () => 'written')).rejects.toMatchObject({ code: 'juicefs_concurrent_writers_unsupported' });
  expect(await leaseCount(f.volumeId)).toBe(0);
});

dbTest('a held direct-write lease blocks a read-write attach but never a read-only one', async () => {
  const f = await fixture({ concurrentWriters: false, cap: 4 });
  const lease = await holdLease(f.volume);
  expect(await leaseCount(f.volumeId)).toBe(1);
  await expect(attach(f.orgId, f.volumeId, 'rw')).rejects.toMatchObject({ code: 'juicefs_concurrent_writers_unsupported' });
  await expect(attach(f.orgId, f.volumeId, 'ro')).resolves.toBeUndefined();
  await lease.release();
  expect(await leaseCount(f.volumeId)).toBe(0);
  await expect(attach(f.orgId, f.volumeId, 'rw')).resolves.toBeUndefined();
});

dbTest('a concurrent-writers organization admits direct writes up to the writer cap', async () => {
  const f = await fixture({ concurrentWriters: true, cap: 2, rw: 1 });
  const lease = await holdLease(f.volume);
  expect(await leaseCount(f.volumeId)).toBe(1);
  // attachment + lease = 2 = cap: a third writer of either kind is refused.
  await expect(withJuicefsWriteLease(f.volume, async () => 'x')).rejects.toMatchObject({ code: 'juicefs_rw_attachment_limit' });
  await expect(attach(f.orgId, f.volumeId, 'rw')).rejects.toMatchObject({ code: 'juicefs_rw_attachment_limit' });
  await lease.release();
  await expect(withJuicefsWriteLease(f.volume, async () => 'x')).resolves.toBe('x');
});

dbTest('an expired lease left by a crashed control plane is ignored and purged', async () => {
  const f = await fixture({ concurrentWriters: false, cap: 4 });
  await pg!`INSERT INTO volume_write_leases (id, volume_id, expires_at) VALUES (${`vwlease_stale_${f.orgId}`}, ${f.volumeId}, NOW() - INTERVAL '1 minute')`;
  await expect(attach(f.orgId, f.volumeId, 'rw')).resolves.toBeUndefined();
  await pg!`DELETE FROM volume_attachments WHERE volume_id = ${f.volumeId}`;
  await expect(withJuicefsWriteLease(f.volume, async () => 'x')).resolves.toBe('x');
  expect(await leaseCount(f.volumeId)).toBe(0);
});

dbTest('a checkpoint is refused while a direct write holds its lease', async () => {
  const f = await fixture({ concurrentWriters: false, cap: 4 });
  const lease = await holdLease(f.volume);
  const snapshot = () => admitJuicefsSnapshot({
    orgId: f.orgId, volumeId: f.volumeId, snapshotId: `vsnap_jf_gw_${f.orgId}_${Date.now()}`, sourceGeneration: 1,
    retentionUntil: null, reservedBytes: 0, reservedInodes: 0,
  });
  await expect(snapshot()).rejects.toMatchObject({ code: 'juicefs_direct_write_busy' });
  await lease.release();
});

dbTest('an open multipart upload is one writer for its whole life', async () => {
  const f = await fixture({ concurrentWriters: false, cap: 4 });
  await openJuicefsUploadSession(f.volume, { path: 'big.bin', sizeBytes: 64 << 20 });
  expect(await leaseCount(f.volumeId)).toBe(1);
  await expect(attach(f.orgId, f.volumeId, 'rw')).rejects.toMatchObject({ code: 'juicefs_concurrent_writers_unsupported' });
  await expect(withJuicefsWriteLease(f.volume, async () => 'x')).rejects.toMatchObject({ code: 'juicefs_concurrent_writers_unsupported' });
  await expect(attach(f.orgId, f.volumeId, 'ro')).resolves.toBeUndefined();
});

dbTest('the reaper expires an idle upload, frees its lease and removes its staging once', async () => {
  const f = await fixture({ concurrentWriters: false, cap: 4 });
  const session = await openJuicefsUploadSession(f.volume, { path: 'idle.bin', sizeBytes: 8 << 20 });
  await pg!`UPDATE volume_upload_sessions SET expires_at = NOW() - INTERVAL '1 second' WHERE id = ${session.id}`;
  const aborted: string[] = [];
  const deps = { abortStaging: async (s: { id: string }) => { aborted.push(s.id); return true; } };
  await reapJuicefsUploadSessions(deps as any);
  await reapJuicefsUploadSessions(deps as any);
  const [row] = await pg!`SELECT state, cleaned_at FROM volume_upload_sessions WHERE id = ${session.id}`;
  expect(row!.state).toBe('expired');
  expect(row!.cleaned_at).not.toBeNull();
  expect(aborted.filter((id) => id === session.id)).toHaveLength(1);
  expect(await leaseCount(f.volumeId)).toBe(0);
  await expect(attach(f.orgId, f.volumeId, 'rw')).resolves.toBeUndefined();
});
