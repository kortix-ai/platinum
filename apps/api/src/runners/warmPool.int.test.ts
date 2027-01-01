// The warm pool's host room against real Postgres: hostRoom is what each
// host of a pool can still take, by the scheduler's allocation
// ratios, and only on hosts that would take work now.

import { expect, afterAll } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeHost } from '../test/factories';
import { cpuAllocRatio, ramAllocRatio } from '../scheduler';
import { hostRoom } from './warmPool';

const free = async (pool: string, vcpu: number, ramMb: number) =>
  (await hostRoom(pool)).reduce((n, h) => n + Math.floor(Math.min(h.vcpu / vcpu, h.ramMb / ramMb)), 0);

const pg = intPg();
const POOL = `wp-${Math.random().toString(36).slice(2, 10)}`;
const HOSTS: string[] = [];

async function host(cpuAlloc: number, ramAlloc: number, opts: { heartbeatAgo?: number; cordoned?: boolean } = {}) {
  const id = await makeHost(pg, { state: 'ready', lastHeartbeat: new Date(Date.now() - (opts.heartbeatAgo ?? 0)) });
  HOSTS.push(id);
  await pg`UPDATE hosts SET pool = ${POOL}, cpu_total = 16, ram_total_mb = 65536, disk_total_gb = 1000,
                            cpu_allocated = ${cpuAlloc}, ram_allocated_mb = ${ramAlloc}, proxy_reachable = true,
                            metadata = ${pg.json({ cpu_used_pct: 10, ...(opts.cordoned ? { cordoned: 'true' } : {}) })} WHERE id = ${id}`;
  return id;
}

afterAll(async () => {
  if (!DB_READY) return;
  if (HOSTS.length) await pg`DELETE FROM hosts WHERE id IN ${pg(HOSTS)}`;
  await pg.end();
});

dbTest('hostRoom is the room on the pool\'s ready, healthy, fresh hosts only', async () => {
  expect(await free(POOL, 4, 16384)).toBe(0);
  await host(4, 16384);
  const one = Math.max(0, Math.min(Math.floor((16 * cpuAllocRatio() - 4) / 4), Math.floor((65536 * ramAllocRatio() - 16384) / 16384)));
  expect(await free(POOL, 4, 16384)).toBe(one);
  // A host with no heartbeat for a minute, and a cordoned one, take nothing.
  await host(0, 0, { heartbeatAgo: 60_000 });
  await host(0, 0, { cordoned: true });
  expect(await free(POOL, 4, 16384)).toBe(one);
  // A full host adds nothing, and never subtracts.
  await host(64, 1_000_000);
  expect(await free(POOL, 4, 16384)).toBe(one);
});
