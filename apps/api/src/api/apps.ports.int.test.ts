// ports in the API: what is accepted, what is refused and why, and the address it gives (apps/ports.int.test.ts has
// what a visitor of that address reaches).
// Run: bun test src/api/apps.ports.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { uploadKey } from '../apps/siteUpload';
import { Rig } from '../apps/testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let stranger: string;
beforeAll(async () => { if (DB_READY) { await rig.up(); stranger = await makeOrg(pg); } });
afterAll(async () => { if (DB_READY) { await cleanupOrg(pg, stranger); await rig.down(); } await pg.end(); });

const make = (slug: string, extra: object) => rig.call('POST', '/', { slug, port: 8080, ...extra });
const said = async (r: Promise<{ status: number; body: any }>) => { const { status, body } = await r; return `${status} ${body.code ?? ''} ${body.error ?? ''}`; };
const left = async (slug: string) => (await pg`SELECT id FROM apps WHERE lower(slug) LIKE ${`${slug}%`} AND deleted_at IS NULL`).length;

dbTest('is one port by name, and its address is in the answer; {} and null ask for none', async () => {
  const slug = rig.slug(), a = await make(slug, {});
  expect(a.body).toMatchObject({ ports: {}, port_urls: {} });
  for (const [ports, now] of [[{ admin: 9000 }, { admin: 9000 }], [{ 'a-1': 1 }, { 'a-1': 1 }], [{}, {}], [{ 7: 65535 }, { 7: 65535 }], [null, {}]] as const) {
    const urls = Object.fromEntries(Object.keys(now).map((name) => [name, `https://${slug}--${name}.apps.sbx.test/`]));
    expect((await rig.call('PATCH', `/${a.body.id}`, { ports })).body).toMatchObject({ ports: now, port_urls: urls });
    expect((await rig.call('GET', `/${a.body.id}`)).body).toMatchObject({ ports: now, port_urls: urls });
    const other = await make(rig.slug(), { ports });
    expect([other.status, other.body.ports, Object.keys(other.body.port_urls)]).toEqual([201, now, Object.keys(now)] as any);
    await rig.call('DELETE', `/${other.body.id}`);
  }
  // An edit of something else leaves them.
  await rig.call('PATCH', `/${a.body.id}`, { ports: { admin: 9000 } });
  expect((await rig.call('PATCH', `/${a.body.id}`, { health_path: '/up' })).body.ports).toEqual({ admin: 9000 });
  await rig.call('DELETE', `/${a.body.id}`);
});

dbTest('what cannot be a name or a port is refused on create and on edit, says why, and changes nothing', async () => {
  const slug = rig.slug(), a = await make(slug, { ports: { admin: 9000 } }), fresh = rig.slug();
  const long = 'x'.repeat(63 - slug.length - 1);
  for (const [ports, why] of [
    [{ a: 1, b: 2 }, 'at most one port'], [{ Admin: 9000 }, 'lowercase'], [{ 'a--b': 9000 }, 'lowercase'], [{ '-a': 9000 }, 'lowercase'], [{ 'a-': 9000 }, 'lowercase'], [{ 'a.b': 9000 }, 'lowercase'], [{ '': 9000 }, 'lowercase'],
    [{ admin: 0 }, '400'], [{ admin: 65536 }, '400'], [{ admin: 1.5 }, '400'], [{ admin: '9000' }, '400'], [{ admin: null }, '400'], [9000, '400'], [[9000], '400'], [{ admin: { port: 9000 } }, '400'],
    [{ admin: 8080 }, '400 port_refused 8080 is the app\'s main port'], [{ [long]: 9000 }, 'at most 63 fit'], [{ 'pr-12-1a2b3c4d': 9000 }, 'preview of a pull request'], [{ 'x-pr-1-1a2b3c4d': 9000 }, 'preview of a pull request'],
  ] as const) {
    for (const r of [make(fresh, { ports }), rig.call('PATCH', `/${a.body.id}`, { ports })]) {
      const answer = await said(r);
      expect([ports, answer.startsWith('400 '), answer.includes(why) ? why : answer]).toEqual([ports, true, why]);
    }
  }
  expect([await left(fresh), (await rig.call('GET', `/${a.body.id}`)).body.ports]).toEqual([0, { admin: 9000 }]);
  // One character less fits.
  expect((await rig.call('PATCH', `/${a.body.id}`, { ports: { [long.slice(1)]: 9000 } })).status).toBe(200);
  // The main port cannot become the other one either, unless that one moves with it.
  await rig.call('PATCH', `/${a.body.id}`, { ports: { admin: 9000 } });
  expect(await said(rig.call('PATCH', `/${a.body.id}`, { port: 9000 }))).toContain('400 port_refused');
  expect((await rig.call('PATCH', `/${a.body.id}`, { port: 9000, ports: { admin: 8080 } })).body).toMatchObject({ port: 9000, ports: { admin: 8080 } });
  // A deploy takes none: it would be ignored.
  for (const ports of [{ admin: 9000 }, null]) expect(await said(rig.call('POST', `/${a.body.id}/deploy`, { ports }))).toContain('PATCH /v1/apps/:id');
  await rig.call('DELETE', `/${a.body.id}`);
});

