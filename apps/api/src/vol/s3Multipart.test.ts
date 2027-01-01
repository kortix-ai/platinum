// The multipart staging store against an in-memory object store that pages as
// S3 may: fewer keys a page than asked (here one), so the 1000-page bound of a
// listing is reached at 1000 keys instead of a million.
import { beforeEach, expect, mock, test } from 'bun:test';

class FakeStore {
  objects = new Map<string, Uint8Array>();
  constructor(readonly perPage: number) {}
  async list(o: { prefix: string; delimiter?: string; continuationToken?: string; maxKeys: number }) {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(o.prefix)).sort();
    const max = Math.min(o.maxKeys, this.perPage);
    const contents: Array<{ key: string; size: number }> = [], commonPrefixes: Array<{ prefix: string }> = [];
    let i = o.continuationToken ? Number(o.continuationToken) : 0;
    while (i < keys.length && contents.length + commonPrefixes.length < max) {
      const rest = keys[i]!.slice(o.prefix.length);
      const j = o.delimiter ? rest.indexOf(o.delimiter) : -1;
      if (j < 0) { const key = keys[i++]!; contents.push({ key, size: this.objects.get(key)!.byteLength }); continue; }
      const p = o.prefix + rest.slice(0, j + 1);
      commonPrefixes.push({ prefix: p });
      while (i < keys.length && keys[i]!.startsWith(p)) i++;
    }
    return { contents, commonPrefixes, isTruncated: i < keys.length, nextContinuationToken: i < keys.length ? String(i) : undefined };
  }
  async delete(k: string) { this.objects.delete(k); }
  async write(k: string, data: string | Response) {
    this.objects.set(k, typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(await data.arrayBuffer()));
  }
  file(k: string) {
    const o = this.objects;
    return {
      async exists() { return o.has(k); },
      async json() { const v = o.get(k); if (!v) throw Object.assign(new Error('NoSuchKey'), { code: 'NoSuchKey' }); return JSON.parse(new TextDecoder().decode(v)); },
      stream() { return new Response(o.get(k) ?? new Uint8Array()).body!; },
    };
  }
}

let store = new FakeStore(1);
mock.module('../s3', () => ({
  s3Cfg: () => ({ bucket: 'test', prefix: '', endpoint: 'http://127.0.0.1:9', access: 'a', secret: 's', region: 'r' }),
  makeClient: () => store,
}));
const mp = await import('./s3Multipart');

const idAt = (ms: number, n: number) => ms.toString(36).padStart(9, '0') + n.toString(16).padStart(32, '0');

beforeEach(() => { store = new FakeStore(1); });

test('the expiry sweep reaches an expired upload past the first 1000 pages of staged keys', async () => {
  const now = Date.now();
  // 1,200 keys of uploads still live, all sorting before the expired one.
  for (let v = 0; v < 3; v++) {
    const dir = `s3-multipart/org_a/vol_${v}/${idAt(now - 60_000, v)}/`;
    await store.write(`${dir}meta.json`, '{}');
    for (let p = 1; p < 400; p++) await store.write(`${dir}parts/${String(p).padStart(5, '0')}.bin`, 'x');
  }
  const stale = `s3-multipart/org_b/vol_0/${idAt(now - mp.UPLOAD_TTL_MS - 60_000, 1)}/`;
  for (const k of ['meta.json', 'parts/00001.bin', 'parts/00001.json']) await store.write(`${stale}${k}`, '{}');
  const live = store.objects.size - 3;
  expect(live).toBe(1200);

  expect(await mp.sweepExpiredUploads(now)).toBe(1);
  expect([...store.objects.keys()].filter((k) => k.startsWith(stale))).toEqual([]);
  expect(store.objects.size).toBe(live);   // nothing live touched
});

test('a staged part is counted as it streams: past its cap the write fails and no part is recorded', async () => {
  const body = (n: number) => new ReadableStream<Uint8Array>({
    start(c) { for (let i = 0; i < n; i += 1000) c.enqueue(new Uint8Array(Math.min(1000, n - i))); c.close(); },
  });
  const id = idAt(Date.now(), 7);
  // Before: no cap, however many bytes the stream held.
  const err = await mp.putPart('org_a', 'vol_a', id, 1, body(5001), 5000).then(() => null, (e) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.name).toBe('PartTooLarge');
  expect([...store.objects.keys()].filter((k) => k.includes('/parts/'))).toEqual([]);
  const ok = await mp.putPart('org_a', 'vol_a', id, 2, body(5000), 5000);
  expect(ok.size).toBe(5000);
  expect([...store.objects.keys()].filter((k) => k.includes('/parts/')).length).toBe(2);
});

