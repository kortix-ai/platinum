// GET /v1/sandboxes/:id/events: org scoping, redaction, paging.
//
// host_events is an operator log; its messages and contexts carry host ids,
// guest addresses and command errors. The customer route must show an
// allowlist of kinds as fixed text and never forward a row.
//
// Real Postgres; owns its fixtures; cleaned after.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { publicSandboxEvent } from '../sandboxTimeline';

// Plain words, no entropy.
const SECRET_HOST_NOTE = 'internal-host-note-10.42.7.9-panic-stack-frame';

let pg: Sql | null = null;
let ORG = '', OTHER = '', TPL = '', HOST = '', SBX = '', OTHER_SBX = '';

function appAs(orgId: () => string) {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'user', orgId: orgId(), orgRole: 'owner', apiKeyId: null, userId: null }); await next(); });
  app.route('/v1/sandboxes', sandboxesRoute);
  return app;
}
const owner = appAs(() => ORG);
const stranger = appAs(() => OTHER);

async function event(id: string, sbx: string, kind: string, severity: string, message: string, secsAgo: number, context: object | null = null) {
  await pg!`INSERT INTO host_events (id, ts, host_id, sandbox_id, kind, severity, message, context)
            VALUES (${id}, now() - (${secsAgo} || ' seconds')::interval, ${HOST}, ${sbx}, ${kind}, ${severity}, ${message}, ${context ? pg!.json(context as any) : null})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  OTHER_SBX = await makeSandbox(pg, { orgId: OTHER, templateId: TPL, hostId: HOST }, { state: 'stopped' });
  const t = SBX.slice(-6);
  await event(`evt_${t}_1`, SBX, 'failed_start', 'error', `cmd failed on ${HOST}: ${SECRET_HOST_NOTE}`, 50, { hostIp: '10.42.7.9', stack: SECRET_HOST_NOTE });
  await event(`evt_${t}_2`, SBX, 'vm_disk_pressure', 'warn', `rootfs 91% on ${HOST}`, 40, { usedPct: 91, availBytes: 1234, hostId: HOST, leak: SECRET_HOST_NOTE });
  await event(`evt_${t}_3`, SBX, 'cmd_failed', 'error', `internal ${SECRET_HOST_NOTE}`, 30);
  await event(`evt_${t}_4`, SBX, 'host_lost', 'error', `host ${HOST} lost`, 20);
  await event(`evt_${t}_5`, SBX, 'start_ram_not_restored', 'warn', 'restore=disk_only', 10);
  await event(`evt_${t}_x`, OTHER_SBX, 'failed_start', 'error', 'other org event', 5);
});
afterAll(async () => {
  if (!pg) return;
  try {
    await pg`DELETE FROM host_events WHERE sandbox_id IN (${SBX}, ${OTHER_SBX})`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${SBX}, ${OTHER_SBX})`;
    await pg`DELETE FROM sandboxes WHERE id IN (${SBX}, ${OTHER_SBX})`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
    await cleanupOrg(pg, OTHER);
  } finally {
    await pg.end();
  }
});

dbTest('the owner sees customer-facing events, newest first, in the documented shape', async () => {
  const res = await owner.request(`/v1/sandboxes/${SBX}/events`);
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.next_cursor).toBeNull();
  expect(body.events.map((e: any) => e.type)).toEqual(['memory_not_restored', 'disk_pressure', 'start_failed']);
  const pressure = body.events[1];
  expect(Object.keys(pressure).sort()).toEqual(['detail', 'id', 'message', 'severity', 'time', 'type']);
  expect(pressure.severity).toBe('warn');
  expect(pressure.detail).toEqual({ used_pct: 91, avail_bytes: 1234 });
  expect(new Date(pressure.time).toISOString()).toBe(pressure.time);
});

dbTest('nothing internal leaves: no host id, address, raw message or operator-only kind', async () => {
  const text = await (await owner.request(`/v1/sandboxes/${SBX}/events`)).text();
  expect(text).not.toContain(HOST);
  expect(text).not.toContain('10.42.7.9');
  expect(text).not.toContain(SECRET_HOST_NOTE);
  expect(text).not.toContain('host_id');
  expect(text).not.toContain('cmd_failed');
  expect(text).not.toContain('host_lost');
  expect(text).not.toContain('other org event');
});

dbTest("another org's sandbox is a 404, same as GET /:id", async () => {
  const res = await stranger.request(`/v1/sandboxes/${SBX}/events`);
  expect(res.status).toBe(404);
  expect((await stranger.request(`/v1/sandboxes/${SBX}`)).status).toBe(404);
  expect((await owner.request(`/v1/sandboxes/${OTHER_SBX}/events`)).status).toBe(404);
});

dbTest('limit and before page backwards without repeats; a cursor from another sandbox matches nothing', async () => {
  const first = await (await owner.request(`/v1/sandboxes/${SBX}/events?limit=2`)).json() as any;
  expect(first.events.map((e: any) => e.type)).toEqual(['memory_not_restored', 'disk_pressure']);
  expect(first.next_cursor).toBe(first.events[1].id);
  const second = await (await owner.request(`/v1/sandboxes/${SBX}/events?limit=2&before=${first.next_cursor}`)).json() as any;
  expect(second.events.map((e: any) => e.type)).toEqual(['start_failed']);
  expect(second.next_cursor).toBeNull();
  const foreign = await (await owner.request(`/v1/sandboxes/${SBX}/events?before=evt_${SBX.slice(-6)}_x`)).json() as any;
  expect(foreign.events).toEqual([]);
});

dbTest('a warn on a live-resize kind says the change did not happen; non-numeric detail is dropped', () => {
  const row = { id: 'e', ts: new Date(0), host_id: 'h', sandbox_id: 's', kind: 'vm_disk_grown', severity: 'warn', message: 'x', context: { diskGb: '9', fromGb: 4 } };
  const e = publicSandboxEvent(row)!;
  expect(e.message).toContain('could not');
  expect(e.detail).toEqual({ from_gb: 4 });
  expect(publicSandboxEvent({ ...row, kind: 'cmd_failed' })).toBeNull();
});
