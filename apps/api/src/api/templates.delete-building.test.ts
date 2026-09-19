// Fence for the delete-during-build "resurrection" (2026-06-12). Templates
// have no build-cancel op, so DELETE /v1/templates/:id is the only thing a
// user can do to a state='building' row — and it used to half-work:
//   1. DELETE soft-deleted the row (state='deprecated', name freed) even while
//      the host was still building. The freed name let a same-name rebuild race
//      the old build writing the SAME /var/platinum/data/templates/<dir>/rootfs.ext4.
//   2. When the zombie build finished, commands/complete ratified by id
//      UNCONDITIONALLY — flipping the deleted row back to 'ready' under its
//      mangled __deleted_ name (quota re-consumed, ready-webhook fired for a
//      deleted template, stateful re-capture churn).
// These tests lock in the two guards:
//   - DELETE returns 409 build_in_progress while a template.build_% command is
//     pending/in_progress; a stuck corpse (command terminal/gone) stays
//     deletable — the only escape hatch for builds on dead hosts.
//   - commands/complete ratifies WHERE state <> 'deprecated' and skips the
//     webhook + stateful side effects when the row was deleted mid-build.
//     (NOT state='building': template.chunkify ratifies against 'ready' rows.)

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// Mutable state the db stub serves from — each test sets up its own scenario.
const state = {
  tplRow: null as any,            // row served for SELECT ... FROM templates
  cmdRow: null as any,            // row served for SELECT ... FROM host_commands
  activeBuildCmds: [] as any[],   // rows for the raw "in-flight build?" probe
  tplUpdates: [] as any[],        // captured { set, where } of templates UPDATEs
  tplUpdateReturn: [] as any[],   // what a templates UPDATE .returning() yields
  rawSql: [] as string[],         // rendered text of every db.execute() call
};
function resetState() {
  state.tplRow = null;
  state.cmdRow = null;
  state.activeBuildCmds = [];
  state.tplUpdates = [];
  state.tplUpdateReturn = [];
  state.rawSql = [];
}

const dialect = new PgDialect();
const render = (q: any): { text: string; params: any[] } => {
  try {
    const r = dialect.sqlToQuery(q);
    return { text: r.sql, params: r.params as any[] };
  } catch {
    return { text: '', params: [] };
  }
};

const rowsForTable = (tbl: any): any[] => {
  const name = (() => { try { return getTableName(tbl); } catch { return ''; } })();
  if (name === 'templates') return state.tplRow ? [state.tplRow] : [];
  if (name === 'host_commands') return state.cmdRow ? [state.cmdRow] : [];
  return [];
};

// Chainable select: .select().from(t).where().limit() — resolves by table.
function makeSelect() {
  const chain: any = {
    _rows: [] as any[],
    from(tbl: any) { this._rows = rowsForTable(tbl); return this; },
    where() { return this; },
    limit() { return Promise.resolve(this._rows); },
  };
  return chain;
}

// update(t).set(v).where(e) must be BOTH awaitable (templates.ts DELETE awaits
// the where) and .returning()-capable (hosts.ts finalize + ratify).
function makeUpdate(tbl: any) {
  const name = (() => { try { return getTableName(tbl); } catch { return ''; } })();
  const captured: any = { table: name, set: null, where: null };
  return {
    set(vals: any) { captured.set = vals; return this; },
    where(expr: any) {
      captured.where = expr;
      if (name === 'templates') state.tplUpdates.push(captured);
      const returningRows =
        name === 'host_commands' ? [{ id: state.cmdRow?.id ?? 'cmd_test' }]
        : name === 'templates' ? state.tplUpdateReturn
        : [];
      return {
        returning: async () => returningRows,
        // thenable so `await db.update(...).set(...).where(...)` works
        then(res: any, rej: any) { return Promise.resolve(undefined).then(res, rej); },
      };
    },
  };
}

