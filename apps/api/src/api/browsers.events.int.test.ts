// Browser lifecycle events against real Postgres: every path in browsers/service.ts that decides
// a state change records exactly one browser_events row with the next seq; a webhook subscribed
// to browser.* gets each one signed through the existing delivery path; the events list pages by
// (occurred_at, id), keeps to 7 days and to the caller's org.
//
// The sandbox layer is faked at its one entry point (internalRequest), the guest at execInvm and
// the template build at the templates route, as in browsers.int.test.ts; the browsers and
// browser_events tables, webhookEmitter and its loopback delivery are real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import crypto from 'node:crypto';
import { ulid } from 'ulid';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE } from '../browsers/image';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';   // read at module load: the receiver is on loopback

const pg = intPg();
let bootState = 'running';
// The sandbox create refuses before any sandbox exists (quota, credits): the browser row goes.
let refuseCreate = false;
let duringCreate: ((browserId: string) => Promise<void>) | null = null;
// Runs once, at the next CDP probe: what changes while Chromium is first asked, after the
// sandbox runs and before the create sets ready_at.
let onProbe: ((sandboxId: string) => Promise<void>) | null = null;
// How POST /:id/expose answers: 200 (and the port is exposed again), 409 (the sandbox is not
// running), or 'throw' (a transient failure inside the call).
let exposeMode: 200 | 409 | 'throw' = 200;
let templateId = '';

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    if (method === 'POST' && path === '/') {
      if (refuseCreate) return { status: 402, body: { error: 'out of credits', code: 'insufficient_credits' } };
      if (duringCreate) { const f = duringCreate; duringCreate = null; await f(service.browser_id); }
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: bootState });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: bootState, via: 'cold-boot', ...(bootState === 'running' ? { exposed: [{ port: 3000, public: false }] } : {}) } };
    }
    if (method === 'POST' && path.endsWith('/expose')) {
      if (exposeMode === 'throw') throw new Error('connection reset while exposing the port');
      if (exposeMode === 409) return { status: 409, body: { error: 'sandbox is not running', code: 'sandbox_not_running' } };
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb WHERE id = ${path.split('/')[1]}`;
      return { status: 200, body: {} };
    }
    if (method === 'POST' && path.endsWith('/pause')) {
      const sid = path.split('/')[1];
      await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${sid}`;
      return { status: 200, body: { id: sid, state: 'stopped' } };
    }
    if (method === 'POST' && path.endsWith('/resume')) {
      const sid = path.split('/')[1];
      await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${sid}`;
      return { status: 200, body: { id: sid, state: 'running' } };
    }
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  // Every exec here is the CDP probe (no proxy, profile or signing in these creates): Chromium answers.
  execInvm: async (sandboxId: string) => {
    if (onProbe) { const f = onProbe; onProbe = null; await f(sandboxId); }
    return { ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' };
  },
  writeFile: async () => {},
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return { templatesRoute: new H() };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { K, loadConfig, setConfig } = await import('../config');
const events = await import('../browsers/events');
const service = await import('../browsers/service');
const emitter = await import('../webhookEmitter');
const { encrypt } = await import('../secrets');

function appAs(orgId: string) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
const call = async (orgId: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await appAs(orgId).request(path, {
    method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};
// The org-wide list holds back its newest events (events.ts EVENTS_SETTLE_MS). Moving an org's
// events a minute back is the window passing, for the tests that read that list at once.
const settle = (orgId: string) => pg`UPDATE browser_events SET occurred_at = occurred_at - interval '1 minute' WHERE org_id = ${orgId}`;
const eventsOf = async (orgId: string, browserId: string) => {
  const r = await call(orgId, 'GET', `/v1/browsers/${browserId}/events?limit=200`);
  expect(r.status).toBe(200);
  return r.body.rows as any[];
};

// docs/webhooks.md, "Verify the signature", unchanged.
function verify(sig: string, rawBody: string, secret: string): boolean {
  const expect = "sha256=" +
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return sig.length === expect.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect));
}
type Hit = { headers: Record<string, string>; raw: string };
const hits: Hit[] = [];
const receiver = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    hits.push({ headers: Object.fromEntries(req.headers), raw: await req.text() });
    return new Response(null, { status: 204 });
  },
});
const SECRET = 'browser-events-test-secret-01';
async function hitsFor(n: number, pred: (h: Hit) => boolean, ms = 10_000): Promise<Hit[]> {
  const end = Date.now() + ms;
  for (;;) {
    const got = hits.filter(pred);
    if (got.length >= n || Date.now() > end) return got;
    await Bun.sleep(20);
  }
}

let orgA = '';
let orgB = '';
let orgW = '';
let orgC = '';
let orgD = '';
const hookBrowser = `wh_brwev_${process.pid}_${Date.now().toString(36)}`;
const hookSandbox = `${hookBrowser}_sbx`;
beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  orgW = await makeOrg(pg);
  orgC = await makeOrg(pg);
  orgD = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
  await setConfig(K.BROWSERS_ENABLED, true, 'browsers.events.int.test');
  await loadConfig();
  const url = `http://127.0.0.1:${receiver.port}/hook`;
  // One webhook on the browser events, one on a sandbox event only: the second gets none of them.
  await pg`INSERT INTO webhooks (id, org_id, url, secret_enc, events)
           VALUES (${hookBrowser}, ${orgW}, ${url}, ${pg.json(encrypt(SECRET))}, ${pg.json([...events.BROWSER_EVENT_TYPES])}::jsonb),
                  (${hookSandbox}, ${orgW}, ${url + '/sbx'}, ${pg.json(encrypt(SECRET))}, '["sandbox.deleted"]'::jsonb)`;
  emitter.__resetWebhookSubsCacheForTests();
});
afterAll(async () => {
  receiver.stop(true);
  if (!DB_READY) return;
  await setConfig(K.BROWSERS_ENABLED, false, 'browsers.events.int.test');
  await pg`DELETE FROM webhooks WHERE id IN (${hookBrowser}, ${hookSandbox})`;
  for (const org of [orgA, orgB, orgW, orgC, orgD]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;   // its browser_events go with it (FK cascade)
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('create, pause, resume and delete each record exactly one event, seq 1 to 5, and a second delete records none', async () => {
  bootState = 'running';
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'events-lifecycle' });
  expect(made.status).toBe(201);
  const id = made.body.id;
  expect((await eventsOf(orgA, id)).map((e) => [e.seq, e.type, e.status])).toEqual([
    [1, 'browser.created', 'starting'], [2, 'browser.ready', 'running'],
  ]);
  expect((await call(orgA, 'POST', `/v1/browsers/${id}/pause`)).body.status).toBe('paused');
  expect((await call(orgA, 'POST', `/v1/browsers/${id}/resume`)).body.status).toBe('running');
  expect((await call(orgA, 'DELETE', `/v1/browsers/${id}`)).status).toBe(200);
  expect((await call(orgA, 'DELETE', `/v1/browsers/${id}`)).status).toBe(200);

  const got = await eventsOf(orgA, id);
  expect(got.map((e) => [e.seq, e.type, e.status])).toEqual([
    [1, 'browser.created', 'starting'], [2, 'browser.ready', 'running'], [3, 'browser.paused', 'paused'],
    [4, 'browser.resumed', 'running'], [5, 'browser.deleted', 'deleted'],
  ]);
  const view = (await call(orgA, 'GET', `/v1/browsers/${id}`)).body;
  for (const e of got) {
    expect(e).toMatchObject({ browser_id: id, org_id: orgA, sandbox_id: made.body.sandbox_id, region: view.region });
    expect(e.id).toMatch(/^bev_[0-9A-Z]{26}$/);
    expect('reason' in e).toBe(false);
  }
  const at = got.map((e) => Date.parse(e.occurred_at));
  expect([...at].sort((a, b) => a - b)).toEqual(at);
}, 30_000);

dbTest('a failed start records created, then failed with the reason, once; never ready', async () => {
  bootState = 'failed-start';
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'events-failed' });
    expect(r.status).toBe(500);
  } finally { bootState = 'running'; }
  const [row] = await pg`SELECT id, last_error FROM browsers WHERE org_id = ${orgA} AND name = 'events-failed'`;
  const got = await eventsOf(orgA, row.id);
  expect(got.map((e) => [e.seq, e.type, e.status])).toEqual([[1, 'browser.created', 'starting'], [2, 'browser.failed', 'failed']]);
  expect(got[1].reason).toBe(row.last_error);
  expect(got[1].reason).toContain('failed to start');
  // A failed browser deleted later still says so.
  await call(orgA, 'DELETE', `/v1/browsers/${row.id}`);
  expect((await eventsOf(orgA, row.id)).map((e) => e.type)).toEqual(['browser.created', 'browser.failed', 'browser.deleted']);
}, 30_000);