test('a completion reads the bytes of the part revision whose ETag it selected', async () => {
  const id = idAt(Date.now(), 9);
  const bytes = (s: string) => new Response(s).body!;
  const text = async (s: ReadableStream<Uint8Array>) => new TextDecoder().decode(new Uint8Array(await new Response(s).arrayBuffer()));
  const a = await mp.putPart('org_a', 'vol_a', id, 1, bytes('AAAA'), 100);
  // A replacement whose sidecar write fails: the part is still A, and A's bytes are A's.
  const write = store.write.bind(store);
  store.write = async (k: string, d: string | Response) => {
    if (k.endsWith('.json')) throw new Error('store unavailable');
    return write(k, d);
  };
  await expect(mp.putPart('org_a', 'vol_a', id, 1, bytes('BBBB'), 100)).rejects.toThrow();
  store.write = write;
  const [p] = await mp.partInfos('org_a', 'vol_a', id);
  expect(p!.etag).toBe(a.etag);
  expect(await text(mp.partStream('org_a', 'vol_a', id, p!))).toBe('AAAA');
  // A replacement that lands while a completion holds A's sidecar: never C's bytes under A's ETag.
  await mp.putPart('org_a', 'vol_a', id, 1, bytes('CCCC'), 100);
  expect(await text(mp.partStream('org_a', 'vol_a', id, p!))).not.toBe('CCCC');
  const [q] = await mp.partInfos('org_a', 'vol_a', id);
  expect(await text(mp.partStream('org_a', 'vol_a', id, q!))).toBe('CCCC');
  // No revision is left behind but the current one.
  expect([...store.objects.keys()].filter((k) => k.includes('/parts/')).length).toBe(2);
});

test('parts that arrive together share one listing of the volume\'s staging folder', async () => {
  const id = idAt(Date.now(), 11);
  for (let n = 1; n <= 3; n++) await store.write(`s3-multipart/org_c/vol_c/${id}/parts/${String(n).padStart(5, '0')}.ab.bin`, 'x'.repeat(100));
  const before = mp.__stagedListingsForTests();
  const all = await Promise.all(Array.from({ length: 16 }, () => mp.stagedBytes('org_c', 'vol_c')));
  expect(mp.__stagedListingsForTests() - before).toBe(1);
  for (const s of all) expect(s.total).toBe(300);
  expect(mp.uploadStaged(all[0]!, id, 2)).toBe(200);
});

test('a dropped upload\'s parts are not counted after the drop, even when a part\'s check listed them during it', async () => {
  const id = idAt(Date.now(), 12);
  for (let n = 1; n <= 3; n++) await mp.putPart('org_d', 'vol_d', id, n, new Response('y'.repeat(100)).body!, 1000);
  expect((await mp.stagedBytes('org_d', 'vol_d')).total).toBe(300);
  const del = store.delete.bind(store);
  let checked = false;
  store.delete = async (k: string) => {
    // Another request's part check, between the drop's listing and its deletes.
    if (!checked && k.includes('/parts/')) { checked = true; expect((await mp.stagedBytes('org_d', 'vol_d')).total).toBeGreaterThan(0); }
    return del(k);
  };
  await mp.dropUpload('org_d', 'vol_d', id);
  store.delete = del;
  expect(checked).toBe(true);
  expect((await mp.stagedBytes('org_d', 'vol_d')).total).toBe(0);
});

test('multipart cleanup verifies an ambiguous delete before dropping upload metadata', async () => {
  const id = idAt(Date.now(), 31);
  const dir = `s3-multipart/org_d/vol_d/${id}/`;
  const meta = dir + 'meta.json', part = dir + 'parts/00001.bin';
  await store.write(meta, '{}');
  await store.write(part, 'contents');
  let applied = false;
  store.delete = async (key) => {
    if (applied) store.objects.delete(key);
    throw Object.assign(new Error('lost delete reply'), { code: 'ConnectionClosed' });
  };
  await expect(mp.dropUpload('org_d', 'vol_d', id)).rejects.toThrow('lost delete reply');
  expect(store.objects.has(meta)).toBe(true);
  applied = true;
  await mp.dropUpload('org_d', 'vol_d', id);
  expect(store.objects.size).toBe(0);
});

test('a new upload counts the open ones from one listing: no meta is read, an expired one is dropped, the cap holds', async () => {
  store = new FakeStore(1000);
  const now = Date.now();
  const dir = (id: string) => `s3-multipart/org/vol/${id}/`;
  for (let i = 0; i < mp.MAX_UPLOADS_PER_VOLUME - 1; i++) await store.write(`${dir(idAt(now - 60_000, i))}meta.json`, JSON.stringify({ key: `k${i}`, created: now }));
  const stale = dir(idAt(now - mp.UPLOAD_TTL_MS - 60_000, 7));
  for (const k of ['meta.json', 'parts/00001.bin']) await store.write(`${stale}${k}`, '{}');
  // Another volume's uploads are not this one's.
  await store.write(`s3-multipart/org/vol2/${idAt(now, 1)}/meta.json`, '{}');
  let reads = 0;
  const file = store.file.bind(store);
  store.file = (k: string) => { const f = file(k); return { ...f, json: () => { reads++; return f.json(); } }; };
  // Before: one read an open upload, one after another (99 here).
  const id = await mp.createUpload('org', 'vol', 'new', { contentType: 'image/png' });
  expect(reads).toBe(0);
  expect([...store.objects.keys()].some((k) => k.startsWith(stale))).toBe(false);
  expect(await mp.createUpload('org', 'vol', 'one too many')).toBeNull();
  expect(reads).toBe(0);
  // A listing of them still names each key, oldest first.
  const ups = await mp.openUploads('org', 'vol');
  expect([ups.length, ups.at(-1)!.id, ups.at(-1)!.meta!.key]).toEqual([mp.MAX_UPLOADS_PER_VOLUME, id!, 'new']);
  expect(ups.map((u) => u.id)).toEqual(ups.map((u) => u.id).toSorted());
});
