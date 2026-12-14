// A commit's index.bin is keyed by the commit alone. A retry of a commit the
// control plane had already taken, run by another host-agent build (vold
// handed over mid-commit on a host roll), indexes the same image into other
// bytes (folder vids); stored over the recorded index, it failed every load of
// the commit ("index.bin sha mismatch") and parked every merge based on it.
//
// Pinned here: a host can look up what was recorded before it writes (the
// lookup), a late index is recorded only as the bytes stored, a host's flush
// report never drops the held index for other bytes, and a commit already in
// that state heals: its row takes the stored index and its merges run again.
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
const RUN = crypto.randomUUID().slice(0, 8);
const FP = 'd'.repeat(64);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
let orgId = '';
let hostId = '';
let strayHost = '';
const vols: string[] = [];
const store = new Map<string, Uint8Array>();
let stopS3 = () => {};

/** An in-process S3 holding `store`. */
function fakeS3() {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const key = new URL(req.url).pathname.split('/').slice(2).map(decodeURIComponent).join('/');
      const o = store.get(key);
      if (req.method === 'GET') return o ? new Response(o) : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
      if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'content-length': String(o.length), 'last-modified': new Date().toUTCString() } }) : new Response(null, { status: 404 });
      if (req.method === 'PUT') { store.set(key, new Uint8Array(await req.arrayBuffer())); return new Response(null); }
      if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
      return new Response(null, { status: 400 });
    },
  });
  const keys = ['PT_S3_BUCKET', 'PT_S3_ENDPOINT', 'PT_S3_REGION', 'PT_S3_PREFIX', 'PT_S3_ACCESS_KEY', 'PT_S3_SECRET_KEY'] as const;
  const saved = keys.map((k) => process.env[k]);
  Object.assign(process.env, { PT_S3_BUCKET: `ix-${RUN}`, PT_S3_ENDPOINT: `http://127.0.0.1:${server.port}`, PT_S3_REGION: 'test',
                               PT_S3_PREFIX: 'it', PT_S3_ACCESS_KEY: 'test', PT_S3_SECRET_KEY: 'test' });
  return () => {
    server.stop(true);
    keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  };
}

/** An index root naming one page: two builds of one image differ in it. */
function root(page: Uint8Array): Uint8Array {
  const b = Buffer.alloc(8 + 12 + 2 + 1 + 32 + 4 + 4);
  b.write('PTVI', 0); b.writeUInt16LE(1, 4);
  b.writeBigUInt64LE(1n, 8); b.writeUInt32LE(1, 16);
  b.writeUInt16LE(1, 20); b.write('a', 22);
  Buffer.from(sha(page), 'hex').copy(b, 23);
  b.writeUInt32LE(1, 55); b.writeUInt32LE(0, 59);
  return new Uint8Array(b);
}
const pageOf = (vids: string) => new TextEncoder().encode(`PTVP page vids=${vids}`);
const image = new TextEncoder().encode(JSON.stringify({ v: 1, blockSize: 1048576, sizeBytes: 1048576, segmentBlocks: 4096, segments: [], nonZeroBlocks: 0 }));

beforeAll(async () => {
  if (!DB_READY) return;
  stopS3 = fakeS3();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  strayHost = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 12, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${hostId}`;
});

afterAll(async () => {
  stopS3();
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_meta WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostId}, ${strayHost})`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId}, ${strayHost})`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

const dir = (vol: string, c: string) => `it/vol/${orgId}/${vol}/commits/${c}/`;
const idxKey = (p: Uint8Array) => `it/vol/${orgId}/idx/${sha(p).slice(0, 2)}/${sha(p)}`;

/**
 * A volume whose head commit was recorded with the first build's index
 * (`recorded`), and whose stored index.bin is `stored`.
 */
async function volume(opts: { recorded: Uint8Array | null; stored: Uint8Array | null; pages?: Uint8Array[]; flushed?: boolean }) {
  const id = newVolumeId();
  const c = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written, meta_flushed)
           VALUES (${c}, ${id}, ${orgId}, 1, true, 'fast', null, 'system', null, '', ${sha(image)},
                   ${opts.recorded ? sha(opts.recorded) : null}, 1048576, true, ${opts.flushed ?? true})`;
  await pg`UPDATE volumes SET head_commit_id = ${c} WHERE id = ${id}`;
  store.set(`${dir(id, c)}image.json`, image);
  if (opts.stored) store.set(`${dir(id, c)}index.bin`, opts.stored);
  for (const p of opts.pages ?? []) store.set(idxKey(p), p);
  return { id, c };
}

const indexOf = async (c: string) => (await pg`SELECT index_sha, stats FROM volume_commits WHERE id = ${c}`)[0]!;

