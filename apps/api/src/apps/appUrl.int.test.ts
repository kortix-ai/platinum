// What an app is told of its own address (PT_APP_URL), over the real routes and a real Postgres (apps/testRig.ts says
// what stands in for a host and a guest).
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4), rig = new Rig(pg);
beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const { TUNING } = await import('./worker');
  Object.assign(TUNING, { perProcess: 4, pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
});
afterEach(async () => { if (DB_READY) (await import('../rateLimit')).__resetBucketsForTest(); });
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const urlIn = async (vm: string) => (await pg`SELECT env_vars->>'PT_APP_URL' AS url FROM sandboxes WHERE id = ${vm}`)[0]!.url;
/** What release `d` told its VM, once it is live. */
const told = async (d: string) => { const r = await rig.ended(d); expect([r.status, r.error]).toEqual(['live', null]); return urlIn(r.sandbox_id); };
const own = (slug: string) => `https://${slug}.apps.sbx.test`;
const deploy = async (id: string) => told((await rig.call('POST', `/${id}/deploy`, {})).body.deployment.id);
let n = 0;
const domain = async (app: string, hostname: string, status: string) =>
  { await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, created_at) VALUES (${`dom_${rig.org}_${++n}`}, ${app}, ${rig.org}, ${hostname}, 't', ${status}, now() + ${n} * interval '1 second')`; };

dbTest('an app is told its address, its release command too, and its own variable of that name wins', async () => {
  const a = await rig.createWithCmd('web:url', 'url', ['migrate']);
  const { slug } = (await rig.call('GET', `/${a.id}`)).body;
  expect([await told(a.d), await urlIn(rig.ran.at(-1)!.sandboxId)]).toEqual([own(slug), own(slug)]);
  const r = await rig.call('PATCH', `/${a.id}`, { env_mode: 'merge', runtime_env: { PT_APP_URL: { value: 'https://mine.example.com' } } });
  expect(await told(r.body.deployment.id)).toBe('https://mine.example.com');
});

dbTest('a custom domain is told from the next release on, and is no edit of the app', async () => {
  const a = await rig.create('web:dom', 'dom'), { slug } = (await rig.call('GET', `/${a.id}`)).body, host = (name: string) => `${name}.${slug}.example.com`;
  const first = await rig.ended(a.d);
  await domain(a.id, host('waits'), 'pending');
  expect([await urlIn(first.sandbox_id), await deploy(a.id)]).toEqual([own(slug), own(slug)]);
  await domain(a.id, host('www'), 'verified');
  await domain(a.id, host('second'), 'verified');
  // Nothing to deploy by itself: neither a save that changes nothing, nor the live release in a new VM.
  expect((await rig.call('PATCH', `/${a.id}`, { port: 8080 })).body.deployment).toBeFalsy();
  const { rebuild } = await import('./deploys'), live = await rig.app(a.id);
  const { db } = await import('../db/client'), { appDeployments } = await import('./schema'), { eq } = await import('drizzle-orm');
  const [d] = await db.select().from(appDeployments).where(eq(appDeployments.id, live.current_deployment_id));
  const again = await rebuild(a.id, d!, null);
  await Bun.sleep(600);
  expect(await told(again!.id)).toBe(own(slug));
  expect(await deploy(a.id)).toBe(`https://${host('www')}`);
  // The first that serves: this one does not any more.
  await pg`UPDATE app_custom_domains SET status = 'suspended' WHERE hostname = ${host('www')}`;
  expect(await deploy(a.id)).toBe(`https://${host('second')}`);
  // Where the app is now, not where it was then.
  await Bun.sleep(600);
  const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: first.seq });
  expect(await told(back.body.deployment.id)).toBe(`https://${host('second')}`);
});

dbTest('an app without an address is told none, from its next release on, and one again when it gets it back', async () => {
  const a = await rig.create('web:none', 'none'), { slug } = (await rig.call('GET', `/${a.id}`)).body;
  expect(await told(a.d)).toBe(own(slug));
  const access = async (access_mode: string) => { expect((await rig.call('PATCH', `/${a.id}`, { access_mode })).status).toBe(200); return deploy(a.id); };
  expect([await access('none'), await access('public')]).toEqual([null, own(slug)]);
});
