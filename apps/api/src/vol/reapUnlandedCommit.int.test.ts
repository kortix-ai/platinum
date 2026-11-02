// The files of a commit that never landed (image.json, index.bin, boottrace.bin)
// are removed once no try of that commit id can still land: no volume_commits
// row, no active intent, none finished within ROW_EOL_DAYS. A landed commit,
// one with an active or a recent intent, and every content-addressed object
// (blocks, map segments, index pages) are left alone.
//
// Real Postgres, the retention pass, an in-process S3.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId, newIntentId, newMountId } from './paths';

const H = 3_600_000;
let headStatus = 0; // when set, every HEAD answers it
const store = new Map<string, { body: Uint8Array; mtime: number }>();
const sec = (ms: number) => Math.floor(ms / 1000) * 1000;
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url);
    const key = u.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const nf = () => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    if (req.method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const items = keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${new Date(store.get(k)!.mtime).toISOString()}</LastModified><ETag>"e"</ETag><Size>${store.get(k)!.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('');
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><Prefix>${prefix}</Prefix><KeyCount>${keys.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    const o = store.get(key);
    const lm = o ? new Date(o.mtime).toUTCString() : '';
    if (req.method === 'GET') return o ? new Response(o.body, { headers: { 'last-modified': lm } }) : nf();
    if (req.method === 'HEAD' && headStatus) return new Response(null, { status: headStatus });
    if (req.method === 'HEAD') return o ? new Response(null, { headers: { 'last-modified': lm, 'content-length': String(o.body.length) } }) : new Response(null, { status: 404 });
    if (req.method === 'DELETE') { store.delete(key); return new Response(null, { status: 204 }); }
    if (req.method === 'PUT') {
      const src = req.headers.get('x-amz-copy-source');
      if (src) {
        const s = store.get(decodeURIComponent(src.replace(/^\/[^/]+\//, '')));
        if (!s) return nf();
        store.set(key, { body: s.body, mtime: sec(Date.now()) });
        return new Response('<CopyObjectResult></CopyObjectResult>');
      }
      store.set(key, { body: new Uint8Array(await req.arrayBuffer()), mtime: sec(Date.now()) });
      return new Response(null);
    }
    return new Response(null, { status: 400 });
  },
});
process.env.PT_S3_BUCKET = `reap-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';


const { K, loadConfig, setConfig } = await import('../config');
const pg = intPg();
const ACTOR = 'reap-unlanded-int-test';
const CFG_KEYS = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED] as const;
let snapshot: any[] = [];
const orgs: string[] = [];
const hosts: string[] = [];
const DAY = 86_400_000;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const FILES = ['image.json', 'index.bin', 'boottrace.bin'];

beforeAll(async () => {
  if (!DB_READY) return;
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  await setConfig(K.VOLUMES_ENABLED, true, ACTOR);
  await setConfig(K.VOL_V1_ENABLED, true, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  server.stop(true);
  if (!DB_READY) return pg.end();
  for (const org of orgs) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${org})`;
    await pg`DELETE FROM volume_commit_meta WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${org})`.catch(() => {});
    await pg`DELETE FROM volume_mounts WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_commit_intents WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`.catch(() => {});
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  for (const h of hosts) await pg`DELETE FROM hosts WHERE id = ${h}`.catch(() => {});
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const r of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

const today = new Date().toISOString().slice(0, 10);
const daysAgoDay = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

dbTest('retention: an unlanded commit past its end of life has its own files moved to trash, and only its own', async () => {
  const orgId = await makeOrg(pg);
  orgs.push(orgId);
  const vol = newVolumeId();
  const at = new Date(Date.now() - 100 * DAY);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq, created_at)
           VALUES (${vol}, ${orgId}, ${vol.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 2, 1, ${at})`;
  const dir = (c: string) => `it/vol/${orgId}/${vol}/commits/${c}/`;
  const trash = (day: string, c: string, f: string) => `it/vol/_trash/commits/${day}/${orgId}/${vol}/${c}/${f}`;
  // A pass's own copy sits under <commit>/<pass>/<file>.
  const passTrash = (day: string, c: string, f: string) => [...store.keys()].find((k) => k.startsWith(`it/vol/_trash/commits/${day}/${orgId}/${vol}/${c}/`) && k.endsWith(`/${f}`));
  const seed = (c: string, ageDays = 20) => { for (const f of FILES) store.set(`${dir(c)}${f}`, { body: new TextEncoder().encode(`${c}/${f}`), mtime: Date.now() - ageDays * DAY }); };
  const has = (c: string) => FILES.map((f) => store.has(`${dir(c)}${f}`));
  const intent = (c: string, state: string, finishedDaysAgo: number | null) => pg`
    INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, state, lease_expires_at, finished_at)
    VALUES (${newIntentId()}, ${vol}, ${orgId}, 'host_x', ${c}, ${state}, ${new Date(Date.now() + 3600_000)},
            ${finishedDaysAgo === null ? null : new Date(Date.now() - finishedDaysAgo * DAY)})`;

  const [dead, deadTwice, landed, active, recent, retried, young] = Array.from({ length: 7 }, () => newCommitId());
  for (const c of [dead, deadTwice, landed, active, recent, retried]) seed(c);
  seed(young, 1); // a try re-put it yesterday
  await intent(dead, 'released', 45);
  await intent(deadTwice, 'expired', 60);
  await intent(deadTwice, 'released', 40);
  await intent(landed, 'done', 45);
  await intent(active, 'active', null);
  await intent(recent, 'expired', 5);
  await intent(retried, 'released', 45);
  await intent(retried, 'expired', 2);
  await intent(young, 'expired', 45);
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${landed}, ${vol}, ${orgId}, 1, NULL, true, 'fast', 'system', ${sha('img')}, ${sha('idx')}, 1073741824, true, ${at})`;
  await pg`UPDATE volumes SET head_commit_id = ${landed} WHERE id = ${vol}`;

  // Old trash: one entry of a commit that never landed, one of a commit that landed since.
  const lateLanded = newCommitId();
  const gone = newCommitId();
  store.set(trash(daysAgoDay(9), gone, 'image.json'), { body: new Uint8Array(4), mtime: Date.now() });
  store.set(trash(daysAgoDay(9), lateLanded, 'image.json'), { body: new TextEncoder().encode('late'), mtime: Date.now() });
  store.set(trash(daysAgoDay(2), gone, 'index.bin'), { body: new Uint8Array(4), mtime: Date.now() });
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${lateLanded}, ${vol}, ${orgId}, 2, ${landed}, true, 'fast', 'system', ${sha('img2')}, ${sha('idx2')}, 1073741824, true, ${at})`;

  const shared = [`it/vol/${orgId}/blocks/ab/${sha('blk')}`, `it/vol/${orgId}/maps/cd/${sha('map')}`, `it/vol/${orgId}/idx/ef/${sha('page')}`];
  for (const k of shared) store.set(k, { body: new Uint8Array(8), mtime: Date.now() - 100 * DAY });

  const { runRetention, settleCommitFilesCleanup } = await import('./gc');
  await runRetention(Date.now(), (async () => 0) as any);
  await settleCommitFilesCleanup();

  // Moved, not deleted: the bytes are in today's trash.
  for (const c of [dead, deadTwice]) {
    expect(has(c)).toEqual([false, false, false]);
    for (const f of FILES) expect(new TextDecoder().decode(store.get(passTrash(today, c, f)!)!.body)).toBe(`${c}/${f}`);
  }
  // Untouched: landed, active, recent, re-begun, files re-put lately (a live retry).
  for (const c of [landed, active, recent, retried, young]) expect(has(c)).toEqual([true, true, true]);
  for (const c of [landed, active, recent, retried, young]) for (const f of FILES) expect(passTrash(today, c, f)).toBeUndefined();
  for (const k of shared) expect(store.has(k)).toBe(true);
  const left = (await pg`SELECT commit_id FROM volume_commit_intents WHERE org_id = ${orgId}` as any[]).map((r) => r.commit_id);
  expect(left.sort()).toEqual([active, recent, retried, retried, young].sort());
  // Old trash: purged for a commit that never landed, put back for one that did; a young entry stays.
  expect(store.has(trash(daysAgoDay(9), gone, 'image.json'))).toBe(false);
  expect(store.has(trash(daysAgoDay(9), lateLanded, 'image.json'))).toBe(false);
  expect(new TextDecoder().decode(store.get(`${dir(lateLanded)}image.json`)!.body)).toBe('late');
  expect(store.has(trash(daysAgoDay(2), gone, 'index.bin'))).toBe(true);

  // A second pass changes nothing more.
  await runRetention(Date.now(), (async () => 0) as any);
  await settleCommitFilesCleanup();
  for (const c of [landed, active, recent, retried, young]) expect(has(c)).toEqual([true, true, true]);
}, 60_000);

/** A commit id minted 10 days ago: old enough for the submit check to run. */
const oldId = () => `vc_${ulid(Date.now() - 10 * DAY)}`;
const hash = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const FP = 'f'.repeat(64);

/** A volume whose head is one commit, with a mount on a ready host. */
async function mountedVolume() {
  const orgId = await makeOrg(pg);
  orgs.push(orgId);
  const hostId = await makeHost(pg, { state: 'ready' });
  hosts.push(hostId);
  await pg`UPDATE hosts SET vol_v = 2, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
  const id = newVolumeId(), head = newCommitId(), mount = newMountId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, durable_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${hash('i0')}, ${hash('x0')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id, state)
           VALUES (${mount}, ${id}, ${orgId}, ${'sbx_' + mount.slice(3)}, ${hostId}, '/data', 1, ${head}, ${head}, 'mounted')`;
  return { orgId, hostId, id, head, mount };
}

dbTest('a submit without inline metadata is refused, retryable, until its image.json and index.bin are in storage', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const v = await mountedVolume();
  const c = oldId();
  const image = new TextEncoder().encode('{"v":1,"c":"a"}'), index = new TextEncoder().encode('index-a');
  const dir = `it/vol/${v.orgId}/${v.id}/commits/${c}/`;
  const body = { volumeId: v.id, mountId: v.mount, commitId: c, baseCommitId: v.head, imageSha: hash(image), indexSha: hash(index), sizeBytes: 1073741824 };
  const rows = async () => (await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${c}`)[0]!.n;

  // Neither file is there.
  let r = await hostSubmitCommit(v.hostId, body);
  expect(r.status).toBe(503);
  expect(r.body.code).toBe('commit_files_missing');
  expect(r.body.retryable).toBe(true);
  expect(await rows()).toBe(0);
  // image.json only: index.bin is named missing.
  store.set(`${dir}image.json`, { body: image, mtime: Date.now() });
  r = await hostSubmitCommit(v.hostId, body);
  expect(r.status).toBe(503);
  expect(r.body.error).toContain('index.bin');
  expect(await rows()).toBe(0);
  // Both there: it lands.
  store.set(`${dir}index.bin`, { body: index, mtime: Date.now() });
  r = await hostSubmitCommit(v.hostId, body);
  expect(r.status).toBe(200);
  expect(r.body.outcome).toBe('fast');
  expect(await rows()).toBe(1);
}, 60_000);

