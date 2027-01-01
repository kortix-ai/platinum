// The S3 tier: several hosts, each with its own disk and SQLite, one bucket
// (an in-process fake, ./fake-s3.ts). Host A saves, host B restores through
// the S3 index; a host that loses its disk restores from S3; uploads back off
// and resume; local LRU, checksums, tenancy, the S3 sweep, and with no
// PT_RUNNER_CACHE_S3_* nothing changes.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { S3Tier, s3ConfigFromEnv } from '../src/s3.ts';
import type { RunnerCacheConfig } from '../src/server.ts';
import { Store, type Entry } from '../src/store.ts';
import { FakeS3 } from './fake-s3.ts';
import {
  OTHER_ORG, ORG, OTHER_REPO, REPO, VM_MAIN, acPush, binding, bytes, mintToken, rand, restore, save, sha, startStack, text, tmp, twirp, type Stack,
} from './helpers.ts';

let s3: FakeS3;
let token = '';
const stacks: Stack[] = [];

beforeAll(async () => {
  s3 = new FakeS3();
  token = await mintToken({ ac: acPush('main') });
});
afterAll(() => s3.stop());
beforeEach(() => { s3.objects.clear(); s3.requests = []; s3.down = false; s3.failWrites = 0; });
afterEach(async () => { for (const s of stacks.splice(0)) await s.stop(); });

const FAST = { pollMs: 50, backoffBaseMs: 20, backoffMaxMs: 200, indexListMinMs: 0 };

async function host(o: { cache?: Partial<RunnerCacheConfig>; dir?: string; prefix?: string } = {}) {
  const s = await startStack({
    dir: o.dir,
    store: { s3: new S3Tier(s3.config(o.prefix)) },
    cache: { ...o.cache, replication: { ...FAST, ...o.cache?.replication } },
  });
  stacks.push(s);
  return s;
}

const rowOf = (s: Stack, key: string) => (s.rc.store.db.query(`SELECT * FROM entries WHERE key = ?`).get(key) as Entry | null) ?? null;
const blobObjects = (e: Pick<Entry, 'blob_id'>) => s3.keys().filter(k => k.endsWith(`${e.blob_id}.bin`));
const indexObjects = (e: Pick<Entry, 'blob_id'>) => s3.keys().filter(k => k.endsWith(`${e.blob_id}.json`));
const blobGets = (e: Pick<Entry, 'blob_id'>) => s3.requests.filter(r => r.startsWith('GET ') && r.includes(`${e.blob_id}.bin`)).length;

