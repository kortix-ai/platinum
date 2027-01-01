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

test('out-of-order pointer completions preserve every page, metadata identity and the read budget', async () => {
  const org = 'org_cache_pages';
  const prefix = `orgs/${org}/workers/`;
  const names = Array.from({ length: 73 }, (_, i) => `worker-${String(i).padStart(3, '0')}`);
  const pending: (() => void)[] = [];
  let pages = 0, inFlight = 0, peak = 0, settled = false;
  const client = {
    async list({ continuationToken }: { continuationToken?: string }) {
      pages++;
      const second = continuationToken === 'second-page';
      return {
        commonPrefixes: names.slice(second ? 70 : 0, second ? 73 : 70).map(name => ({ prefix: `${prefix}${name}/` })),
        isTruncated: !second,
        nextContinuationToken: second ? undefined : 'second-page',
      };
    },
    file(key: string) {
      const name = key.slice(prefix.length, key.indexOf('/', prefix.length));
      const version = String(Number(name.slice(-3)) + 1).padStart(16, '0');
      return { text: () => new Promise<string>(resolve => {
        peak = Math.max(peak, ++inFlight);
        pending.push(() => {
          inFlight--;
          resolve(JSON.stringify({ script_name: name, version }));
        });
      }) };
    },
  };
  const listing = listWorkers(client, org);
  void listing.then(() => { settled = true; }, () => { settled = true; });
  try {
    for (let turn = 0; !settled && turn < names.length + 2; turn++) {
      await new Promise<void>(resolve => setImmediate(resolve));
      while (pending.length) pending.pop()!();
    }
    expect(settled).toBe(true);
    const rows = await listing;
    expect(rows).toEqual(names.map((name, i) => ({ name, script_name: name, version: String(i + 1).padStart(16, '0') })));
    expect(inFlight).toBe(0);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(32);
    expect(await listWorkers(client, org)).toEqual(rows);
    expect(pages).toBe(2);
  } finally {
    while (pending.length) pending.pop()!();
    forgetWorkerList(org);
  }
});

test('a later-page source failure never returns or caches a partial Worker list', async () => {
  const org = 'org_cache_page_failure';
  let attempts = 0;
  const client = {
    async list({ prefix, continuationToken }: { prefix: string; continuationToken?: string }) {
      if (continuationToken) throw new Error('second page unavailable');
      attempts++;
      return { commonPrefixes: [{ prefix: `${prefix}shop/` }], isTruncated: true, nextContinuationToken: 'second-page' };
    },
    file() { return { text: async () => JSON.stringify({ script_name: 'shop', version: '0000000000000001' }) }; },
  };
  try {
    await expect(listWorkers(client, org)).rejects.toThrow('second page unavailable');
    await expect(listWorkers(client, org)).rejects.toThrow('second page unavailable');
    expect(attempts).toBe(2);
  } finally { forgetWorkerList(org); }
});

test('a truncated source without its continuation token is an error, not a complete Worker list', async () => {
  const org = 'org_cache_missing_token';
  const client = { list: async () => ({ commonPrefixes: [], isTruncated: true }) };
  try {
    await expect(listWorkers(client, org)).rejects.toThrow('truncated without a continuation token');
  } finally { forgetWorkerList(org); }
});

