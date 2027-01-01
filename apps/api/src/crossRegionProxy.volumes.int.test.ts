// volumeRegionRouter's read against real Postgres (flags.volumes_follow_placement): the directory row of
// THIS org's live volume sends the call to its region; a deleted entry, another org's entry and a volume
// this region holds keep it here. crossRegionProxy.volumes.test.ts covers the routing with the database
// faked; this pins the query on the real schema.
import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

const realRegions = await import('./regions');
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => ['eu-west'],
  apiOriginForRegion: (r: string) => `https://${r}.example.test`,
}));
const { decideVolumeProxy, __resetProxyDecisionCacheForTests } = await import('./crossRegionProxy');
const { __setConfigValueForTest } = await import('./config');

const pg = intPg(2);
const id = () => `vol_${ulid()}`;
const [THERE, GONE, OTHERS, HERE_TOO, LOCAL_ONLY, NOWHERE] = [id(), id(), id(), id(), id(), id()];
let org = '', other = '';

beforeAll(async () => {
  __setConfigValueForTest('flags.volumes_follow_placement', true);
  if (!DB_READY) return;
  org = await makeOrg(pg);
  other = await makeOrg(pg);
  const entry = (volumeId: string, orgId: string, deleted = false) =>
    pg`INSERT INTO volume_directory (volume_id, org_id, name, region, created_at, deleted_at)
       VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'us-east', now(), ${deleted ? new Date() : null})`;
  await entry(THERE, org);
  await entry(GONE, org, true);
  await entry(OTHERS, other);
  await entry(HERE_TOO, org);
  for (const v of [HERE_TOO, LOCAL_ONLY]) {
    await pg`INSERT INTO volumes (id, org_id, name, size_gb, state) VALUES (${v}, ${org}, ${v.toLowerCase()}, 1, 'available')`;
  }
});
afterAll(async () => {
  __setConfigValueForTest('flags.volumes_follow_placement', false);
  if (DB_READY) {
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_directory WHERE org_id IN (${org}, ${other})`;
    await cleanupOrg(pg, org);
    await cleanupOrg(pg, other);
  }
  await pg.end();
});

const ctx = (orgId: string) => ({ get: (k: string) => (k === 'auth' ? { role: 'org', orgId, userId: 'usr_1', sessionId: 'ses_1' } : undefined) }) as any;
const decide = (v: string, orgId = org) =>
  decideVolumeProxy(v, false, new Request(`https://eu.example/v1/volumes/${v}`, { headers: { authorization: 'Bearer fixture' } }), ctx(orgId));

dbTest('the org\'s live directory entry in us-east is forwarded there; nothing else is', async () => {
  __resetProxyDecisionCacheForTests();
  expect(await decide(THERE)).toEqual({ kind: 'proxy', origin: 'https://us-east.example.test', region: 'us-east' });
  expect(await decide(GONE)).toEqual({ kind: 'local' });               // tombstoned
  expect(await decide(OTHERS)).toEqual({ kind: 'local' });             // another org's volume: no row for this caller
  expect(await decide(OTHERS, other)).toEqual({ kind: 'proxy', origin: 'https://us-east.example.test', region: 'us-east' });
  expect(await decide(HERE_TOO)).toEqual({ kind: 'local' });           // a local row always wins
  expect(await decide(LOCAL_ONLY)).toEqual({ kind: 'local' });         // never in the directory (a temporary volume)
  expect(await decide(NOWHERE)).toEqual({ kind: 'local' });
});