const dbMock: any = {
  execute: async (q: any) => {
    const { text } = render(q);
    state.rawSql.push(text);
    if (text.includes('host_commands')) return state.activeBuildCmds;
    if (text.includes('count(*)')) return [{ count: 0 }];
    return []; // derived-children UPDATE..RETURNING, hosts list, etc.
  },
  select: () => makeSelect(),
  update: (tbl: any) => makeUpdate(tbl),
  insert: () => ({
    values: () => ({ onConflictDoNothing: async () => undefined, catch: () => undefined, then: (r: any) => Promise.resolve(undefined).then(r) }),
  }),
  transaction: async (fn: any) => fn(dbMock),
};

mock.module('../db/client', () => ({ db: dbMock, sql: {}, url: '' }));

const enqueued: any[] = [];
mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: any) => { enqueued.push(args); return 'cmd_test'; },
  policyFor: () => ({}),
  // hostsRoute -> migration.ts statically imports stageCloneBudgetS; this mock
  // replaces the whole module, so the name must exist or the import fails to
  // link with "Export named 'stageCloneBudgetS' not found in module".
  stageCloneBudgetS: () => 0,
}));

const webhooks: any[] = [];
mock.module('../webhookEmitter', () => ({
  fireWebhook: (orgId: string, event: string, payload: any) => { webhooks.push({ orgId, event, payload }); },
}));

const { templatesRoute } = await import('./templates');
const { hostsRoute } = await import('./hosts');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/templates', templatesRoute);
app.route('/hosts', hostsRoute);

// ---------------------------------------------------------------------------
// Guard 2 — DELETE /v1/templates/:id vs in-flight builds

const BUILDING_TPL = {
  id: 'tpl_building1', orgId: 'org_test', name: 'my-tpl',
  state: 'building', capture: 'none', image: 'docker.io/library/python',
};

async function delTemplate(id: string) {
  currentAuth = { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' };
  return app.request(`/templates/${id}`, { method: 'DELETE' });
}

test('DELETE on a building template with an in-flight build command → 409, row untouched', async () => {
  resetState();
  state.tplRow = { ...BUILDING_TPL };
  state.activeBuildCmds = [{ '?column?': 1 }];   // probe finds a pending/in_progress build
  const res = await delTemplate(BUILDING_TPL.id);
  expect(res.status).toBe(409);
  const body = await res.json() as any;
  expect(body.code).toBe('build_in_progress');
  expect(state.tplUpdates.length).toBe(0);        // no deprecate write happened
});

test('DELETE on a stuck building corpse (no live build command) is allowed — the escape hatch', async () => {
  resetState();
  state.tplRow = { ...BUILDING_TPL };
  state.activeBuildCmds = [];                     // command failed/timed out/host gone
  const res = await delTemplate(BUILDING_TPL.id);
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.state).toBe('deprecated');
  expect(state.tplUpdates.length).toBe(1);
  expect(state.tplUpdates[0].set.state).toBe('deprecated');
  expect(state.tplUpdates[0].set.name.startsWith('my-tpl__deleted_')).toBe(true);
});

test('DELETE on a ready template never runs the in-flight probe (zero new queries on the normal path)', async () => {
  resetState();
  state.tplRow = { ...BUILDING_TPL, state: 'ready' };
  const res = await delTemplate(BUILDING_TPL.id);
  expect(res.status).toBe(200);
  expect(state.rawSql.some(t => t.includes('host_commands'))).toBe(false);
});

// ---------------------------------------------------------------------------
// Guard 1 — commands/complete must not ratify a deprecated (deleted) row

const BUILD_CMD = {
  id: 'cmd_build1', hostId: 'host_test', op: 'template.build_from_image',
  sandboxId: null, finishedAt: null, attempts: 0, maxAttempts: 1,
  // Every real build command carries the template it was issued for — the
  // dispatch sites in api/templates.ts and api/admin.ts all set it, and the
  // reconciler's build queries join on payload->>'templateId'. The completion
  // handler binds its ratify to this value rather than to the host-supplied
  // result, so a fixture without it is not a build command the fleet could
  // actually produce.
  payload: { templateId: 'tpl_building1' },
};