dbTest('a create refused before its sandbox existed records nothing; one deleted while starting records only the delete', async () => {
  const [{ n: before }] = await pg`SELECT count(*)::int AS n FROM browser_events WHERE org_id = ${orgA}`;
  refuseCreate = true;
  try {
    const r = await call(orgA, 'POST', '/v1/browsers', { name: 'events-refused' });
    expect(r.status).toBe(402);
  } finally { refuseCreate = false; }
  const [{ n: after }] = await pg`SELECT count(*)::int AS n FROM browser_events WHERE org_id = ${orgA}`;
  expect(after).toBe(before);

  let deletedId = '';
  duringCreate = async (browserId) => { deletedId = browserId; await call(orgA, 'DELETE', `/v1/browsers/${browserId}`); };
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'events-deleted-while-starting' });
  expect(r.status).toBe(404);
  expect((await eventsOf(orgA, deletedId)).map((e) => [e.seq, e.type])).toEqual([[1, 'browser.deleted']]);
}, 30_000);

dbTest('a webhook on browser events receives each one signed, its data the list item, and seq orders them', async () => {
  bootState = 'running';
  hits.length = 0;
  const made = await call(orgW, 'POST', '/v1/browsers', { name: 'events-webhook' });
  expect(made.status).toBe(201);
  const id = made.body.id;
  await call(orgW, 'POST', `/v1/browsers/${id}/pause`);
  await call(orgW, 'POST', `/v1/browsers/${id}/resume`);
  await call(orgW, 'DELETE', `/v1/browsers/${id}`);
  const listed = await eventsOf(orgW, id);
  expect(listed).toHaveLength(5);

  const mine = (h: Hit) => h.headers['x-pt-delivery-webhook-id'] === hookBrowser && JSON.parse(h.raw).data?.browser_id === id;
  const got = await hitsFor(5, mine);
  expect(got).toHaveLength(5);
  const bodies = got.map((h) => {
    expect(verify(h.headers['x-pt-signature'], h.raw, SECRET)).toBe(true);
    const b = JSON.parse(h.raw);
    expect(h.headers['x-pt-event']).toBe(b.event);
    expect(b.org_id).toBe(orgW);
    expect(b.delivery_id).toBe(h.headers['x-pt-delivery-id']);
    return b;
  });
  // Deliveries may land in any order; seq puts them back in the order the list has.
  const bySeq = [...bodies].sort((a, b) => a.data.seq - b.data.seq);
  expect(bySeq.map((b) => b.event)).toEqual(listed.map((e) => e.type));
  expect(bySeq.map((b) => b.data)).toEqual(listed);
  // The sandbox-only webhook got none of them.
  expect(hits.some((h) => h.headers['x-pt-delivery-webhook-id'] === hookSandbox)).toBe(false);
  // Each delivery has its row, delivered on the first attempt.
  await Bun.sleep(100);
  const rows = await pg`SELECT event, status, attempt FROM webhook_deliveries WHERE webhook_id = ${hookBrowser} AND payload->>'browser_id' = ${id}`;
  expect(rows).toHaveLength(5);
  expect(rows.every((r: any) => r.status === 'success' && r.attempt === 0)).toBe(true);
}, 30_000);

