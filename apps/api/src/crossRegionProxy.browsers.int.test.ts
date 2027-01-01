// browserRegionRouter's local read against real Postgres: a browser row in this region's table
// keeps the call here, a missing one sends it to discovery. crossRegionProxy.browsers.test.ts
// covers the routing itself with the database faked; this pins the query on the real schema.
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

const peerCalls: string[] = [];
const peer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
  peerCalls.push(new URL(req.url).pathname);
  return Response.json({ error: 'browser not found', code: 'not_found' }, { status: 404 });
} });
const realRegions = await import('./regions');
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => ['eu-west'],
  listRegions: () => [
    { key: 'eu-west', label: 'EU', datacenters: ['eu-west'] },
    { key: 'us-east', label: 'US East', datacenters: ['us-east'] },
  ],
  apiOriginForRegion: () => peer.url.origin,
}));
const { decideBrowserProxy, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');

const pg = intPg(2);
const here = `brw_${ulid()}`;
let orgId = '';
const priorFlag = process.env.PT_REGIONAL_API;
beforeAll(async () => {
  process.env.PT_REGIONAL_API = '1';
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  await pg`INSERT INTO browsers (id, org_id) VALUES (${here}, ${orgId})`;
});
afterAll(async () => {
  peer.stop(true);
  if (priorFlag === undefined) delete process.env.PT_REGIONAL_API; else process.env.PT_REGIONAL_API = priorFlag;
  if (DB_READY) {
    await pg`DELETE FROM browsers WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
});

const request = (id: string) => new Request(`https://eu.example/v1/browsers/${id}`, { headers: { authorization: 'Bearer fixture-owner' } });

dbTest('a browser in this region\'s table is served here; a missing one is looked for on the peers', async () => {
  __resetProxyDecisionCacheForTests();
  expect(await decideBrowserProxy(here, false, request(here))).toEqual({ kind: 'local' });
  expect(peerCalls).toEqual([]);
  const missing = `brw_${ulid()}`;
  expect(await decideBrowserProxy(missing, false, request(missing))).toEqual({ kind: 'local' });
  expect(peerCalls).toEqual([`/v1/browsers/${missing}`]);
});
