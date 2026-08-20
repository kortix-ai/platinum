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
import { regionalCacheConfigForHost, resetCacheTopologyForTest } from './cacheTopology';

const pg = intPg(4);
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const made: string[] = [];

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

async function node(region: string, metadata: Record<string, unknown>): Promise<string> {
  const id = `cache_${uniq('topo')}`.slice(0, 60);
  made.push(id);
  await pg`
    INSERT INTO cache_nodes (id, label, region, endpoint, state, capacity_bytes, used_bytes, weight, last_heartbeat, metadata)
    VALUES (${id}, ${id}, ${region}, ${`https://${id.replace(/_/g, '-')}.example.test`}, 'ready',
            1000000000, 0, 100, now(), ${pg.json(metadata as never)})`;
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