async function completeBuild() {
  currentAuth = { role: 'admin', hostId: 'host_test', apiKeyId: 'key_host' };
  return app.request('/hosts/host_test/commands/complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      commandId: BUILD_CMD.id,
      status: 'done',
      // no rootfsPath → the handler skips the sudo sha256sum shell-out
      result: { templateId: 'tpl_building1', buildLogs: 'ok' },
    }),
  });
}

test('build completion ratifies WHERE state <> deprecated (the resurrection guard is in the SQL)', async () => {
  resetState();
  state.cmdRow = { ...BUILD_CMD };
  state.tplUpdateReturn = [{ id: 'tpl_building1' }];
  state.tplRow = { id: 'tpl_building1', orgId: 'org_test', image: 'img', capture: 'none' };
  const res = await completeBuild();
  expect(res.status).toBe(200);
  const ratify = state.tplUpdates.find(u => u.set?.state === 'ready');
  expect(ratify, 'completion must issue the ready-ratify UPDATE').toBeTruthy();
  const { text, params } = render(ratify.where);
  // WHERE id = $1 AND state <> $2 — both conditions must be present. Without
  // the <> 'deprecated' param this regresses to the unconditional update that
  // resurrected deleted templates.
  expect(params).toContain('tpl_building1');
  expect(params).toContain('deprecated');
  expect(text).toContain('<>');
});

test('completion against a deleted-mid-build row skips webhook + side effects (no resurrection)', async () => {
  resetState();
  webhooks.length = 0;
  state.cmdRow = { ...BUILD_CMD };
  state.tplUpdateReturn = [];   // guarded UPDATE matched 0 rows: row is deprecated/purged
  state.tplRow = { id: 'tpl_building1', orgId: 'org_test', image: 'img', capture: 'stateful' };
  const res = await completeBuild();
  expect(res.status).toBe(200); // host gets its ack either way — completion is not an error
  expect(webhooks.length).toBe(0);   // no template.state_updated(ready) for a deleted template
});

test('normal completion still fires the ready webhook (guard does not break the happy path)', async () => {
  resetState();
  webhooks.length = 0;
  state.cmdRow = { ...BUILD_CMD };
  state.tplUpdateReturn = [{ id: 'tpl_building1' }];
  state.tplRow = { id: 'tpl_building1', orgId: 'org_test', image: 'img', capture: 'none' };
  const res = await completeBuild();
  expect(res.status).toBe(200);
  expect(webhooks.length).toBe(1);
  expect(webhooks[0].event).toBe('template.state_updated');
  expect(webhooks[0].payload.state).toBe('ready');
});

// Guard 3 — a template.build_cancel completion must NOT ratify the template.
// The kill op echoes result.templateId; before the op-scoped ratify guard, its
// 'done' completion flipped the just-cancelled 'failed' row back to 'ready' (wiping
// logs/content_hash, firing a spurious ready webhook, advertising a SIGKILLed
// rootfs). Ratify must gate on the SOURCE op being a real template producer.
test('template.build_cancel completion does NOT ratify the template (no resurrection of a cancelled build)', async () => {
  resetState();
  webhooks.length = 0;
  // The cancel op's own command, completing 'done' with a templateId in its result.
  state.cmdRow = { id: 'cmd_cancel1', hostId: 'host_test', op: 'template.build_cancel',
    sandboxId: null, finishedAt: null, attempts: 0, maxAttempts: 3, payload: {} };
  state.tplUpdateReturn = [{ id: 'tpl_building1' }];
  state.tplRow = { id: 'tpl_building1', orgId: 'org_test', image: 'img', capture: 'none' };
  currentAuth = { role: 'admin', hostId: 'host_test', apiKeyId: 'key_host' };
  const res = await app.request('/hosts/host_test/commands/complete', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: 'cmd_cancel1', status: 'done',
      result: { templateId: 'tpl_building1', killed: 1 } }),
  });
  expect(res.status).toBe(200);
  // NO ratify UPDATE to 'ready' (the resurrection) — the op guard skipped the block.
  expect(state.tplUpdates.find(u => u.set?.state === 'ready')).toBeUndefined();
  expect(webhooks.length).toBe(0); // no template.state_updated(ready) for a kill op
});