dbTest('the org list pages by cursor without repeats, even across equal timestamps, and since and the retention bound it', async () => {
  bootState = 'running';
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const b = await call(orgB, 'POST', '/v1/browsers', { name: `events-page-${i}` });
    expect(b.status).toBe(201);
    ids.push(b.body.id);
  }
  await call(orgB, 'POST', `/v1/browsers/${ids[0]}/pause`);
  await settle(orgB);
  // Three events share one millisecond: the id breaks the tie, so a page boundary between them
  // neither repeats nor drops one.
  await pg`UPDATE browser_events SET occurred_at = date_trunc('milliseconds', now()) - interval '1 minute'
            WHERE org_id = ${orgB} AND browser_id = ${ids[1]} OR (org_id = ${orgB} AND browser_id = ${ids[2]} AND seq = 1)`;
  const all = (await call(orgB, 'GET', '/v1/browsers/events?limit=200')).body;
  expect(all.rows).toHaveLength(7);
  expect(all.has_more).toBe(false);
  expect(all.next_cursor).toBeNull();
  expect(all.retention_days).toBe(7);

  const paged: any[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const r = await call(orgB, 'GET', `/v1/browsers/events?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBeLessThanOrEqual(2);
    paged.push(...r.body.rows);
    cursor = r.body.next_cursor;
    expect(r.body.has_more).toBe(cursor !== null);
    pages++;
  } while (cursor);
  expect(pages).toBe(4);
  expect(paged.map((e) => e.id)).toEqual(all.rows.map((e: any) => e.id));
  // Oldest first by (occurred_at, seq, id).
  const keys = paged.map((e) => `${e.occurred_at}|${String(e.seq).padStart(10, '0')}|${e.id}`);
  expect([...keys].sort()).toEqual(keys);

  // since: from that instant on.
  const pausedAt = all.rows.find((e: any) => e.type === 'browser.paused').occurred_at;
  const since = (await call(orgB, 'GET', `/v1/browsers/events?since=${encodeURIComponent(pausedAt)}`)).body.rows;
  expect(since.every((e: any) => Date.parse(e.occurred_at) >= Date.parse(pausedAt))).toBe(true);
  expect(since.some((e: any) => e.type === 'browser.paused')).toBe(true);

  // Older than 7 days: gone from both lists, even when since asks for it.
  await pg`UPDATE browser_events SET occurred_at = now() - interval '8 days' WHERE browser_id = ${ids[0]} AND seq <= 2`;
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const recent = (await call(orgB, 'GET', `/v1/browsers/events?limit=200&since=${old}`)).body.rows;
  expect(recent).toHaveLength(5);
  expect((await eventsOf(orgB, ids[0])).map((e) => e.type)).toEqual(['browser.paused']);

  // Bad input is a 400.
  for (const q of ['limit=0', 'limit=201', 'limit=x', 'since=yesterday', 'cursor=bm9wZQ']) {
    const r = await call(orgB, 'GET', `/v1/browsers/events?${q}`);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('bad_request');
  }
}, 30_000);

dbTest('the prune drops events past the retention but keeps a live browser\'s newest, so seq goes on from it', async () => {
  bootState = 'running';
  const live = (await call(orgB, 'POST', '/v1/browsers', { name: 'events-prune-live' })).body.id;
  const gone = (await call(orgB, 'POST', '/v1/browsers', { name: 'events-prune-gone' })).body.id;
  await call(orgB, 'DELETE', `/v1/browsers/${gone}`);
  await pg`UPDATE browser_events SET occurred_at = now() - interval '8 days' WHERE browser_id IN (${live}, ${gone})`;
  await events.pruneBrowserEvents();
  const left = await pg`SELECT browser_id, seq, type FROM browser_events WHERE browser_id IN (${live}, ${gone}) ORDER BY browser_id, seq`;
  // The live browser keeps seq 2 (ready); the deleted one keeps nothing.
  expect(left.map((r: any) => [r.browser_id, r.seq, r.type])).toEqual([[live, 2, 'browser.ready']]);
  await call(orgB, 'POST', `/v1/browsers/${live}/pause`);
  expect((await eventsOf(orgB, live)).map((e) => [e.seq, e.type])).toEqual([[3, 'browser.paused']]);
  await call(orgB, 'DELETE', `/v1/browsers/${live}`);
}, 30_000);

dbTest('another org reads none of a browser\'s events, by id or in its own list', async () => {
  bootState = 'running';
  const mine = (await call(orgA, 'POST', '/v1/browsers', { name: 'events-scoped' })).body.id;
  await settle(orgA);
  await settle(orgB);
  const r = await call(orgB, 'GET', `/v1/browsers/${mine}/events`);
  expect(r.status).toBe(404);
  expect(r.body.code).toBe('not_found');
  const theirs = (await call(orgB, 'GET', '/v1/browsers/events?limit=200')).body.rows;
  expect(theirs.length).toBeGreaterThan(0);
  expect(theirs.every((e: any) => e.org_id === orgB)).toBe(true);
  const ours = (await call(orgA, 'GET', '/v1/browsers/events?limit=200')).body.rows;
  expect(ours.some((e: any) => e.browser_id === mine)).toBe(true);
  expect(ours.every((e: any) => e.org_id === orgA)).toBe(true);
  expect((await call(orgA, 'GET', '/v1/browsers/brw_00000000000000000000000000/events')).status).toBe(404);
  await call(orgA, 'DELETE', `/v1/browsers/${mine}`);
}, 30_000);

dbTest('two writers racing on one browser both land, with seq 1 and 2', async () => {
  bootState = 'running';
  const id = (await call(orgA, 'POST', '/v1/browsers', { name: 'events-race' })).body.id;
  await pg`DELETE FROM browser_events WHERE browser_id = ${id}`;
  const [a, b] = await Promise.all([
    events.recordBrowserEvent(id, 'browser.paused', 'paused'),
    events.recordBrowserEvent(id, 'browser.resumed', 'running'),
  ]);
  expect([a!.seq, b!.seq].sort()).toEqual([1, 2]);
  await call(orgA, 'DELETE', `/v1/browsers/${id}`);
}, 30_000);

// ── review fixes ────────────────────────────────────────────────────────────

dbTest('after browser.ready, a create fails the browser only when its sandbox failed; a transient error keeps it for a retry', async () => {
  bootState = 'running';
  const rowOf = async (name: string) => (await pg`SELECT id, sandbox_id, failed_at, last_error FROM browsers WHERE org_id = ${orgA} AND name = ${name}`)[0];
  const sandboxState = async (sid: string) => (await pg`SELECT state FROM sandboxes WHERE id = ${sid}`)[0].state;

  // The sandbox failed between the CDP probe and the final read: browser.failed, cleaned up.
  onProbe = async (sid) => { await pg`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${sid}`; };
  const broken = await call(orgA, 'POST', '/v1/browsers', { name: 'events-after-ready-broken' });
  expect(broken.status).toBe(500);
  const b = await rowOf('events-after-ready-broken');
  const brokenEvents = await eventsOf(orgA, b.id);
  expect(brokenEvents.map((e) => [e.seq, e.type, e.status])).toEqual([
    [1, 'browser.created', 'starting'], [2, 'browser.ready', 'running'], [3, 'browser.failed', 'failed'],
  ]);
  expect(brokenEvents[2].reason).toBe(b.last_error);
  expect(await sandboxState(b.sandbox_id)).toBe('deleted');

  // A pause lands between the probe and the final read: the browser stays, a retryable 503.
  onProbe = async (sid) => { await pg`UPDATE sandboxes SET state = 'stopping' WHERE id = ${sid}`; };
  const pausing = await call(orgA, 'POST', '/v1/browsers', { name: 'events-after-ready-pausing' });
  expect([pausing.status, pausing.body.code]).toEqual([503, 'browser_not_ready']);
  const p = await rowOf('events-after-ready-pausing');
  expect(pausing.body.error).toContain(p.id);
  expect(p.failed_at).toBeNull();
  expect((await eventsOf(orgA, p.id)).map((e) => e.type)).toEqual(['browser.created', 'browser.ready']);
  expect(await sandboxState(p.sandbox_id)).toBe('stopping');

  // Minting the CDP URL fails transiently: the browser stays, and a retry with the same key gets it.
  const key = `events-after-ready-${process.pid}-${Date.now()}`;
  onProbe = async (sid) => { await pg`UPDATE sandboxes SET exposed_ports = '[]'::jsonb WHERE id = ${sid}`; exposeMode = 'throw'; };
  let flaky;
  try { flaky = await call(orgA, 'POST', '/v1/browsers', { name: 'events-after-ready-flaky' }, { 'idempotency-key': key }); }
  finally { exposeMode = 200; onProbe = null; }
  expect([flaky.status, flaky.body.code]).toEqual([503, 'browser_not_ready']);
  const f = await rowOf('events-after-ready-flaky');
  expect(f.failed_at).toBeNull();
  expect(await sandboxState(f.sandbox_id)).toBe('running');
  const retried = await call(orgA, 'POST', '/v1/browsers', { name: 'events-after-ready-flaky' }, { 'idempotency-key': key });
  expect(retried.status).toBe(200);
  expect([retried.body.id, retried.body.status]).toEqual([f.id, 'running']);
  expect(retried.body.cdp_url).toMatch(/^wss?:/);
  expect((await eventsOf(orgA, f.id)).map((e) => e.type)).toEqual(['browser.created', 'browser.ready']);
  for (const id of [p.id, f.id]) await call(orgA, 'DELETE', `/v1/browsers/${id}`);
}, 30_000);

dbTest('a create past its deadline fails itself: browser.failed, its sandbox deleted, and no browser.ready after it', async () => {
  bootState = 'running';
  service.__setCreateDeadlineForTests(500);
  // Chromium answers only after the deadline.
  onProbe = async () => { await Bun.sleep(1500); };
  let r;
  try { r = await call(orgA, 'POST', '/v1/browsers', { name: 'events-deadline' }); }
  finally { service.__setCreateDeadlineForTests(); }
  expect(r.status).toBe(500);
  expect(r.body.error).toContain('not ready within');
  const [row] = await pg`SELECT id, sandbox_id, failed_at, ready_at FROM browsers WHERE org_id = ${orgA} AND name = 'events-deadline'`;
  expect(row.failed_at).not.toBeNull();
  const [sbx] = await pg`SELECT state FROM sandboxes WHERE id = ${row.sandbox_id}`;
  expect(sbx.state).toBe('deleted');
  // The step that was in flight finishes after the deadline and records nothing.
  await Bun.sleep(1500);
  const [after] = await pg`SELECT ready_at FROM browsers WHERE id = ${row.id}`;
  expect(after.ready_at).toBeNull();
  expect((await eventsOf(orgA, row.id)).map((e) => [e.seq, e.type])).toEqual([[1, 'browser.created'], [2, 'browser.failed']]);
}, 30_000);

dbTest('a ready write that commits just before the deadline\'s failure wins: the browser is handed out, not failed', async () => {
  bootState = 'running';
  service.__setCreateDeadlineForTests(400);
  // Hold the browser row from the first CDP probe until both writes queue behind the hold: the
  // create's ready write first, then the deadline's failure. The ready write commits first.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let holding: Promise<unknown> | null = null;
  onProbe = async () => {
    await new Promise<void>((locked) => {
      holding = pg.begin(async (tx) => {
        await tx`SELECT 1 FROM browsers WHERE org_id = ${orgA} AND name = 'events-deadline-race' FOR UPDATE`;
        locked();
        await held;
      });
    });
    setTimeout(release, 1200);   // well past the 400 ms deadline
  };
  let r;
  try { r = await call(orgA, 'POST', '/v1/browsers', { name: 'events-deadline-race' }); }
  finally { service.__setCreateDeadlineForTests(); release(); await holding; }
  expect(r.status).toBe(201);
  expect(r.body.status).toBe('running');
  expect(r.body.cdp_url).toMatch(/^wss?:/);
  const [row] = await pg`SELECT failed_at, ready_at, sandbox_id FROM browsers WHERE id = ${r.body.id}`;
  expect(row.failed_at).toBeNull();
  expect(row.ready_at).not.toBeNull();
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${row.sandbox_id}`)[0].state).toBe('running');
  expect((await eventsOf(orgA, r.body.id)).map((e) => e.type)).toEqual(['browser.created', 'browser.ready']);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('a create still inside its deadline is never swept, however slow', async () => {
  bootState = 'running';
  let swept: string[] | null = null;
  onProbe = async () => {
    // The create has run for nearly its whole deadline (longer than the old 5-minute threshold).
    await pg`UPDATE browsers SET created_at = now() - make_interval(secs => ${(service.CREATE_DEADLINE_MS - 30_000) / 1000})
              WHERE org_id = ${orgA} AND name = 'events-slow'`;
    swept = await service.failStaleStarts();
  };
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'events-slow' });
  expect(r.status).toBe(201);
  expect(swept).not.toContain(r.body.id);
  expect((await eventsOf(orgA, r.body.id)).map((e) => e.type)).toEqual(['browser.created', 'browser.ready']);
  expect(service.STARTING_STALE_MS).toBeGreaterThan(service.CREATE_DEADLINE_MS);
  await call(orgA, 'DELETE', `/v1/browsers/${r.body.id}`);
}, 30_000);

