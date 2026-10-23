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

test('worker enumeration follows native continuation tokens in order and bounds pointer reads', async () => {
  const org = 'org_cache_pages';
  const prefix = `orgs/${org}/workers/`;
  const names = Array.from({ length: 73 }, (_, i) => `worker-${String(i).padStart(3, '0')}`);
  const calls: { prefix: string; delimiter: string; maxKeys: number; continuationToken?: string }[] = [];
  let inFlight = 0, peak = 0;
  const client = {
    async list(options: typeof calls[number]) {
      calls.push(options);
      const second = options.continuationToken === 'second-page';
      return {
        commonPrefixes: names.slice(second ? 70 : 0, second ? 73 : 70).map(name => ({ prefix: `${prefix}${name}/` })),
        isTruncated: !second,
        nextContinuationToken: second ? undefined : 'second-page',
      };
    },
    file() {
      return { text: async () => {
        peak = Math.max(peak, ++inFlight);
        await Promise.resolve();
        inFlight--;
        return JSON.stringify({ script_name: 'script', version: '0000000000000001' });
      } };
    },
  };
  try {
    const rows = await listWorkers(client, org);
    expect(rows.map(row => row.name)).toEqual(names);
    expect(calls).toEqual([
      { prefix, delimiter: '/', maxKeys: 1000, continuationToken: undefined },
      { prefix, delimiter: '/', maxKeys: 1000, continuationToken: 'second-page' },
    ]);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(32);
    expect(await listWorkers(client, org)).toEqual(rows);
    expect(calls.length).toBe(2);
  } finally { forgetWorkerList(org); }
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
