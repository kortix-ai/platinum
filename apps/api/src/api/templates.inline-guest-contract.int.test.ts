// A GUEST FIX MUST REACH THE DEFAULT TEMPLATE, AND NOBODY MAY WAIT A BUILD FOR IT.
//
// Default templates are per-org `inline-<spec hash>` builds, cached by the image
// spec alone, so they never rebuilt: the ^C, HOME and snapshot-scrub fixes of
// 2026-10-16 merged and never reached one (giga eval). With
// flags.inline_guest_contract the guest contract joins the cache key; a create
// that finds only an older contract's build is served that build at once while
// the current one builds behind it. Real router, real Postgres, a ready build
// host that never runs the command (the background build stays `building`).
import { expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { hashImageSpec } from './templates';
import { inlineTemplateName } from '../inlineTemplateName';
import { PT_REGION, PT_HOME_REGION } from '../cpRegion';
import { publicRegionForDatacenter } from '../regions';
import { defaultImageSpec } from '../defaultTemplate';
import { K, setConfig, resetConfig } from '../config';
import { GUEST_CONTRACT, contractedSpecHash } from '../guestContract';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', LEGACY = '';
let LEGACY_NAME = '', CURRENT_NAME = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_guest_contract', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const create = () => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ cpu: 1, ram_mb: 512, disk_gb: 2 }),
});
const templateOf = async (id: string) =>
  (await pg!`SELECT template_id FROM sandboxes WHERE id = ${id}`)[0]?.template_id as string | undefined;
const currentRows = async () =>
  await pg!`SELECT id, state FROM templates WHERE org_id = ${ORG} AND name = ${CURRENT_NAME}`;
const buildCommands = async (templateId: string) =>
  (await pg!`SELECT count(*)::int AS n FROM host_commands
             WHERE op = 'template.build_from_spec' AND payload->>'templateId' = ${templateId}`)[0].n as number;
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 3000): Promise<T> => {
  const end = Date.now() + ms;
  let v = await f();
  while (!ok(v) && Date.now() < end) { await Bun.sleep(50); v = await f(); }
  return v;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                           metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  const region = publicRegionForDatacenter(PT_REGION);
  const hash = hashImageSpec(defaultImageSpec());
  LEGACY_NAME = inlineTemplateName(hash, region, PT_HOME_REGION);
  CURRENT_NAME = inlineTemplateName(contractedSpecHash(hash, GUEST_CONTRACT), region, PT_HOME_REGION);
  LEGACY = await makeTemplate(pg, { state: 'ready', hostId: null });
  await pg`UPDATE templates SET org_id = ${ORG}, name = ${LEGACY_NAME}, image = 'python:3.12-slim',
                               manifest_s3_key = ${`templates/${LEGACY}/manifest.json`} WHERE id = ${LEGACY}`;
});
afterEach(async () => { if (pg) await resetConfig(K.INLINE_GUEST_CONTRACT, 'test'); });
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('flag off: the default resolves to the spec-hash name exactly as before, no build', async () => {
  const res = await create();
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await templateOf((await res.json() as any).id)).toBe(LEGACY);
  expect((await currentRows()).length).toBe(0);
});

dbTest('flag on, only the old build exists: served at once, the current contract builds behind it', async () => {
  await setConfig(K.INLINE_GUEST_CONTRACT, true, 'test');
  const t0 = Date.now();
  const res = await create();
  expect(res.status, await res.clone().text()).toBe(201);
  expect(Date.now() - t0).toBeLessThan(5_000); // no build wait (a real one is 66-146 s)
  expect(await templateOf((await res.json() as any).id)).toBe(LEGACY);
  const rows = await until(currentRows, (r) => r.length === 1);
  expect(rows.length).toBe(1);
  expect(rows[0].state).toBe('building');
  expect(await until(() => buildCommands(rows[0].id), (n) => n === 1)).toBe(1);
});

dbTest('flag on, the current build is still running: still served the old one, no second build', async () => {
  await setConfig(K.INLINE_GUEST_CONTRACT, true, 'test');
  const [cur] = await currentRows();
  const res = await create();
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await templateOf((await res.json() as any).id)).toBe(LEGACY);
  await Bun.sleep(200);
  expect((await currentRows()).length).toBe(1);
  expect(await buildCommands(cur.id)).toBe(1);
});

dbTest('flag on, the current build failed a moment ago: served the old one, not rebuilt on every create', async () => {
  await setConfig(K.INLINE_GUEST_CONTRACT, true, 'test');
  const [cur] = await currentRows();
  await pg!`UPDATE templates SET state = 'failed', created_at = now() WHERE id = ${cur.id}`;
  const res = await create();
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await templateOf((await res.json() as any).id)).toBe(LEGACY);
  await Bun.sleep(200);
  const rows = await currentRows();
  expect(rows.map((r) => [r.id, r.state])).toEqual([[cur.id, 'failed']]);
});

dbTest('flag on, the current build failed long ago: retried behind the old one', async () => {
  await setConfig(K.INLINE_GUEST_CONTRACT, true, 'test');
  const [cur] = await currentRows();
  await pg!`UPDATE templates SET created_at = now() - interval '1 hour' WHERE id = ${cur.id}`;
  const res = await create();
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await templateOf((await res.json() as any).id)).toBe(LEGACY);
  const rows = await until(currentRows, (r) => r.length === 1 && r[0].id !== cur.id);
  expect(rows.length).toBe(1);
  expect(rows[0].id).not.toBe(cur.id);
  expect(rows[0].state).toBe('building');
});

dbTest('flag on, the current build is ready: creates move onto it', async () => {
  await setConfig(K.INLINE_GUEST_CONTRACT, true, 'test');
  const [cur] = await currentRows();
  await pg!`UPDATE templates SET state = 'ready', image = 'python:3.12-slim',
                                 manifest_s3_key = ${`templates/${cur.id}/manifest.json`} WHERE id = ${cur.id}`;
  const res = await create();
  expect(res.status, await res.clone().text()).toBe(201);
  expect(await templateOf((await res.json() as any).id)).toBe(cur.id);
});
