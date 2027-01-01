// A restricted browser not recorded at the current restricted CDP generation (restrictedGate.ts) is
// woken only by its own resume (service.ts resumeBrowser, which revokes its URLs and upgrades the
// guest before minting one): never by the host edge's wake-on-connect, nor the owner's /start or
// /resume through the sandbox API. Against real Postgres and the real sandbox routes.

import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from '../api/sandboxes';
import { CDP_ACCESS_ENV, RESTRICTED_GENERATION } from './image';

process.env.MAILTRAP_API_TOKEN = '';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '';
const appAs = (auth: Record<string, unknown>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
};
const hostKey = () => appAs({ role: 'host', hostId: HOST, apiKeyId: 'key_host_rw', orgId: 'org_admin', scopes: ['host:*'] });
const owner = () => appAs({ role: 'org', orgId: ORG, apiKeyId: 'key_owner_rw', scopes: ['*'] });
const post = (app: Hono, path: string, browserId?: string) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' } }, browserId ? { __serviceMetadata: { browser_id: browserId } } : undefined);
const state = async (id: string) => (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0].state;
const starts = async (id: string) => (await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'`)[0].n;

/** A stopped browser sandbox on the test host: restricted or not, recorded at `version`. */
async function browserBox(restricted: boolean, version: number | null): Promise<{ sbx: string; brw: string }> {
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await pg!`UPDATE sandboxes SET env_vars = ${pg!.json(restricted ? { [CDP_ACCESS_ENV]: 'restricted', PT_BROWSER_TZ: 'UTC' } : { PT_BROWSER_TZ: 'UTC' })} WHERE id = ${sbx}`;
  const brw = `brw_${ulid()}`;
  await pg!`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, restricted_cdp_version) VALUES (${brw}, ${ORG}, ${sbx}, now(), ${version})`;
  return { sbx, brw };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`
    UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = 'x86', region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = '198.51.100.42', last_heartbeat = now(),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'load1', 0.5, 's3Configured', true, 'dataRoot', '/var/platinum/data')
    WHERE id = ${HOST}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM browsers WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('the edge\'s wake-on-connect does not wake a restricted browser recorded stale: 403, still stopped, no start', async () => {
  for (const version of [null, RESTRICTED_GENERATION - 1]) {
    const { sbx } = await browserBox(true, version);
    const r = await post(hostKey(), `/v1/sandboxes/${sbx}/resume`);
    expect([version, r.status, ((await r.json()) as any).code]).toEqual([version, 403, 'browser_restricted_stale']);
    expect([await state(sbx), await starts(sbx)]).toEqual(['stopped', 0]);
  }
});

dbTest('nor the owner\'s /start or /resume through the sandbox API: 409, still stopped', async () => {
  const { sbx } = await browserBox(true, null);
  for (const path of ['start', 'resume']) {
    const r = await post(owner(), `/v1/sandboxes/${sbx}/${path}`);
    expect([path, r.status, ((await r.json()) as any).code]).toEqual([path, 409, 'browser_restricted_stale']);
  }
  expect([await state(sbx), await starts(sbx)]).toEqual(['stopped', 0]);
});

dbTest('the browser\'s own resume wakes it; another browser\'s mark does not', async () => {
  const { sbx, brw } = await browserBox(true, null);
  expect((await post(owner(), `/v1/sandboxes/${sbx}/resume`, `brw_${ulid()}`)).status).toBe(409);
  const r = await post(owner(), `/v1/sandboxes/${sbx}/resume`, brw);
  expect(r.status, await r.clone().text()).toBe(200);
  expect([await state(sbx), await starts(sbx)]).toEqual(['starting', 1]);
});

dbTest('a restricted browser recorded current, or a full-access one, is woken by a connection as before', async () => {
  for (const [restricted, version] of [[true, RESTRICTED_GENERATION], [true, RESTRICTED_GENERATION + 1], [false, null]] as const) {
    const { sbx } = await browserBox(restricted, version);
    const r = await post(hostKey(), `/v1/sandboxes/${sbx}/resume`);
    expect([restricted, version, r.status], await r.clone().text()).toEqual([restricted, version, 200]);
    expect([await state(sbx), await starts(sbx)]).toEqual(['starting', 1]);
  }
});

dbTest('a live link\'s own guest URL goes through the same gate: refused for a restricted browser recorded stale, through when current', async () => {
  const { mintExposedPortUrl } = await import('../api/sandboxes');
  const { liveUpgrade } = await import('./liveRelay');
  const { mintLiveToken } = await import('./live');
  const out: Record<string, string> = {};
  for (const [label, restricted, version, sealed] of [['stale', true, null, false], ['current', true, RESTRICTED_GENERATION, false], ['full access', false, null, false],
    ['sealed, full access', false, null, true], ['sealed, restricted current', true, RESTRICTED_GENERATION, true]] as const) {
    // A running browser whose CDP port is exposed, as a live link finds it.
    const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { id: `sbx_${ulid()}`, state: 'running' });
    await pg!`UPDATE sandboxes SET env_vars = ${pg!.json(restricted ? { [CDP_ACCESS_ENV]: 'restricted' } : {})}, exposed_ports = '[3000]'::jsonb,
               metadata = ${pg!.json({ exposures: { 3000: { public: false, has_token: true, generation: 0 } } })} WHERE id = ${sbx}`;
    const brw = `brw_${ulid()}`;
    await pg!`INSERT INTO browsers (id, org_id, sandbox_id, ready_at, restricted_cdp_version, cdp_access, sealed_at)
              VALUES (${brw}, ${ORG}, ${sbx}, now(), ${version}, ${restricted ? 'restricted' : 'full'}, ${sealed ? new Date() : null})`;
    const u = new URL((await mintExposedPortUrl(sbx, 3000, 60))!.url);
    u.searchParams.set('t', mintLiveToken({ s: sbx, b: brw, o: ORG, m: 'view', k: `lvl_${ulid()}`, g: 0, x: Math.floor(Date.now() / 1000) + 60 }));
    const r = await liveUpgrade(new Request(u.toString(), { headers: { host: u.host, upgrade: 'websocket' } }));
    out[label] = r instanceof Response ? String(r.headers.get('x-pt-edge-verdict')) : 'through';
  }
  // A full-CDP browser that holds a sealed profile's state gets no live connection; a restricted one does.
  expect(out).toEqual({ stale: 'live-restricted-stale', current: 'through', 'full access': 'through',
    'sealed, full access': 'live-sealed-full-cdp', 'sealed, restricted current': 'through' });
});

dbTest('the operator\'s revoke route: admin only, and a dry run unless told otherwise', async () => {
  const { adminBrowsersRoute } = await import('../api/adminBrowsers');
  const as = (auth: Record<string, unknown>) => {
    const app = new Hono();
    app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
    app.route('/internal/admin', adminBrowsersRoute);
    return app;
  };
  const { sbx } = await browserBox(true, null);
  const path = '/internal/admin/browsers/restricted-revoke-stale';
  expect((await owner().request(path, { method: 'POST' })).status).toBe(404);
  expect((await as({ role: 'org', orgId: ORG }).request(path, { method: 'POST' })).status).toBe(403);
  const r = await as({ role: 'admin', orgId: ORG, apiKeyId: null }).request(path, { method: 'POST' });
  const body = await r.json() as { dry_run: boolean; generation: number; stale: number };
  expect([r.status, body.dry_run, body.generation]).toEqual([200, true, RESTRICTED_GENERATION]);
  expect(body.stale).toBeGreaterThanOrEqual(1);
  // Counted only: the stale browser's sandbox is as it was.
  expect(await state(sbx)).toBe('stopped');
});