dbTest('lookup: a host reads what was recorded for a commit id, or commit_not_found', async () => {
  const { hostLookupCommit } = await import('./hostApi');
  const oldRoot = root(pageOf('old'));
  const v = await volume({ recorded: oldRoot, stored: oldRoot });
  const r = await hostLookupCommit(hostId, v.c, { volumeId: v.id });
  expect(r.status).toBe(200);
  expect((r.body as any).commit).toMatchObject({ commitId: v.c, imageSha: sha(image), indexSha: sha(oldRoot) });
  const none = await hostLookupCommit(hostId, newCommitId(), { volumeId: v.id });
  expect([none.status, (none.body as any).code]).toEqual([404, 'commit_not_found']);
  const other = await hostLookupCommit(strayHost, v.c, { volumeId: v.id, mountId: newMountId() });
  expect(other.status).toBe(403);
});

dbTest('a late index is recorded only as the index.bin stored', async () => {
  const { hostCommitIndexed } = await import('./hostApi');
  const oldRoot = root(pageOf('old'));
  const newRoot = root(pageOf('new'));
  // Index pending; another build's index of the commit is what is stored.
  const v = await volume({ recorded: null, stored: newRoot });
  const report = (r: Uint8Array) => hostCommitIndexed(hostId, v.c, { volumeId: v.id, indexSha: sha(r), logicalBytes: 1, fileCount: 1 });
  const refused = await report(oldRoot);
  expect([refused.status, (refused.body as any).code]).toEqual([409, 'index_not_stored']);
  expect((await indexOf(v.c)).index_sha).toBeNull();
  const taken = await report(newRoot);
  expect(taken.status).toBe(200);
  expect((await indexOf(v.c)).index_sha).toBe(sha(newRoot));
});

dbTest('a host\'s flush report never drops the held index for other bytes stored', async () => {
  const { hostReportedMetaFlushed } = await import('./meta');
  const oldRoot = root(pageOf('old'));
  const newRoot = root(pageOf('new'));
  const v = await volume({ recorded: oldRoot, stored: newRoot, flushed: false });
  await pg`INSERT INTO volume_commit_meta (commit_id, volume_id, org_id, kind, sha, body)
           VALUES (${v.c}, ${v.id}, ${orgId}, 'index', ${sha(oldRoot)}, ${Buffer.from(oldRoot)})`;
  expect(await hostReportedMetaFlushed({ id: v.c, volumeId: v.id, orgId })).toBe(false);
  const [m] = await pg`SELECT count(*)::int AS n FROM volume_commit_meta WHERE commit_id = ${v.c}`;
  expect(m!.n).toBe(1);
  // The stored bytes are the recorded ones: taken.
  store.set(`${dir(v.id, v.c)}index.bin`, oldRoot);
  expect(await hostReportedMetaFlushed({ id: v.c, volumeId: v.id, orgId })).toBe(true);
});

dbTest('a commit whose stored index is not its recorded one is repaired to the stored bytes', async () => {
  const { repairIndexSha, mismatchedIndexCommits } = await import('./indexRepair');
  const oldRoot = root(pageOf('old'));
  const newRoot = root(pageOf('new'));
  const v = await volume({ recorded: oldRoot, stored: newRoot, pages: [pageOf('new')] });
  expect(mismatchedIndexCommits(`volgw: merge: base: volimg: ${orgId}/${v.id}/commits/${v.c}/index.bin sha mismatch`)).toEqual([v.c]);
  expect(await repairIndexSha(v.c)).toBe('repaired');
  const row = await indexOf(v.c);
  expect(row.index_sha).toBe(sha(newRoot));
  expect((row.stats as any).index_repaired.from).toBe(sha(oldRoot));
  expect(await repairIndexSha(v.c)).toBe('ok');

  // A stored root whose pages are not all there is no index: left as it is.
  const w = await volume({ recorded: oldRoot, stored: root(pageOf('never stored')) });
  expect(await repairIndexSha(w.c)).toBe('skipped');
  expect((await indexOf(w.c)).index_sha).toBe(sha(oldRoot));
  // Refused, it is not scanned again for a while: the pages landing now
  // change nothing until the cooldown ends; concurrent asks share one scan.
  store.set(idxKey(pageOf('never stored')), pageOf('never stored'));
  expect(await repairIndexSha(w.c)).toBe('skipped');
  expect((await indexOf(w.c)).index_sha).toBe(sha(oldRoot));
  const z = await volume({ recorded: oldRoot, stored: newRoot, pages: [pageOf('new')] });
  const [a, b] = [repairIndexSha(z.c), repairIndexSha(z.c)];
  expect(a).toBe(b);
  expect(await a).toBe('repaired');

  // Nor is one of another image.
  const x = await volume({ recorded: oldRoot, stored: newRoot, pages: [pageOf('new')] });
  store.set(`${dir(x.id, x.c)}image.json`, new TextEncoder().encode('{"v":1,"other":true}'));
  expect(await repairIndexSha(x.c)).toBe('skipped');
  expect((await indexOf(x.c)).index_sha).toBe(sha(oldRoot));
});

