// PTXP (the Platinum Experience) is a per-org feature: flags.ptxp_enabled,
// default off, with limits.org_overrides[orgId].ptxp to enable (or disable) one
// org. These run against real config rows: the default, both override
// directions, the Admin PATCH that grants it, and GET /v1/auth/me
// features.ptxpEnabled, which the web, the installer/releases routes and both
// CLIs read.
//
// Run:
//   DATABASE_URL=... bun test src/ptxpFlag.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { cfgJson, K, loadConfig, ptxpEnabled, setConfig } from './config';
import { adminRoute } from './api/admin';
import { authRoute } from './api/auth';

const ACTOR = 'ptxpFlag.int';
const CFG_KEYS = [K.ORG_OVERRIDES, K.PTXP] as const;
let pg: ReturnType<typeof postgres> | null = null;
let saved: Array<{ key: string; value: unknown; updated_by: string | null }> = [];
let ON = '', OFF = '';

function meApp(orgId: string) {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { orgId, role: 'member', orgRole: 'owner', apiKeyId: 'key_ptxp_flag', scopes: ['*'] });
    await next();
  });
  app.route('/v1/auth', authRoute);
  return app;
}
async function meSays(orgId: string): Promise<unknown> {
  const r = await meApp(orgId).request('/v1/auth/me');
  expect(r.status).toBe(200);
  return ((await r.json()) as any).features?.ptxpEnabled;
}

const adminApp = new Hono<{ Variables: { auth: any } }>();
adminApp.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: 'org_admin', userId: 'usr_ptxp_flag', apiKeyId: 'key_ptxp_flag_admin' });
  await next();
});
adminApp.route('/a', adminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  ON = await makeOrg(pg);
  OFF = await makeOrg(pg);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const r of saved) {
    await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, ${r.updated_by})`;
  }
  if (ON) await cleanupOrg(pg, ON);
  if (OFF) await cleanupOrg(pg, OFF);
  await loadConfig();
  await pg.end();
});

dbTest('off by default for every org, and /v1/auth/me says so', async () => {
  expect(ptxpEnabled(ON)).toBe(false);
  expect(ptxpEnabled(OFF)).toBe(false);
  expect(ptxpEnabled('')).toBe(false);
  expect(ptxpEnabled(null)).toBe(false);
  expect(await meSays(ON)).toBe(false);
});

dbTest('the Admin PATCH grants one org and leaves the others off', async () => {
  await setConfig(K.ORG_OVERRIDES, { [ON]: { tier: 'pro', futureField: 'kept' } }, ACTOR);
  const r = await adminApp.request(`/a/org-overrides/${ON}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ set: { ptxp: true } }),
  });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.old).toMatchObject({ tier: 'pro', futureField: 'kept' });
  expect(body.entry).toEqual({ tier: 'pro', futureField: 'kept', ptxp: true });
  await loadConfig();
  expect(cfgJson<Record<string, any>>(K.ORG_OVERRIDES)?.[ON]).toEqual({ tier: 'pro', futureField: 'kept', ptxp: true });
  expect(ptxpEnabled(ON)).toBe(true);
  expect(ptxpEnabled(OFF)).toBe(false);
  expect(await meSays(ON)).toBe(true);
  expect(await meSays(OFF)).toBe(false);
});

dbTest('the flag on enables everyone except an org overridden off', async () => {
  await setConfig(K.PTXP, true, ACTOR);
  await setConfig(K.ORG_OVERRIDES, { [OFF]: { ptxp: false } }, ACTOR);
  await loadConfig();
  expect(ptxpEnabled(ON)).toBe(true);
  expect(ptxpEnabled(OFF)).toBe(false);
  expect(await meSays(OFF)).toBe(false);
  await setConfig(K.PTXP, false, ACTOR);
  await setConfig(K.ORG_OVERRIDES, {}, ACTOR);
  await loadConfig();
  expect(ptxpEnabled(ON)).toBe(false);
});

dbTest('a non-boolean override is not an enable', async () => {
  await setConfig(K.ORG_OVERRIDES, { [ON]: { ptxp: 1 } }, ACTOR);
  await loadConfig();
  expect(ptxpEnabled(ON)).toBe(false);
  await setConfig(K.ORG_OVERRIDES, {}, ACTOR);
  await loadConfig();
});
