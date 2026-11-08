// AN INBOUND PREVIEW REQUEST MAY NOT WAKE WHAT THE SPEND LIMIT STOPPED.
//
// The edge auto-resumes a stopped sandbox by POSTing /v1/sandboxes/:id/resume
// with its HOST's key (sandboxes.auto-resume.int.test.ts). The /v1 spend gate in
// server.ts asks isOverLimit / isUserOverLimit about the CALLER — and a host
// key's org is the platform's admin org, never the sandbox owner. The handler
// itself re-asks the credit gate about the SANDBOX's org (tombstone, suspension,
// balance) but never the hard usage limit or the per-member cap. So an org that
// hit its hard limit, and stopped its boxes the way the gate leaves open to it,
// was restarted by anyone on the internet requesting the preview URL; and the
// uptime that followed is billed to the creator past their personal cap.
//
// Found while enumerating compute-starting paths for security review M5.
// The owner's own /resume already meets both checks in server.ts; an operator
// (role admin) stays exempt there and here.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { setUsageLimits } from '../spendLimits';
import { setUserLimit } from '../userSpendLimits';

process.env.MAILTRAP_API_TOKEN = '';

let pg: ReturnType<typeof postgres> | null = null;
let OVER = '', CAPPED = '', OK = '', TPL = '', HOST = '';
const CREATOR = `usr_rsl_${process.pid}`;
const sbx: Record<string, string> = {};
const appAs = (auth: Record<string, unknown>) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
};
const hostKey = () => appAs({ role: 'host', hostId: HOST, apiKeyId: 'key_host_rsl', orgId: 'org_admin', scopes: ['host:*'] });
const operator = (orgId: string) => appAs({ role: 'admin', orgId, apiKeyId: 'key_operator_rsl' });
const resume = (app: Hono, id: string) => app.request(`/v1/sandboxes/${id}/resume`, { method: 'POST', headers: { 'content-type': 'application/json' } });
const state = async (id: string) => (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0].state;
const starts = async (id: string) => (await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'`)[0].n;
// 1000 vCPU-seconds at 10 µ$ = 10,000 µ$ of period spend.
const spend = (org: string, user: string | null) => pg!`
  INSERT INTO billing_events (id, org_id, sandbox_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
  VALUES (${'be_rsl_' + Math.random().toString(36).slice(2)}, ${org}, 'sbx_rsl', ${user}, 'sandbox.uptime', 'cpu', 1000, 10, now())`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  OVER = await makeOrg(pg); CAPPED = await makeOrg(pg); OK = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  await pg`
    UPDATE hosts SET cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = 'x86', region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = '198.51.100.41', last_heartbeat = now(),
      metadata = jsonb_build_object('volChunkV', 3, 'cpu_used_pct', 1, 'load1', 0.5, 's3Configured', true, 'dataRoot', '/var/platinum/data')
    WHERE id = ${HOST}`;
  sbx.over = await makeSandbox(pg, { orgId: OVER, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  sbx.overOp = await makeSandbox(pg, { orgId: OVER, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  sbx.capped = await makeSandbox(pg, { orgId: CAPPED, templateId: TPL, hostId: HOST }, { state: 'stopped', createdBy: CREATOR });
  sbx.ok = await makeSandbox(pg, { orgId: OK, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  await spend(OVER, null);
  await setUsageLimits(OVER, 5_000, null);          // $0.005 cap, $0.01 spent
  await spend(CAPPED, CREATOR);
  await setUserLimit(CAPPED, CREATOR, 5_000);
});

afterAll(async () => {
  if (!pg) return;
  const ids = Object.values(sbx);
  if (ids.length) await pg`DELETE FROM host_commands WHERE sandbox_id IN ${pg(ids)}`;
  for (const org of [OVER, CAPPED, OK]) await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  for (const org of [OVER, CAPPED, OK]) await cleanupOrg(pg, org);
  await pg.end();
});

dbTest("the edge's host key cannot wake a sandbox whose org is over its hard limit: 402, still stopped, no start", async () => {
  const r = await resume(hostKey(), sbx.over);
  expect(r.status, await r.clone().text()).toBe(402);
  expect(((await r.json()) as any).code).toBe('usage_limit_exceeded');
  expect(await state(sbx.over)).toBe('stopped');
  expect(await starts(sbx.over)).toBe(0);
});

dbTest("nor one whose creator is over their personal cap: 402, still stopped, no start", async () => {
  const r = await resume(hostKey(), sbx.capped);
  expect(r.status, await r.clone().text()).toBe(402);
  expect(((await r.json()) as any).code).toBe('user_usage_limit_exceeded');
  expect(await state(sbx.capped)).toBe('stopped');
  expect(await starts(sbx.capped)).toBe(0);
});

dbTest('the host key still wakes a sandbox of an org within its limits', async () => {
  const r = await resume(hostKey(), sbx.ok);
  expect(r.status, await r.text()).toBe(200);
  expect(await state(sbx.ok)).toBe('starting');
  expect(await starts(sbx.ok)).toBe(1);
});

dbTest('an operator (role admin) stays exempt, as in the server.ts gate', async () => {
  const r = await resume(operator(OVER), sbx.overOp);
  expect(r.status, await r.text()).toBe(200);
  expect(await state(sbx.overOp)).toBe('starting');
});
