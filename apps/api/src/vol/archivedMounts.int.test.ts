// An archived sandbox's mount rows stay open (unmounted_at NULL) and parked:
// its next start re-points every open row at head, so a closed row would boot
// it without its volume. A row left in a device-held or lost state reads as
// live (a drive's move to a shared volume refuses, the volume's health shows a
// lost device); the reaper and the hand migration park those, a late mounted
// report no longer revives a parked one, and a lost report leaves a parked row
// of a stopped box parked. A delete ends them all but an unflushed one.
import { afterAll, beforeAll, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { objectStorageForFile } from '../test/objectStorage';
import { db } from '../db/client';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '';
let hostA = '';
let templateId = '';
const vols: string[] = [];
const sbxs: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
  await pg`UPDATE hosts SET vol_v = 11, vol_config_fingerprint = ${FP} WHERE id = ${hostA}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostA}`;
  for (const s of sbxs) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostA}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function volume(syncMode = 'drive'): Promise<{ id: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, ${syncMode})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

/** A sandbox in `state`, archived (and its rows last touched) `ago` back. */
async function sandbox(state: string, ago = '1 hour'): Promise<string> {
  const id = await makeSandbox(pg, { orgId, templateId, hostId: hostA }, { state });
  sbxs.push(id);
  if (state === 'archived') await pg`UPDATE sandboxes SET archived_at = now() - ${ago}::interval, stopped_at = now() - ${ago}::interval WHERE id = ${id}`;
  return id;
}

type MountOpts = { state?: string; path?: string; exclusive?: boolean; dirty?: number; retryAt?: boolean; touchedAgo?: string; error?: string | null; readOnly?: boolean; detach?: object };
async function mount(v: { id: string; head: string }, sbx: string, o: MountOpts = {}): Promise<string> {
  const id = newMountId();
  const cmd = o.detach ? await makeHostCommand(pg, { hostId: hostA, sandboxId: sbx }, { op: 'volume.unmount', status: 'failed' }) : null;
  if (cmd) await pg`UPDATE host_commands SET payload = ${pg.json(o.detach as any)} WHERE id = ${cmd}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, generation, base_commit_id, mounted_commit_id,
             command_id, state, exclusive, dirty_bytes, retry_at, required, error, updated_at)
           VALUES (${id}, ${v.id}, ${orgId}, ${sbx}, ${hostA}, ${o.path ?? '/m/' + id}, ${o.readOnly ?? false}, 2, ${v.head}, ${v.head},
             ${cmd}, ${o.state ?? 'mounted'}, ${o.exclusive ?? false}, ${o.dirty ?? 0}, ${o.retryAt ? pg`now() + interval '1 hour'` : null},
             ${o.retryAt ? false : true}, ${o.error ?? null}, now() - ${o.touchedAgo ?? '1 hour'}::interval)`;
  return id;
}

const row = async (id: string) => (await pg`SELECT state, error, unmounted_at, generation FROM volume_mounts WHERE id = ${id}`)[0]!;

dbTest('archive parks a running mount and keeps it open; the start of the archived box remounts it at head', async () => {
  const { onSandboxState, volMountsForCommand } = await import('./mounts');
  const v = await volume();
  const sbx = await sandbox('archived');
  const m = await mount(v, sbx, { state: 'mounted', touchedAgo: '0 seconds' });
  await onSandboxState(sbx, 'archived');
  expect(await row(m)).toMatchObject({ state: 'parked', unmounted_at: null });

  // The unarchive's start reads the open rows and re-points them: the parked
  // row is what brings the volume back.
  await pg`UPDATE sandboxes SET state = 'starting' WHERE id = ${sbx}`;
  const boot = await db.transaction(async (tx: any) => volMountsForCommand(tx, sbx, hostA, 'sandbox.start', true));
  expect(boot.volMounts?.map((x: any) => x.mountId)).toEqual([m]);
  const after = await row(m);
  expect(after.state).toBe('pending');
  expect(after.unmounted_at).toBeNull();
});

dbTest('the reaper parks the stray rows of archived sandboxes and leaves every other row as it is', async () => {
  const { parkArchivedSandboxMounts } = await import('./mounts');
  const v = await volume();
  const sbx = await sandbox('archived');
  const lost = await mount(v, sbx, { state: 'lost', error: 'its host stopped answering' });
  const mounted = await mount(v, sbx, { state: 'mounted' });
  const unmounting = await mount(v, sbx, { state: 'unmounting', detach: {} });
  const pending = await mount(v, sbx, { state: 'pending' });
  // Left: saving, held, root, exclusive, unsaved, just touched, already parked, half detached (its host ends it).
  const unflushed = await mount(v, sbx, { state: 'unflushed', dirty: 5 });
  const held = await mount(v, sbx, { state: 'pending', retryAt: true });
  const root = await mount(await volume('git'), sbx, { state: 'mounted', path: '/' });
  const excl = await mount(await volume('git'), sbx, { state: 'mounted', exclusive: true });
  const dirty = await mount(v, sbx, { state: 'mounted', dirty: 7 });
  const fresh = await mount(v, sbx, { state: 'mounted', touchedAgo: '1 minute' });
  const parked = await mount(v, sbx, { state: 'parked' });
  const leaving = await mount(v, sbx, { state: 'unmounting', detach: { unmounted: true } });
  const left = await mount(v, sbx, { state: 'lost', detach: { unmounted: true } });
  // Other sandboxes: one archived a minute ago, one stopped, one running.
  const recent = await mount(v, await sandbox('archived', '1 minute'), { state: 'mounted' });
  const stopped = await mount(v, await sandbox('stopped'), { state: 'lost' });
  const running = await mount(v, await sandbox('running'), { state: 'mounted' });

  const n = await parkArchivedSandboxMounts({ batch: 2 });
  expect(n).toBeGreaterThanOrEqual(4);
  for (const id of [lost, mounted, unmounting, pending]) expect(await row(id)).toMatchObject({ state: 'parked', unmounted_at: null });
  // The lost row keeps what was lost.
  expect((await row(lost)).error).toBe('its host stopped answering');
  for (const [id, st] of [[unflushed, 'unflushed'], [held, 'pending'], [root, 'mounted'], [excl, 'mounted'], [dirty, 'mounted'],
    [fresh, 'mounted'], [parked, 'parked'], [leaving, 'unmounting'], [left, 'lost'], [recent, 'mounted'], [stopped, 'lost'], [running, 'mounted']] as const) {
    expect(await row(id)).toMatchObject({ state: st, unmounted_at: null });
  }
  // Idempotent: nothing of this test's is left to park.
  await parkArchivedSandboxMounts();
  expect(await pg`SELECT id FROM volume_mounts WHERE id IN ${pg([lost, mounted, unmounting, pending])} AND state <> 'parked'`).toHaveLength(0);
});