describe('several hosts, one bucket', () => {
  test('host A saves; host B finds it in the S3 index, fills it once and keeps a local copy', async () => {
    const a = await host(), b = await host();
    const data = rand(11 * 1024 * 1024 + 123);   // three 5 MiB parts in S3
    expect((await save(a.url, { token, vm: VM_MAIN, key: 'deps-1', data, blockSize: 4 * 1024 * 1024, sdk: true })).ok).toBe(true);
    await a.rc.replicator!.drain();
    const e = rowOf(a, 'deps-1')!;
    expect(e.sha256).toBe(sha(data));
    expect(e.s3_at).toBeGreaterThan(0);
    expect(blobObjects(e)).toEqual([`rc/blobs/${ORG}/${REPO}/${e.blob_id}.bin`]);
    expect(indexObjects(e)).toHaveLength(1);
    expect(s3.requests.some(r => r.includes('uploads'))).toBe(true);   // multipart

    const r = await restore(b.url, { token, vm: VM_MAIN, key: 'deps-1' });
    expect(r!.matchedKey).toBe('deps-1');
    expect(sha(r!.data)).toBe(sha(data));
    expect(existsSync(b.rc.store.blobPath(e))).toBe(true);
    expect(blobGets(e)).toBe(1);
    // From B's disk now: no second S3 read.
    expect(sha((await restore(b.url, { token, vm: VM_MAIN, key: 'deps-1' }))!.data)).toBe(sha(data));
    expect(blobGets(e)).toBe(1);
    expect(b.rc.metrics.get('s3_fills_total')).toBe(1);
    expect(b.rc.metrics.get('s3_index_imported_total')).toBe(1);
  });

  test('restore keys match across hosts: the newest entry of the prefix wins', async () => {
    const a = await host(), b = await host();
    await save(a.url, { token, vm: VM_MAIN, key: 'npm-Linux-aaa', data: bytes('old') });
    await Bun.sleep(5);
    await save(a.url, { token, vm: VM_MAIN, key: 'npm-Linux-bbb', data: bytes('new') });
    await a.rc.replicator!.drain();
    const r = await restore(b.url, { token, vm: VM_MAIN, key: 'npm-Linux-ccc', restoreKeys: ['npm-Linux-'] });
    expect(r!.matchedKey).toBe('npm-Linux-bbb');
    expect(text(r!.data)).toBe('new');
  });

  test('a host that lost its disk restores from S3', async () => {
    const a = await host();
    const data = rand(50_000);
    await save(a.url, { token, vm: VM_MAIN, key: 'durable', data });
    await a.rc.replicator!.drain();
    await a.stop();
    stacks.splice(stacks.indexOf(a), 1);
    const fresh = await host();   // a new disk, an empty SQLite
    expect(sha((await restore(fresh.url, { token, vm: VM_MAIN, key: 'durable' }))!.data)).toBe(sha(data));
  });

  test('parallel ranged downloads on a local miss share one S3 read', async () => {
    const a = await host(), b = await host();
    const data = rand(6 * 1024 * 1024);
    await save(a.url, { token, vm: VM_MAIN, key: 'ranged', data });
    await a.rc.replicator!.drain();
    const g = await twirp(b.url, 'GetCacheEntryDownloadURL', { key: 'ranged', restoreKeys: [], version: 'v1' }, { token, vm: VM_MAIN });
    expect(g.ok).toBe(true);
    const seg = 1024 * 1024;
    const parts = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const r = await fetch(g.signedDownloadUrl, { headers: { 'x-test-vm': VM_MAIN, range: `bytes=${i * seg}-${(i + 1) * seg - 1}` } });
      expect(r.status).toBe(206);
      return new Uint8Array(await r.arrayBuffer());
    }));
    const joined = new Uint8Array(data.length);
    parts.forEach((p, i) => joined.set(p, i * seg));
    expect(sha(joined)).toBe(sha(data));
    expect(blobGets(rowOf(a, 'ranged')!)).toBe(1);
  });

  test('before its upload lands an entry is a hit on its own host and a miss elsewhere', async () => {
    const a = await host(), b = await host();
    s3.down = true;
    expect((await save(a.url, { token, vm: VM_MAIN, key: 'fresh', data: bytes('only on a') })).ok).toBe(true);
    expect(await restore(b.url, { token, vm: VM_MAIN, key: 'fresh' })).toBeNull();
    expect(text((await restore(a.url, { token, vm: VM_MAIN, key: 'fresh' }))!.data)).toBe('only on a');
    expect(a.rc.replicator!.pending().entries).toBe(1);
    expect(await (await fetch(`${a.url}/metrics`, { headers: { 'x-test-vm': '127.0.0.1' } })).text()).toContain('runner_cache_s3_pending_entries 1');
    s3.down = false;
    await a.rc.replicator!.drain();
    expect(text((await restore(b.url, { token, vm: VM_MAIN, key: 'fresh' }))!.data)).toBe('only on a');
  });

  test('another org running the same repository never sees the entry; nor does another repository', async () => {
    const a = await host(), b = await host();
    await save(a.url, { token, vm: VM_MAIN, key: 'secret', data: bytes('org a only') });
    await a.rc.replicator!.drain();
    b.bindings.set('10.42.0.20', binding({ orgId: OTHER_ORG }));
    b.bindings.set('10.42.0.21', binding({ repoId: OTHER_REPO, headRepoId: OTHER_REPO }));
    const otherRepoToken = await mintToken({ ac: acPush('main'), repoId: OTHER_REPO });
    expect(await restore(b.url, { token, vm: '10.42.0.20', key: 'secret' })).toBeNull();
    expect(await restore(b.url, { token: otherRepoToken, vm: '10.42.0.21', key: 'secret' })).toBeNull();
    expect(b.rc.store.db.query('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 0 });
  });
});