dbTest('a browser marked failed while its sandbox is being created records no browser.created after browser.failed', async () => {
  bootState = 'running';
  let browserId = '';
  duringCreate = async (id) => {
    browserId = id;
    // The stale-start sweep marks it while the sandbox create is still running.
    await pg`UPDATE browsers SET created_at = now() - interval '1 hour' WHERE id = ${id}`;
    expect(await service.failStaleStarts()).toContain(id);
  };
  const r = await call(orgA, 'POST', '/v1/browsers', { name: 'events-failed-during-create' });
  expect(r.status).toBe(500);
  expect((await eventsOf(orgA, browserId)).map((e) => [e.seq, e.type])).toEqual([[1, 'browser.failed']]);
  // The sandbox the create made anyway is cleaned up.
  const live = await pg`SELECT id FROM sandboxes WHERE metadata->>'browser_id' = ${browserId} AND deleted_at IS NULL`;
  expect(live).toHaveLength(0);
}, 30_000);

dbTest('the sweep marks an interrupted create failed with exactly one browser.failed, cleans its sandbox, and a second sweep records nothing', async () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const brw = (tag: string) => `brw_${tag}_${process.pid}_${Date.now().toString(36)}`;
  const insert = (id: string, createdMsAgo: number, extra: { sandboxId?: string; ready?: boolean } = {}) => pg`
    INSERT INTO browsers (id, org_id, sandbox_id, name, created_at, updated_at, ready_at)
    VALUES (${id}, ${orgC}, ${extra.sandboxId ?? null}, ${id}, ${ago(createdMsAgo)}, ${ago(createdMsAgo)},
            ${extra.ready ? ago(createdMsAgo - 60_000) : null})`;
  const stale = service.STARTING_STALE_MS + 60_000;
  // Its control plane stopped after browser.created: the sandbox is recorded and running.
  const recorded = brw('stale_rec');
  const recordedSbx = await makeSandbox(pg, { orgId: orgC, templateId }, { state: 'running' });
  await insert(recorded, stale, { sandboxId: recordedSbx });
  expect((await events.recordBrowserEvent(recorded, 'browser.created', 'starting'))?.seq).toBe(1);
  // Its control plane stopped before the sandbox id was recorded: only the tag names it.
  const tagged = brw('stale_tag');
  const taggedSbx = await makeSandbox(pg, { orgId: orgC, templateId }, { state: 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: tagged })} WHERE id = ${taggedSbx}`;
  await insert(tagged, stale);
  // Left alone: one still inside its create's deadline, one that became ready.
  const fresh = brw('fresh');
  await insert(fresh, service.CREATE_DEADLINE_MS - 30_000);
  const ready = brw('ready');
  const readySbx = await makeSandbox(pg, { orgId: orgC, templateId }, { state: 'running' });
  await insert(ready, stale + 60_000, { sandboxId: readySbx, ready: true });

  const marked = await service.failStaleStarts();
  expect(marked).toContain(recorded);
  expect(marked).toContain(tagged);
  expect(marked).not.toContain(fresh);
  expect(marked).not.toContain(ready);

  const rows = await pg`SELECT id, failed_at, last_error FROM browsers WHERE id IN (${recorded}, ${tagged})`;
  for (const r of rows) {
    expect(r.failed_at).not.toBeNull();
    expect(r.last_error).toBe('browser creation was interrupted before Chromium was ready');
  }
  const recEvents = await eventsOf(orgC, recorded);
  expect(recEvents.map((e) => [e.seq, e.type, e.status])).toEqual([[1, 'browser.created', 'starting'], [2, 'browser.failed', 'failed']]);
  expect(recEvents[1].reason).toBe('browser creation was interrupted before Chromium was ready');
  expect((await eventsOf(orgC, tagged)).map((e) => [e.seq, e.type])).toEqual([[1, 'browser.failed']]);
  const view = (await call(orgC, 'GET', `/v1/browsers/${recorded}`)).body;
  expect([view.status, view.last_error]).toEqual(['failed', recEvents[1].reason]);
  const sbx = await pg`SELECT id, state FROM sandboxes WHERE id IN (${recordedSbx}, ${taggedSbx}, ${readySbx})`;
  expect(Object.fromEntries(sbx.map((r: any) => [r.id, r.state]))).toEqual({
    [recordedSbx]: 'deleted', [taggedSbx]: 'deleted', [readySbx]: 'running',
  });
  expect(await eventsOf(orgC, fresh)).toEqual([]);
  expect(await eventsOf(orgC, ready)).toEqual([]);

  const [{ n: before }] = await pg`SELECT count(*)::int AS n FROM browser_events WHERE org_id = ${orgC}`;
  const again = await service.failStaleStarts();
  expect(again).not.toContain(recorded);
  expect(again).not.toContain(tagged);
  const [{ n: after }] = await pg`SELECT count(*)::int AS n FROM browser_events WHERE org_id = ${orgC}`;
  expect(after).toBe(before);
}, 30_000);

dbTest('a failed, never-ready browser whose sandbox outlived the mark gets it deleted by the next pass, once', async () => {
  const brw = (tag: string) => `brw_${tag}_${process.pid}_${Date.now().toString(36)}`;
  const insert = (id: string, failedSecsAgo: number, sandboxId: string | null = null) => pg`
    INSERT INTO browsers (id, org_id, sandbox_id, name, created_at, failed_at, last_error)
    VALUES (${id}, ${orgC}, ${sandboxId}, ${id}, now() - interval '1 hour',
            now() - make_interval(secs => ${failedSecsAgo}), 'interrupted')`;
  // A crash between the mark and the delete: failed, never ready, its sandbox still running.
  const leaked = brw('leak_rec');
  const leakedSbx = await makeSandbox(pg, { orgId: orgC, templateId }, { state: 'running' });
  await insert(leaked, 120, leakedSbx);
  const leakedTag = brw('leak_tag');
  const leakedTagSbx = await makeSandbox(pg, { orgId: orgC, templateId }, { state: 'running' });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ browser_id: leakedTag })} WHERE id = ${leakedTagSbx}`;
  await insert(leakedTag, 120);
  // Left alone: one that was ready before it failed, one whose own cleanup is still in its grace.
  const wasReady = brw('leak_ready');
  const wasReadySbx = await makeSandbox(pg, { orgId: orgC, templateId }, { state: 'running' });
  await pg`INSERT INTO browsers (id, org_id, sandbox_id, name, created_at, ready_at, failed_at)
           VALUES (${wasReady}, ${orgC}, ${wasReadySbx}, ${wasReady}, now() - interval '1 hour', now() - interval '50 minutes', now() - interval '2 minutes')`;
  const justFailed = brw('leak_new');
  const justFailedSbx = await makeSandbox(pg, { orgId: orgC, templateId }, { state: 'running' });
  await insert(justFailed, 5, justFailedSbx);

  const cleaned = await service.cleanFailedStarts();
  expect(cleaned).toContain(leaked);
  expect(cleaned).toContain(leakedTag);
  expect(cleaned).not.toContain(wasReady);
  expect(cleaned).not.toContain(justFailed);
  const sbx = await pg`SELECT id, state FROM sandboxes WHERE id IN (${leakedSbx}, ${leakedTagSbx}, ${wasReadySbx}, ${justFailedSbx})`;
  expect(Object.fromEntries(sbx.map((r: any) => [r.id, r.state]))).toEqual({
    [leakedSbx]: 'deleted', [leakedTagSbx]: 'deleted', [wasReadySbx]: 'running', [justFailedSbx]: 'running',
  });
  // Nothing left to do: the next pass finds neither.
  const again = await service.cleanFailedStarts();
  expect(again).not.toContain(leaked);
  expect(again).not.toContain(leakedTag);
}, 30_000);

