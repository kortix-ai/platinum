// The shared-volume writer cap (vol/sharedfs.ts admitSharedfsWriter) counts
// live read/write mounts only: a drive whose writers are mostly parked
// (stopped boxes) takes new writers, and the cap still refuses past its live
// limit. Also times the admission at 10,000 live writers on one volume.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { db } = await import('../db/client');
const { admitSharedfsWriter, sharedfsWriterCap, SHAREDFS_WRITERS_PER_VOLUME } = await import('./sharedfs');

const pg = intPg();
let orgId = '', hostId = '', tplId = '', sbxId = '';
const vols: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
  tplId = await makeTemplate(pg);
  sbxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId });
}, 60_000);

afterAll(async () => {
  if (!DB_READY) return pg.end();
  if (vols.length) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ANY(${vols})`;
    await pg`DELETE FROM volumes WHERE id = ANY(${vols})`;
  }
  if (sbxId) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbxId}`;
    await pg`DELETE FROM sandboxes WHERE id = ${sbxId}`;
  }
  if (tplId) await pg`DELETE FROM templates WHERE id = ${tplId}`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) await cleanupOrg(pg, orgId);
  await pg.end();
}, 60_000);

async function sharedVolume(): Promise<string> {
  const id = `vol_wcap_${crypto.randomUUID().slice(0, 12)}`;
  await pg`INSERT INTO volumes (id, type, driver, org_id, size_gb, state, name, fs_type) VALUES (${id}, 'vol', 'vold', ${orgId}, 1, 'available', ${id}, 'sharedfs')`;
  vols.push(id);
  return id;
}

/** n read/write mount rows of vol in state (one sandbox: the cap counts rows, as each is a mount). */
async function rows(vol: string, n: number, state: string, readOnly = false): Promise<void> {
  await pg`
    INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state, read_only)
    SELECT 'vm_' || ${vol} || '_' || ${state} || '_' || ${readOnly ? 'ro' : 'rw'} || '_' || g, ${vol}, ${orgId}, ${sbxId}, '/m/' || ${vol} || '/' || ${state} || ${readOnly ? 'ro' : 'rw'} || g, ${state}, ${readOnly}
      FROM generate_series(1, ${n}) g`;
}

const admit = (vol: string, readOnly = false) => db.transaction((tx: any) => admitSharedfsWriter(tx, vol, readOnly));
const refusal = async (vol: string) => { try { await admit(vol); return null; } catch (e: any) { return e; } };

dbTest('the default cap is a safety limit of 10,000 live writers', () => {
  expect(SHAREDFS_WRITERS_PER_VOLUME).toBe(10_000);
  expect(sharedfsWriterCap()).toBe(10_000);
});

dbTest('a control plane\'s PT_SHAREDFS_WRITERS_PER_VOLUME is the cap it enforces', async () => {
  const old = process.env.PT_SHAREDFS_WRITERS_PER_VOLUME;
  process.env.PT_SHAREDFS_WRITERS_PER_VOLUME = '3';
  try {
    const vol = await sharedVolume();
    await rows(vol, 2, 'mounted');
    await admit(vol); // 2 live < 3
    await rows(vol, 1, 'pending');
    const e = await refusal(vol);
    expect([e?.status, e?.code]).toEqual([409, 'sharedfs_writers_full']);
    expect(e?.extra).toMatchObject({ writers: 3, cap: 3 });
  } finally {
    if (old === undefined) delete process.env.PT_SHAREDFS_WRITERS_PER_VOLUME; else process.env.PT_SHAREDFS_WRITERS_PER_VOLUME = old;
  }
});

dbTest('parked mounts do not hold writer slots; live ones still meet the cap', async () => {
  const cap = sharedfsWriterCap();
  // a Kortix drive: 1,458 parked read/write mounts (stopped boxes), 3 live
  const vol = await sharedVolume();
  await rows(vol, 1_458, 'parked');
  await rows(vol, 3, 'mounted');
  await admit(vol); // admitted: 3 live writers
  // read-only and ended mounts never count either
  await rows(vol, 50, 'mounted', true);
  await rows(vol, 20, 'unmounted');
  await admit(vol);

  // at the cap of live writers, refused at once with the live count
  const full = await sharedVolume();
  await rows(full, cap - 2, 'mounted');
  await rows(full, 1, 'pending');
  await rows(full, 1, 'unmounting');
  await rows(full, 500, 'parked');
  const e = await refusal(full);
  expect(e?.code).toBe('sharedfs_writers_full');
  expect(e?.status).toBe(409);
  expect(e?.extra?.writers).toBe(cap);
  await admit(full, true); // read-only still admitted

  // a box stops: its mount parks and the slot frees for a new writer
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = (SELECT id FROM volume_mounts WHERE volume_id = ${full} AND state = 'mounted' LIMIT 1)`;
  await admit(full);

  // the admission stays cheap at 10,000 live writers on one volume
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) await refusal(full);
  const perAdmitMs = (performance.now() - t0) / 20;
  console.log(`[sharedfs-writers] admission at ${cap} live writers + 500 parked: ${perAdmitMs.toFixed(2)} ms each`);
  expect(perAdmitMs).toBeLessThan(250);
}, 120_000);
