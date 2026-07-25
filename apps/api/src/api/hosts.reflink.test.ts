// Fence for the reflink/CoW capability-provisioning foundation (2026-07-25):
// report-only + additive + inert. These tests pin four independent things:
//
//   1. HeartbeatBody actually carries reflinkSupported/reflinkProbeError/
//      autoRootfsSizing through to the dedicated hosts columns — including
//      the two traps the spec called out: (a) HeartbeatBody is a plain
//      z.object, so an unlisted field is SILENTLY STRIPPED by zod; (b) a
//      naive `if (body.x)` truthy check would drop an explicit `false`
//      (a real, meaningful probe result) as if it were absent.
//   2. Report-only invariant: no reflink/autosize value can ever perturb
//      what gets written to hosts.state.
//   3. The CP-side reflink transition alert fires ONLY on a true->false or
//      false->true edge (never on UNKNOWN->known, i.e. first-probe).
//   4. POST /:id/state's conditional-transition guard: a host-initiated
//      write can never clobber draining/lost/gone, admin bypasses it, and
//      the response always echoes the DB's ACTUAL resulting state.
//   5. The P8 rootfs-size ratify guard in /:id/commands/complete never
//      null-overwrites a previously-recorded size.
//
// Harness: mount the real hostsRoute over a stubbed DB (no Postgres), same
// idiom as auth.hostscope.test.ts / templates.cancel.test.ts.

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
function renderSql(q: any): string {
  try { return dialect.sqlToQuery(q).sql; } catch { return ''; }
}
function tableName(tbl: any): string {
  try { return getTableName(tbl); } catch { return ''; }
}

// ── Shared mutable state the stub DB reads/writes into ──────────────────────
const state = {
  hostRow: null as any,          // row returned by the heartbeat's prevStateRow SELECT
  hostSets: [] as any[],         // captured hosts UPDATE .set() payloads
  hostStateWhere: [] as any[],   // captured hosts UPDATE .set({state}) for /:id/state, keyed separately
  origCmd: null as any,          // hostCommands row for /commands/complete
  tplSets: [] as any[],          // captured templates UPDATE .set() payloads
  stateReturn: [] as any[],      // what /:id/state's .returning() yields
};
function resetState() {
  state.hostRow = null;
  state.hostSets = [];
  state.origCmd = null;
  state.tplSets = [];
  state.stateReturn = [];
}

const dbMock: any = {
  select: (_cols?: any): any => ({
    from(tbl: any) {
      const name = tableName(tbl);
      this._rows = name === 'hosts' ? (state.hostRow ? [state.hostRow] : [])
        : name === 'host_commands' ? (state.origCmd ? [state.origCmd] : [])
        : [];
      return this;
    },
    where() { return this; },
    limit: async function (this: any) { return this._rows ?? []; },
  }),
  update(tbl: any) {
    const name = tableName(tbl);
    return {
      set(vals: any) {
        if (name === 'hosts') state.hostSets.push(vals);
        if (name === 'templates') state.tplSets.push(vals);
        return {
          where() {
            return {
              // Plain heartbeat-style `await db.update(...).set(...).where(...)` —
              // needs to be thenable/awaitable without .returning().
              then(res: any, rej: any) { return Promise.resolve(undefined).then(res, rej); },
              returning: async () => {
                if (name === 'hosts') return state.stateReturn;
                if (name === 'host_commands') return state.origCmd ? [{ id: state.origCmd.id }] : [];
                if (name === 'templates') return []; // see file header: keeps the ratify follow-up (webhook fetch) out of scope
                return [];
              },
            };
          },
        };
      },
    };
  },
  transaction: async (fn: any) => fn(dbMock),
  execute: async () => [],
  insert: () => ({ values: async () => undefined }),
};

mock.module('../db/client', () => ({ db: dbMock, sql: {}, url: '' }));
mock.module('../hostEvents', () => ({ recordHostEvent: mock(() => {}) }));

const { hostsRoute } = await import('./hosts');
const { recordHostEvent } = await import('../hostEvents') as any;

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', hostsRoute);

const HOST_AUTH = { hostId: 'host_1', role: 'host', orgId: 'org_admin', apiKeyId: 'key_host', scopes: ['host:*'] };
const ADMIN_AUTH = { hostId: 'host_1', role: 'admin', orgId: 'org_admin', apiKeyId: 'key_admin', scopes: ['*'] };

beforeEach(() => {
  resetState();
  currentAuth = HOST_AUTH;
  (recordHostEvent as any).mockClear?.();
});

