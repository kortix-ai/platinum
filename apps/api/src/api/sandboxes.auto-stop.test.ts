// PATCH /v1/sandboxes/:id { auto_stop_minutes }: the idle timer, changed in
// place on the native API (before, only the Daytona/E2B compat planes'
// setLifecycleTimers could, behind their config flag). PTXP keeps a user's
// primary machine on with it (0 = never stopped for idleness; founder
// decision 2026-12-12, ptxp/CONTEXT.md "Idle").
//
// The real sandboxesRoute over a stubbed DB (the harness of
// sandboxes.auto-resume.test.ts). Org scoping is the row read's
// (sandboxLiteRowById + orgScope): a sandbox another org owns reads as no row,
// a 404, and nothing is written.
import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

let selectQueue: any[][] = [];
let updateCalls: any[] = [];

const selectChain: any = {
  from() { return this; },
  where() { return this; },
  orderBy() { return this; },
  offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
};

mock.module('../db/client', () => {
  const db = {
    select: () => selectChain,
    update: () => ({ set: (v: any) => { updateCalls.push(v); return { where: () => ({ returning: async () => [{ expiresAt: null }] }) }; } }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [{ count: 0 }],
    transaction: async (cb: any) => cb({}),
  };
  return { db, sql: {}, url: '' };
});

const audits: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
const actualAudit = await import('../audit');
mock.module('../audit', () => ({
  ...actualAudit,
  audit: async (_c: any, action: string, opts: any = {}) => { audits.push({ action, metadata: opts.metadata }); },
}));

const { sandboxesRoute } = await import('./sandboxes');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', sandboxesRoute);

const ORG = 'org_test';
const baseSbx = (over: Record<string, unknown> = {}) => ({
  id: 'sbx_1', name: 'box-main', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1',
  region: 'fr-par', state: 'running', cpu: 16, ramMb: 65536, diskGb: 100,
  internalIp: '10.0.0.2', exposedPorts: [], metadata: { 'pt.experience': 'box' }, deletedAt: null,
  autoResume: true, autoStopMinutes: 60, autoArchiveDays: 0, autoDeleteDays: 0,
  createdAt: new Date().toISOString(), ...over,
});

async function patch(body: unknown) {
  currentAuth = { role: 'org', orgId: ORG, apiKeyId: 'key_test' };
  const res = await app.request('/sbx_1', {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { res, json: (await res.json().catch(() => null)) as any };
}

/** The audit is fire-and-forget: let it land. */
const settle = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => { selectQueue = []; updateCalls = []; audits.length = 0; });

test('auto_stop_minutes=0 keeps it on: written, returned, audited as a lifecycle-timer change', async () => {
  selectQueue = [[baseSbx()]];
  const { res, json } = await patch({ auto_stop_minutes: 0 });
  expect(res.status).toBe(200);
  expect(json.autoStopMinutes).toBe(0);
  expect(updateCalls).toEqual([{ autoStopMinutes: 0 }]);
  await settle();
  expect(audits).toEqual([{ action: 'sandbox.lifecycle_timers.update', metadata: { autoStopMinutes: 0, from: 60 } }]);
});

test('a new idle window is written as given, and the name is left alone', async () => {
  selectQueue = [[baseSbx({ autoStopMinutes: 0 })]];
  const { json } = await patch({ auto_stop_minutes: 30 });
  expect(json.autoStopMinutes).toBe(30);
  expect(json.name).toBe('box-main');
  expect(updateCalls).toEqual([{ autoStopMinutes: 30 }]);
});

test('the create ceiling is accepted', async () => {
  selectQueue = [[baseSbx()]];
  const { res } = await patch({ auto_stop_minutes: 43200 });
  expect(res.status).toBe(200);
  expect(updateCalls).toEqual([{ autoStopMinutes: 43200 }]);
});

test('the value it already has is a no-op: 200, no write, no audit', async () => {
  selectQueue = [[baseSbx({ autoStopMinutes: 0 })]];
  const { res, json } = await patch({ auto_stop_minutes: 0 });
  expect(res.status).toBe(200);
  expect(json.autoStopMinutes).toBe(0);
  expect(updateCalls).toEqual([]);
  await settle();
  expect(audits).toEqual([]);
});

test('anything but an integer 0..43200 → 400 invalid_auto_stop, nothing written', async () => {
  for (const v of [-1, 1.5, 43201, '0', null, true]) {
    selectQueue = [[baseSbx()]];
    const { res, json } = await patch({ auto_stop_minutes: v });
    expect(res.status, JSON.stringify(v)).toBe(400);
    expect(json.code, JSON.stringify(v)).toBe('invalid_auto_stop');
  }
  expect(updateCalls).toEqual([]);
});

test('a refused field refuses the whole PATCH: a valid rename beside it is not written', async () => {
  selectQueue = [[baseSbx()]];
  const { res } = await patch({ name: 'box-other', auto_stop_minutes: -5 });
  expect(res.status).toBe(400);
  expect(updateCalls).toEqual([]);
});

test('with another field: one update carries both', async () => {
  selectQueue = [[baseSbx()]];
  const { json } = await patch({ auto_resume: false, auto_stop_minutes: 0 });
  expect([json.autoResume, json.autoStopMinutes]).toEqual([false, 0]);
  expect(updateCalls).toEqual([{ autoResume: false, autoStopMinutes: 0 }]);
});

test("no row in the caller's org scope → 404, nothing written (scoping itself: the .int test)", async () => {
  selectQueue = [[]];
  const { res, json } = await patch({ auto_stop_minutes: 0 });
  expect(res.status).toBe(404);
  expect(json.code).toBe('sandbox_not_found');
  expect(updateCalls).toEqual([]);
});
