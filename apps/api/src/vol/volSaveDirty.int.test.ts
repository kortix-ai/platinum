// What GET /v1/sandboxes/:id/volumes/:mount shows as unsaved (dirty_bytes)
// while a big commit uploads, and after its final commit fails. The rig read
// dirty 0 seconds after a 60 GiB write, and unflushed rows stranded at
// dirty_bytes 0, because no report carried the host's figure.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
const vols: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const GIB = 1024 ** 3;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function mount(state = 'mounted', dirty = 0) {
  const id = newVolumeId();
  const b = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 100, ${100 * GIB}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${b}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha('a')}, ${sha('e')}, ${100 * GIB}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${b} WHERE id = ${id}`;
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, dirty_bytes)
           VALUES (${m}, ${id}, ${orgId}, ${'sbx_' + m.slice(3)}, ${hostId}, '/data', 1, ${b}, ${b}, ${state}, ${dirty})`;
  return m;
}

const dirty = async (m: string) => Number((await pg`SELECT dirty_bytes FROM volume_mounts WHERE id = ${m}`)[0]!.dirty_bytes);

dbTest('a non-RPO mount uploading a big commit shows its dirty bytes from the heartbeat', async () => {
  const { hostVolSave } = await import('./hostApi');
  const live = await mount();
  await hostVolSave(hostId, [{ mountId: live, generation: 1, dirtyBytes: 60 * GIB }], true);
  expect(await dirty(live)).toBe(60 * GIB);
  // The commit landed: the host lists it clean.
  await hostVolSave(hostId, [{ mountId: live, generation: 1, dirtyBytes: 0 }], true);
  expect(await dirty(live)).toBe(0);
});

dbTest('a complete list zeroes a live mount it no longer holds, never an unflushed one', async () => {
  const { hostVolSave } = await import('./hostApi');
  const gone = await mount('mounted', 5 * GIB);
  const stranded = await mount('unflushed', 7 * GIB);
  // An older host (no volSaveAll) lists only its RPO mounts: absence says nothing.
  await hostVolSave(hostId, [], false);
  expect(await dirty(gone)).toBe(5 * GIB);
  await hostVolSave(hostId, [], true);
  expect(await dirty(gone)).toBe(0);
  expect(await dirty(stranded)).toBe(7 * GIB);
});

dbTest('an unflushed report without the figure keeps the unsaved bytes the row knows', async () => {
  const { reportMount } = await import('./mounts');
  const m = await mount('mounted', 60 * GIB);
  // host-agent's close / stop report: state unflushed, dirtyBytes 0.
  expect(await reportMount(hostId, m, { state: 'unflushed', generation: 1, dirtyBytes: 0, error: 'final commit failed; retrying' })).toBe(true);
  const [row] = await pg`SELECT state, dirty_bytes FROM volume_mounts WHERE id = ${m}`;
  expect(row!.state).toBe('unflushed');
  expect(Number(row!.dirty_bytes)).toBe(60 * GIB);
  // A report that carries the figure sets it.
  await reportMount(hostId, m, { state: 'unflushed', generation: 1, dirtyBytes: 3 * GIB, error: 'commit failed' });
  expect(await dirty(m)).toBe(3 * GIB);
  // The landing report brings it down.
  await reportMount(hostId, m, { state: 'mounted', generation: 1, dirtyBytes: 0 });
  expect(await dirty(m)).toBe(0);
});

dbTest('a mount past entry 1024 of a complete list keeps the figure the host sends', async () => {
  const { hostVolSave } = await import('./hostApi');
  const late = await mount('mounted', 0);
  const filler = Array.from({ length: 1099 }, (_, i) => ({ mountId: `mnt_filler${i}`, generation: 1, dirtyBytes: 0 }));
  await hostVolSave(hostId, [...filler, { mountId: late, generation: 1, dirtyBytes: 40 * GIB }], true);
  expect(await dirty(late)).toBe(40 * GIB);
  await hostVolSave(hostId, [...filler, { mountId: late, generation: 1, dirtyBytes: 40 * GIB }], true);
  expect(await dirty(late)).toBe(40 * GIB);
});

dbTest('a complete list that drops entries never reads an absent mount as saved', async () => {
  const { hostVolSave, VOL_SAVE_MAX } = await import('./hostApi');
  const absent = await mount('mounted', 9 * GIB);
  await pg`UPDATE volume_mounts SET unsaved_since = now(), backpressure = true WHERE id = ${absent}`;
  // An entry that names no mount: the absent one may be it.
  await hostVolSave(hostId, [{ generation: 1, dirtyBytes: 1 }], true);
  // A list past the cap: the absent one may be beyond it.
  const over = Array.from({ length: VOL_SAVE_MAX + 1 }, (_, i) => ({ mountId: `mnt_over${i}`, generation: 1, dirtyBytes: 0 }));
  await hostVolSave(hostId, over, true);
  const [row] = await pg`SELECT dirty_bytes, unsaved_since, backpressure FROM volume_mounts WHERE id = ${absent}`;
  expect(Number(row!.dirty_bytes)).toBe(9 * GIB);
  expect(row!.unsaved_since).not.toBeNull();
  expect(row!.backpressure).toBe(true);
  // An entry that names the mount but does not parse still holds it.
  await hostVolSave(hostId, [{ mountId: absent, generation: 'x' }], true);
  expect(await dirty(absent)).toBe(9 * GIB);
});