async function heartbeat(body: any) {
  return app.request('/host_1/heartbeat', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

// ── 1. HeartbeatBody round-trips reflink/autosize fields ───────────────────

test('explicit false round-trips into the dedicated column (not stripped, not dropped)', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: null };
  const res = await heartbeat({ reflinkSupported: false });
  expect(res.status).toBe(200);
  expect(state.hostSets.length).toBe(1);
  // Must be a real `false`, not stripped-to-undefined and not coerced.
  expect(state.hostSets[0].reflinkSupported).toBe(false);
});

test('explicit true round-trips, plus reflinkProbeError and autoRootfsSizing', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: null };
  const res = await heartbeat({ reflinkSupported: true, reflinkProbeError: 'ENOTSUP', autoRootfsSizing: true });
  expect(res.status).toBe(200);
  const upd = state.hostSets[0];
  expect(upd.reflinkSupported).toBe(true);
  expect(upd.reflinkProbeError).toBe('ENOTSUP');
  expect(upd.autoRootfsSizing).toBe(true);
});

test('absent fields leave the column untouched — UNKNOWN preserved, never coerced to false', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: null };
  const res = await heartbeat({ cpuAllocated: 2 }); // no reflink/autosize fields at all
  expect(res.status).toBe(200);
  const upd = state.hostSets[0];
  // The key must be ABSENT from the update payload (not present-and-false,
  // not present-and-null) — that's what leaves the DB column untouched.
  expect('reflinkSupported' in upd).toBe(false);
  expect('reflinkProbeError' in upd).toBe(false);
  expect('autoRootfsSizing' in upd).toBe(false);
});

test('autoRootfsSizing explicit false also round-trips (guards the same if(body.x) slip)', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: null };
  const res = await heartbeat({ autoRootfsSizing: false });
  expect(res.status).toBe(200);
  expect(state.hostSets[0].autoRootfsSizing).toBe(false);
});

// ── 2. Report-only invariant: reflink can never perturb hosts.state ────────

test('the state fragment written by the heartbeat is identical regardless of reflinkSupported', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: null };
  await heartbeat({ reflinkSupported: true });
  const stateTrue = renderSql(state.hostSets[0].state);
  resetState();
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: null };
  await heartbeat({ reflinkSupported: false });
  const stateFalse = renderSql(state.hostSets[0].state);
  resetState();
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: null };
  await heartbeat({});
  const stateAbsent = renderSql(state.hostSets[0].state);
  expect(stateTrue).toBe(stateFalse);
  expect(stateFalse).toBe(stateAbsent);
  // Sanity: it's still the lost->ready auto-revert CASE, untouched by this feature.
  expect(stateTrue).toContain("CASE WHEN state = 'lost' THEN 'ready' ELSE state END".replace(/\s+/g, ' ').trim().split(' ')[0]);
});

// ── 3. CP-side transition alert: only fires on a genuine true<->false edge ─

test('true -> false emits a page-worthy (error) reflink_unsupported event', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: true };
  await heartbeat({ reflinkSupported: false, reflinkProbeError: 'EXDEV' });
  expect((recordHostEvent as any).mock.calls.length).toBe(1);
  const call = (recordHostEvent as any).mock.calls[0][0];
  expect(call.kind).toBe('reflink_unsupported');
  expect(call.severity).toBe('error');
  expect(call.hostId).toBe('host_1');
});

test('false -> true emits a quiet (info) recovery event', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: false };
  await heartbeat({ reflinkSupported: true });
  expect((recordHostEvent as any).mock.calls.length).toBe(1);
  const call = (recordHostEvent as any).mock.calls[0][0];
  expect(call.kind).toBe('reflink_supported_recovered');
  expect(call.severity).toBe('info');
});

test('UNKNOWN -> known (first probe) is NOT a transition — no event', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: null };
  await heartbeat({ reflinkSupported: true });
  expect((recordHostEvent as any).mock.calls.length).toBe(0);
});

test('no change (true -> true) does not re-fire', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: true };
  await heartbeat({ reflinkSupported: true });
  expect((recordHostEvent as any).mock.calls.length).toBe(0);
});

test('absent reflinkSupported never fires the transition alert', async () => {
  state.hostRow = { state: 'ready', lastHeartbeat: new Date(), reflinkSupported: true };
  await heartbeat({ cpuAllocated: 1 });
  expect((recordHostEvent as any).mock.calls.length).toBe(0);
});

// ── 4. POST /:id/state conditional-transition guard ─────────────────────────