dbTest('a commit whose files the reaper moved to trash is refused, lands nothing, and lands whole once the host puts them again', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const { runRetention, settleCommitFilesCleanup } = await import('./gc');
  const v = await mountedVolume();
  const c = oldId();
  const image = new TextEncoder().encode('{"v":1,"c":"stuck"}'), index = new TextEncoder().encode('index-stuck');
  const dir = `it/vol/${v.orgId}/${v.id}/commits/${c}/`;
  const old = Date.now() - 40 * DAY;
  store.set(`${dir}image.json`, { body: image, mtime: old });
  store.set(`${dir}index.bin`, { body: index, mtime: old });
  // A try that stopped long ago: its intent lapsed 45 days back, and no file was touched since.
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, state, lease_expires_at, finished_at)
           VALUES (${newIntentId()}, ${v.id}, ${v.orgId}, ${v.hostId}, ${c}, 'expired', ${new Date(Date.now() - 45 * DAY)}, ${new Date(Date.now() - 45 * DAY)})`;
  await runRetention(Date.now(), (async () => 0) as any);
  await settleCommitFilesCleanup();
  expect(store.has(`${dir}image.json`) || store.has(`${dir}index.bin`)).toBe(false);

  // The retry, still holding the commit, submits it.
  const body = { volumeId: v.id, mountId: v.mount, commitId: c, baseCommitId: v.head, imageSha: hash(image), indexSha: hash(index), sizeBytes: 1073741824 };
  let r = await hostSubmitCommit(v.hostId, body);
  expect(r.status).toBe(503);
  expect(r.body.code).toBe('commit_files_missing');
  expect((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${c}`)[0]!.n).toBe(0);
  expect((await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`)[0]!.head_commit_id).toBe(v.head);

  // It puts them again and submits again.
  store.set(`${dir}image.json`, { body: image, mtime: Date.now() });
  store.set(`${dir}index.bin`, { body: index, mtime: Date.now() });
  r = await hostSubmitCommit(v.hostId, body);
  expect(r.status).toBe(200);
  expect((await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`)[0]!.head_commit_id).toBe(c);
  expect(new TextDecoder().decode(store.get(`${dir}image.json`)!.body)).toBe('{"v":1,"c":"stuck"}');
  expect(new TextDecoder().decode(store.get(`${dir}index.bin`)!.body)).toBe('index-stuck');
  // A later pass leaves a landed commit's files alone.
  await runRetention(Date.now(), (async () => 0) as any);
  await settleCommitFilesCleanup();
  expect(store.has(`${dir}image.json`) && store.has(`${dir}index.bin`)).toBe(true);
}, 60_000);

