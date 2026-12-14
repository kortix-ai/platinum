// The volume directory on a regional control plane: a volume that lives in
// another region is routed to or named, never reported missing, and never
// shadowed by a same-named empty volume here. This control plane is us-east;
// the far volume lives in eu-west, which is the Kortix case that 404'd
// (drive volumes created in the EU, boxes created in the US).
process.env.PT_REGION = 'us-east';
process.env.PT_REGIONAL_API = '1';

import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();
// Imported after PT_REGION is set: static imports are hoisted above it, and
// the region is read once at module load (cpRegion.ts).
const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeCreditAccount, makeOrg, makeTemplate } = await import('../test/factories');
const { K, loadConfig, setConfig } = await import('../config');

const pg = intPg();
// Crockford base32, as VOLUME_ID_RE requires: an I, L, O or U would make the
// ids below plain names and their lookups 404.
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
// 25 random characters; each id below adds its own fixed 26th. The ids used
// to share 25 and take the 26th from RUN for HERE only, so 2 runs in 32 drew
// an F or a G and HERE became FAR (the lookup by id found the local volume:
// 200, not 409) or GONE (the reconcile saw a live volume and kept the row).
const RUN = Array.from({ length: 25 }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const ACTOR = 'directory-int-test';
const CFG_KEYS = [K.ORG_OVERRIDES, K.REGIONS] as const;
let snapshot: any[] = [];
let ORG = '';
let TPL = '';
const HERE = `vol_${RUN}H`;   // a local volume of this region (us-east)
const FAR = `vol_${RUN}F`;    // lives in eu-west: only a directory row here
const GONE = `vol_${RUN}G`;   // a directory row of this region whose volume is gone
const SHADOW = `vol_${RUN}D`; // HERE's name, in eu-west: the local volume must win
const CACHE = `vol_${RUN}C`;  // a cache entry's volume here: never listed
const forwarded: Array<{ path: string; body: any }> = [];
let eu: ReturnType<typeof Bun.serve> | null = null;

beforeAll(async () => {
  if (!DB_READY) return;
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  // The eu-west control plane: records what reaches it.
  eu = Bun.serve({ port: 0, fetch: async (req) => {
    forwarded.push({ path: new URL(req.url).pathname, body: await req.json().catch(() => null) });
    return Response.json({ id: 'sbx_forwarded', region: 'eu-west' }, { status: 201 });
  } });
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  TPL = await makeTemplate(pg);
  await setConfig(K.ORG_OVERRIDES, { [ORG]: { regions: ['us-east'] } }, ACTOR);
  await setConfig(K.REGIONS, {
    'eu-west': { label: 'EU', datacenters: ['eu-west'], api_origin: `http://127.0.0.1:${eu.port}` },
    'us-east': { label: 'US', datacenters: ['us-east'], api_origin: 'http://127.0.0.1:1' },
  }, ACTOR);
  await loadConfig();
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, kind, region, temporary)
           VALUES (${HERE}, ${ORG}, 'here-vol', 10, 'available', 'vol', 'vold', 'volume', 'us-east', false),
                  (${CACHE}, ${ORG}, 'vcache-dir-test', 10, 'available', 'vol', 'vold', 'cache', 'us-east', false)`;
  await pg`INSERT INTO volume_directory (volume_id, org_id, name, region, created_at)
           VALUES (${FAR}, ${ORG}, 'far-vol', 'eu-west', now()),
                  (${GONE}, ${ORG}, 'gone-vol', 'us-east', now()),
                  -- the same name as the local volume, in another region: local wins
                  (${SHADOW}, ${ORG}, 'here-vol', 'eu-west', now()),
                  -- published before cache volumes were left out: the reconcile retires it
                  (${CACHE}, ${ORG}, 'vcache-dir-test', 'us-east', now())`;
});

afterAll(async () => {
  eu?.stop(true);
  if (!DB_READY) { await pg.end(); return; }
  await pg`DELETE FROM volume_directory WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const r of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at) VALUES (${r.key}, ${pg.json(r.value)}, ${r.updated_by}, ${r.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const { sandboxesRoute } = await import('../api/sandboxes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId: ORG, apiKeyId: null, userId: 'usr_dir', role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  a.route('/v1/sandboxes', sandboxesRoute);
  return a;
}
const json = (method: string, body?: unknown) => ({ method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

dbTest('a volume in another region is routed to or named, a local one wins, and the reconcile keeps the directory true', async () => {
  const a = await app();

  // Volume calls name the region instead of answering not-found.
  for (const [method, path] of [['GET', '/v1/volumes/far-vol'], ['GET', `/v1/volumes/${FAR}`], ['PATCH', '/v1/volumes/far-vol'], ['DELETE', '/v1/volumes/far-vol?missing_ok=true']] as const) {
    const r = await a.request(path, json(method, method === 'PATCH' ? { name: 'x' } : undefined));
    expect(r.status).toBe(409);
    const b = await r.json() as any;
    expect(b.code).toBe('volume_in_other_region');
    expect(b.region).toBe('eu-west');
    expect(b.api_url).toBe(`http://127.0.0.1:${eu!.port}`);
  }
  // Open-or-create does not make a second, empty far-vol here.
  const put = await a.request('/v1/volumes/far-vol', json('PUT', {}));
  expect(put.status).toBe(409);
  expect((await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${ORG} AND lower(name) = 'far-vol'`)[0].n).toBe(0);
  // A local volume wins over a same-named entry elsewhere; an unknown name is still not found.
  expect((await a.request('/v1/volumes/here-vol')).status).toBe(200);
  expect(((await (await a.request('/v1/volumes/nope')).json()) as any).code).toBe('volume_not_found');

  // A create that mounts it, naming no region, goes to the volume's region as sent.
  const create = { template: TPL, volumes: { '/data': { volume: 'far-vol' } } };
  const routed = await a.request('/v1/sandboxes', json('POST', create));
  expect(routed.status).toBe(201);
  expect(forwarded.at(-1)?.path).toBe('/v1/sandboxes');
  expect(forwarded.at(-1)?.body?.volumes?.['/data']?.volume).toBe('far-vol');
  // Naming this region instead is refused with where the volume is.
  const n = forwarded.length;
  const pinned = await a.request('/v1/sandboxes', json('POST', { ...create, region: 'us-east' }));
  expect(pinned.status).toBe(409);
  expect(((await pinned.json()) as any).region).toBe('eu-west');
  expect(forwarded.length).toBe(n);

  // Reconcile: the local volume gets its entry (the backfill), this region's
  // entry without a volume is tombstoned, another region's entry is untouched.
  const { reconcileVolumeDirectory } = await import('./directory');
  await reconcileVolumeDirectory();
  const rows = await pg`SELECT volume_id, region, deleted_at IS NOT NULL AS gone FROM volume_directory WHERE org_id = ${ORG}`;
  const by = new Map(rows.map((r: any) => [r.volume_id, r]));
  expect(by.get(HERE)).toMatchObject({ region: 'us-east', gone: false });
  expect(by.get(GONE)?.gone).toBe(true);
  expect(by.get(FAR)).toMatchObject({ region: 'eu-west', gone: false });
  // A cache entry's volume is no routable volume: its old entry is retired, and a publish adds none.
  expect(by.get(CACHE)?.gone).toBe(true);
  const { publishVolume } = await import('./directory');
  const [cacheVol] = await pg`SELECT * FROM volumes WHERE id = ${CACHE}`;
  await publishVolume({ ...cacheVol, orgId: cacheVol.org_id, driver: cacheVol.driver, temporary: cacheVol.temporary, kind: cacheVol.kind } as any);
  expect((await pg`SELECT deleted_at IS NOT NULL AS gone FROM volume_directory WHERE volume_id = ${CACHE}`)[0].gone).toBe(true);
  // A rename reaches the directory (the best-effort write, then the reconcile).
  await pg`UPDATE volumes SET name = 'here-renamed' WHERE id = ${HERE}`;
  await reconcileVolumeDirectory();
  expect((await pg`SELECT name FROM volume_directory WHERE volume_id = ${HERE}`)[0].name).toBe('here-renamed');
}, 60_000);

dbTest('a timer pass reads what changed since the last one, and a daily pass repairs the rest', async () => {
  const { directoryPass, resetDirectoryPassForTests } = await import('./directory');
  const name = async () => (await pg`SELECT name FROM volume_directory WHERE volume_id = ${HERE}`)[0].name;
  resetDirectoryPassForTests();
  const t = Date.now();
  await directoryPass(t);

  // No timestamp moved, so only the daily pass can see this drift.
  await pg`UPDATE volumes SET name = 'drift-a', updated_at = now() - interval '1 day' WHERE id = ${HERE}`;
  await directoryPass(t + 60_000);
  expect(await name()).not.toBe('drift-a');
  await directoryPass(t + 86_400_000);
  expect(await name()).toBe('drift-a');

  await pg`UPDATE volumes SET name = 'drift-b', updated_at = ${new Date(t + 86_400_000)} WHERE id = ${HERE}`;
  await directoryPass(t + 86_400_000 + 60_000);
  expect(await name()).toBe('drift-b');
  resetDirectoryPassForTests();
}, 60_000);
