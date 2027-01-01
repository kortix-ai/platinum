// The life of a static site's files, on a real Postgres with object storage held
// in memory. Run: bun test src/apps/siteStore.int.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { ulid } from 'ulid';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { memoryStorage, onlyWithoutSites } from './siteStorage.fixture';
import { ABANDONED_MS, NoSiteStorage, __forgetSiteHomeForTests, __setSiteStorageForTests, bucketKey, removeSite, siteHome, sitePrefix, siteStorage, sweepSites } from './siteStore';

const pg = intPg(2);
const org = `org_sites_${process.pid}`, app = `app_sites_${process.pid}`;
const mem = memoryStorage();
const { objects } = mem;
let putBack: (() => Promise<void>) | undefined;
beforeAll(async () => { if (DB_READY) putBack = await onlyWithoutSites(pg); });
beforeEach(() => { mem.reset(); __setSiteStorageForTests(mem); });
afterAll(async () => {
  __setSiteStorageForTests(null);
  // Not this database's to touch when it was refused.
  if (putBack) {
    await pg`DELETE FROM app_sites WHERE org_id = ${org}`;
    await pg`DELETE FROM apps WHERE id = ${app}`;
    await pg`DELETE FROM bauth_organization WHERE id = ${org}`;
    await putBack();
  }
  await pg.end();
});

const HOUR = 3600_000;
/** A site made `age` ago with `n` files; `rows: false` leaves only its objects. */
async function site(age: number, o: { n?: number; rows?: boolean } = {}): Promise<string> {
  const at = Date.now() - age, id = `site_${ulid(at)}`;
  for (let i = 0; i < (o.n ?? 2); i++) objects.set(`${sitePrefix(org, id)}${i}`, Buffer.from('x'));
  if (o.rows === false) return id;
  await pg`INSERT INTO app_sites (id, app_id, org_id, created_at) VALUES (${id}, ${app}, ${org}, ${new Date(at)})`;
  await pg`INSERT INTO app_site_files (site_id, path, sha256, size_bytes, content_type) VALUES (${id}, 'index.html', '0', 1, 'text/html')`;
  return id;
}
const left = async (id: string) => [[...objects.keys()].filter((k) => k.startsWith(sitePrefix(org, id))).length,
  (await pg`SELECT 1 FROM app_site_files WHERE site_id = ${id}`).length + (await pg`SELECT 1 FROM app_sites WHERE id = ${id}`).length];

const HOME = 'static_sites.installation';
/** Another database's control plane, as far as its sites go: with `id`, or with none. */
async function as(id: string | null): Promise<void> {
  await pg`DELETE FROM region_state WHERE key = ${HOME}`;
  if (id) await pg`INSERT INTO region_state (key, value, updated_by) VALUES (${HOME}, ${pg.json(id)}, 'test')`;
  __forgetSiteHomeForTests();
}

