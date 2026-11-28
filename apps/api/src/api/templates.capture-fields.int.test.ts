// The three stateful-capture fields reach the template row from every build
// route that documents them.
//
//   1. POST /from-spec (the route the SDKs' Template.build() posts to) took no
//      capture fields: zod dropped `capture`, `capture_condition` and
//      `capture_env`, the row stayed capture='none', and a template built from
//      code could never start sandboxes warm.
//   2. POST /from-image read only `captureCondition`. A caller who used the
//      `capture_condition` spelling of /derive and /from-build got
//      capture='stateful' with NO condition, so the bake snapshotted the
//      builder the moment it booted, before the app inside was ready.
//
// Run:
//   DATABASE_URL=... bun test src/api/templates.capture-fields.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeHost, makeCreditAccount, cleanupOrg } from '../test/factories';
import { templatesRoute } from './templates';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
let currentAuth: AuthCtx;

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 50_000_000);          // $50: the credit gate admits
  HOST = await makeHost(pg, { state: 'ready' });
  currentAuth = { role: 'org', orgId: ORG, apiKeyId: `key_${ORG}`, userId: 'usr_capture_int' } as AuthCtx;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE payload->>'templateId' IN (SELECT id FROM templates WHERE org_id = ${ORG})`;
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM credit_ledger WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
}, 60_000);

const post = async (path: string, body: Record<string, unknown>) => {
  const res = await app.request(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
};

const row = async (id: string) => {
  const [r] = await pg!`SELECT capture, capture_condition, capture_env, build_spec FROM templates WHERE id = ${id}`;
  return r as { capture: string; capture_condition: any; capture_env: any; build_spec: any };
};

const CONDITION = { cmd: 'test -f /dev/shm/ready', timeoutSec: 120 };

dbTest('from-spec stores capture, capture_condition and capture_env', async () => {
  const r = await post('/from-spec', {
    name: 'capture-spec', base_image: 'alpine:3.20',
    capture: 'stateful', capture_condition: CONDITION, capture_env: { PROJECT: 'p1' },
  });
  expect(r.status).toBe(202);
  const t = await row(r.body.id);
  expect(t.capture).toBe('stateful');
  expect(t.capture_condition).toEqual(CONDITION);
  expect(t.capture_env).toEqual({ PROJECT: 'p1' });
});

dbTest('from-spec keeps capture_env out of the stored build recipe', async () => {
  const r = await post('/from-spec', {
    name: 'capture-spec-recipe', base_image: 'alpine:3.20',
    capture: 'stateful', capture_condition: CONDITION, capture_env: { TOKEN: 'tok-not-in-recipe' },
  });
  expect(r.status).toBe(202);
  const t = await row(r.body.id);
  expect(t.capture_env).toEqual({ TOKEN: 'tok-not-in-recipe' });
  expect(JSON.stringify(t.build_spec)).not.toContain('tok-not-in-recipe');
  expect(t.build_spec.capture).toBe('stateful');
});

dbTest('from-spec without capture fields builds a plain template', async () => {
  const r = await post('/from-spec', { name: 'capture-spec-none', base_image: 'alpine:3.20' });
  expect(r.status).toBe(202);
  const t = await row(r.body.id);
  expect(t.capture).toBe('none');
  expect(t.capture_condition).toBeNull();
  expect(t.capture_env).toBeNull();
});

dbTest('from-image reads the capture_condition spelling', async () => {
  const r = await post('/from-image', {
    name: 'capture-image-snake', image: 'alpine:3.20', capture: 'stateful', capture_condition: CONDITION,
  });
  expect(r.status).toBe(202);
  const t = await row(r.body.id ?? r.body.template_id);
  expect(t.capture).toBe('stateful');
  expect(t.capture_condition).toEqual(CONDITION);
});

dbTest('from-image still reads the captureCondition spelling', async () => {
  const r = await post('/from-image', {
    name: 'capture-image-camel', image: 'alpine:3.20', capture: 'stateful', captureCondition: CONDITION,
  });
  expect(r.status).toBe(202);
  const t = await row(r.body.id ?? r.body.template_id);
  expect(t.capture_condition).toEqual(CONDITION);
});
