// The drive change log against a real schema: an append retried is the same
// rows, a racing writer's entry is recorded contested and never served, and a
// reader gets the other writers' entries with a cursor past what it skipped.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dirname, join } from 'node:path';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let volumeId = '';
let templateId = '';
const sandboxIds: string[] = [];
const FP = 'f'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  if (volumeId) {
    await pg`DELETE FROM volume_drive_log WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${volumeId}`;
    await pg`DELETE FROM volumes WHERE id = ${volumeId}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  if (sandboxIds.length) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${sandboxIds})`;
    await pg`DELETE FROM sandboxes WHERE id = ANY(${sandboxIds})`;
  }
  if (templateId) await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function commit(salt: string): Promise<{ commitId: string; imageSha: string; indexSha: string; sizeBytes: number }> {
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes)
           VALUES (${id}, ${volumeId}, ${orgId}, 'side', 'sandbox', ${sha(salt)}, ${sha(salt + '1')}, 1073741824)`;
  return { commitId: id, imageSha: sha(salt), indexSha: sha(salt + '1'), sizeBytes: 1073741824 };
}

async function mount(): Promise<string> {
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state)
           VALUES (${id}, ${volumeId}, ${orgId}, ${'sbx_' + id.slice(3)}, ${hostId}, '/data', 1, 'mounted')`;
  return id;
}