dbTest('the hand migration parks the same rows and reruns cleanly', async () => {
  const v = await volume();
  const sbx = await sandbox('archived');
  const lost = await mount(v, sbx, { state: 'lost' });
  const mounted = await mount(v, sbx, { state: 'mounted' });
  const root = await mount(await volume('git'), sbx, { state: 'mounted', path: '/' });
  const file = readFileSync(new URL('../../migrations/2026-11-29-volume-mounts-archived-park.sql', import.meta.url), 'utf8');
  await pg.unsafe(file);
  await pg.unsafe(file);
  expect((await row(lost)).state).toBe('parked');
  expect((await row(mounted)).state).toBe('parked');
  expect((await row(root)).state).toBe('mounted');
});

dbTest('a late mounted report does not revive a parked row of an archived box; a lost report leaves a stopped box parked', async () => {
  const { reportMount } = await import('./mounts');
  const v = await volume();
  const archived = await sandbox('archived');
  const a = await mount(v, archived, { state: 'parked' });
  await reportMount(hostA, a, { state: 'mounted', generation: 2, mountedCommitId: v.head });
  expect((await row(a)).state).toBe('parked');

  const stopped = await sandbox('stopped');
  const s = await mount(v, stopped, { state: 'parked' });
  await reportMount(hostA, s, { state: 'lost', generation: 2, error: 'host restarted; uncommitted data lost' });
  expect(await row(s)).toMatchObject({ state: 'parked', error: 'host restarted; uncommitted data lost', unmounted_at: null });

  // A running box's mount is still lost, and a parked row of a starting box
  // still takes its mounted report.
  const running = await sandbox('running');
  const r = await mount(v, running, { state: 'mounted' });
  await reportMount(hostA, r, { state: 'lost', generation: 2, error: 'host restarted' });
  expect((await row(r)).state).toBe('lost');
  const starting = await sandbox('starting');
  const p = await mount(v, starting, { state: 'parked' });
  await reportMount(hostA, p, { state: 'mounted', generation: 2, mountedCommitId: v.head });
  expect((await row(p)).state).toBe('mounted');
});

dbTest('a delete of an archived box ends its rows but an unflushed one, on the completion and in the reaper', async () => {
  const { onSandboxState } = await import('./mounts');
  const { reapDeletedSandboxMounts } = await import('./gc');
  const v = await volume();
  const viaHost = await sandbox('archived');
  const p1 = await mount(v, viaHost, { state: 'parked' });
  const l1 = await mount(v, viaHost, { state: 'lost' });
  const u1 = await mount(v, viaHost, { state: 'unflushed', dirty: 3 });
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${viaHost}`;
  await onSandboxState(viaHost, 'deleted');
  for (const id of [p1, l1]) expect((await row(id)).unmounted_at).not.toBeNull();
  expect(await row(u1)).toMatchObject({ state: 'unflushed', unmounted_at: null });

  // Deleted with no host completion (an archived box has no VM to tell).
  const noHost = await sandbox('archived');
  const p2 = await mount(v, noHost, { state: 'parked' });
  const l2 = await mount(v, noHost, { state: 'lost' });
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() - interval '20 minutes' WHERE id = ${noHost}`;
  await reapDeletedSandboxMounts({ full: false });
  for (const id of [p2, l2]) expect(await row(id)).toMatchObject({ state: 'unmounted' });
  expect((await row(p2)).unmounted_at).not.toBeNull();
});

dbTest('shared-volume writer admission counts a stray row of an archived box until it is parked', async () => {
  const { admitSharedfsWriter, SHAREDFS_LIVE_WRITER_STATES } = await import('./sharedfs');
  const { parkArchivedSandboxMounts } = await import('./mounts');
  expect(SHAREDFS_LIVE_WRITER_STATES as readonly string[]).not.toContain('parked');
  const v = await volume();
  const sbx = await sandbox('archived');
  await mount(v, sbx, { state: 'parked' });
  const stray = await mount(v, sbx, { state: 'mounted' });
  const writers = async () => Number((await pg`SELECT count(*)::int AS n FROM volume_mounts
    WHERE volume_id = ${v.id} AND unmounted_at IS NULL AND NOT read_only AND state IN ${pg([...SHAREDFS_LIVE_WRITER_STATES])}`)[0]!.n);
  // The stray mounted row took a writer slot; parked, it no longer does.
  expect(await writers()).toBe(1);
  await parkArchivedSandboxMounts();
  expect((await row(stray)).state).toBe('parked');
  expect(await writers()).toBe(0);
  await db.transaction(async (tx: any) => admitSharedfsWriter(tx, v.id, false));
});