dbTest('two installations that share a bucket have a folder each, and list and delete only in it', async () => {
  // The real client, against a store that notes what it is asked and says that every folder has one old stray site in it.
  const asked: string[] = [], old = ulid(Date.now() - 2 * ABANDONED_MS);
  const s3 = Bun.serve({ port: 0, fetch(req) {
    const u = new URL(req.url), prefix = u.searchParams.get('prefix');
    asked.push(prefix === null ? `${req.method} ${u.pathname.replace(/^\/b\//, '')}` : `LIST ${prefix}`);
    if (prefix === null) return new Response(null, { status: 204 });
    const under = prefix.endsWith('/apps/sites/') ? `${prefix}o/` : prefix.endsWith('/o/') ? `${prefix}site_${old}/` : null;
    return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><IsTruncated>false</IsTruncated>${
      under ? `<CommonPrefixes><Prefix>${under}</Prefix></CommonPrefixes>` : `<Contents><Key>${prefix}f</Key><Size>1</Size></Contents>`}</ListBucketResult>`, { headers: { 'content-type': 'application/xml' } });
  } });
  const env = { PT_S3_BUCKET: 'b', PT_S3_ENDPOINT: `http://127.0.0.1:${s3.port}`, PT_S3_ACCESS_KEY: 'a', PT_S3_SECRET_KEY: 's', PT_S3_PREFIX: 'dev' };
  Object.assign(process.env, env);
  __setSiteStorageForTests(null);
  try {
    for (const id of [ulid(), ulid()]) {
      await as(id);
      asked.length = 0;
      expect((await sweepSites()).strays).toBe(1);
      const mine = `dev/static-sites/${id}/`;
      expect(asked).toEqual([`LIST ${mine}apps/sites/`, `LIST ${mine}apps/sites/o/`, `LIST ${mine}apps/sites/o/site_${old}/`, `DELETE ${mine}apps/sites/o/site_${old}/f`]);
    }
  } finally { s3.stop(true); for (const k of Object.keys(env)) delete process.env[k]; }
});

dbTest('the installation\'s id is made before its first site, once; lost after that, nothing takes its place', async () => {
  await as(null);
  const made = await Promise.all([siteHome(), siteHome()]);
  __forgetSiteHomeForTests();
  expect([...made, await siteHome(), await bucketKey({ prefix: '' }, 'x')]).toEqual([made[0]!, made[0]!, made[0]!, `${made[0]}x`]);
  expect(made[0]).toMatch(/^static-sites\/[0-9A-Z]{26}\/$/);
  const id = await site(0);
  await as(null);
  await expect(siteHome()).rejects.toThrow('is missing');
  expect(await pg`SELECT 1 FROM region_state WHERE key = ${HOME}`).toHaveLength(0);
  // Put back, it is found without a restart.
  await pg`INSERT INTO region_state (key, value, updated_by) VALUES (${HOME}, ${pg.json(made[0]!.split('/')[1]!)}, 'test')`;
  expect(await siteHome()).toBe(made[0]!);
  await removeSite({ id, orgId: org });
});

describe('removing a site', () => {
  dbTest('takes its files, however many, and no other site\'s', async () => {
    const [a, b] = [await site(0, { n: 2300 }), await site(0)];
    await removeSite({ id: a, orgId: org });
    expect([await left(a), await left(b)]).toEqual([[0, 0], [2, 2]]);
  });

  dbTest('asks its storage again when it is told not now', async () => {
    const id = await site(0);
    let refusals = 2;
    mem.during.delete = async () => { if (refusals-- > 0) throw Object.assign(new Error('Please reduce your request rate'), { code: 'SlowDown' }); };
    await removeSite({ id, orgId: org });
    expect(await left(id)).toEqual([0, 0]);
  });

  dbTest('that cannot reach its storage keeps the rows that say what is left', async () => {
    const id = await site(0, { n: 40 });
    mem.during.delete = async (k) => { if (k.endsWith('/20')) throw new Error('the store is down'); };
    await expect(removeSite({ id, orgId: org })).rejects.toThrow('the store is down');
    expect((await left(id))[1]).toBe(2);
    __setSiteStorageForTests(null);
    await expect(removeSite({ id, orgId: org })).rejects.toThrow(NoSiteStorage);
    expect((await left(id))[1]).toBe(2);
    mem.during = {}; __setSiteStorageForTests(mem);
    await removeSite({ id, orgId: org });
    expect(await left(id)).toEqual([0, 0]);
  });
});

dbTest('a read that storage throttles is tried four times, and no more', async () => {
  let tries = 0;
  mem.during.read = async () => { tries++; throw Object.assign(new Error('Please reduce your request rate'), { code: 'SlowDown' }); };
  await expect(siteStorage().read('k', { start: 0, end: 1 })).rejects.toThrow('reduce your request rate');
  expect(tries).toBe(4);
});

dbTest('the sweep removes what was abandoned a day ago, and nothing a release needs', async () => {
  await pg`INSERT INTO bauth_organization (id, name, slug) VALUES (${org}, 'sites', ${org})`;
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${app}, ${org}, ${`s${process.pid}`}, '{}'::jsonb, 80)`;
  const old = ABANDONED_MS + HOUR, young = ABANDONED_MS - HOUR;
  const needed = await site(old), givenBack = await site(old), never = await site(old), fresh = await site(young);
  const stray = await site(old, { rows: false }), late = await site(young, { rows: false });
  let seq = 0;
  for (const [id, done] of [[needed, null], [givenBack, new Date()]] as const) {
    await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, site_id, template_deleted_at)
             VALUES (${`dpl_${id}`}, ${app}, ${org}, ${++seq}, '{}'::jsonb, 'superseded', ${id}, ${done})`;
  }
  objects.set(`apps/sites/${org}/not-a-site/x`, Buffer.from('x'));
  // One that cannot be deleted now does not keep the others.
  mem.during.delete = async (k) => { if (k.includes(givenBack)) throw new Error('refused'); };
  await sweepSites();
  expect(await left(givenBack)).toEqual([2, 2]);
  mem.during = {};
  await sweepSites();
  expect({ needed: await left(needed), givenBack: await left(givenBack), never: await left(never), fresh: await left(fresh), stray: await left(stray), late: await left(late) })
    .toEqual({ needed: [2, 2], givenBack: [0, 0], never: [0, 0], fresh: [2, 2], stray: [0, 0], late: [2, 0] });
  expect(objects.has(`apps/sites/${org}/not-a-site/x`)).toBe(true);
});