describe('uploads', () => {
  test('a failed upload backs off and retries until it lands; a wiped disk then restores from S3', async () => {
    const a = await host();
    s3.failWrites = 12;   // more than Bun's own retries of one request
    await save(a.url, { token, vm: VM_MAIN, key: 'flaky', data: bytes('eventually') });
    for (let i = 0; i < 200 && !rowOf(a, 'flaky')!.s3_at; i++) await Bun.sleep(25);
    expect(rowOf(a, 'flaky')!.s3_at).toBeGreaterThan(0);
    expect(a.rc.metrics.get('s3_upload_failures_total')).toBeGreaterThan(0);
    const data = rand(50_000);
    await save(a.url, { token, vm: VM_MAIN, key: 'disk', data });
    await a.rc.replicator!.drain();
    rmSync(join(a.dir, 'blobs'), { recursive: true, force: true });
    expect(sha((await restore(a.url, { token, vm: VM_MAIN, key: 'disk' }))!.data)).toBe(sha(data));
  });

  test('an entry evicted while its S3 copy is uploading is skipped quietly, not retried as a failure', async () => {
    const a = await host();
    const r = a.rc.replicator!;
    const put = r.s3.put.bind(r.s3);
    // Eviction lands mid-upload: the row and the file go, the read fails with ENOENT.
    r.s3.put = async (path, e) => {
      a.rc.store.db.query('DELETE FROM entries WHERE blob_id = ?').run(e.blob_id);
      rmSync(path, { force: true });
      return put(path, e);
    };
    await save(a.url, { token, vm: VM_MAIN, key: 'gone', data: rand(5000) });
    await r.drain();
    expect(rowOf(a, 'gone')).toBeNull();
    expect(a.rc.metrics.get('s3_upload_failures_total')).toBe(0);
    expect(s3.keys()).toEqual([]);
  });

  test('an existing store upgrades in place when S3 is turned on, and uploads what it already had', async () => {
    const dir = tmp();
    const plain = await startStack({ dir });
    await save(plain.url, { token, vm: VM_MAIN, key: 'legacy', data: bytes('legacy') });
    await plain.halt();
    const a = await host({ dir });
    await a.rc.replicator!.drain();
    expect(rowOf(a, 'legacy')!.sha256).toBe(sha(bytes('legacy')));
    expect(blobObjects(rowOf(a, 'legacy')!)).toHaveLength(1);
    expect(text((await restore(a.url, { token, vm: VM_MAIN, key: 'legacy' }))!.data)).toBe('legacy');
  });
});

describe('local disk', () => {
  test('local LRU evicts only copies already in S3, keeps their entries, and they restore again', async () => {
    const a = await host({ cache: { maxTotalBytes: 5000 } });
    s3.down = true;
    for (const k of ['l1', 'l2', 'l3']) await save(a.url, { token, vm: VM_MAIN, key: k, data: rand(2000) });
    expect((await a.rc.housekeeping()).localEvicted).toBe(0);   // nothing uploaded: nothing may go
    expect(a.rc.store.localBlobs()).toHaveLength(3);
    s3.down = false;
    await a.rc.replicator!.drain();
    const h = await a.rc.housekeeping();
    expect(h.localEvicted).toBe(1);
    expect(h.evicted).toBe(0);   // entries are untouched
    expect(a.rc.store.localBlobs()).toHaveLength(2);
    expect(a.rc.store.db.query('SELECT COUNT(*) AS n FROM entries').get()).toEqual({ n: 3 });
    for (const k of ['l1', 'l2', 'l3']) expect(await restore(a.url, { token, vm: VM_MAIN, key: k })).not.toBeNull();
  });

  test('an entry evicted here by the repository budget stays in S3 for another host', async () => {
    const a = await host({ cache: { repoBudgetBytes: 2500 } }), b = await host();
    await save(a.url, { token, vm: VM_MAIN, key: 'b1', data: rand(1000) });
    await a.rc.replicator!.drain();
    await save(a.url, { token, vm: VM_MAIN, key: 'b2', data: rand(1000) });
    await save(a.url, { token, vm: VM_MAIN, key: 'b3', data: rand(1000) });
    expect(rowOf(a, 'b1')).toBeNull();
    expect(await restore(b.url, { token, vm: VM_MAIN, key: 'b1' })).not.toBeNull();
  });

  test('an S3 fill larger than the local budget still streams in full', async () => {
    const a = await host();
    const b = await host({ cache: { replication: { localMaxBytes: 1 } } });
    await save(a.url, { token, vm: VM_MAIN, key: 'oversize', data: bytes('abcd') });
    await a.rc.replicator!.drain();
    const r = await restore(b.url, { token, vm: VM_MAIN, key: 'oversize' });
    expect(r!.matchedKey).toBe('oversize');
    expect(text(r!.data)).toBe('abcd');
  });

  test('a fill is not evicted by the local LRU before its waiting reader opens it', async () => {
    const a = await host();
    const b = await host({ cache: { replication: { localMaxBytes: 1 } } });
    await save(a.url, { token, vm: VM_MAIN, key: 'oversize-fill', data: bytes('abcd') });
    await a.rc.replicator!.drain();
    await twirp(b.url, 'GetCacheEntryDownloadURL', { key: 'oversize-fill', restoreKeys: [], version: 'v1' }, { token, vm: VM_MAIN });
    const e = rowOf(b, 'oversize-fill')!;
    const fill = b.rc.replicator!.fill(e);
    await fill.waitFor(1);
    await fill.finished;
    await b.rc.replicator!.trimLocal();
    const body = new Uint8Array(await new Response(fill.stream(0, e.size! - 1)).arrayBuffer());
    expect(fill.error).toBeNull();
    expect(text(body)).toBe('abcd');
  });

  test('a corrupt S3 object is caught by the checksum: the restore fails and the entry is dropped everywhere', async () => {
    const a = await host(), b = await host();
    await save(a.url, { token, vm: VM_MAIN, key: 'bad', data: rand(100_000) });
    await a.rc.replicator!.drain();
    const e = rowOf(a, 'bad')!;
    s3.corrupt(blobObjects(e)[0]!);
    const g = await twirp(b.url, 'GetCacheEntryDownloadURL', { key: 'bad', restoreKeys: [], version: 'v1' }, { token, vm: VM_MAIN });
    const ok = await fetch(g.signedDownloadUrl, { headers: { 'x-test-vm': VM_MAIN } })
      .then(async r => r.status === 200 && (await r.arrayBuffer()).byteLength === 100_000, () => false);
    expect(ok).toBe(false);
    for (let i = 0; i < 100 && rowOf(b, 'bad'); i++) await Bun.sleep(10);
    expect(rowOf(b, 'bad')).toBeNull();
    expect(existsSync(b.rc.store.blobPath(e))).toBe(false);
    expect(s3.keys()).toEqual([]);
  });
});

