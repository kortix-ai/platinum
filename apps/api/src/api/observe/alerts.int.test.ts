// GET, PUT and DELETE /v1/apps/:id/alerts, against a real Postgres.
// Run: bun test src/api/observe/alerts.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../../test/integration';
import { cleanupOrg, makeOrg } from '../../test/factories';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
const { appsRoute } = await import('../apps');
const { appAlertsRoute } = await import('./alerts');
const { apiOnError } = await import('../../apiOnError');
const { flushAudit } = await import('../../audit');
const { K, patchOrgOverride, resetConfig, setConfig } = await import('../../config');
const { requiredScope, scopeAllows } = await import('../../scopes');

const ACTOR = 'apps-alerts-int-test';
const pg = intPg(4);
let org = '', other = '', as = '';
const api = new Hono<{ Variables: { auth: any } }>();
api.use('*', async (c, next) => { c.set('auth', { orgId: as, role: 'org', userId: null, apiKeyId: null }); await next(); });
api.route('/', appsRoute).route('/', appAlertsRoute);
api.onError(apiOnError);
const call = async (method: string, path: string, body?: unknown) => {
  const r = await api.request(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  org = as = await makeOrg(pg);
  other = await makeOrg(pg);
  await setConfig(K.APPS_ENABLED, true, ACTOR);
  for (const o of [org, other]) await patchOrgOverride(o, { set: { apps: 50 } }, ACTOR);
});
afterAll(async () => {
  if (DB_READY) {
    await resetConfig(K.APPS_ENABLED, ACTOR).catch(() => {});
    for (const o of [org, other]) {
      await patchOrgOverride(o, { unset: ['apps'] }, ACTOR).catch(() => {});
      await pg`DELETE FROM apps WHERE org_id = ${o}`;
      await cleanupOrg(pg, o);
    }
  }
  await pg.end();
});
const app = async () => (await call('POST', '/', { slug: `al-${process.pid}-${Math.random().toString(36).slice(2, 8)}`, port: 80 })).body.id as string;
const alert = async (id: string, kind: string) => (await call('GET', `/${id}/alerts`)).body.alerts.find((a: any) => a.kind === kind);
const stored = async (id: string) => (await pg`SELECT alerts FROM apps WHERE id = ${id}`)[0]!.alerts;

const DOWN = { kind: 'app_down', on: true, is_default: true, threshold: null, unit: null, for_minutes: 2, email: true, webhook: true, state: 'no_data', since: null, value: null };

const OFF = (kind: string, threshold: number) => ({ ...DOWN, kind, on: false, threshold, unit: '%', for_minutes: 10, state: 'off' });

dbTest('an app nobody touched: down and deploy failed on, CPU, memory and disk off, nothing fired, nothing stored', async () => {
  const id = await app();
  expect(await call('GET', `/${id}/alerts`)).toEqual({ status: 200, body: {
    alerts: [DOWN, { ...DOWN, kind: 'deploy_failed', for_minutes: null }, OFF('cpu', 90), OFF('memory', 90), OFF('disk', 80)], events: [], channels: { email: false, webhook: false },
  } });
  expect(await stored(id)).toEqual({});
});

dbTest('a change is kept, answered as the alert now is, and undone by a delete', async () => {
  const id = await app();
  const [before] = await pg`SELECT updated_at FROM apps WHERE id = ${id}`;
  const r = await call('PUT', `/${id}/alerts/app_down`, { for_minutes: 10, email: false });
  expect(r).toEqual({ status: 200, body: { ...DOWN, is_default: false, for_minutes: 10, email: false } });
  expect(await alert(id, 'app_down')).toEqual(r.body);
  expect((await alert(id, 'deploy_failed')).is_default).toBe(true);
  expect((await call('DELETE', `/${id}/alerts/app_down`)).body).toEqual(DOWN);
  expect((await pg`SELECT updated_at FROM apps WHERE id = ${id}`)[0]).toEqual(before);
  await flushAudit();
  expect((await pg`SELECT action, metadata FROM audit_events WHERE resource_id = ${id} AND action LIKE 'app.alert.%' ORDER BY created_at`).map((e) => [e.action, e.metadata.kind]))
    .toEqual([['app.alert.update', 'app_down'], ['app.alert.reset', 'app_down']]);
});

dbTest('two people changing two alerts, or two fields of one, both get theirs', async () => {
  const id = await app();
  await Promise.all([
    call('PUT', `/${id}/alerts/app_down`, { email: false }), call('PUT', `/${id}/alerts/app_down`, { for_minutes: 30 }),
    call('PUT', `/${id}/alerts/deploy_failed`, { webhook: false }),
  ]);
  expect(await stored(id)).toEqual({ app_down: { email: false, for_minutes: 30, changed_at: expect.any(String) }, deploy_failed: { webhook: false } });
});

dbTest('turned back on, by a change or by a reset, it says since when; left on, it does not', async () => {
  const id = await app();
  expect((await call('PUT', `/${id}/alerts/deploy_failed`, { on: false })).body).toMatchObject({ on: false, is_default: false, state: 'off', value: null });
  await call('DELETE', `/${id}/alerts/deploy_failed`);
  const since = Date.parse((await stored(id)).deploy_failed.on_since);
  expect(Math.abs(Date.now() - since)).toBeLessThan(60_000);
  expect(await alert(id, 'deploy_failed')).toMatchObject({ on: true, is_default: true });
  await call('PUT', `/${id}/alerts/app_down`, { on: true });
  expect((await stored(id)).app_down).toEqual({ on: true });
  // On already, a reset is no new start: what it was to be counted from stays.
  await call('DELETE', `/${id}/alerts/deploy_failed`);
  expect(Date.parse((await stored(id)).deploy_failed.on_since)).toBe(since);
});

