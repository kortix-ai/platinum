// The files of a commit that never landed (image.json, index.bin, boottrace.bin)
// are removed once no try of that commit id can still land: no volume_commits
// row, no active intent, none finished within ROW_EOL_DAYS. A landed commit,
// one with an active or a recent intent, and every content-addressed object
// (blocks, map segments, index pages) are left alone.
//
// Real Postgres, the retention pass, an in-process S3.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId, newIntentId } from './paths';

const H = 3_600_000;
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
    await pg`DELETE FROM volume_commit_intents WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`.catch(() => {});
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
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
  const seed = (c: string, ageDays = 20) => { for (const f of FILES) store.set(`${dir(c)}${f}`, { body: new TextEncoder().encode(`${c}/${f}`), mtime: Date.now() - ageDays * DAY }); };
  const has = (c: string) => FILES.map((f) => store.has(`${dir(c)}${f}`));
  const intent = (c: string, state: string, finishedDaysAgo: number | null) => pg`
    INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, state, lease_expires_at, finished_at)
    VALUES (${newIntentId()}, ${vol}, ${orgId}, 'host_x', ${c}, ${state}, ${new Date(Date.now() + 3600_000)},
            ${finishedDaysAgo === null ? null : new Date(Date.now() - finishedDaysAgo * DAY)})`;

  const [dead, deadTwice, landed, active, recent, retried, young, stuck] = Array.from({ length: 8 }, () => newCommitId());
  for (const c of [dead, deadTwice, landed, active, recent, retried]) seed(c);
  seed(young, 1); // a try re-put it yesterday
  seed(stuck, 40);
  await intent(dead, 'released', 45);
  await intent(deadTwice, 'expired', 60);
  await intent(deadTwice, 'released', 40);
  await intent(landed, 'done', 45);
  await intent(active, 'active', null);
  await intent(recent, 'expired', 5);
  await intent(retried, 'released', 45);
  await intent(retried, 'expired', 2);
  await intent(young, 'expired', 45);
  await intent(stuck, 'expired', 45);
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, created_at)
           VALUES (${landed}, ${vol}, ${orgId}, 1, NULL, true, 'fast', 'system', ${sha('img')}, ${sha('idx')}, 1073741824, true, ${at})`;
  await pg`UPDATE volumes SET head_commit_id = ${landed} WHERE id = ${vol}`;

  // The mount stuck on `stuck` begins its commit again, as its retry does:
  // the intent is open again before the reaper looks.
  const { beginIntent } = await import('./commits');
  await beginIntent({ volumeId: vol, orgId, hostId: 'host_x', commitId: stuck });
  const [reopened] = await pg`SELECT state, finished_at FROM volume_commit_intents WHERE commit_id = ${stuck}`;
  expect(reopened!.state).toBe('active');
  expect(reopened!.finished_at).toBeNull();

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

  const { runRetention } = await import('./gc');
  await runRetention(Date.now(), (async () => 0) as any);

  // Moved, not deleted: the bytes are in today's trash.
  for (const c of [dead, deadTwice]) {
    expect(has(c)).toEqual([false, false, false]);
    for (const f of FILES) expect(new TextDecoder().decode(store.get(trash(today, c, f))!.body)).toBe(`${c}/${f}`);
  }
  // Untouched: landed, active, recent, re-begun, young files, the reopened stuck retry.
  for (const c of [landed, active, recent, retried, young, stuck]) expect(has(c)).toEqual([true, true, true]);
  for (const c of [landed, active, recent, retried, young, stuck]) for (const f of FILES) expect(store.has(trash(today, c, f))).toBe(false);
  for (const k of shared) expect(store.has(k)).toBe(true);
  const left = (await pg`SELECT commit_id FROM volume_commit_intents WHERE org_id = ${orgId}` as any[]).map((r) => r.commit_id);
  expect(left.sort()).toEqual([active, recent, retried, retried, young, stuck].sort());
  // Old trash: purged for a commit that never landed, put back for one that did; a young entry stays.
  expect(store.has(trash(daysAgoDay(9), gone, 'image.json'))).toBe(false);
  expect(store.has(trash(daysAgoDay(9), lateLanded, 'image.json'))).toBe(false);
  expect(new TextDecoder().decode(store.get(`${dir(lateLanded)}image.json`)!.body)).toBe('late');
  expect(store.has(trash(daysAgoDay(2), gone, 'index.bin'))).toBe(true);

  // A second pass changes nothing more.
  await runRetention(Date.now(), (async () => 0) as any);
  for (const c of [landed, active, recent, retried, young, stuck]) expect(has(c)).toEqual([true, true, true]);
}, 60_000);
