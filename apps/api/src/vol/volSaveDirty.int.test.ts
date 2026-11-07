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

// A save's own submit carries what the mount holds unsaved once it lands
// (vold SaveFigure), so a read right after the save shows that, not the bytes
// the save took. The rig read 3 GB unsaved for ~25 s after a save vold had
// already acked to 0. A beat sampled before the save landed (a lower save
// sequence) arrives later and must not put the bytes back.
dbTest('a save writes what it leaves unsaved, and an older beat never puts the saved bytes back', async () => {
  const { hostVolSave, hostSubmitCommit } = await import('./hostApi');
  const FP = 'd'.repeat(64);
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
  const m = await mount('mounted', 0);
  const [r] = await pg`SELECT volume_id, base_commit_id FROM volume_mounts WHERE id = ${m}`;
  await pg`UPDATE volumes SET storage_config_fingerprint = ${FP} WHERE id = ${r!.volume_id}`;
  await pg`UPDATE volume_mounts SET exclusive = true WHERE id = ${m}`;
  const rowOf = async () => (await pg`SELECT dirty_bytes, unsaved_since, dirty_seq FROM volume_mounts WHERE id = ${m}`)[0]!;

  // Writing: the beat says 3 GiB, epoch 4 the oldest unsaved.
  await hostVolSave(hostId, [{ mountId: m, generation: 1, dirtyBytes: 3 * GIB, saveSeq: 4 }], true);
  expect(await dirty(m)).toBe(3 * GIB);

  let base = r!.base_commit_id as string;
  const save = async (seq: number, left: number, since?: string) => {
    const c = newCommitId();
    const res = await hostSubmitCommit(hostId, {
      volumeId: r!.volume_id, mountId: m, commitId: c, baseCommitId: base, generation: 1,
      imageSha: sha(String(seq % 10)), indexSha: sha('f'), sizeBytes: 100 * GIB,
      saveAfter: { dirtyBytes: left, seq, ...(since ? { unsavedSince: since } : {}) },
    });
    expect(res.status).toBe(200);
    base = c;
  };
  // The save of epoch 4 lands; 4 KiB written after its cut stay unsaved (epoch 5).
  await save(5, 4096, '2026-11-07T03:28:30.000Z');
  let row = await rowOf();
  expect(Number(row.dirty_bytes)).toBe(4096);
  expect(new Date(row.unsaved_since).toISOString()).toBe('2026-11-07T03:28:30.000Z');

  // A beat sampled while epoch 4 was still counted arrives after the save: kept out.
  await hostVolSave(hostId, [{ mountId: m, generation: 1, dirtyBytes: 3 * GIB, saveSeq: 4 }], true);
  expect(await dirty(m)).toBe(4096);
  // A beat after the save (epoch 5 still the oldest) applies.
  await hostVolSave(hostId, [{ mountId: m, generation: 1, dirtyBytes: 8192, saveSeq: 5 }], true);
  expect(await dirty(m)).toBe(8192);

  // The next save takes the short way (a sole writer's fast-forward): the same.
  await save(6, 0);
  row = await rowOf();
  expect(Number(row.dirty_bytes)).toBe(0);
  expect(row.unsaved_since).toBeNull();
  await hostVolSave(hostId, [{ mountId: m, generation: 1, dirtyBytes: 8192, saveSeq: 5 }], true);
  expect(await dirty(m)).toBe(0);

  // An older host's undated beat applies as before; so does a beat of a new generation.
  await hostVolSave(hostId, [{ mountId: m, generation: 1, dirtyBytes: 77 }], true);
  expect(await dirty(m)).toBe(77);
  await pg`UPDATE volume_mounts SET generation = 2 WHERE id = ${m}`;
  await hostVolSave(hostId, [{ mountId: m, generation: 2, dirtyBytes: 99, saveSeq: 1 }], true);
  expect(await dirty(m)).toBe(99);

  // A figure that does not parse is dropped; the commit still lands.
  await pg`UPDATE volume_mounts SET generation = 1 WHERE id = ${m}`;
  const bad = await hostSubmitCommit(hostId, {
    volumeId: r!.volume_id, mountId: m, commitId: newCommitId(), baseCommitId: base, generation: 1,
    imageSha: sha('9'), indexSha: sha('f'), sizeBytes: 100 * GIB, saveAfter: { dirtyBytes: -1, seq: 'x' },
  });
  expect(bad.status).toBe(200);
});