dbTest('append is idempotent, a race is contested, and a reader gets only the others\' served entries', async () => {
  const { hostAppendDriveLog, hostReadDriveLog } = await import('./driveLog');
  volumeId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 'drive')`;
  const a = await mount();
  const b = await mount();
  const c = await mount();

  const ca = await commit('a');
  const body = { commit: ca, entries: [{ path: 'x/f.txt', op: 'put', vid: 'v1', baseVid: '', size: 3 }, { path: 'g', op: 'del', vid: '', baseVid: 'old', size: 0 }] };
  // A host from before the log keeps to the block sync.
  await pg`UPDATE hosts SET vol_v = 4 WHERE id = ${hostId}`;
  expect((await hostAppendDriveLog(hostId, a, body)).body).toEqual({ enabled: false });
  await pg`UPDATE hosts SET vol_v = 5 WHERE id = ${hostId}`;
  expect((await hostAppendDriveLog(hostId, a, { ...body, entries: [{ path: '/abs', op: 'put', vid: 'v', baseVid: '', size: 0 }] })).status).toBe(400);
  const r1 = await hostAppendDriveLog(hostId, a, body);
  expect(r1.body).toEqual({ enabled: true, seqs: [1, 2], last: 2 });
  // A retry: same seqs, no new rows.
  expect((await hostAppendDriveLog(hostId, a, body)).body).toEqual({ enabled: true, seqs: [1, 2], last: 2 });

  // B created the same file from a base without it: contested.
  const cb = await commit('b');
  const r2 = await hostAppendDriveLog(hostId, b, { commit: cb, entries: [{ path: 'x/f.txt', op: 'put', vid: 'v2', baseVid: '', size: 4 }] });
  expect(r2.body).toEqual({ enabled: true, seqs: [3], last: 3 });
  const rows = await pg`SELECT seq::int, contested FROM volume_drive_log WHERE volume_id = ${volumeId} ORDER BY seq`;
  expect(rows.map((r: any) => [r.seq, r.contested])).toEqual([[1, false], [2, false], [3, true]]);

  // C sees A's two entries, not B's contested one; the cursor still moves to 3.
  const read = await hostReadDriveLog(hostId, c, { after: '0' });
  expect((read.body.entries as any[]).map((e) => [e.seq, e.path, e.op, e.mountId])).toEqual([[1, 'x/f.txt', 'put', a], [2, 'g', 'del', a]]);
  expect((read.body.entries as any[])[0].commit).toEqual(ca);
  expect(read.body.last).toBe(3);
  // A never gets its own entries back.
  expect((await hostReadDriveLog(hostId, a, { after: '0' })).body.entries).toEqual([]);
  // A short page moves the cursor only as far as it read.
  const page = await hostReadDriveLog(hostId, c, { after: '0', limit: '1' });
  expect([page.body.last, page.body.more]).toEqual([1, true]);
  // Another host's mount is not this host's to read.
  expect((await hostReadDriveLog(`${hostId}_x`, c, { after: '0' })).status).toBe(403);

  // Moves and folder ops: a move is found again by where it came from, an
  // rmdir by what is inside the folder.
  const cm = await commit('m');
  const mv = { path: 'x/g.txt', op: 'mv', vid: 'v3', baseVid: '', size: 3, srcPath: 'x/f.txt', srcBaseVid: 'v1' };
  const r3 = await hostAppendDriveLog(hostId, a, { commit: cm, entries: [{ path: 'y', op: 'mkdir', vid: 'v3', baseVid: '', size: 0 }, mv] });
  expect(r3.body).toEqual({ enabled: true, seqs: [4, 5], last: 5 });
  expect((await hostAppendDriveLog(hostId, a, { commit: cm, entries: [{ ...mv, srcPath: undefined }] })).status).toBe(400);
  // B's edit of the file A moved away, and its file in A's new folder.
  const cb2 = await commit('c');
  const r4 = await hostAppendDriveLog(hostId, b, { commit: cb2, entries: [
    { path: 'x/f.txt', op: 'put', vid: 'v4', baseVid: 'v1', size: 1 },
    { path: 'y/z', op: 'put', vid: 'v4', baseVid: '', size: 1 },
  ] });
  expect(r4.body).toEqual({ enabled: true, seqs: [6, 7], last: 7 });
  // A removes y, which B has just filled.
  const ca2 = await commit('d');
  expect((await hostAppendDriveLog(hostId, a, { commit: ca2, entries: [{ path: 'y', op: 'rmdir', vid: '', baseVid: 'v3', size: 0 }] })).body)
    .toEqual({ enabled: true, seqs: [8], last: 8 });
  const tail = await pg`SELECT seq::int, op, contested FROM volume_drive_log WHERE volume_id = ${volumeId} AND seq > 3 ORDER BY seq`;
  expect(tail.map((r: any) => [r.seq, r.op, r.contested])).toEqual([[4, 'mkdir', false], [5, 'mv', false], [6, 'put', true], [7, 'put', false], [8, 'rmdir', true]]);
  const moved = (await hostReadDriveLog(hostId, c, { after: '4' })).body.entries as any[];
  expect(moved.map((e) => [e.seq, e.op, e.path, e.srcPath, e.srcBaseVid])).toEqual([[5, 'mv', 'x/g.txt', 'x/f.txt', 'v1'], [7, 'put', 'y/z', undefined, undefined]]);
});

dbTest('a reader following its cursor gets every entry appended while it reads', async () => {
  const { hostAppendDriveLog, hostReadDriveLog } = await import('./driveLog');
  const a = await mount();
  const c = await mount();
  const N = 60;
  const appended: number[] = [];
  let after = Number((await pg`SELECT coalesce(max(seq), 0)::int AS s FROM volume_drive_log WHERE volume_id = ${volumeId}`)[0].s);
  const writer = (async () => {
    for (let i = 0; i < N; i++) {
      const cm = await commit(`r${i}`);
      const r = await hostAppendDriveLog(hostId, a, { commit: cm, entries: [{ path: `race/f${i}`, op: 'put', vid: `rv${i}`, baseVid: '', size: 1 }] });
      appended.push(...(r.body.seqs as number[]));
    }
  })();
  const seen = new Set<number>();
  let done = false;
  void writer.then(() => { done = true; });
  for (let round = 0; ; round++) {
    const wasDone = done;
    const r = await hostReadDriveLog(hostId, c, { after: String(after), limit: '7' });
    for (const e of r.body.entries as any[]) if (e.mountId === a && String(e.path).startsWith('race/')) seen.add(e.seq);
    after = r.body.last as number;
    if (wasDone && !r.body.more && (r.body.entries as any[]).length === 0) break;
    expect(round).toBeLessThan(10_000);
  }
  await writer;
  expect([...seen].sort((x, y) => x - y)).toEqual([...appended].sort((x, y) => x - y));
});

// An append's conflict check reads every path and parent folder it names:
// one too costly to check is refused before anything is read or locked, and
// one at the bound is checked across chunked queries, a race in the last
// chunk still found.
dbTest('an append is bounded by its paths and parent folders, not just its entry count', async () => {
  const { hostAppendDriveLog, DRIVE_LOG_MAX_ENTRIES, DRIVE_LOG_MAX_PATH_KEYS } = await import('./driveLog');
  const a = await mount();
  const b = await mount();
  const deep = 'd/'.repeat(2000) + 'f';
  const cd = await commit('deep');
  const t0 = performance.now();
  const huge = await hostAppendDriveLog(hostId, a, { commit: cd, entries: Array.from({ length: DRIVE_LOG_MAX_ENTRIES }, (_, i) => ({ path: `${deep}${i}`, op: 'put', vid: 'v', baseVid: '', size: 1 })) });
  expect(huge.status).toBe(413);
  expect(huge.body.code).toBe('log_append_too_large');
  expect(performance.now() - t0).toBeLessThan(2000);
  expect(Number((await pg`SELECT count(*)::int AS n FROM volume_drive_log WHERE commit_id = ${cd.commitId}`)[0].n)).toBe(0);

  const depth = DRIVE_LOG_MAX_PATH_KEYS / DRIVE_LOG_MAX_ENTRIES;
  const at = (i: number) => `b${i}/` + Array.from({ length: depth - 2 }, (_, k) => `l${k}`).join('/') + '/f';
  // B put a file where the last entry needs a folder.
  const last = DRIVE_LOG_MAX_ENTRIES - 1;
  const cb = await commit('deepb');
  expect((await hostAppendDriveLog(hostId, b, { commit: cb, entries: [{ path: `b${last}/l0`, op: 'put', vid: 'vb', baseVid: '', size: 1 }] })).status).toBe(200);
  const ca = await commit('deepa');
  const ok = await hostAppendDriveLog(hostId, a, { commit: ca, entries: Array.from({ length: DRIVE_LOG_MAX_ENTRIES }, (_, i) => ({ path: at(i), op: 'put', vid: 'va', baseVid: '', size: 1 })) });
  expect(ok.status).toBe(200);
  expect((ok.body.seqs as number[]).length).toBe(DRIVE_LOG_MAX_ENTRIES);
  const contested = await pg`SELECT path FROM volume_drive_log WHERE commit_id = ${ca.commitId} AND contested`;
  expect(contested.map((r: any) => r.path)).toEqual([at(last)]);
});

// Inline entries: a writer appends what a receiver applies from the entry
// alone before its commit is recorded (anything else then is refused), the
// bytes and metadata come back exactly, the append after the commit reuses
// those rows, and a read page stops at its inline byte bound.
dbTest('an inline append goes before its commit only when self-contained, and its bytes come back in bounded pages', async () => {
  const { hostAppendDriveLog, hostReadDriveLog, DRIVE_LOG_INLINE_MAX, DRIVE_LOG_PAGE_INLINE_MAX } = await import('./driveLog');
  const a = await mount();
  const c = await mount();
  const pending = { commitId: newCommitId(), imageSha: sha('q'), indexSha: sha('r'), sizeBytes: 1073741824 };
  const meta = { inline: true, mode: 0o100644, uid: 1000, gid: 1001, mtimeNs: '1700000000123456789' };
  const put = { path: 'in/a.txt', op: 'put', vid: 'va', baseVid: '', size: 5, ...meta, data: Buffer.from('hello').toString('base64') };
  const mkdir = { path: 'in', op: 'mkdir', vid: 'va', baseVid: '', size: 0, inline: true, mode: 0o40755, uid: 0, gid: 0, mtimeNs: '5' };
  const del = { path: 'gone', op: 'del', vid: '', baseVid: 'old', size: 0 };
  const plainPut = { path: 'big', op: 'put', vid: 'va', baseVid: '', size: 1 << 20 };

  // Not recorded yet: only self-contained entries are taken.
  const early = await hostAppendDriveLog(hostId, a, { commit: pending, entries: [mkdir, put, del, plainPut] });
  expect([early.status, early.body.code]).toEqual([409, 'commit_unknown']);
  expect((await hostAppendDriveLog(hostId, a, { commit: pending, entries: [{ ...put, data: Buffer.from('hell').toString('base64') }] })).status).toBe(400);
  expect((await hostAppendDriveLog(hostId, a, { commit: pending, entries: [{ ...del, inline: true }] })).status).toBe(400);
  expect((await hostAppendDriveLog(hostId, a, { commit: pending, entries: [{ ...plainPut, data: 'AA==' }] })).status).toBe(400);
  const r1 = await hostAppendDriveLog(hostId, a, { commit: pending, entries: [mkdir, put, del] });
  expect(r1.status).toBe(200);
  const seqs = r1.body.seqs as number[];

  const read = await hostReadDriveLog(hostId, c, { after: String(seqs[0] - 1) });
  const got = (read.body.entries as any[]).filter((e) => seqs.includes(e.seq));
  expect(got.map((e) => [e.path, e.op, e.inline, e.data, e.mtimeNs, e.mode, e.uid, e.gid])).toEqual([
    ['in', 'mkdir', true, undefined, '5', 0o40755, 0, 0],
    ['in/a.txt', 'put', true, 'aGVsbG8=', '1700000000123456789', 0o100644, 1000, 1001],
    ['gone', 'del', undefined, undefined, undefined, undefined, undefined, undefined],
  ]);

  // The commit lands; the append after it names every entry again, plain.
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, kind, author_kind, image_sha, index_sha, size_bytes)
           VALUES (${pending.commitId}, ${volumeId}, ${orgId}, 'side', 'sandbox', ${pending.imageSha}, ${pending.indexSha}, ${pending.sizeBytes})`;
  const strip = (e: any) => ({ path: e.path, op: e.op, vid: e.vid, baseVid: e.baseVid, size: e.size });
  const late = await hostAppendDriveLog(hostId, a, { commit: pending, entries: [mkdir, put, del, plainPut].map(strip) });
  expect(late.status).toBe(200);
  expect((late.body.seqs as number[]).slice(0, 3)).toEqual(seqs);
  const again = (await hostReadDriveLog(hostId, c, { after: String(seqs[0] - 1) })).body.entries as any[];
  expect(again.find((e) => e.path === 'in/a.txt').data).toBe('aGVsbG8=');
  expect(again.find((e) => e.path === 'big').inline).toBeUndefined();
  expect((await hostAppendDriveLog(hostId, a, { commit: { ...pending, indexSha: sha('s') }, entries: [del] })).body.code).toBe('commit_mismatch');

  // Bounds: an append's inline bytes (413), a page's (stops at the row that reaches it).
  const full = Buffer.alloc(DRIVE_LOG_INLINE_MAX, 7).toString('base64');
  const files = (n: number, dir: string) => Array.from({ length: n }, (_, i) => ({ ...meta, path: `${dir}/${i}`, op: 'put', vid: 'vb', baseVid: '', size: DRIVE_LOG_INLINE_MAX, data: full }));
  const tooMuch = await hostAppendDriveLog(hostId, a, { commit: { ...pending, commitId: newCommitId() }, entries: files(130, 'x') });
  expect([tooMuch.status, tooMuch.body.code]).toEqual([413, 'log_append_too_large']);
  const perPage = DRIVE_LOG_PAGE_INLINE_MAX / DRIVE_LOG_INLINE_MAX;
  const many = await hostAppendDriveLog(hostId, a, { commit: { ...pending, commitId: newCommitId() }, entries: files(perPage + 6, 'p') });
  expect(many.status).toBe(200);
  const mseqs = many.body.seqs as number[];
  const p1 = await hostReadDriveLog(hostId, c, { after: String(mseqs[0] - 1) });
  expect([(p1.body.entries as any[]).length, p1.body.more, p1.body.last]).toEqual([perPage, true, mseqs[perPage - 1]]);
  expect(Buffer.from((p1.body.entries as any[])[0].data, 'base64').length).toBe(DRIVE_LOG_INLINE_MAX);
  const p2 = await hostReadDriveLog(hostId, c, { after: String(p1.body.last) });
  expect((p2.body.entries as any[]).map((e) => e.seq)).toEqual(mseqs.slice(perPage));
});