describe('the S3 sweep', () => {
  test('removes entries unused past the retention and blobs with no index object; a hit marks an entry used', async () => {
    const a = await host({ cache: { replication: { retentionMs: 3600_000, touchEveryMs: 0 } } });
    await save(a.url, { token, vm: VM_MAIN, key: 'used', data: bytes('used') });
    await save(a.url, { token, vm: VM_MAIN, key: 'unused', data: bytes('unused') });
    await a.rc.replicator!.drain();
    const used = rowOf(a, 'used')!, unused = rowOf(a, 'unused')!;
    const orphan = `rc/blobs/${ORG}/${REPO}/${'ab'.repeat(16)}.bin`;
    await a.rc.store.s3!.client.write(orphan, 'nobody owns me');
    const twoHoursAgo = Date.now() - 2 * 3600_000;
    for (const o of s3.objects.values()) o.lastModified = twoHoursAgo;
    // A hit re-writes the index object (touchEveryMs 0: every hit).
    expect(await restore(a.url, { token, vm: VM_MAIN, key: 'used' })).not.toBeNull();
    for (let i = 0; i < 100 && s3.objects.get(indexObjects(used)[0]!)!.lastModified === twoHoursAgo; i++) await Bun.sleep(10);
    expect(await a.rc.replicator!.sweep()).toEqual({ expired: 1, orphans: 1 });
    expect(s3.keys().sort()).toEqual([...blobObjects(used), ...indexObjects(used)].sort());
    expect(indexObjects(unused)).toEqual([]);
  });
});

describe('without S3', () => {
  test('no PT_RUNNER_CACHE_S3_*: no S3 tier; some but not all: an error', () => {
    expect(s3ConfigFromEnv({})).toBeNull();
    expect(() => s3ConfigFromEnv({ PT_RUNNER_CACHE_S3_ENDPOINT: 'http://x' })).toThrow(/PT_RUNNER_CACHE_S3_BUCKET/);
    expect(s3ConfigFromEnv({
      PT_RUNNER_CACHE_S3_ENDPOINT: 'http://x', PT_RUNNER_CACHE_S3_BUCKET: 'b', PT_RUNNER_CACHE_S3_ACCESS_KEY: 'k', PT_RUNNER_CACHE_S3_SECRET_KEY: 's',
      PT_RUNNER_CACHE_S3_PREFIX: 'p',
    })).toMatchObject({ endpoint: 'http://x', bucket: 'b', prefix: 'p/' });
  });

  test('the store keeps its schema and has no replicator; housekeeping reports as before', async () => {
    const s = await startStack();
    stacks.push(s);
    expect(s.rc.replicator).toBeNull();
    const cols = (s.rc.store.db.query('PRAGMA table_info(entries)').all() as Array<{ name: string }>).map(c => c.name);
    expect(cols.some(c => c.startsWith('s3_') || c === 'sha256')).toBe(false);
    expect(Object.keys(await s.rc.housekeeping()).sort()).toEqual(['evicted', 'reaped', 'staged']);
    // A blob whose file is gone is still dangling: the row self-heals to a miss.
    await save(s.url, { token, vm: VM_MAIN, key: 'k', data: bytes('x') });
    rmSync(join(s.dir, 'blobs'), { recursive: true, force: true });
    expect(await restore(s.url, { token, vm: VM_MAIN, key: 'k' })).toBeNull();
    expect(new Store({ dir: tmp() }).s3).toBeNull();
  });
});