dbTest('a young commit id skips the file check; a storage error on the check is not a refusal', async () => {
  const { hostSubmitCommit } = await import('./hostApi');
  const v = await mountedVolume();
  const image = new TextEncoder().encode('{"v":1,"c":"young"}'), index = new TextEncoder().encode('index-young');
  const mk = (c: string) => ({ volumeId: v.id, mountId: v.mount, commitId: c, baseCommitId: v.head, imageSha: hash(image), indexSha: hash(index), sizeBytes: 1073741824 });
  // Minted just now, no files in storage at all: nothing asks S3, it lands.
  const young = newCommitId();
  headStatus = 403; // any HEAD would fail the submit; none is made
  try {
    const r = await hostSubmitCommit(v.hostId, mk(young));
    expect(r.status).toBe(200);
    expect((await pg`SELECT count(*)::int AS n FROM volume_commits WHERE id = ${young}`)[0]!.n).toBe(1);
  } finally { headStatus = 0; }

  // An old id, and storage that answers 403 to every HEAD: taken as present, not a 500 or a 503.
  const v2 = await mountedVolume();
  const old = oldId();
  headStatus = 403;
  try {
    const r = await hostSubmitCommit(v2.hostId, { ...mk(old), volumeId: v2.id, mountId: v2.mount, baseCommitId: v2.head });
    expect(r.status).toBe(200);
  } finally { headStatus = 0; }
}, 60_000);

