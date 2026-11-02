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
let deleteHook: ((key: string) => Promise<void>) | null = null;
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
    if (req.method === 'DELETE') { if (deleteHook) await deleteHook(key); store.delete(key); return new Response(null, { status: 204 }); }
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


const deferred = () => { let r!: () => void; const p = new Promise<void>((res) => { r = res; }); return { p, r }; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ITEM 1: the reaper runs while the background drop is paused mid-commit.
dbTest('probe1: reaper concurrent with a paused drop: hold kept, landed files untouched, unlanded trashed after', async () => {
  const { __setVolCopyImpl } = await import('./s3');
  const { runRetention, settleCommitFilesCleanup } = await import('./gc');
  const v = await mountedVolume();
  const dead = oldId(), landed = oldId(), ancient = oldId();
  const dir = (c: string) => `it/vol/${v.orgId}/${v.id}/commits/${c}/`;
  const old = Date.now() - 70 * DAY;
  for (const c of [dead, landed, ancient]) for (const f of ['image.json', 'index.bin']) store.set(`${dir(c)}${f}`, { body: new TextEncoder().encode(`${c}/${f}`), mtime: old });
  const ins = (c: string, d: number) => pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, state, lease_expires_at, finished_at)
           VALUES (${newIntentId()}, ${v.id}, ${v.orgId}, ${v.hostId}, ${c}, 'expired', ${new Date(Date.now() - d * DAY)}, ${new Date(Date.now() - d * DAY)})`;
  await ins(dead, 45); await ins(landed, 45); await ins(ancient, 65);
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${landed}, ${v.id}, ${v.orgId}, 2, ${v.head}, true, 'fast', 'system', ${hash('a')}, ${hash('b')}, 1073741824, true)`;
  const gate = deferred(); let copies = 0;
  __setVolCopyImpl(async (src, dst) => { copies++; await gate.p; const o = store.get(src); if (!o) throw new Error(`no ${src}`); store.set(dst, { body: o.body, mtime: Date.now() }); });
  try {
    await runRetention(Date.now(), (async () => 0) as any);
    const n = async (c: string) => (await pg`SELECT count(*)::int n FROM volume_commit_intents WHERE commit_id=${c}`)[0]!.n;
    console.log(`[probe1] after reaper (drop paused, copies=${copies}): dead intents=${await n(dead)} landed intents=${await n(landed)} ancient intents=${await n(ancient)}`);
    expect(await n(dead)).toBe(1);   // hold kept while drop is in flight
    expect(await n(landed)).toBe(0); // landed intent reaped
    gate.r();
    await settleCommitFilesCleanup();
  } finally { __setVolCopyImpl(null); }
  const has = (c: string) => ['image.json', 'index.bin'].map((f) => store.has(`${dir(c)}${f}`));
  console.log(`[probe1] after drop: dead=${has(dead)} landed=${has(landed)} ancient(65d)=${has(ancient)}`);
  expect(has(landed)).toEqual([true, true]);
  expect(has(dead)).toEqual([false, false]);
}, 60_000);

// ITEM 2: two overlapping drop passes on one commit that lands mid-way share one trash key.
dbTest('probe2: overlapping drop passes + a landing between them', async () => {
  const { dropUnlandedCommitFiles } = await import('./gc');
  const { sql } = await import('drizzle-orm');
  const v = await mountedVolume();
  const c = oldId();
  const dir = `it/vol/${v.orgId}/${v.id}/commits/${c}/`;
  const live = `${dir}image.json`;
  store.set(live, { body: new TextEncoder().encode('IMG'), mtime: Date.now() - 40 * DAY });
  await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, state, lease_expires_at, finished_at)
           VALUES (${newIntentId()}, ${v.id}, ${v.orgId}, ${v.hostId}, ${c}, 'expired', ${new Date(Date.now() - 45 * DAY)}, ${new Date(Date.now() - 45 * DAY)})`;
  const hold1 = deferred(); const p2PutBackDone = deferred();
  let liveDeletes = 0;
  deleteHook = async (key) => {
    if (key === live) {
      liveDeletes++;
      if (liveDeletes === 1) { await hold1.p; return; }           // pass 1, past its idle check, stalls on the delete
      if (liveDeletes === 2) {                                       // pass 2's delete: then the host re-puts and lands
        setTimeout(async () => {
          store.set(live, { body: new TextEncoder().encode('IMG'), mtime: Date.now() });
          await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
                   VALUES (${c}, ${v.id}, ${v.orgId}, 2, ${v.head}, true, 'fast', 'system', ${hash('a')}, ${hash('b')}, 1073741824, true)`;
        }, 0);
        await wait(300);
      }
    } else if (key.includes('/_trash/') && key.includes(c)) { setTimeout(() => p2PutBackDone.r(), 50); }
  };
  const cutoff = sql`now() - make_interval(days => 30)`;
  try {
    const a = dropUnlandedCommitFiles(cutoff);
    while (liveDeletes < 1) await wait(10);
    const b = dropUnlandedCommitFiles(cutoff);
    await Promise.race([p2PutBackDone.p, wait(10_000)]);
    hold1.r();
    await Promise.all([a, b]);
  } finally { deleteHook = null; }
  const landedRow = (await pg`SELECT count(*)::int n FROM volume_commits WHERE id=${c}`)[0]!.n;
  const trashLeft = [...store.keys()].filter((k) => k.includes('/_trash/') && k.includes(c));
  console.log(`[probe2] landed=${landedRow} live image.json present=${store.has(live)} trash copies=${trashLeft.length}`);
  expect(landedRow).toBe(1);
  expect(store.has(live) || trashLeft.length > 0).toBe(true); // a landed commit's file must survive somewhere
}, 60_000);
