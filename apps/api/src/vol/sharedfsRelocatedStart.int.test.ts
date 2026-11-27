// A start re-placed onto another host (from the box's stop-snap) of a sandbox
// with a shared-volume attachment. The row is parked on the host the box was
// stopped on; the boot hands the share to the new host as it stands, and the
// new host's client asks for the volume's credential, which is issued to the
// host the row names (sharedfsAccess.ts).
//
// Prod 2026-11-27, two converted Kortix drives: the row kept naming the old
// host, so the new host got no credential, its client was refused at every
// hello, the boot gave up on the mount after 90 s and the box went back to the
// host it came from. The new host kept restarting the client every 30 s.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
const { newVolumeId } = await import('./paths');

const pg = intPg();
let ORG = '', origin = '', target = '', tpl = '', volId = '';
const sbxIds: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  origin = await makeHost(pg, { state: 'ready' });
  target = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 11, metadata = coalesce(metadata, '{}'::jsonb) || '{"sharedfsV": 1}'::jsonb WHERE id = ANY(${[origin, target]}::text[])`;
  tpl = await makeTemplate(pg);
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, type, driver, org_id, size_gb, state, name, fs_type)
           VALUES (${volId}, 'vol', 'vold', ${ORG}, 1, 'available', ${volId.toLowerCase()}, 'sharedfs')`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE sandbox_id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM sandboxes WHERE id = ANY(${sbxIds}::text[])`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ANY(${[origin, target]}::text[])`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a start on another host moves the parked share there: that host gets the credential and its report is taken', async () => {
  const { volMountsForCommand, reportMount } = await import('./mounts');
  const { sharedfsHostScopes } = await import('./sharedfsAccess');
  const { db } = await import('../db/client');
  // stopped on origin, with its memory image: the share parked there
  const sbx = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: origin }, { state: 'stopped' });
  sbxIds.push(sbx);
  const mountId = `vm_${crypto.randomUUID().replace(/-/g, '').slice(0, 26)}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, state,
             share_requested, share_effective, required)
           VALUES (${mountId}, ${volId}, ${ORG}, ${sbx}, ${origin}, '/drives/me', 'Users/me', false, 1, 'parked', 'node', 'node', true)`;
  expect((await sharedfsHostScopes(db, origin, [volId])).get(volId)).toBe('rw');

  // the start is re-placed onto target
  await pg`UPDATE sandboxes SET host_id = ${target}, relocation_origin_host_id = ${origin} WHERE id = ${sbx}`;
  const boot = await volMountsForCommand(db, sbx, target, 'sandbox.start', true);
  expect(boot.volMounts).toEqual([expect.objectContaining({ share: 'node', kind: 'sharedfs', attachmentId: mountId, volumeId: volId, subPath: 'Users/me' })]);
  const [row] = await pg`SELECT host_id, state, generation FROM volume_mounts WHERE id = ${mountId}`;
  expect(row).toMatchObject({ host_id: target, state: 'parked', generation: 1 });
  // the credential goes with the row: to target, no longer to origin
  expect((await sharedfsHostScopes(db, target, [volId])).get(volId)).toBe('rw');
  expect((await sharedfsHostScopes(db, origin, [volId])).has(volId)).toBe(false);
  // and target's report of the share is its own
  expect(await reportMount(target, mountId, { state: 'mounted' })).toBe(true);
  expect((await pg`SELECT state FROM volume_mounts WHERE id = ${mountId}`)[0]!.state).toBe('mounted');

  // the resume failed there and the box went back, stopped: its next start on
  // origin moves the row back
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE id = ${mountId}`;
  await pg`UPDATE sandboxes SET host_id = ${origin}, relocation_origin_host_id = NULL WHERE id = ${sbx}`;
  await volMountsForCommand(db, sbx, origin, 'sandbox.start', true);
  expect((await pg`SELECT host_id FROM volume_mounts WHERE id = ${mountId}`)[0]!.host_id).toBe(origin);
  expect((await sharedfsHostScopes(db, origin, [volId])).get(volId)).toBe('rw');
  expect((await sharedfsHostScopes(db, target, [volId])).has(volId)).toBe(false);
}, 30_000);