dbTest('another length of time is stamped, the same one is not', async () => {
  const id = await app(), at = async () => (await stored(id)).app_down.changed_at;
  await call('PUT', `/${id}/alerts/app_down`, { for_minutes: 2, email: false });
  expect(await at()).toBeUndefined();
  await call('PUT', `/${id}/alerts/app_down`, { for_minutes: 10 });
  const first = await at();
  expect(Math.abs(Date.now() - Date.parse(first))).toBeLessThan(60_000);
  await call('PUT', `/${id}/alerts/app_down`, { for_minutes: 10, email: true });
  expect(await at()).toBe(first);
  await call('DELETE', `/${id}/alerts/app_down`);
  expect(Date.parse(await at())).toBeGreaterThan(Date.parse(first));
});

dbTest('what is firing shows since when, and the last events come newest first', async () => {
  const id = await app();
  for (let i = 0; i < 52; i++) await pg`INSERT INTO app_alert_events (id, app_id, org_id, kind, ref, fired_at, resolved_at, resolution)
    VALUES (${`ale_${id}_${i}`}, ${id}, ${org}, 'deploy_failed', ${`dpl_${id}_${i}`}, now() - ${`${i + 1} hours`}::interval, now(), 'recovered')`;
  await pg`INSERT INTO app_alert_events (id, app_id, org_id, kind, detail) VALUES (${`ale_${id}`}, ${id}, ${org}, 'app_down', 'connection refused')`;
  const { alerts, events } = (await call('GET', `/${id}/alerts`)).body;
  expect(alerts[0]).toMatchObject({ kind: 'app_down', state: 'firing', since: events[0].fired_at });
  expect(events).toHaveLength(50);
  expect(events[0]).toEqual({ id: `ale_${id}`, kind: 'app_down', ref: null, fired_at: events[0].fired_at, resolved_at: null, resolution: null, value: null, limit: null, detail: 'connection refused', notices: [] });
  expect(events[1].ref).toBe(`dpl_${id}_0`);
});

dbTest('a static site is not offered an alert about a VM it does not have', async () => {
  const id = await app();
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, site_id) VALUES (${`dpl_${id}`}, ${id}, ${org}, 1, '{}'::jsonb, 'live', ${`site_${id}`})`;
  await pg`UPDATE apps SET current_deployment_id = ${`dpl_${id}`} WHERE id = ${id}`;
  expect((await call('GET', `/${id}/alerts`)).body.alerts.map((a: any) => [a.kind, a.state])).toEqual([['deploy_failed', 'ok']]);
  await pg`DELETE FROM app_deployments WHERE app_id = ${id}`;
});

dbTest('what is not there is refused, not passed over', async () => {
  const id = await app();
  for (const [kind, body, says] of [
    ['app_down', { for_minutes: 3 }, 'for_minutes'], ['app_down', { threshold: 5 }, 'threshold'], ['app_down', { on: 'no' }, 'on'],
    ['deploy_failed', { for_minutes: 5 }, 'for_minutes'], ['deploy_failed', { nope: 1 }, 'nope'], ['deploy_failed', undefined, ''],
  ] as const) {
    const r = await call('PUT', `/${id}/alerts/${kind}`, body);
    expect([kind, body, r.status]).toEqual([kind, body, 400]);
    expect(r.body.error).toContain(says);
  }
  expect((await call('PUT', `/${id}/alerts/toString`, { on: true })).status).toBe(404);
  expect((await call('GET', `/${id}/alerts?kind=app_down`)).status).toBe(400);
  expect(await stored(id)).toEqual({});
});

dbTest('another organization, and one without Apps, find nothing; reading and changing need their own scope', async () => {
  const id = await app();
  const all = () => Promise.all([call('GET', `/${id}/alerts`), call('PUT', `/${id}/alerts/app_down`, { on: false }), call('DELETE', `/${id}/alerts/app_down`)]);
  try {
    as = other;
    expect((await all()).map((r) => r.status)).toEqual([404, 404, 404]);
  } finally { as = org; }
  const { old } = await patchOrgOverride(org, { unset: ['apps'] }, ACTOR);
  try { expect((await all()).map((r) => r.status)).toEqual([404, 404, 404]); } finally { await patchOrgOverride(org, { set: { apps: old.apps as number } }, ACTOR); }
  expect(await stored(id)).toEqual({});
  const may = (method: string, path: string, scope: string) => { const need = requiredScope(method, path); return scopeAllows([scope], need.resource, need.action); };
  expect([may('GET', '/v1/apps/app_1/alerts', 'apps:read'), may('PUT', '/v1/apps/app_1/alerts/app_down', 'apps:read'), may('PUT', '/v1/apps/app_1/alerts/app_down', 'apps:write'), may('DELETE', '/v1/apps/app_1/alerts/app_down', 'apps:read')])
    .toEqual([true, false, true, false]);
});