dbTest('an app without an address keeps its ports and shows no address for them', async () => {
  const slug = rig.slug(), a = await make(slug, { access_mode: 'none', ports: { admin: 9000 } });
  expect([a.status, a.body.url, a.body.ports, a.body.port_urls]).toEqual([201, '', { admin: 9000 }, {}] as any);
  expect((await rig.call('PATCH', `/${a.body.id}`, { access_mode: 'public' })).body.port_urls).toEqual({ admin: `https://${slug}--admin.apps.sbx.test/` });
});

dbTest('a static site has none, and an app that has one does not become a static site with it', async () => {
  const source = { kind: 'static', bundle_s3_key: uploadKey(rig.org) }, no = '400 port_refused a static site';
  const fresh = rig.slug();
  expect([(await said(make(fresh, { source, ports: { admin: 9000 } }))).slice(0, no.length), await left(fresh)]).toEqual([no, 0]);
  const a = await make(rig.slug(), { ports: { admin: 9000 } });
  for (const r of [rig.call('PATCH', `/${a.body.id}`, { source }), rig.call('POST', `/${a.body.id}/deploy`, { source })]) expect(await said(r)).toContain(no);
  expect((await rig.call('GET', `/${a.body.id}`)).body).toMatchObject({ source: { kind: 'image' }, ports: { admin: 9000 } });
  await rig.call('DELETE', `/${a.body.id}`);
});

dbTest('an app from before that has the address keeps it, whoever has it; one named xn has no other port', async () => {
  const slug = rig.slug(), a = await make(slug, {}), taken = `409 slug_taken '${slug}--old' is the name of an app already`;
  const old = await make(rig.slug(), {});
  const rename = (to: string, org: string, deleted: Date | null) => pg`UPDATE apps SET slug = ${to}, org_id = ${org}, deleted_at = ${deleted} WHERE id = ${old.body.id}`;
  const ports = { old: 9000 }, set = () => rig.call('PATCH', `/${a.body.id}`, { ports }), day = 86_400_000;
  // Mine, and another organization's: also for as long as the name of a deleted app is kept for the one that had it.
  for (const [org, deleted] of [[rig.org, null], [stranger, null], [stranger, new Date(Date.now() - day)]] as const) {
    await rename(`${slug}--OLD`, org, deleted);
    expect(await said(set())).toContain(taken);
  }
  await rig.call('DELETE', `/${a.body.id}`);
  await rename(`${slug}--old`, rig.org, null);
  expect(await said(make(slug, { ports }))).toContain(taken);
  await rename(`${slug}--old`, stranger, new Date(Date.now() - 31 * day));
  const again = await make(slug, { ports });
  expect([again.status, again.body.ports]).toEqual([201, ports]);
  // An app that has such a name is edited as ever.
  await rename(`${slug}--old2`, rig.org, null);
  expect((await rig.call('PATCH', `/${old.body.id}`, { ports })).body.port_urls).toEqual({ old: `https://${slug}--old2--old.apps.sbx.test/` });
  await rename('xn', rig.org, null);
  expect(await said(rig.call('PATCH', `/${old.body.id}`, { ports }))).toContain("400 port_refused an app whose name is 'xn'");
  await pg`DELETE FROM apps WHERE id = ${old.body.id}`;
  await rig.call('DELETE', `/${again.body.id}`);
});

dbTest('its VMs are told the address, also the one of its release command, until the port is taken off; its own variable wins', async () => {
  const a = await rig.createWithCmd('web:told', 'told', ['migrate'], { ports: { 'my-admin': 9000 } }), first = await rig.ended(a.d);
  const told = async (vm: string) => { const [s] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${vm}`; return Object.fromEntries(Object.entries(s!.env_vars).filter(([k]) => k.startsWith('PT_APP_URL_'))); };
  const has = { PT_APP_URL_MY_ADMIN: `https://${a.slug}--my-admin.apps.sbx.test` };
  expect([first.status, await told(first.sandbox_id), await told(rig.ran.at(-1)!.sandboxId)]).toEqual(['live', has, has]);
  const edit = async (body: object) => told((await rig.ended((await rig.call('PATCH', `/${a.id}`, body)).body.deployment.id)).sandbox_id);
  const mine = { PT_APP_URL_MY_ADMIN: 'https://admin.example.com' };
  expect(await edit({ env_mode: 'merge', runtime_env: { PT_APP_URL_MY_ADMIN: { value: mine.PT_APP_URL_MY_ADMIN } } })).toEqual(mine);
  expect(await edit({ ports: null, env_mode: 'merge', runtime_env: { PT_APP_URL_MY_ADMIN: null } })).toEqual({});
  // Without an address nobody reaches either port, so it is told of neither.
  expect(await edit({ access_mode: 'none', ports: { 'my-admin': 9000 } })).toEqual({});
}, 60_000);

dbTest('no new app gets a name with "--"', async () => {
  expect(await said(make(`${rig.slug()}--admin`, {}))).toContain('kept for the other ports of an app');
});
