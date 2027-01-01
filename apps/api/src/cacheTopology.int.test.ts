// The depool predicate, against a real Postgres, because the risk here is not
// the arithmetic (cacheTopology.test.ts covers that) but the SQL: an
// `= 'true'` where an `IS DISTINCT FROM 'true'` belongs would drop every node
// in the fleet out of host topology the moment this deploys, and the cache
// tier emptying means every host in the region falling through to object
// storage at once.
//
// Run: DATABASE_URL=postgres://... bun test src/cacheTopology.int.test.ts

import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { eq } from 'drizzle-orm';
import { db } from './db/client';
import { cacheNodes } from './db/schema';
import { cacheNodeMetadataMerge, regionalCacheConfigForHost, resetCacheTopologyForTest } from './cacheTopology';

const pg = intPg(4);
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const made: string[] = [];
const PIN = 'ab'.repeat(32);

const oldGrantKey = process.env.PT_CACHE_GRANT_PRIVATE_KEY;
const oldGrantKid = process.env.PT_CACHE_GRANT_ACTIVE_KID;

beforeAll(() => {
  if (!DB_READY) return;
  process.env.PT_CACHE_GRANT_ACTIVE_KID = 'cache-topology-int';
  process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 77).toString('base64url');
});

afterAll(async () => {
  for (const id of made) await pg`DELETE FROM cache_nodes WHERE id = ${id}`;
  await pg.end();
  if (oldGrantKey === undefined) delete process.env.PT_CACHE_GRANT_PRIVATE_KEY;
  else process.env.PT_CACHE_GRANT_PRIVATE_KEY = oldGrantKey;
  if (oldGrantKid === undefined) delete process.env.PT_CACHE_GRANT_ACTIVE_KID;
  else process.env.PT_CACHE_GRANT_ACTIVE_KID = oldGrantKid;
});

// Every node carries a valid pin unless the case says otherwise: a network node
// without one never reaches a host.
async function node(region: string, metadata: unknown, pin = true): Promise<string> {
  const id = `cache_${uniq('topo')}`.slice(0, 60);
  made.push(id);
  await pg`
    INSERT INTO cache_nodes (id, label, region, endpoint, state, capacity_bytes, used_bytes, weight, last_heartbeat, metadata)
    VALUES (${id}, ${id}, ${region}, ${`https://${id.replace(/_/g, '-')}.example.test`}, 'ready',
            1000000000, 0, 100, now(), ${pg.json((pin ? { spkiPin: PIN, ...(metadata as object) } : metadata) as never)})`;
  return id;
}

async function endpoints(region: string): Promise<string[]> {
  resetCacheTopologyForTest();
  const config = await regionalCacheConfigForHost(`host_${uniq('h')}`, region);
  return config.endpoints.map((e) => e.url).sort();
}

describe('healthyEndpoints depool predicate', () => {
  dbTest('a node with NO depool key at all still routes', async () => {
    // This is the whole fleet on deploy day, plus every agent that predates
    // the flag. `= true` here instead of `IS DISTINCT FROM 'true'` is a
    // region-wide depool.
    const region = uniq('region');
    const bare = await node(region, {});
    const legacy = await node(region, { used_bytes: 5, hit_count: 9 });
    const nullish = await node(region, { topology_depooled: null });
    expect(await endpoints(region)).toHaveLength(3);
    expect(made).toContain(bare);
    expect(made).toContain(legacy);
    expect(made).toContain(nullish);
  });

  dbTest('an explicitly pooled node routes and a depooled one does not', async () => {
    const region = uniq('region');
    const healthy = await node(region, { topology_depooled: false, disk_healthy: true });
    await node(region, { topology_depooled: true, depool_reason: 'disk_unhealthy', disk_healthy: false });
    const urls = await endpoints(region);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain(healthy.replace(/_/g, '-'));
  });

  dbTest('a node reporting an unhealthy disk but not yet depooled STILL routes', async () => {
    // The hysteresis is only real if the query reads the decided flag and not
    // the raw fault field. A node one bad beat in keeps serving.
    const region = uniq('region');
    await node(region, { disk_healthy: false, consecutive_bad_beats: 1, topology_depooled: false });
    expect(await endpoints(region)).toHaveLength(1);
  });

  dbTest('a depooled node leaves topology even while its disk reads healthy', async () => {
    // The reverse: a storage-guard failure depools a node whose disk_healthy
    // is perfectly true, and the query must honour that.
    const region = uniq('region');
    await node(region, { disk_healthy: true, topology_depooled: true, depool_reason: 'storage_guard_error' });
    expect(await endpoints(region)).toHaveLength(0);
  });
});

// PROD 2026-12-26 to 12-30: one beat stored as a JSON string turned a node's
// metadata into an array that grew by an entry per beat, hid its spkiPin, and
// made every host in the region reject the topology, the healthy node included.
describe('a cache node whose metadata is not an object', () => {
  const first = { spkiPin: PIN, storage_kind: 'nvme', object_count: 1 };
  const beat = async (id: string, patch: Record<string, unknown>) => {
    await db.update(cacheNodes).set({ metadata: cacheNodeMetadataMerge(patch) }).where(eq(cacheNodes.id, id));
    const [row] = await pg`SELECT jsonb_typeof(metadata) AS type, metadata FROM cache_nodes WHERE id = ${id}`;
    return row as { type: string; metadata: Record<string, unknown> };
  };

  dbTest('is left out of topology without taking the healthy node with it', async () => {
    const region = uniq('region');
    const healthy = await node(region, {});
    await node(region, [first, JSON.stringify({ object_count: 2 }), { object_count: 3 }], false);
    const urls = await endpoints(region);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain(healthy.replace(/_/g, '-'));
  });

  dbTest('a pin listed twice ships once', async () => {
    const region = uniq('region');
    await node(region, { spkiPin: [PIN, PIN] }, false);
    resetCacheTopologyForTest();
    expect((await regionalCacheConfigForHost('host-int', region)).endpoints.map((e) => e.pin)).toEqual([[PIN]]);
  });

  dbTest('is an object again after one beat, with its pin, and stays one', async () => {
    const region = uniq('region');
    const id = await node(region, [first, JSON.stringify({ object_count: 2 }), { object_count: 3 }], false);
    expect(await beat(id, { object_count: 4 })).toEqual({ type: 'object', metadata: { ...first, object_count: 4 } });
    expect(await beat(id, { object_count: 5 })).toEqual({ type: 'object', metadata: { ...first, object_count: 5 } });
    expect(await endpoints(region)).toHaveLength(1);
  });

  dbTest('a beat on a healthy row merges, and a scalar or an empty array starts over', async () => {
    const region = uniq('region');
    const ok = await node(region, { a: 1, b: 1 });
    expect((await beat(ok, { b: 2 })).metadata).toEqual({ spkiPin: PIN, a: 1, b: 2 });
    for (const bad of ['text', []]) {
      const id = await node(region, bad, false);
      expect(await beat(id, { b: 2 })).toEqual({ type: 'object', metadata: { b: 2 } });
    }
  });
});
