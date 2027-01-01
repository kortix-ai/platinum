// The PTXP internal-beta switch (api/ptxpAdmin.ts) against real config and org
// rows: admin only; an org found by id, slug or member email; only the `ptxp`
// field of that org's override changes and every other org's entry stays
// byte-identical; an external org needs {external: true}; every change writes
// an audit row; GET /v1/auth/me follows.
//
// Run:
//   DATABASE_URL=... bun test src/api/ptxpAdmin.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { cfgJson, K, loadConfig, setConfig } from '../config';
import { ptxpAdminRoute } from './ptxpAdmin';
import { authRoute } from './auth';

const ACTOR = 'ptxpAdmin.int';
const CFG_KEYS = [K.ORG_OVERRIDES, K.PTXP] as const;
let pg: ReturnType<typeof postgres> | null = null;
let saved: Array<{ key: string; value: unknown; updated_by: string | null }> = [];
let INTERNAL = '', EXTERNAL = '', OTHER = '', SHARED = '';
const USERS: string[] = [];
const tag = Math.random().toString(36).slice(2, 8);
const EMAIL = `ptxp-admin-${tag}@kortix.ai`;
const SHARED_EMAIL = `ptxp-shared-${tag}@example.com`;
const SLUG = `ptxp-admin-slug-${tag}`;

function app(role: string) {
  const a = new Hono<{ Variables: { auth: any } }>();
  a.use('*', async (c, next) => {
    c.set('auth', { role, orgId: 'org_admin', userId: role === 'admin' ? 'usr_ptxp_admin' : null, apiKeyId: null });
    await next();
  });
  a.route('/p', ptxpAdminRoute);
  return a;
}
const admin = app('admin');
const call = (method: string, path: string, body?: unknown, a = admin) =>
  a.request(`/p${path}`, { method, headers: { 'content-type': 'application/json', 'x-pt-operator': 'int-test' }, body: body === undefined ? undefined : JSON.stringify(body) });

async function meSays(orgId: string): Promise<unknown> {
  const a = new Hono<{ Variables: { auth: any } }>();
  a.use('*', async (c, next) => { c.set('auth', { orgId, role: 'org', orgRole: 'owner', apiKeyId: 'key_ptxp_admin', scopes: ['*'] }); await next(); });
  a.route('/v1/auth', authRoute);
  const r = await a.request('/v1/auth/me');
  expect(r.status).toBe(200);
  return ((await r.json()) as any).features?.ptxpEnabled;
}
const overrides = () => cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
const stored = async () => ((await pg!`SELECT value FROM app_config WHERE key = ${K.ORG_OVERRIDES}`) as any[])[0]?.value ?? {};
const audits = async (orgId: string) => await pg!`
  SELECT action, metadata, actor_user_id FROM audit_events WHERE org_id = ${orgId} AND action LIKE 'ptxp.%' ORDER BY created_at, id` as any[];

