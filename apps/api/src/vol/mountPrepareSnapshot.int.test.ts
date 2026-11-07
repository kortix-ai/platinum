// The departure snapshot's facts are reusable only without a writer wait.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { db } from '../db/client';
import { sql } from 'drizzle-orm';
import { assertSingleWriter } from './rootVolume';
import { volumeCommits, volumeSubimages } from '../db/schema';
import * as files from './files';
import { prepareOne, prepareMountSet, assertMountableBeside } from './mounts';
import { resolveVolume } from './service';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { createPhaseClock } from '../createPhaseClock';

const pg = intPg();
let org = '', host = '', tpl = '';
const vols: string[] = [], boxes: string[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
});
afterAll(async () => {
  if (DB_READY) {
    for (const v of vols) {
      await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_subimages WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
      await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    for (const s of boxes) await pg`DELETE FROM sandboxes WHERE id = ${s}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});
async function commit(v: string, seq: number, indexed = true) {
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
    VALUES (${id}, ${v}, ${org}, ${seq}, true, 'init', 'system', ${String(seq).repeat(64)}, ${indexed ? 'e'.repeat(64) : null}, 1073741824, true)`;
  return id;
}
async function fixture(indexed = true) {
  const v = newVolumeId(); vols.push(v);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
    VALUES (${v}, ${org}, ${v.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'c'.repeat(64)}, 1, 1)`;
  const h = await commit(v, 1, indexed);
  await pg`UPDATE volumes SET head_commit_id = ${h} WHERE id = ${v}`;
  return { v, h };
}
async function holder(v: string, h: string, path = '/work', exclusive = false, leaving = false) {
  const s = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }); boxes.push(s);
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state, exclusive)
    VALUES (${m}, ${v}, ${org}, ${s}, ${host}, ${path}, 1, ${h}, ${h}, ${leaving ? 'unmounting' : 'mounted'}, ${exclusive})`;
  return m;
}
const spec = (v: string, extra: object = {}) => ({ volume: v, mountPath: '/data', subdir: '', readOnly: false, ...extra });
const prepare = (v: string, extra: object = {}) => prepareOne(org, spec(v, extra), Date.now() + 2000,
  { subimageWaitMs: 0, mayCreateSubdirs: false }, createPhaseClock());
const failure = (p: Promise<unknown>) => p.then(() => null, (e: any) => e);

// Observe only query construction/execution; every result is from real PG.
// Intercept the snapshot's answer AFTER execution to model a completed save
// between that snapshot and the consuming continuation.
function observe(afterSnapshot?: () => Promise<void>) {
  const original = db.select.bind(db);
  let snapshots = 0, heads = 0, subimages = 0;
  const select = spyOn(db, 'select').mockImplementation(((fields: any) => {
    const snapshot = !!fields?.departingMounts$;
    const wrap = (b: any): any => new Proxy(b, { get(target, key) {
      if (key === 'then' && snapshot) return (ok: any, bad: any) => Promise.resolve(target).then(async (rows) => {
        snapshots++; await afterSnapshot?.(); return rows;
      }).then(ok, bad);
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: any[]) => {
        if (key === 'from' && args[0] === volumeCommits) heads++;
        if (key === 'from' && args[0] === volumeSubimages) subimages++;
        const next = value.apply(target, args);
        return next && typeof next === 'object' ? wrap(next) : next;
      };
    }});
    return wrap(original(fields));
  }) as any);
  return { restore: () => select.mockRestore(), counts: () => ({ snapshots, heads }), subimages: () => subimages };
}

dbTest('uncontended prepare reuses joined head with typed timestamp and no later head query', async () => {
  const { v, h } = await fixture(); const execute = spyOn(db, 'execute'), reads = observe();
  try {
    const p = await prepare(v);
    expect(p.baseCommitId).toBe(h); expect(p.commit.sizeBytes).toBe(1073741824);
    expect(p.vol.createdAt).toBeInstanceOf(Date);
    expect(reads.counts()).toEqual({ snapshots: 1, heads: 0 });
    expect(execute.mock.calls.length).toBe(0); // no standalone holder query
  } finally { execute.mockRestore(); reads.restore(); }
});

dbTest('fresh snapshot supersedes a caller-resolved stale head, and is not cached across prepares', async () => {
  const { v, h } = await fixture(); const old = await resolveVolume(org, v);
  const next = await commit(v, 2);
  await pg`UPDATE volumes SET head_commit_id = ${next} WHERE id = ${v}`;
  const p = await prepareOne(org, spec(v), Date.now() + 2000, { subimageWaitMs: 0, mayCreateSubdirs: false,
    resolved: new Map([[v, Promise.resolve(old)]]) }, createPhaseClock());
  expect(p.baseCommitId).toBe(next);
  await pg`UPDATE volumes SET head_commit_id = ${h} WHERE id = ${v}`;
  expect((await prepare(v)).baseCommitId).toBe(h);
});

dbTest('a waited departure discards all joined facts and reads the landed head and new holders', async () => {
  const { v, h } = await fixture(); const m = await holder(v, h, '/work', false, true), next = await commit(v, 2);
  const reads = observe(async () => {
    await pg`UPDATE volumes SET head_commit_id = ${next} WHERE id = ${v}`;
    await pg`UPDATE volume_mounts SET unmounted_at = now(), state = 'unmounted' WHERE id = ${m}`;
  });
  try {
    expect((await prepare(v)).baseCommitId).toBe(next);
    expect(reads.counts()).toEqual({ snapshots: 1, heads: 1 });
  } finally { reads.restore(); }
});

dbTest('after a wait, a new exclusive holder refuses rather than reusing old live facts', async () => {
  const { v, h } = await fixture(); const m = await holder(v, h, '/work', false, true);
  const reads = observe(async () => {
    await pg`UPDATE volume_mounts SET unmounted_at = now(), state = 'unmounted' WHERE id = ${m}`;
    await holder(v, h, '/exclusive', true);
  });
  try { expect((await failure(prepare(v)))?.code).toBe('volume_in_use'); }
  finally { reads.restore(); }
});

dbTest('root, exclusive and shared holder refusal precedence matches ordinary validation', async () => {
  for (const kind of ['root', 'exclusive', 'shared']) {
    const { v, h } = await fixture(); await holder(v, h, kind === 'root' ? '/' : '/work', kind === 'exclusive');
    const expected = kind === 'root' ? 'root_volume_in_use' : 'volume_in_use';
    const vol = (await resolveVolume(org, v))!;
    expect((await failure(assertMountableBeside(vol, true, db, { refuseRootUse: true })))?.code).toBe(expected);
    expect((await failure(prepare(v, { exclusive: true })))?.code).toBe(expected);
  }
});

dbTest('exclusive prep retains merge refusal even without another holder', async () => {
  const { v, h } = await fixture();
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${'vmj_' + newCommitId().slice(3)}, ${v}, ${h}, 'pending')`;
  expect((await failure(prepare(v, { exclusive: true })))?.code).toBe('volume_busy');
});

dbTest('null head and missing commit retain refusals, async-index head retains empty index ref', async () => {
  const { v } = await fixture();
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${v}`;
  expect((await failure(prepare(v)))?.code).toBe('unavailable');
  await pg`UPDATE volumes SET head_commit_id = ${newCommitId()} WHERE id = ${v}`;
  expect((await failure(prepare(v)))?.code).toBe('unavailable');
  const unindexed = await fixture(false);
  expect((await prepare(unindexed.v)).commit.indexSha).toBe('');
});

dbTest('required failure order and optional holding remain unchanged', async () => {
  const a = await fixture(), b = await fixture();
  await holder(a.v, a.h, '/', false); await holder(b.v, b.h, '/work', true);
  expect((await failure(prepareMountSet(org, [spec(a.v), spec(b.v)], { subimageWaitMs: 0, mayCreateSubdirs: false })))?.code).toBe('root_volume_in_use');
  const result = await prepareMountSet(org, [spec(a.v, { required: false })], { subimageWaitMs: 0, mayCreateSubdirs: false });
  expect(result.prepared).toHaveLength(0); expect(result.held).toHaveLength(1);
});

dbTest('subpath joins are exact-key, typed and fall back on a snapshot miss', async () => {
  for (const hit of [true, false]) {
    const { v, h } = await fixture();
    const write = () => pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
      VALUES (${v}, ${h}, 'folder', ${'a'.repeat(64)}, ${'b'.repeat(64)}, 12345)`;
    // Neighbour rows must never satisfy this folder/head probe.
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
      VALUES (${v}, ${h}, 'folder/child', ${'c'.repeat(64)}, ${'d'.repeat(64)}, 999)`;
    if (hit) await write();
    // Gateway stat is unrelated to the SQL probe. Keep this test isolated
    // from transport while checking the exact head handed to stat.
    const dir = spyOn(files, 'ensureDir').mockImplementation(async (vol, path, opts) => {
      expect(path).toBe('folder'); expect(opts.head?.id).toBe(h);
      expect(opts.head?.createdAt).toBeInstanceOf(Date); return vol;
    });
    const reads = observe(!hit ? async () => { await write(); } : undefined);
    try {
      const p = await prepare(v, { subdir: 'folder' });
      expect(p.commit).toEqual({ commitId: h, imageSha: 'a'.repeat(64), indexSha: 'b'.repeat(64), sizeBytes: 12345, subPath: 'folder' });
      expect(reads.subimages()).toBe(hit ? 0 : 1);
    } finally { reads.restore(); dir.mockRestore(); }
  }
});

dbTest('a folder image of an older commit never answers for the head', async () => {
  const { v, h: old } = await fixture();
  const head = await commit(v, 2);
  await pg`UPDATE volumes SET head_commit_id = ${head}, commit_seq = 2 WHERE id = ${v}`;
  const image = (commitId: string, a: string, b: string, size: number) => pg`INSERT INTO volume_subimages
    (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
    VALUES (${v}, ${commitId}, 'folder', ${a.repeat(64)}, ${b.repeat(64)}, ${size})`;
  await image(old, 'a', 'b', 111);
  const dir = spyOn(files, 'ensureDir').mockImplementation(async (vol) => vol);
  // The head's own image lands after the snapshot, so only the fallback finds it.
  const reads = observe(async () => { await image(head, 'c', 'd', 222); });
  try {
    const p = await prepare(v, { subdir: 'folder' });
    expect(p.commit).toEqual({ commitId: head, imageSha: 'c'.repeat(64), indexSha: 'd'.repeat(64), sizeBytes: 222, subPath: 'folder' });
    expect(reads.subimages()).toBe(1);
  } finally { reads.restore(); dir.mockRestore(); }
});

dbTest('an exclusive holder that already unmounted does not refuse', async () => {
  const { v, h } = await fixture();
  const m = await holder(v, h, '/work', true);
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${m}`;
  expect((await prepare(v, { exclusive: true })).commit.commitId).toBe(h);
});

dbTest('a directory creation that advances head discards the old joined image', async () => {
  const { v, h } = await fixture(), next = await commit(v, 2);
  for (const [id, sha] of [[h, 'a'], [next, 'b']]) {
    await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
      VALUES (${v}, ${id}, 'folder', ${sha!.repeat(64)}, ${'e'.repeat(64)}, 777)`;
  }
  const dir = spyOn(files, 'ensureDir').mockImplementation(async (vol) => {
    await pg`UPDATE volumes SET head_commit_id = ${next} WHERE id = ${v}`;
    return { ...vol, headCommitId: next };
  });
  try {
    const p = await prepare(v, { subdir: 'folder' });
    expect(p.baseCommitId).toBe(next); expect(p.commit.imageSha).toBe('b'.repeat(64));
  } finally { dir.mockRestore(); }
});


dbTest('a root or exclusive holder arriving after no-wait prep is refused under transaction checks', async () => {
  for (const kind of ['root', 'exclusive']) {
    const { v, h } = await fixture();
    const reads = observe(async () => { await holder(v, h, kind === 'root' ? '/' : '/exclusive', kind === 'exclusive'); });
    let prepared;
    try { prepared = await prepare(v); } finally { reads.restore(); }
    const sbx = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }); boxes.push(sbx);
    const mount = newMountId();
    const err = await failure(db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO volume_mounts
        (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
        VALUES (${mount}, ${v}, ${org}, ${sbx}, ${host}, '/data', 1, ${h}, ${h}, 'mounted')`);
      await assertSingleWriter(tx, [prepared], sbx);
    }));
    expect(err?.code).toBe(kind === 'root' ? 'root_volume_in_use' : 'volume_in_use');
    const [row] = await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE id = ${mount}`;
    expect(row!.n).toBe(0);
  }
});
