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
import { BROWSER_KINDS } from '../browsers/image';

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

// The browser templates built below are global (org_id NULL), so they are removed by id.
const globalIds: string[] = [];

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE payload->>'templateId' IN (SELECT id FROM templates WHERE org_id = ${ORG})`;
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`;
  if (globalIds.length) {
    await pg`DELETE FROM host_commands WHERE payload->>'templateId' = ANY(${globalIds})`;
    await pg`DELETE FROM templates WHERE id = ANY(${globalIds})`;
  }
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

// The browser templates go through these routes too (browsers/service.ts buildTemplate posts each
// kind's build to its route). The headless one is a spec build: its condition must arrive under
// the one name from-spec reads, and its font step reach the host. Built as the operator path
// builds them, global and by a platform admin, from the very bodies it sends: their entrypoints
// are over a tenant template's cap (TEMPLATE_CMD_MAX) and within a global one's.
const templateOf = async (id: string) => {
  const [t] = await pg!`SELECT capture, capture_condition, capture_env, entrypoint, image, org_id FROM templates WHERE id = ${id}`;
  const [hc] = await pg!`SELECT op, payload FROM host_commands WHERE payload->>'templateId' = ${id}`;
  return { t, hc };
};
const asOperator = async (route: string, body: Record<string, unknown>) => {
  const was = currentAuth;
  currentAuth = { ...was, role: 'admin' } as AuthCtx;
  try {
    const r = await post(route, { ...body, global: true, name: `${body.name}-${ORG.toLowerCase().replace(/_/g, '-')}`.slice(0, 64) });
    if (r.body?.id) globalIds.push(r.body.id);
    return r;
  } finally { currentAuth = was; }
};

dbTest('the headless browser template reaches its row and its host command whole through from-spec', async () => {
  const { route, build: { global: _, ...build } } = BROWSER_KINDS.headless;
  const r = await asOperator(route, { ...build, name: 'capture-browser-headless' });
  expect(r.status).toBe(202);
  const { t, hc } = await templateOf(r.body.id);
  expect(t.org_id).toBeNull();
  expect([t.capture, t.capture_condition, t.capture_env]).toEqual(['stateful', build.capture_condition, build.capture_env]);
  expect([t.image, t.entrypoint]).toEqual([build.base_image, build.entrypoint]);
  expect(hc.op).toBe('template.build_from_spec');
  expect([hc.payload.baseImage, hc.payload.steps, hc.payload.entrypoint]).toEqual([build.base_image, build.steps, build.entrypoint]);
});

dbTest('the headful browser template is a spec build too: its display server and live-view files in its steps', async () => {
  const { route, build: { global: _, ...build } } = BROWSER_KINDS.headful;
  expect(route).toBe('/from-spec');
  const r = await asOperator(route, { ...build, name: 'capture-browser-headful' });
  expect(r.status).toBe(202);
  const { t, hc } = await templateOf(r.body.id);
  expect(t.org_id).toBeNull();
  // from-spec reads the capture condition as capture_condition: the recipe's, as it is.
  expect([t.capture, t.capture_condition, t.capture_env]).toEqual(['stateful', build.capture_condition, build.capture_env]);
  expect([t.image, t.entrypoint]).toEqual([build.base_image, build.entrypoint]);
  expect(hc.op).toBe('template.build_from_spec');
  expect([hc.payload.baseImage, hc.payload.steps, hc.payload.entrypoint]).toEqual([build.base_image, build.steps, build.entrypoint]);
});
