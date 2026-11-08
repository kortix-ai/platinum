// A CREATE THAT NAMES PORTS THE WRONG WAY IS REFUSED, NOT SHRUGGED AT.
//
// `exposed_ports` is what every sandbox row shows a caller, so it is what they
// send back on the next create — and a non-strict body dropped it in silence.
// The sandbox came up with no ports, and the failure surfaced later, from a
// different component, as the edge's `port-not-exposed` page. Measured on dev
// 2026-09-06: every request to a freshly created cell 404'd for forty minutes
// of measurement before the create body turned out to be the cause. The only
// field that opens a port on create is `expose`; the alias is a 400 that names
// it, and the same create still accepts `expose` itself.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ZodError } from 'zod';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_ports', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => e instanceof ZodError
  ? c.json({ error: 'invalid body', issues: e.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) }, 400)
  : c.json({ error: String(e) }, 500));

const create = (extra: Record<string, unknown>) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, ...extra }),
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 40, ram_total_mb = 32768, disk_total_gb = 500,
                            metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })}
           WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await pg`DELETE FROM hosts WHERE id = ${HOST}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

for (const alias of ['exposed_ports', 'exposedPorts', 'ports'] as const) {
  dbTest(`create with \`${alias}\` is a 400 that names \`expose\` — never a sandbox with no ports`, async () => {
    const res = await create({ [alias]: [8080] });
    expect(res.status, await res.clone().text()).toBe(400);
    const body = await res.json() as any;
    const text = JSON.stringify(body);
    expect(text).toContain('expose');
    expect(text.toLowerCase()).toContain('read-only');
  });
}

dbTest('`expose` is accepted by the same create the aliases are refused by', async () => {
  // What the alias guard has to be measured against: the RIGHT field is not
  // refused. The port itself is opened after the box reaches running — proven
  // on dev 2026-09-06, where the same body returned the exposed URL and the row
  // then read `exposed_ports: [8080]` with `metadata.exposures["8080"].public`
  // true. This environment has no host agent, so it claims acceptance only.
  const res = await create({ expose: [{ port: 8080, public: true }] });
  expect(res.status, await res.clone().text()).toBe(201);
});

dbTest('a create with no ports at all is still fine — the guard refuses a WRONG name, not the absence of one', async () => {
  const res = await create({});
  expect(res.status, await res.clone().text()).toBe(201);
  const body = await res.json() as any;
  expect(body.exposedPorts ?? body.exposed_ports ?? []).toEqual([]);
});
