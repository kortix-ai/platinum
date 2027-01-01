import { expect, test } from 'bun:test';
import { createStartOpeningStore as createStore, START_OPENING_REUSE_MS } from './sandboxStartOpening';
const createStartOpeningStore = (read: Parameters<typeof createStore>[0], now?: () => number, threshold?: () => number, credit = async () => null) => createStore(read, now, threshold, credit);
const id = 'sbx_open_test', org = 'org_open';
const request = (path = `/v1/sandboxes/${id}/start`, method = 'POST') => new Request('http://local' + path, { method });
const row = { id, orgId: org } as any;
test('dispatch now once, reuse once, and never share between requests', async () => {
  let n = 0; const s = createStartOpeningStore(async () => { n++; return row; });
  const r = request(); s.prefetch(r, org); s.prefetch(r, org); expect(n).toBe(1);
  expect(await s.consume(request(), org, id)).toBeUndefined();
  expect((await s.consume(r, org, id))?.row).toEqual(row);
  expect(await s.consume(r, org, id)).toBeUndefined(); expect(n).toBe(1);
});
test('exact native POST path only, no encoded segment, suffix, compat or GET', async () => {
  let n = 0; const s = createStartOpeningStore(async () => { n++; return row; });
  for (const path of [`/v1/sandboxes/${id}/start/`, `/v1/sandboxes/${id}/start/extra`, '/v1/sandboxes/sbx_%2f/start', `/compat/sandboxes/${id}/start`]) s.prefetch(request(path), org);
  s.prefetch(request(undefined, 'GET'), org); s.prefetch(request(), ''); expect(n).toBe(0);
});
for (const mismatch of ['org', 'id'] as const) test(`${mismatch} mismatch consumes and discards`, async () => {
  const s = createStartOpeningStore(async () => row); const r = request(); s.prefetch(r, org);
  expect(await s.consume(r, mismatch === 'org' ? 'other' : org, mismatch === 'id' ? 'other' : id)).toBeUndefined();
  expect(await s.consume(r, org, id)).toBeUndefined();
});
test('expiry before consume and expiry while reply is pending both discard', async () => {
  let now = 0, n = 0; let release!: (r: any) => void;
  const s = createStartOpeningStore(() => { n++; return new Promise(r => { release = r; }); }, () => now);
  const r = request(); s.prefetch(r, org); now = START_OPENING_REUSE_MS;
  expect(await s.consume(r, org, id)).toBeUndefined(); release(row);
  now = 0; const r2 = request(); s.prefetch(r2, org); const pending = s.consume(r2, org, id);
  now = START_OPENING_REUSE_MS; release(row); expect(await pending).toBeUndefined(); expect(n).toBe(2);
});
test('threshold changes before or during reply prevent reuse', async () => {
  let threshold = 100; let release!: (r: any) => void;
  const s = createStartOpeningStore(() => new Promise(r => { release = r; }), () => 0, () => threshold);
  const r = request(); s.prefetch(r, org); threshold = 200; expect(await s.consume(r, org, id)).toBeUndefined(); release(row);
  const r2 = request(); s.prefetch(r2, org); const p = s.consume(r2, org, id); threshold = 300; release(row); expect(await p).toBeUndefined();
});
test('missing row is a reusable answer, not a cache miss', async () => {
  const s = createStartOpeningStore(async () => undefined); const r = request(); s.prefetch(r, org);
  const hit = await s.consume(r, org, id); expect(hit).toBeDefined(); expect(hit?.row).toBeUndefined();
});
for (const synchronous of [false, true]) test(`captures ${synchronous ? 'synchronous' : 'async'} load error until authorized consumption`, async () => {
  const error = new Error('opening failed');
  const s = createStartOpeningStore((() => { if (synchronous) throw error; return Promise.reject(error); }) as any);
  const discarded = request(); s.prefetch(discarded, org); await Bun.sleep(0);
  const consumed = request(); s.prefetch(consumed, org);
  await expect(s.consume(consumed, org, id)).rejects.toBe(error);
  expect(await s.consume(consumed, org, id)).toBeUndefined();
});

test('row and credit dispatch together once, but only consume credit at its original gate', async () => {
  let rows = 0, credits = 0, time = 100;
  let release!: (reason: any) => void;
  const store = createStore(async () => { rows++; return row; }, () => time, () => 10,
    () => { credits++; return new Promise(r => { release = r; }); });
  const r = request(); store.prefetch(r, org); store.prefetch(r, org);
  expect([rows, credits]).toEqual([1, 1]);
  const hit = await store.consume(r, org, id); expect(hit?.row).toBe(row); expect(hit?.creditAsked).toBe(100);
  release('insufficient_credits'); expect(await hit!.credit()).toBe('insufficient_credits');
  expect(await store.consume(r, org, id)).toBeUndefined();
});
for (const sync of [false, true]) test(`unused credit ${sync ? 'sync' : 'async'} rejection never overrides row/refusal`, async () => {
  const error = new Error('credit failed');
  const store = createStore(async () => undefined, () => 0, () => 1, () => { if (sync) throw error; return Promise.reject(error); });
  const r = request(); store.prefetch(r, org); await Bun.sleep(0);
  const hit = await store.consume(r, org, id); expect(hit?.row).toBeUndefined();
  await expect(hit!.credit()).rejects.toBe(error);
});
test('row failure has precedence even when credit also fails', async () => {
  const store = createStore(async () => { throw new Error('row first'); }, () => 0, () => 1,
    async () => { throw new Error('unused credit'); });
  const r = request(); store.prefetch(r, org); await Bun.sleep(0);
  await expect(store.consume(r, org, id)).rejects.toThrow('row first');
});
test('POST /:id/resume opens the same wave only for an org whose resume /start serves (flags.resume_via_start)', async () => {
  let n = 0; const on = new Set(['org_on']);
  const s = createStore(async () => { n++; return row; }, undefined, undefined, async () => null, (o) => on.has(o));
  const off = request(`/v1/sandboxes/${id}/resume`); s.prefetch(off, 'org_off'); expect(n).toBe(0);
  const r = request(`/v1/sandboxes/${id}/resume`); s.prefetch(r, 'org_on'); expect(n).toBe(1);
  expect((await s.consume(r, 'org_on', id))?.row).toEqual(row);
  for (const path of [`/v1/sandboxes/${id}/resume/`, `/v1/sandboxes/${id}/resumex`, `/compat/sandboxes/${id}/resume`]) s.prefetch(request(path), 'org_on');
  s.prefetch(request(`/v1/sandboxes/${id}/resume`, 'GET'), 'org_on'); expect(n).toBe(1);
  // /start never asks the resume setting.
  const st = createStore(async () => { n++; return row; }, undefined, undefined, async () => null, () => { throw new Error('asked'); });
  st.prefetch(request(), 'org_off'); expect(n).toBe(2);
});
