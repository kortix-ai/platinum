import { expect, test } from 'bun:test';
import { createGetOpeningStore, GET_OPENING_REUSE_MS } from './sandboxGetOpening';
const org = 'org_get', id = 'sbx_get';
const row = { id, orgId: org } as any;
const req = (path = `/v1/sandboxes/${id}`, method = 'GET') => new Request('http://local' + path, { method });
test('dispatch once now; consume once for this request only', async () => {
  let n = 0; const store = createGetOpeningStore(async () => { n++; return row; });
  const r = req(); store.prefetch(r, org); store.prefetch(r, org);
  expect(n).toBe(1); expect(await store.consume(req(), org, id)).toBeUndefined();
  expect((await store.consume(r, org, id))?.row).toBe(row);
  expect(await store.consume(r, org, id)).toBeUndefined();
});
test('only exact native GET; no list, children, trailing slash, encoded id or mutation', () => {
  let n = 0; const store = createGetOpeningStore(async () => { n++; return row; });
  for (const path of ['/v1/sandboxes', `/v1/sandboxes/${id}/`, `/v1/sandboxes/${id}/children`, '/v1/sandboxes/sbx_%2f', `/compat/sandboxes/${id}`]) store.prefetch(req(path), org);
  for (const method of ['POST', 'HEAD', 'DELETE']) store.prefetch(req(undefined, method), org);
  store.prefetch(req(), ''); expect(n).toBe(0);
});
for (const mismatch of ['org', 'id']) test(`${mismatch} mismatch discards permanently`, async () => {
  const store = createGetOpeningStore(async () => row), r = req(); store.prefetch(r, org);
  expect(await store.consume(r, mismatch === 'org' ? 'other' : org, mismatch === 'id' ? 'other' : id)).toBeUndefined();
  expect(await store.consume(r, org, id)).toBeUndefined();
});
test('expiry before and during pending reply falls back', async () => {
  let now = 0, release!: (r: any) => void;
  const store = createGetOpeningStore(() => new Promise(r => { release = r; }), () => now);
  const first = req(); store.prefetch(first, org); now = GET_OPENING_REUSE_MS;
  expect(await store.consume(first, org, id)).toBeUndefined(); release(row);
  now = 0; const second = req(); store.prefetch(second, org); const p = store.consume(second, org, id);
  now = GET_OPENING_REUSE_MS; release(row); expect(await p).toBeUndefined();
});
test('missing row is an answer, not a cache miss', async () => {
  const store = createGetOpeningStore(async () => undefined), r = req(); store.prefetch(r, org);
  expect(await store.consume(r, org, id)).toEqual({ row: undefined });
});
for (const sync of [false, true]) test(`unused ${sync ? 'sync' : 'async'} error cannot override auth refusal`, async () => {
  const error = new Error('get load failed');
  const store = createGetOpeningStore(() => { if (sync) throw error; return Promise.reject(error); });
  store.prefetch(req(), org); await Bun.sleep(0);
  const r = req(); store.prefetch(r, org); await expect(store.consume(r, org, id)).rejects.toBe(error);
  expect(await store.consume(r, org, id)).toBeUndefined();
});
