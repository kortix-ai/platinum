// The minute reconcile's catch-up of a drive receiver whose log cursor stalled
// (driveLog.ts drainDriveLog): once the writers are quiet no append sends its
// next volume.logapply, so the reconcile does, from just past the rows it was
// handed, and only to a receiver that has rows past its mark old enough to be
// a stall rather than the fan-out in flight.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newMountId, newVolumeId } from './paths';
import { VOL_V_DRIVE_LOG, VOL_V_DRIVE_LOG_INLINE } from './meta';

const pg = intPg();
const FP = 'f'.repeat(64);
let orgId = '', host = '', oldHost = '', templateId = '';
const volIds: string[] = [];
const sandboxIds: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
  oldHost = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = ${VOL_V_DRIVE_LOG_INLINE}, vol_config_fingerprint = ${FP} WHERE id = ${host}`;
  // Below VOL_V_DRIVE_LOG_VIEW: the log never applies to its read-only views.
  await pg`UPDATE hosts SET vol_v = ${VOL_V_DRIVE_LOG}, vol_config_fingerprint = ${FP} WHERE id = ${oldHost}`;
  templateId = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_drive_log WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(volIds)}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${host}, ${oldHost})`;
  if (sandboxIds.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sandboxIds)}`;
    await pg`DELETE FROM sandboxes WHERE id IN ${pg(sandboxIds)}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${host}, ${oldHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
}, 30_000);

async function volume(): Promise<string> {
  const id = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 'drive')`;
  volIds.push(id);
  return id;
}

async function mount(vol: string, readSeq: number | null, o: { subPath?: string; readOnly?: boolean; on?: string } = {}): Promise<{ id: string; sbx: string }> {
  const on = o.on ?? host;
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: on }, { state: 'running' });
  sandboxIds.push(sbx);
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, state, drive_log_read_seq)
           VALUES (${id}, ${vol}, ${orgId}, ${sbx}, ${on}, '/data', ${o.subPath ?? ''}, ${o.readOnly ?? false}, 1, 'mounted', ${readSeq})`;
  return { id, sbx };
}

/** Rows [from, to] of the volume's log, written by `writer`, `ageS` seconds ago. */
async function logRows(vol: string, from: number, to: number, writer: string, ageS: number) {
  for (let seq = from; seq <= to; seq++) {
    await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id, created_at)
             VALUES (${vol}, ${seq}, ${`op${seq}`}, ${`f${seq}`}, 'put', 'vc_x', 'i', 'x', ${writer}, now() - make_interval(secs => ${ageS}))`;
  }
}

const sent = (m: string) => pg`SELECT payload FROM host_commands WHERE op = 'volume.logapply' AND payload->>'mountId' = ${m}`;

dbTest('a receiver whose cursor stalled behind quiet rows gets a volume.logapply from past its mark; none other does', async () => {
  const { drainDriveLog, DRIVE_LOG_DRAIN_AFTER_S } = await import('./driveLog');
  const vol = await volume();
  const age = DRIVE_LOG_DRAIN_AFTER_S + 30;
  await logRows(vol, 1, 10, 'vm_writer', age);

  const stalled = await mount(vol, 4);
  const view = await mount(vol, 6, { readOnly: true });
  const caughtUp = await mount(vol, 10);
  const neverHanded = await mount(vol, null); // its first run starts at the append that sends it
  const subPath = await mount(vol, 2, { subPath: 'pkg' }); // the log never applies to a sub_path mount
  const oldView = await mount(vol, 3, { readOnly: true, on: oldHost });
  const running = await mount(vol, 5);
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status)
           VALUES (${'cmd_drain_' + running.id}, ${host}, ${running.sbx}, 'volume.logapply', ${pg.json({ sandboxId: running.sbx, mountId: running.id })}, 'in_progress')`;

  // Only fresh rows past a mark: the fan-out of those appends is still on its way.
  const vol2 = await volume();
  await logRows(vol2, 1, 3, 'vm_writer', age);
  await logRows(vol2, 4, 6, 'vm_writer', 0);
  const fresh = await mount(vol2, 3);

  await drainDriveLog();

  expect((await sent(stalled.id)).map((r: any) => r.payload)).toEqual([{ sandboxId: stalled.sbx, mountId: stalled.id, from: 5 }]);
  expect((await sent(view.id)).map((r: any) => r.payload)).toEqual([{ sandboxId: view.sbx, mountId: view.id, from: 7 }]);
  for (const m of [caughtUp, neverHanded, subPath, oldView, fresh]) expect((await sent(m.id)).length).toBe(0);
  expect((await sent(running.id)).length).toBe(1); // only its own, still running

  // Once one waits, the next reconcile sends no second.
  await drainDriveLog();
  expect((await sent(stalled.id)).length).toBe(1);
});