dbTest('a browser the orphan reaper marks deleted records browser.deleted, once', async () => {
  bootState = 'running';
  const made = await call(orgA, 'POST', '/v1/browsers', { name: 'events-orphan' });
  expect(made.status).toBe(201);
  const id = made.body.id;
  // Its sandbox was deleted through the sandbox API, longer ago than the reaper's grace.
  await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() - make_interval(secs => ${service.ORPHAN_GRACE_MS / 1000 + 60})
            WHERE id = ${made.body.sandbox_id}`;
  expect(await service.reapOrphanedBrowsers()).toContain(id);
  expect(await service.reapOrphanedBrowsers()).not.toContain(id);
  expect((await eventsOf(orgA, id)).map((e) => [e.seq, e.type, e.status])).toEqual([
    [1, 'browser.created', 'starting'], [2, 'browser.ready', 'running'], [3, 'browser.deleted', 'deleted'],
  ]);
}, 30_000);

dbTest('events of one browser that share a millisecond come in seq order in both lists, and a cursor crosses the tie', async () => {
  // The org list's own org, so it holds only these rows.
  const id = `brw_tie_${process.pid}_${Date.now().toString(36)}`;
  await pg`INSERT INTO browsers (id, org_id, name) VALUES (${id}, ${orgD}, ${id})`;
  for (const [type, status] of [['browser.created', 'starting'], ['browser.ready', 'running'], ['browser.paused', 'paused']] as const) {
    await events.recordBrowserEvent(id, type, status);
  }
  // All three in one millisecond (past the org list's settle window), with ids that sort against
  // seq, as two ULIDs minted in one millisecond can.
  const base = ulid();
  await pg`UPDATE browser_events
              SET occurred_at = date_trunc('milliseconds', now()) - interval '1 minute',
                  id = 'bev_' || substr(${base}, 1, 25) || CASE seq WHEN 1 THEN 'Z' WHEN 2 THEN 'M' ELSE '0' END
            WHERE browser_id = ${id}`;
  const want = [[1, 'browser.created'], [2, 'browser.ready'], [3, 'browser.paused']];
  for (const path of [`/v1/browsers/${id}/events`, '/v1/browsers/events']) {
    const all = (await call(orgD, 'GET', `${path}?limit=200`)).body;
    expect(all.rows.map((e: any) => [e.seq, e.type])).toEqual(want);
    expect(new Set(all.rows.map((e: any) => e.occurred_at)).size).toBe(1);
    // One row a page: each cursor sits inside the tie, and the next page neither repeats nor skips.
    const paged: any[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r = await call(orgD, 'GET', `${path}?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      expect(r.status).toBe(200);
      paged.push(...r.body.rows);
      cursor = r.body.next_cursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(paged.map((e) => [e.seq, e.id])).toEqual(all.rows.map((e: any) => [e.seq, e.id]));
  }
}, 30_000);

