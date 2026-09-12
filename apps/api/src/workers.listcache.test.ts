// THE LIST CACHE CACHES. workers.int.test.ts claims the cache is DROPPED after a
// deploy; nothing claimed it is USED — a cache that never hits would bring the
// Workers page back to the 3-5 s it took before (#856) with every test green.
// A counting fake client, no bucket, no database.
import { test, expect } from 'bun:test';
import { listWorkers, forgetWorkerList } from './api/workers';

function fakeClient(opts: { fail?: boolean } = {}) {
  const calls = { list: 0, reads: 0 };
  const client = {
    async list({ prefix }: { prefix: string }) {
      calls.list++;
      if (opts.fail) throw new Error('bucket down');
      return { commonPrefixes: [{ prefix: `${prefix}shop/` }, { prefix: `${prefix}pi-agent/` }] };
    },
    file(key: string) {
      return { text: async () => { calls.reads++; return JSON.stringify({ script_name: key.includes('/shop/') ? 'shop' : 'ptagent', version: '5e515fcb2b5f8958' }); } };
    },
  };
  return { client, calls };
}

test('the second list within the TTL is served from the cache — one object-store LIST, one set of pointer reads', async () => {
  const { client, calls } = fakeClient();
  const a = await listWorkers(client, 'org_cache_a');
  const b = await listWorkers(client, 'org_cache_a');
  expect(a.map((w) => w.name).sort()).toEqual(['pi-agent', 'shop']);
  expect(b).toEqual(a);
  expect(calls.list).toBe(1);
  expect(calls.reads).toBe(2);
});

test('forgetWorkerList drops exactly that org; another org has its own entry', async () => {
  const one = fakeClient(), two = fakeClient();
  await listWorkers(one.client, 'org_cache_b'); await listWorkers(two.client, 'org_cache_c');
  await listWorkers(one.client, 'org_cache_b'); await listWorkers(two.client, 'org_cache_c');
  expect(one.calls.list).toBe(1); expect(two.calls.list).toBe(1);
  forgetWorkerList('org_cache_b');
  await listWorkers(one.client, 'org_cache_b'); await listWorkers(two.client, 'org_cache_c');
  expect(one.calls.list).toBe(2);   // relisted after the drop
  expect(two.calls.list).toBe(1);   // untouched
});

test('a failed listing is not remembered — the next call tries the bucket again', async () => {
  const bad = fakeClient({ fail: true });
  await expect(listWorkers(bad.client, 'org_cache_d')).rejects.toThrow('bucket down');
  await expect(listWorkers(bad.client, 'org_cache_d')).rejects.toThrow('bucket down');
  expect(bad.calls.list).toBe(2);
});