async function member(orgId: string, email: string) {
  const id = `usr_${tag}_${USERS.length}`;
  if (!(await pg!`SELECT 1 FROM bauth_user WHERE email = ${email}`).length) {
    await pg!`INSERT INTO bauth_user (id, email, email_verified, name, created_at, updated_at) VALUES (${id}, ${email}, true, 'ptxp test', now(), now())`;
    USERS.push(id);
  }
  const [u] = await pg!`SELECT id FROM bauth_user WHERE email = ${email}` as any[];
  await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${'mem_' + orgId + u.id}, ${orgId}, ${u.id}, 'owner', now())`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  INTERNAL = await makeOrg(pg, { internal: true });
  EXTERNAL = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  SHARED = await makeOrg(pg, { internal: true });
  await pg`UPDATE bauth_organization SET slug = ${SLUG} WHERE id = ${INTERNAL}`;
  await member(INTERNAL, EMAIL);
  await member(EXTERNAL, SHARED_EMAIL);
  await member(SHARED, SHARED_EMAIL);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  for (const r of saved) {
    await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, ${r.updated_by})`;
  }
  for (const o of [INTERNAL, EXTERNAL, OTHER, SHARED]) if (o) {
    await pg`DELETE FROM bauth_member WHERE organization_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  if (USERS.length) await pg`DELETE FROM bauth_user WHERE id IN ${pg(USERS)}`;
  await loadConfig();
  await pg.end();
});

dbTest('only a platform admin reaches it: every other role is refused before anything is read or written', async () => {
  await setConfig(K.ORG_OVERRIDES, { [OTHER]: { tier: 'pro' } }, ACTOR);
  await loadConfig();
  const before = JSON.stringify(await stored());
  for (const role of ['org', 'host', 'cache']) {
    const a = app(role);
    for (const [m, p] of [['GET', '/orgs'], ['GET', `/orgs/search?q=${INTERNAL}`], ['PUT', `/orgs/${INTERNAL}`], ['DELETE', `/orgs/${INTERNAL}`]] as const) {
      const r = await call(m, p, m === 'PUT' ? { external: true } : undefined, a);
      expect(r.status).toBe(403);
      expect(JSON.stringify(await r.json())).not.toContain('ptxp');
    }
  }
  expect(JSON.stringify(await stored())).toBe(before);
  expect(await audits(INTERNAL)).toEqual([]);
});

dbTest('enable by member email writes only ptxp on that org, other entries byte-identical, audited, /v1/auth/me follows', async () => {
  const others = {
    [OTHER]: { tier: 'pro', regions: [], futureField: { nested: [1, 'two'] } },
    org_not_in_db_anymore: { volumes: false, inflight: 7 },
  };
  await setConfig(K.ORG_OVERRIDES, { ...others, [INTERNAL]: { tier: 'pro', futureField: 'kept' } }, ACTOR);
  await loadConfig();
  const othersBefore = Object.fromEntries(Object.keys(others).map((k) => [k, JSON.stringify((overrides() as any)[k])]));
  expect(await meSays(INTERNAL)).toBe(false);

  const r = await call('PUT', `/orgs/${encodeURIComponent(EMAIL.toUpperCase())}`);
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body).toMatchObject({ ok: true, changed: true, org: { id: INTERNAL, internal: true, ptxp: true, members: 1 } });

  const now = await stored();
  expect(now[INTERNAL]).toEqual({ tier: 'pro', futureField: 'kept', ptxp: true });
  for (const k of Object.keys(others)) expect(JSON.stringify(now[k])).toBe(othersBefore[k]);
  expect(Object.keys(now).sort()).toEqual([...Object.keys(others), INTERNAL].sort());
  expect(await meSays(INTERNAL)).toBe(true);
  expect(await meSays(OTHER)).toBe(false);

  const a = await audits(INTERNAL);
  expect(a).toHaveLength(1);
  expect(a[0].action).toBe('ptxp.org_enabled');
  expect(a[0].actor_user_id).toBe('usr_ptxp_admin');
  expect(a[0].metadata).toMatchObject({ enabled: true, internal: true, beta: 'internal', actor_role: 'admin', credential: 'session', claimed_operator: 'int-test' });

  // Again: no write, no second audit row.
  const again = await call('PUT', `/orgs/${INTERNAL}`);
  expect((await again.json() as any).changed).toBe(false);
  expect(await audits(INTERNAL)).toHaveLength(1);

  // The list names it, with what an operator needs to recognise it.
  const list = await (await call('GET', '/orgs')).json() as any;
  expect(list.default_enabled).toBe(false);
  expect(list.orgs.map((o: any) => o.id)).toEqual([INTERNAL]);
  expect(list.orgs[0]).toMatchObject({ id: INTERNAL, name: 'test org', slug: SLUG, members: 1, internal: true, ptxp: true });
  expect(typeof list.orgs[0].created_at).toBe('string');
});

dbTest('disable by slug removes only the ptxp field; the org entry and the others stay as they were', async () => {
  const othersBefore = JSON.stringify({ ...overrides(), [INTERNAL]: undefined });
  const r = await call('DELETE', `/orgs/${SLUG}`);
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({ ok: true, changed: true, org: { id: INTERNAL, slug: SLUG, ptxp: false } });
  const now = await stored();
  expect(now[INTERNAL]).toEqual({ tier: 'pro', futureField: 'kept' });
  expect(JSON.stringify({ ...now, [INTERNAL]: undefined })).toBe(othersBefore);
  expect(await meSays(INTERNAL)).toBe(false);
  const a = await audits(INTERNAL);
  expect(a.map((x) => x.action)).toEqual(['ptxp.org_enabled', 'ptxp.org_disabled']);
  expect(a[1].metadata).toMatchObject({ enabled: false });
  expect((await (await call('GET', '/orgs')).json() as any).orgs).toEqual([]);
  // Disabling an org that is already off changes and audits nothing.
  expect((await (await call('DELETE', `/orgs/${INTERNAL}`)).json() as any).changed).toBe(false);
  expect(await audits(INTERNAL)).toHaveLength(2);
});

dbTest('an org that is not internal is refused unless the request says external beta', async () => {
  const before = JSON.stringify(await stored());
  const r = await call('PUT', `/orgs/${EXTERNAL}`);
  expect(r.status).toBe(409);
  expect(await r.json()).toMatchObject({ code: 'external_org', org: { id: EXTERNAL, internal: false } });
  expect(JSON.stringify(await stored())).toBe(before);
  expect(await audits(EXTERNAL)).toEqual([]);

  const ok = await call('PUT', `/orgs/${EXTERNAL}`, { external: true });
  expect(ok.status).toBe(200);
  expect((await stored())[EXTERNAL]).toEqual({ ptxp: true });
  expect((await audits(EXTERNAL))[0].metadata).toMatchObject({ beta: 'external', internal: false });
  const list = await (await call('GET', '/orgs')).json() as any;
  expect(list.orgs).toEqual([expect.objectContaining({ id: EXTERNAL, internal: false })]);

  // Off again: an entry that only held ptxp is removed whole.
  expect((await call('DELETE', `/orgs/${EXTERNAL}`)).status).toBe(200);
  expect(EXTERNAL in (await stored())).toBe(false);
});

dbTest('an email in several orgs is ambiguous and an unknown ref is 404: neither writes', async () => {
  const before = JSON.stringify(await stored());
  const amb = await call('PUT', `/orgs/${SHARED_EMAIL}`);
  expect(amb.status).toBe(409);
  const j = await amb.json() as any;
  expect(j.code).toBe('ambiguous');
  expect(j.orgs.map((o: any) => o.id).sort()).toEqual([EXTERNAL, SHARED].sort());
  const missing = await call('PUT', '/orgs/org_does_not_exist_' + tag);
  expect(missing.status).toBe(404);
  expect((await call('DELETE', '/orgs/nobody-' + tag + '@kortix.ai')).status).toBe(404);
  expect(JSON.stringify(await stored())).toBe(before);
});

dbTest('search finds an org by id, slug fragment and member email fragment, with its PTXP state', async () => {
  const byId = await (await call('GET', `/orgs/search?q=${INTERNAL}`)).json() as any;
  expect(byId.orgs[0]).toMatchObject({ id: INTERNAL, ptxp: false, internal: true });
  const byEmail = await (await call('GET', `/orgs/search?q=${encodeURIComponent('ptxp-admin-' + tag)}`)).json() as any;
  expect(byEmail.orgs.map((o: any) => o.id)).toEqual([INTERNAL]);
  // LIKE wildcards in the query are literal.
  expect((await (await call('GET', '/orgs/search?q=%25')).json() as any).orgs.every((o: any) => o.id.includes('%') || (o.name ?? '').includes('%') || (o.slug ?? '').includes('%'))).toBe(true);
});

dbTest('with PTXP on for everyone, disable keeps that one org off with an explicit false', async () => {
  await setConfig(K.PTXP, true, ACTOR);
  await loadConfig();
  expect(await meSays(OTHER)).toBe(true);
  const r = await call('DELETE', `/orgs/${OTHER}`);
  expect(r.status).toBe(200);
  expect((await stored())[OTHER]).toEqual({ tier: 'pro', regions: [], futureField: { nested: [1, 'two'] }, ptxp: false });
  expect(await meSays(OTHER)).toBe(false);
  await setConfig(K.PTXP, false, ACTOR);
  await loadConfig();
});
