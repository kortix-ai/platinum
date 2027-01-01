// No single-sandbox response may carry an env_vars VALUE.
//
// GET /v1/sandboxes/:id returned the row's env_vars in plaintext: on Kortix,
// every project secret and connector credential injected into the session box.
// Any holder of the org API key could read them for every box it could list,
// and a host key for every box on its host (reported 2026-09-25 with KRTX-197).
// The response now carries the names only, as env_var_keys.
//
// Each case checks the RAW body text for the canary, not just one field, so a
// value that resurfaces under any other key fails too.
//
// Real Postgres; owns its fixtures; cleaned after.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';

// Plain words, no entropy: a realistic-looking key here trips the gitleaks hook.
const CANARY = 'this-env-value-must-never-leave-the-control-plane';

let pg: Sql | null = null;
let ORG = '', TPL = '', HOST = '', SBX = '';

function appAs(auth: () => Record<string, unknown>) {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', auth()); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
}
const owner = appAs(() => ({ role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null }));
const hostKey = appAs(() => ({ role: 'host', hostId: HOST, orgId: null, apiKeyId: null, userId: null }));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await pg`UPDATE sandboxes SET env_vars = ${pg.json({ OPENAI_API_KEY: CANARY, HOME: '/root' })} WHERE id = ${SBX}`;
});
afterAll(async () => {
  if (!pg) return;
  try {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`;
    await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

/** Asserts the response is the sandbox, names its env keys, and holds no value. */
async function expectNoEnvValue(res: Response) {
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(CANARY);
  const body = JSON.parse(text);
  expect(body.id).toBe(SBX);
  expect(body.envVars).toBeUndefined();
  expect(body.env_vars).toBeUndefined();
  expect(body.env_var_keys).toEqual(['HOME', 'OPENAI_API_KEY']);
}

dbTest('GET /:id as the org owner names the env keys and serves no value', async () => {
  await expectNoEnvValue(await owner.request(`/v1/sandboxes/${SBX}`));
});

dbTest('GET /:id as a host key (the edge) serves no value either', async () => {
  await expectNoEnvValue(await hostKey.request(`/v1/sandboxes/${SBX}`));
});

dbTest('PATCH /:id that renames returns the row without values', async () => {
  await expectNoEnvValue(await owner.request(`/v1/sandboxes/${SBX}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'env-not-served' }),
  }));
});

dbTest('PATCH /:id that changes nothing returns the row without values', async () => {
  await expectNoEnvValue(await owner.request(`/v1/sandboxes/${SBX}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'env-not-served' }),
  }));
});

dbTest('the value is still stored: redaction is in the response, not the row', async () => {
  const [row] = await pg!`SELECT env_vars FROM sandboxes WHERE id = ${SBX}`;
  expect(row!.env_vars.OPENAI_API_KEY).toBe(CANARY);
});