dbTest('the prune drains more than one batch in one run', async () => {
  const id = `brw_purge_${process.pid}_${Date.now().toString(36)}`;
  await pg`INSERT INTO browsers (id, org_id, name, deleted_at) VALUES (${id}, ${orgC}, ${id}, now())`;
  const n = events.PRUNE_BATCH * 2 + 1234;
  await pg`INSERT INTO browser_events (id, org_id, browser_id, seq, type, status, occurred_at)
           SELECT ${id} || '_' || g, ${orgC}, ${id}, g, 'browser.paused', 'paused', now() - interval '8 days'
             FROM generate_series(1, ${n}::int) g`;
  const gone = await events.pruneBrowserEvents();
  expect(gone).toBeGreaterThanOrEqual(n);
  const [{ left }] = await pg`SELECT count(*)::int AS left FROM browser_events WHERE browser_id = ${id}`;
  expect(left).toBe(0);
}, 60_000);

dbTest('a reader tailing the org list does not skip an event stamped earlier that commits later', async () => {
  const id = `brw_tail_${process.pid}_${Date.now().toString(36)}`;
  await pg`INSERT INTO browsers (id, org_id, name) VALUES (${id}, ${orgC}, ${id})`;
  await pg`DELETE FROM browser_events WHERE org_id = ${orgC}`;
  const ev = (seq: number, at: string) => pg`
    INSERT INTO browser_events (id, org_id, browser_id, seq, type, status, occurred_at)
    VALUES (${`${id}_${seq}`}, ${orgC}, ${id}, ${seq}, 'browser.paused', 'paused', ${at}::timestamptz)
    RETURNING id, occurred_at`;
  // A tailing reader, as docs/browsers.md describes it: from the last time it saw, deduped on id.
  const seen: string[] = [];
  let since: string | null = null;
  const poll = async () => {
    const r = await call(orgC, 'GET', `/v1/browsers/events?limit=200${since ? `&since=${encodeURIComponent(since)}` : ''}`);
    expect(r.status).toBe(200);
    for (const e of r.body.rows) if (!seen.includes(e.id)) { seen.push(e.id); since = e.occurred_at; }
  };

  // B, stamped 3 s ago, commits first.
  const [{ occurred_at: bAt }] = await pg`SELECT date_trunc('milliseconds', now() - interval '3 seconds') AS occurred_at`;
  const [b] = await ev(2, new Date(bAt).toISOString());
  // A browser's own list shows it at once, as before.
  expect((await eventsOf(orgC, id)).map((e) => e.id)).toEqual([b.id]);
  await poll();
  // A, stamped 100 ms before B, commits after the reader looked.
  const [a] = await ev(1, new Date(new Date(bAt).getTime() - 100).toISOString());
  // Both are now older than the window.
  await Bun.sleep(events.EVENTS_SETTLE_MS - 3000 + 1000);
  await poll();
  expect(seen).toEqual([a.id, b.id]);
}, 30_000);
