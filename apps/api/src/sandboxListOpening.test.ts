import { expect, test } from 'bun:test';
import { createListOpeningStore, LIST_OPENING_REUSE_MS } from './sandboxListOpening';
const org = 'org_list_open';
const req = (query = '?paginated=true&limit=50', method = 'GET', path = '/v1/sandboxes') => new Request('http://local' + path + query, { method });
const scopes = ['sandboxes:read'];
test('dispatch once synchronously, reuse once on the same request only', async () => {
  let n = 0; const rows = [{ id: 'sbx_list', listTotal: 1 }];
  const s = createListOpeningStore(async (o, limit) => { expect(o).toBe(org); expect(limit).toBe(50); n++; return rows; }, () => 0, () => true);
  const r = req(); s.prefetch(r, org, scopes); s.prefetch(r, org, scopes); expect(n).toBe(1);
  expect(await s.consume(req(), org, scopes)).toBeUndefined();
  expect((await s.consume(r, org, scopes))?.rows).toBe(rows);
  expect(await s.consume(r, org, scopes)).toBeUndefined();
});
test('only bounded, unconfined, read-authorized first paginated pages speculate', () => {
  let n = 0; const s = createListOpeningStore(async () => { n++; return []; }, () => 0, () => true);
  for (const q of ['', '?paginated=false', '?paginated=true&limit=201', '?paginated=true&limit=2x', '?paginated=true&limit=0', '?paginated=true&offset=0', '?paginated=true&state=running', '?paginated=true&name=web', '?paginated=true&parent_id=none', '?paginated=true&regions=all', '?paginated=true&org_id=other', '?paginated=true&limit=2&limit=3']) s.prefetch(req(q), org, scopes);
  for (const sc of [[], ['volumes:read'], ['sandbox:sbx_root'], ['*', 'sandbox:sbx_root']]) s.prefetch(req(), org, sc);
  s.prefetch(req(undefined, 'POST'), org, scopes); s.prefetch(req(undefined, 'GET', '/v1/sandboxes/'), org, scopes);
  s.prefetch(req(), '', scopes); s.prefetch(req(), 'org_pool_warm_internal', scopes);
  expect(n).toBe(0);
  s.prefetch(req('?paginated=true&regions=local'), org, ['*']); expect(n).toBe(1);
});
for (const mismatch of ['org', 'scope']) test(`${mismatch} changes discard the opening`, async () => {
  const s = createListOpeningStore(async () => [], () => 0, () => true); const r = req(); s.prefetch(r, org, scopes);
  expect(await s.consume(r, mismatch === 'org' ? 'other' : org, mismatch === 'scope' ? ['*'] : scopes)).toBeUndefined();
  expect(await s.consume(r, org, scopes)).toBeUndefined();
});
test('expiry before or during an answer falls back', async () => {
  let now = 0, resolve!: (r: any[]) => void;
  const s = createListOpeningStore(() => new Promise(r => { resolve = r; }), () => now, () => true);
  const r = req(); s.prefetch(r, org, scopes); now = LIST_OPENING_REUSE_MS;
  expect(await s.consume(r, org, scopes)).toBeUndefined(); resolve([]);
  now = 0; const r2 = req(); s.prefetch(r2, org, scopes); const p = s.consume(r2, org, scopes);
  now = LIST_OPENING_REUSE_MS; resolve([]); expect(await p).toBeUndefined();
});
for (const sync of [false, true]) test(`speculative ${sync ? 'sync' : 'async'} errors stay handled and fall back`, async () => {
  const s = createListOpeningStore(() => { if (sync) throw new Error('projection'); return Promise.reject(new Error('projection')); }, () => 0, () => true);
  const unused = req(); s.prefetch(unused, org, scopes); await Bun.sleep(0);
  const r = req(); s.prefetch(r, org, scopes); expect(await s.consume(r, org, scopes)).toBeUndefined();
});
test('budget refusal never dispatches a query and never changes the handler answer', async () => {
  let n = 0; const s = createListOpeningStore(async () => { n++; return []; }, () => 0, () => false);
  const r = req(); s.prefetch(r, org, scopes); expect(n).toBe(0); expect(await s.consume(r, org, scopes)).toBeUndefined();
});