// A page of the log is served at most DRIVE_LOG_PAGE_INLINE_MAX of inline
// bytes, and a mount none of its own rows: those are the only bytes read.
// A row whose bytes are compacted away while the page is read is served as a
// compacted one: from its commit, or not at all when it has none.
dbTest('a log read takes from the database only the inline bytes it serves', async () => {
  const { hostReadDriveLog, DRIVE_LOG_INLINE_MAX, DRIVE_LOG_PAGE_INLINE_MAX } = await import('./driveLog');
  const { Query } = await import(join(dirname(Bun.resolveSync('postgres', import.meta.dir)), 'query.js'));
  const a = await mount();
  const c = await mount();
  const from = Number((await pg`SELECT COALESCE(max(seq), 0)::int AS n FROM volume_drive_log WHERE volume_id = ${volumeId}`)[0]!.n);
  const n = 2 * (DRIVE_LOG_PAGE_INLINE_MAX / DRIVE_LOG_INLINE_MAX);
  // Every third row is c's own; the last two are small: one with no commit, one with.
  await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, vid, file_size, mount_id, inline_meta, inline_data)
    SELECT ${volumeId}, ${from} + g, 'bytes:' || g, 'bytes/' || g, 'put', CASE WHEN g = ${n} + 1 THEN '' ELSE 'vc_bytes' || g END, ${sha('i')}, ${sha('x')}, 'v' || g, 1,
           CASE WHEN g % 3 = 0 AND g <= ${n} THEN ${c} ELSE ${a} END, '{"mode":420,"uid":0,"gid":0,"mtimeNs":"1"}'::jsonb,
           CASE WHEN g <= ${n} THEN decode(repeat(lpad(to_hex(g % 256), 2, '0'), ${DRIVE_LOG_INLINE_MAX}), 'hex') ELSE 'ab'::bytea END
      FROM generate_series(1, ${n} + 2) g`;
  // Every byte of inline_data the driver hands back, and a stop after the page's rows are read.
  let bytes = 0;
  let afterPage: (() => Promise<unknown>) | null = null;
  const handle = Query.prototype.handle;
  Query.prototype.handle = function (this: any) {
    if (!this.executed) {
      const resolve = this.resolve;
      this.resolve = async (rows: any) => {
        const log = Array.isArray(rows) && String(this.strings?.[0] ?? '').includes('from "volume_drive_log"');
        if (log) for (const r of rows) for (const v of Array.isArray(r) ? r : Object.values(r)) if (v instanceof Uint8Array) bytes += v.byteLength;
        const stop = log ? afterPage : null;
        if (stop) { afterPage = null; await stop(); }
        resolve(rows);
      };
    }
    return handle.call(this);
  };
  try {
    const p1 = (await hostReadDriveLog(hostId, c, { after: String(from) })).body as any;
    expect(p1.entries.every((e: any) => e.mountId === a && Buffer.from(e.data, 'base64').every((b: number) => b === (e.seq - from) % 256))).toBe(true);
    expect([p1.more, p1.entries.length * DRIVE_LOG_INLINE_MAX]).toEqual([true, DRIVE_LOG_PAGE_INLINE_MAX]);
    // Before: every row's, twice what a page serves here and up to 2,000 rows of 64 KiB.
    expect(bytes).toBe(DRIVE_LOG_PAGE_INLINE_MAX);
    afterPage = () => pg`UPDATE volume_drive_log SET inline_meta = NULL, inline_data = NULL WHERE volume_id = ${volumeId} AND seq > ${from + n}`;
    const p2 = (await hostReadDriveLog(hostId, c, { after: String(from + n) })).body as any;
    expect(p2.entries.map((e: any) => [e.seq, e.inline, e.data])).toEqual([[from + n + 2, undefined, undefined]]);
    expect(p2.last).toBe(from + n + 2);
  } finally {
    Query.prototype.handle = handle;
  }
});

// A read-only drive mount (a view) applies the log only on a host that can
// (vol_v 6); it never appends.
dbTest('the fan-out wakes a read-only drive view only on a host that applies the log to views', async () => {
  const { fanOutLogApply, hostAppendDriveLog } = await import('./driveLog');
  if (!volumeId) {
    volumeId = newVolumeId();
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode)
             VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 'drive')`;
  }
  templateId = await makeTemplate(pg);
  const live = async (readOnly: boolean, subPath = '') => {
    const sid = await makeSandbox(pg, { orgId, templateId, hostId });
    sandboxIds.push(sid);
    const id = newMountId();
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation, state)
             VALUES (${id}, ${volumeId}, ${orgId}, ${sid}, ${hostId}, '/data', ${subPath}, ${readOnly}, 1, 'mounted')`;
    return id;
  };
  const writer = await live(false);
  const rw = await live(false);
  const ro = await live(true);
  await live(true, 'sub'); // a part of the volume: never
  const woken = async () => {
    await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
    await fanOutLogApply(volumeId, writer, 1);
    const rows = await pg`SELECT payload->>'mountId' AS m FROM host_commands WHERE host_id = ${hostId} AND op = 'volume.logapply'`;
    return rows.map((r: any) => r.m).sort();
  };
  try {
    await pg`UPDATE hosts SET vol_v = 5 WHERE id = ${hostId}`;
    expect(await woken()).toEqual([rw]);
    await pg`UPDATE hosts SET vol_v = 6 WHERE id = ${hostId}`;
    expect(await woken()).toEqual([rw, ro].sort());
    const c = await commit('ro');
    const r = await hostAppendDriveLog(hostId, ro, { commit: c, entries: [{ path: 'ro.txt', op: 'put', vid: 'v', baseVid: '', size: 1 }] });
    expect([r.status, r.body.code]).toEqual([409, 'not_drive_writer']);
  } finally {
    await pg`UPDATE hosts SET vol_v = 5 WHERE id = ${hostId}`;
  }
});

// A writable sub_path mount appends from vol_v 7: its paths go on the log
// under its subdir, and a row that needs its commit (indexed from the subdir
// down) is served only to a host that cuts the subdir off before looking the
// path up. An older host's cursor still moves past it.
dbTest('a sub_path writer appends volume-absolute paths, and an older reader gets only what it applies without the commit', async () => {
  const { hostAppendDriveLog, hostReadDriveLog } = await import('./driveLog');
  const { volMountPayload } = await import('./mounts');
  if (!volumeId) {
    volumeId = newVolumeId();
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode)
             VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 'drive')`;
  }
  const child = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, state)
           VALUES (${child}, ${volumeId}, ${orgId}, ${'sbx_' + child.slice(3)}, ${hostId}, '/data', 'children/c1', 1, 'mounted')`;
  const parent = await mount();
  const reader = await mount();
  const [row] = await pg`SELECT * FROM volume_mounts WHERE id = ${child}`;
  const payload = (v: number) => volMountPayload({ ...row, orgId, volumeId, subPath: row.sub_path, readOnly: false, mountPath: '/data' } as any, { commitId: 'vc_x', imageSha: 'i', indexSha: 'x', sizeBytes: 1 }, v, 'drive');
  try {
    expect(payload(6).policy.driveLog).toBeUndefined();
    expect(payload(7).policy.driveLog).toBe(true);

    const meta = { inline: true, mode: 0o100644, uid: 0, gid: 0, mtimeNs: '1' };
    const cc = await commit('sub');
    const entries = [
      { path: 'out/big.bin', op: 'put', vid: 'w1', baseVid: '', size: 1 << 20 },
      { path: 'out/small.txt', op: 'put', vid: 'w1', baseVid: '', size: 2, ...meta, data: Buffer.from('hi').toString('base64') },
      { path: 'gone.txt', op: 'del', vid: '', baseVid: 'w0', size: 0 },
      { path: 'moved.txt', op: 'mv', vid: 'w1', baseVid: '', size: 1, srcPath: 'out/old.txt', srcBaseVid: 'w0' },
    ];
    await pg`UPDATE hosts SET vol_v = 6 WHERE id = ${hostId}`;
    const old = await hostAppendDriveLog(hostId, child, { commit: cc, entries });
    expect([old.status, old.body.code]).toEqual([409, 'not_drive_writer']);
    await pg`UPDATE hosts SET vol_v = 7 WHERE id = ${hostId}`;
    const r = await hostAppendDriveLog(hostId, child, { commit: cc, entries });
    expect(r.status).toBe(200);
    const seqs = r.body.seqs as number[];
    const rows = await pg`SELECT path, src_path, commit_sub_path, contested FROM volume_drive_log WHERE commit_id = ${cc.commitId} ORDER BY seq`;
    expect(rows.map((x: any) => [x.path, x.src_path, x.commit_sub_path, x.contested])).toEqual([
      ['children/c1/out/big.bin', '', 'children/c1', false],
      ['children/c1/out/small.txt', '', 'children/c1', false],
      ['children/c1/gone.txt', '', 'children/c1', false],
      ['children/c1/moved.txt', 'children/c1/out/old.txt', 'children/c1', false],
    ]);

    // The parent wrote the same file from the version the child replaced: contested.
    const cp = await commit('par');
    const race = await hostAppendDriveLog(hostId, parent, { commit: cp, entries: [{ path: 'children/c1/out/big.bin', op: 'put', vid: 'p1', baseVid: '', size: 1 }] });
    expect(race.status).toBe(200);
    expect((await pg`SELECT contested FROM volume_drive_log WHERE commit_id = ${cp.commitId}`)[0].contested).toBe(true);

    const after = String(seqs[0] - 1);
    const at7 = (await hostReadDriveLog(hostId, reader, { after })).body;
    expect((at7.entries as any[]).map((e) => [e.path, e.op, e.commitSubPath, e.srcPath])).toEqual([
      ['children/c1/out/big.bin', 'put', 'children/c1', undefined],
      ['children/c1/out/small.txt', 'put', 'children/c1', undefined],
      ['children/c1/gone.txt', 'del', 'children/c1', undefined],
      ['children/c1/moved.txt', 'mv', 'children/c1', 'children/c1/out/old.txt'],
    ]);
    await pg`UPDATE hosts SET vol_v = 6 WHERE id = ${hostId}`;
    const at6 = (await hostReadDriveLog(hostId, reader, { after })).body;
    expect((at6.entries as any[]).map((e) => [e.path, e.op])).toEqual([['children/c1/out/small.txt', 'put'], ['children/c1/gone.txt', 'del']]);
    expect(at6.last).toBe(at7.last);
    // A whole-volume writer's rows carry no prefix.
    const cw = await commit('whole');
    await pg`UPDATE hosts SET vol_v = 7 WHERE id = ${hostId}`;
    await hostAppendDriveLog(hostId, parent, { commit: cw, entries: [{ path: 'top.txt', op: 'put', vid: 'p2', baseVid: '', size: 1 }] });
    const top = ((await hostReadDriveLog(hostId, reader, { after: String(at7.last) })).body.entries as any[]).find((e) => e.path === 'top.txt');
    expect(top.commitSubPath).toBeUndefined();
  } finally {
    await pg`UPDATE hosts SET vol_v = 5 WHERE id = ${hostId}`;
  }
});

// The flush-commit spacing is the control plane's to set: it rides in a
// sub_path drive-log mount's policy when configured, and nowhere else.
dbTest('vol.drive_log_flush_gap_* reach a sub_path drive-log mount\'s policy, and only when set', async () => {
  const { volMountPayload } = await import('./mounts');
  const { K, resetConfig, setConfig } = await import('../config');
  const row = { id: newMountId(), orgId, volumeId: volumeId || newVolumeId(), subPath: '', readOnly: false, mountPath: '/data', generation: 1 } as any;
  const ref = { commitId: 'vc_x', imageSha: 'i', indexSha: 'x', sizeBytes: 1 };
  const by = 'driveLog.int flush gap';
  try {
    const unset = volMountPayload(row, ref, 7, 'drive').policy;
    expect(unset.driveLog).toBe(true);
    expect(unset.driveLogFlushGapMinMs).toBeUndefined();
    expect(unset.driveLogFlushGapMaxMs).toBeUndefined();
    await setConfig(K.VOL_DRIVE_LOG_FLUSH_GAP_MIN_MS, 100, by);
    await setConfig(K.VOL_DRIVE_LOG_FLUSH_GAP_MAX_MS, 600, by);
    const set = volMountPayload({ ...row, subPath: 'children/c1' }, ref, 7, 'drive').policy;
    expect([set.driveLogFlushGapMinMs, set.driveLogFlushGapMaxMs]).toEqual([100, 600]);
    // A whole-volume writer keeps the host's spacing: its merges sync every other mount.
    expect(volMountPayload(row, ref, 7, 'drive').policy.driveLogFlushGapMinMs).toBeUndefined();
    // Not a drive-log mount: a read-only view, a git-mode volume, an old host.
    for (const p of [volMountPayload({ ...row, readOnly: true }, ref, 7, 'drive').policy, volMountPayload(row, ref, 7, 'git').policy, volMountPayload(row, ref, 4, 'drive').policy]) {
      expect(p.driveLogFlushGapMinMs).toBeUndefined();
    }
  } finally {
    await resetConfig(K.VOL_DRIVE_LOG_FLUSH_GAP_MIN_MS, by);
    await resetConfig(K.VOL_DRIVE_LOG_FLUSH_GAP_MAX_MS, by);
  }
});
