// A drive receiver whose log cursor fell behind (driveLog.ts): the minute
// reconcile sends its next volume.logapply once the writers are quiet
// (drainDriveLog), from just past the rows it was handed, and only when rows
// past its mark are old enough to be a stall rather than the fan-out in
// flight; and its log reads never serve a row whose change its last sync
// already brought it (commitsHeadHeld), which put back files head had since
// moved or removed.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMergeJobId, newMountId, newVolumeId } from './paths';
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
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(volIds)}`;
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

/** Rows [from, to] of the volume's log, written by `writer` in `commit`, `ageS` seconds ago. */
async function logRows(vol: string, from: number, to: number, writer: string, ageS: number, commit = 'vc_x') {
  for (let seq = from; seq <= to; seq++) {
    await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id, created_at)
             VALUES (${vol}, ${seq}, ${`op${seq}`}, ${`f${seq}`}, 'put', ${commit}, 'i', 'x', ${writer}, now() - make_interval(secs => ${ageS}))`;
  }
}

async function commit(vol: string, o: { seq?: number; onHead: boolean }): Promise<string> {
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes, seq, on_head)
           VALUES (${id}, ${vol}, ${orgId}, ${o.onHead ? 'fast' : 'side'}, 'sandbox', ${'i' + id}, ${'x' + id}, 1, ${o.seq ?? null}, ${o.onHead})`;
  return id;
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

  // Only its own rows past its mark (a lone writer): nothing to apply.
  const vol3 = await volume();
  const lone = await mount(vol3, 2);
  await logRows(vol3, 1, 5, lone.id, age);

  // Only fresh rows past a mark: the fan-out of those appends is still on its way.
  const vol2 = await volume();
  await logRows(vol2, 1, 3, 'vm_writer', age);
  await logRows(vol2, 4, 6, 'vm_writer', 0);
  const fresh = await mount(vol2, 3);

  await drainDriveLog();

  expect((await sent(stalled.id)).map((r: any) => r.payload)).toEqual([{ sandboxId: stalled.sbx, mountId: stalled.id, from: 5 }]);
  expect((await sent(view.id)).map((r: any) => r.payload)).toEqual([{ sandboxId: view.sbx, mountId: view.id, from: 7 }]);
  for (const m of [caughtUp, neverHanded, subPath, oldView, fresh, lone]) expect((await sent(m.id)).length).toBe(0);
  expect((await sent(running.id)).length).toBe(1); // only its own, still running

  // Once one waits, the next reconcile sends no second.
  await drainDriveLog();
  expect((await sent(stalled.id)).length).toBe(1);
});

dbTest('a log read skips the rows whose commits head held at the head the mount\'s sync applied, and still moves past them', async () => {
  const { hostReadDriveLog } = await import('./driveLog');
  const vol = await volume();
  const c1 = await commit(vol, { seq: 1, onHead: true }); // a fast commit
  const side = await commit(vol, { onHead: false }); // merged into head 2
  const h2 = await commit(vol, { seq: 2, onHead: true });
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, result_commit_id) VALUES (${newMergeJobId()}, ${vol}, ${side}, 'done', ${h2})`;
  const later = await commit(vol, { onHead: false }); // still on its way to head
  await logRows(vol, 1, 2, 'vm_writer', 60, c1);
  await logRows(vol, 3, 4, 'vm_writer', 60, side);
  await logRows(vol, 5, 6, 'vm_writer', 60, later);

  const atH2 = await mount(vol, 0);
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${h2} WHERE id = ${atH2.id}`;
  const atC1 = await mount(vol, 0);
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${c1} WHERE id = ${atC1.id}`;
  const behind = await mount(vol, 0); // its last sync applied head 2 but came back behind
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${c1}, synced_head_seq = 2 WHERE id = ${behind.id}`;
  const unknown = await mount(vol, 0); // no mounted commit recorded: every row

  const read = async (m: string, applied?: string) => {
    const r = await hostReadDriveLog(host, m, { after: '0', applied });
    expect(r.status).toBe(200);
    return { seqs: (r.body.entries as any[]).map((e) => e.seq), last: r.body.last };
  };
  expect(await read(atH2.id)).toEqual({ seqs: [5, 6], last: 6 });
  expect(await read(atC1.id)).toEqual({ seqs: [3, 4, 5, 6], last: 6 });
  // A head read alone (synced_head_seq) is no bound: only a head a sync applied.
  expect(await read(behind.id)).toEqual({ seqs: [3, 4, 5, 6], last: 6 });
  expect(await read(behind.id, h2)).toEqual({ seqs: [5, 6], last: 6 });
  // A named head that is not this volume's head commit counts for nothing.
  expect(await read(behind.id, later)).toEqual({ seqs: [3, 4, 5, 6], last: 6 });
  expect(await read(behind.id, 'not a commit')).toEqual({ seqs: [3, 4, 5, 6], last: 6 });
  expect(await read(unknown.id)).toEqual({ seqs: [1, 2, 3, 4, 5, 6], last: 6 });
  // The hand-over mark moves past the skipped rows too.
  expect(Number((await pg`SELECT drive_log_read_seq FROM volume_mounts WHERE id = ${atH2.id}`)[0].drive_log_read_seq)).toBe(6);
});