dbTest('a merge failed on a mismatched index repairs it and goes back uncharged', async () => {
  const { onMergeCommandFailed } = await import('./commits');
  const oldRoot = root(pageOf('old'));
  const newRoot = root(pageOf('new'));
  const v = await volume({ recorded: oldRoot, stored: newRoot, pages: [pageOf('new')] });
  const side = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${side}, ${v.id}, ${orgId}, null, false, 'side', ${v.c}, 'system', null, '', ${'e'.repeat(64)}, ${'f'.repeat(64)}, 1048576, true)`;
  const job = `vmj_${RUN}_${side.slice(-6)}`;
  const cmd = `cmd_${RUN}_${side.slice(-6)}`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state, command_id, attempts)
           VALUES (${job}, ${v.id}, ${side}, 'running', ${cmd}, 2)`;
  await onMergeCommandFailed(cmd, `volgw: merge ${job}: base: volimg: ${orgId}/${v.id}/commits/${v.c}/index.bin sha mismatch`,
    { failedJobId: job, retryable: false });
  expect((await indexOf(v.c)).index_sha).toBe(sha(newRoot));
  const [j] = await pg`SELECT state, attempts FROM volume_merge_jobs WHERE id = ${job}`;
  expect(j!.state).not.toBe('failed');
  expect(j!.attempts).toBe(2);
});

dbTest('a host\'s flush report never drops the held image.json for other bytes stored', async () => {
  const { hostReportedMetaFlushed } = await import('./meta');
  const oldRoot = root(pageOf('old'));
  const v = await volume({ recorded: oldRoot, stored: oldRoot, flushed: false });
  await pg`INSERT INTO volume_commit_meta (commit_id, volume_id, org_id, kind, sha, body)
           VALUES (${v.c}, ${v.id}, ${orgId}, 'image', ${sha(image)}, ${Buffer.from(image)})`;
  store.set(`${dir(v.id, v.c)}image.json`, new TextEncoder().encode('{"v":1,"another":"image"}'));
  expect(await hostReportedMetaFlushed({ id: v.c, volumeId: v.id, orgId })).toBe(false);
  store.set(`${dir(v.id, v.c)}image.json`, image);
  expect(await hostReportedMetaFlushed({ id: v.c, volumeId: v.id, orgId })).toBe(true);
});

dbTest('a lookup with verify repairs the commit first and answers the repaired index', async () => {
  const { hostLookupCommit } = await import('./hostApi');
  const oldRoot = root(pageOf('old'));
  const newRoot = root(pageOf('verify'));
  const v = await volume({ recorded: oldRoot, stored: newRoot, pages: [pageOf('verify')] });
  const plain = await hostLookupCommit(hostId, v.c, { volumeId: v.id });
  expect((plain.body as any).commit.indexSha).toBe(sha(oldRoot));
  const r = await hostLookupCommit(hostId, v.c, { volumeId: v.id, verify: true });
  expect((r.body as any).commit.indexSha).toBe(sha(newRoot));
  expect((await indexOf(v.c)).index_sha).toBe(sha(newRoot));
});

dbTest('a late index report that lost the row to another is told so (index_settled)', async () => {
  const { hostCommitIndexed } = await import('./hostApi');
  const mine = root(pageOf('mine'));
  const theirs = root(pageOf('theirs'));
  const v = await volume({ recorded: null, stored: mine });
  // Another report takes the row between this one's check and its update.
  const { db } = await import('../db/client');
  const { volumeCommits } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const orig = db.update.bind(db);
  let raced = false;
  // Only this report's own update is intercepted. db is shared, and a commit a
  // test before this one left running in the background can update
  // volume_commits first: it took the fake, and this report wrote for real and
  // answered 200. Scoped to the call by async context, not by arrival order.
  const thisReport = new AsyncLocalStorage<true>();
  (db as any).update = (t: any) => {
    if (t === volumeCommits && !raced && thisReport.getStore()) {
      raced = true;
      return { set: () => ({ where: () => ({ returning: async () => {
        await orig(volumeCommits).set({ indexSha: sha(theirs) }).where(eq(volumeCommits.id, v.c));
        return [];
      } }) }) };
    }
    return orig(t);
  };
  try {
    const r = await thisReport.run(true, () => hostCommitIndexed(hostId, v.c, { volumeId: v.id, indexSha: sha(mine), logicalBytes: 1, fileCount: 1 }));
    expect([r.status, (r.body as any).code]).toEqual([409, 'index_settled']);
  } finally {
    (db as any).update = orig;
  }
});