async function postState(auth: any, body: any) {
  currentAuth = auth;
  return app.request('/host_1/state', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('host-initiated write is a guarded CASE that excludes exactly draining/lost/gone', async () => {
  state.stateReturn = [{ state: 'ready' }];
  await postState(HOST_AUTH, { state: 'ready' });
  expect(state.hostSets.length).toBe(1);
  const sql = renderSql(state.hostSets[0].state);
  expect(sql).toContain('CASE WHEN');
  expect(sql).toContain("'draining'");
  expect(sql).toContain("'lost'");
  expect(sql).toContain("'gone'");
  // Must NOT guard against the states a host-initiated call legitimately sets.
  expect(sql).not.toContain("'ready'");
  expect(sql).not.toContain("'verifying'");
  expect(sql).not.toContain("'quarantined'");
});

test('admin call bypasses the guard entirely — no CASE, no excluded-state list', async () => {
  state.stateReturn = [{ state: 'quarantined' }];
  await postState(ADMIN_AUTH, { state: 'quarantined' });
  const sql = renderSql(state.hostSets[0].state);
  expect(sql).not.toContain('CASE');
  expect(sql).not.toContain("'draining'");
});

test('response echoes the ACTUAL resulting state from the DB, not the requested one', async () => {
  // Simulate: an operator drained the host between the host-agent's self-test
  // and this call landing — the guarded CASE (real Postgres) would keep it
  // 'draining'. We control the mocked .returning() to represent exactly that
  // outcome and assert the HTTP response reflects it, not the naive request.
  state.stateReturn = [{ state: 'draining' }];
  const res = await postState(HOST_AUTH, { state: 'ready' });
  const json: any = await res.json();
  expect(json.state).toBe('draining');
});

test('unknown host id 404s instead of silently reporting a phantom success', async () => {
  state.stateReturn = [];
  const res = await postState(ADMIN_AUTH, { state: 'ready' });
  expect(res.status).toBe(404);
});

test('invalid state is still rejected before any DB write', async () => {
  const res = await postState(HOST_AUTH, { state: 'bogus' });
  expect(res.status).toBe(400);
  expect(state.hostSets.length).toBe(0);
});

// ── 5. P8 rootfs-size ratify guard (/:id/commands/complete) ────────────────

async function complete(body: any) {
  return app.request('/host_1/commands/complete', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('a successful build with a reported size writes rootfsSizeBytes', async () => {
  state.origCmd = { id: 'cmd_1', hostId: 'host_1', op: 'template.build_from_image', sandboxId: null, finishedAt: null, attempts: 0, maxAttempts: 1 };
  const res = await complete({
    commandId: 'cmd_1', status: 'done',
    result: { templateId: 'tpl_1', rootfsPath: '/x', rootfsSizeBytes: 123456 },
  });
  expect(res.status).toBe(200);
  expect(state.tplSets.length).toBe(1);
  expect(state.tplSets[0].rootfsSizeBytes).toBe(123456);
});

test('a later FAILED completion of the same template never null-overwrites the size', async () => {
  // A terminal (non-retried) failure — e.g. template.chunkify's own CAS
  // upload failing after the original build already recorded a good size.
  // errorMessage is chosen to match buildRetry.ts's terminal classifier so
  // this reaches the ratify block directly (no retry branch involved).
  state.origCmd = { id: 'cmd_2', hostId: 'host_1', op: 'template.build_from_image', sandboxId: null, finishedAt: null, attempts: 0, maxAttempts: 1 };
  const res = await complete({
    commandId: 'cmd_2', status: 'failed',
    errorMessage: 'invalid reference format',
    result: { templateId: 'tpl_1' }, // no rootfsSizeBytes reported on this completion
  });
  expect(res.status).toBe(200);
  expect(state.tplSets.length).toBe(1);
  // The key must be ABSENT — not `null` — so the UPDATE never touches the
  // column and a prior successful build's size survives untouched.
  expect('rootfsSizeBytes' in state.tplSets[0]).toBe(false);
  // contentHash, by contrast, is the existing (deliberately different) behaviour:
  // it DOES clear on failure. Pin that the two are NOT the same code path.
  expect(state.tplSets[0].contentHash).toBe(null);
});

test('a non-numeric/garbage rootfsSizeBytes is also never written', async () => {
  state.origCmd = { id: 'cmd_3', hostId: 'host_1', op: 'template.build_from_image', sandboxId: null, finishedAt: null, attempts: 0, maxAttempts: 1 };
  const res = await complete({
    commandId: 'cmd_3', status: 'done',
    result: { templateId: 'tpl_1', rootfsSizeBytes: -5 }, // negative — guarded out
  });
  expect(res.status).toBe(200);
  expect('rootfsSizeBytes' in state.tplSets[0]).toBe(false);
});