dbTest('the reaper puts a commit\'s files straight back when it lands between the pick and the delete', async () => {
  const { __setVolCopyImpl } = await import('./s3');
  const { runRetention, settleCommitFilesCleanup } = await import('./gc');
  const v = await mountedVolume();
  const c = oldId();
  const dir = `it/vol/${v.orgId}/${v.id}/commits/${c}/`;
  const old = Date.now() - 40 * DAY;
  for (const f of ['image.json', 'index.bin']) store.set(`${dir}${f}`, { body: new TextEncoder().encode(`${c}/${f}`), mtime: old });
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, state, lease_expires_at, finished_at)
           VALUES (${newIntentId()}, ${v.id}, ${v.orgId}, ${v.hostId}, ${c}, 'expired', ${new Date(Date.now() - 45 * DAY)}, ${new Date(Date.now() - 45 * DAY)})`;
  // The commit lands as the reaper copies its first file to trash.
  let landed = false;
  __setVolCopyImpl(async (src, dst) => {
    const o = store.get(src);
    if (!o) throw new Error(`no ${src}`);
    store.set(dst, { body: o.body, mtime: Date.now() });
    if (!landed) {
      landed = true;
      await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
               VALUES (${c}, ${v.id}, ${v.orgId}, 2, ${v.head}, true, 'fast', 'system', ${hash('a')}, ${hash('b')}, 1073741824, true)`;
    }
  });
  try {
    await runRetention(Date.now(), (async () => 0) as any);
    await settleCommitFilesCleanup();
  } finally { __setVolCopyImpl(null); }
  expect(landed).toBe(true);
  // Nothing of the landed commit is gone or left in trash.
  for (const f of ['image.json', 'index.bin']) {
    expect(new TextDecoder().decode(store.get(`${dir}${f}`)!.body)).toBe(`${c}/${f}`);
    expect([...store.keys()].some((k) => k.includes('/_trash/') && (k.includes(`${c}/`) && k.endsWith(`/${f}`)))).toBe(false);
  }
}, 60_000);
