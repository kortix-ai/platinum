import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, cleanupOrg } from './test/factories';
import * as policy from './hostCommandPolicy';
import * as wake from './commandWake';
import { sandboxesRoute } from './api/sandboxes';
import { K, setConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
let oldConfig: any[] = [];
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_plaincommit', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = (key?: string, name?: string) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
  body: JSON.stringify({ template: TPL, cpu: 1, ram_mb: 512, disk_gb: 2, ...(name ? { name } : {}) }),
});
const count = async () => Number((await pg!`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ORG}`)[0]!.n);
const dropped = () => Object.assign(new Error('terminal answer lost'), { code: 'CONNECTION_CLOSED' });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); ORG = await makeOrg(pg); HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 200, ram_total_mb = 131072, disk_total_gb = 1000,
    metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id = ${HOST}`;
  TPL = await makeTemplate(pg, { state: 'ready', hostId: HOST });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
  oldConfig = [...await pg`SELECT value FROM app_config WHERE key = ${K.COLLAPSE_SPAWN_TX}`];
  await setConfig(K.COLLAPSE_SPAWN_TX, true, 'plain-commit-test');
});
afterAll(async () => {
  if (!pg) return;
  await setConfig(K.COLLAPSE_SPAWN_TX, oldConfig[0]?.value ?? true, 'plain-commit-test');
  if (!oldConfig.length) await pg`DELETE FROM app_config WHERE key = ${K.COLLAPSE_SPAWN_TX}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('successful collapsed wake sees sandbox, billing anchor and command already committed', async () => {
  const observations: Promise<any>[] = [];
  const signal = spyOn(wake, 'wakeHost').mockImplementation((host) => {
    if (host === HOST) observations.push(pg!`SELECT c.id, w.sandbox_id FROM host_commands c
      JOIN sandboxes s ON s.id = c.sandbox_id JOIN sandbox_billing_watermark w ON w.sandbox_id = s.id
      WHERE c.host_id = ${HOST} AND s.name = 'visible-at-wake'`.execute());
  });
  try {
    const res = await create(undefined, 'visible-at-wake');
    expect(res.status, await res.clone().text()).toBe(201);
    expect(observations).toHaveLength(1);
    expect(await observations[0]).toHaveLength(1);
  } finally { signal.mockRestore(); }
});

for (const keyed of [false, true]) dbTest(`collapsed spawn keyed=${keyed}: terminal batch, FK rows and replay`, async () => {
  const orig = policy.enqueueHostCommand;
  let calls = 0;
  const spy = spyOn(policy, 'enqueueHostCommand').mockImplementation(async (args, tx, dispatched) => {
    calls++; expect(typeof dispatched).toBe('function');
    return orig(args, tx, dispatched);
  });
  let res: Response;
  const key = keyed ? `plain-${Date.now()}` : undefined;
  try { res = await create(key); } finally { spy.mockRestore(); }
  expect(res!.status, await res!.clone().text()).toBe(201);
  expect(calls).toBe(1);
  const { id } = await res!.json() as any;
  expect(await pg!`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`).toHaveLength(1);
  expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
  if (key) {
    const replay = await create(key);
    expect(replay.status).toBe(200);
    expect((await replay.json() as any).id).toBe(id);
    expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
  }
});

dbTest('row unique failure drains aborted siblings, leaves no key or orphan anchor, next create succeeds', async () => {
  const first = await create(undefined, 'duplicate-row');
  expect(first.status).toBe(201);
  const before = await count();
  const anchors = Number((await pg!`SELECT count(*)::int AS n FROM sandbox_billing_watermark`)[0]!.n);
  const res = await create('failed-row-key', 'duplicate-row');
  expect(res.status, await res.clone().text()).toBe(409);
  expect(await count()).toBe(before);
  expect(await pg!`SELECT sandbox_id FROM sandbox_idempotency_keys WHERE org_id = ${ORG} AND key = 'failed-row-key'`).toHaveLength(0);
  expect(Number((await pg!`SELECT count(*)::int AS n FROM sandbox_billing_watermark`)[0]!.n)).toBe(anchors);
  const recovery = await create('failed-row-key', 'row-recovery');
  expect(recovery.status, await recovery.clone().text()).toBe(201);
});

for (const code of ['22012', '40001']) dbTest(`collapsed spawn terminal ${code}: rollback and retry semantics`, async () => {
  const before = await count();
  const orig = policy.enqueueSpawnAndCommit;
  let calls = 0;
  const spy = spyOn(policy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatch) => {
    if (++calls === 1) {
      const send = tx.send.bind(tx);
      tx.send = (queries, opts) => send([sql`DO $$ BEGIN RAISE EXCEPTION 'terminal test failure' USING ERRCODE = '${sql.raw(code)}'; END $$`, ...queries], opts);
    }
    return orig(args, tx, dispatch);
  });
  let res: Response;
  try { res = await create(`fail-${code}`); } finally { spy.mockRestore(); }
  expect(res!.status).toBe(code === '40001' ? 201 : 500);
  expect(calls).toBe(code === '40001' ? 2 : 1);
  expect(await count()).toBe(before + (code === '40001' ? 1 : 0));
  const rows = await pg!`SELECT sandbox_id FROM sandbox_idempotency_keys WHERE org_id = ${ORG} AND key = ${`fail-${code}`}`;
  expect(rows).toHaveLength(code === '40001' ? 1 : 0);
});

for (const landed of [false, true]) dbTest(`collapsed spawn uncertain COMMIT landed=${landed}: no retry or early wake`, async () => {
  const before = await count();
  const orig = policy.enqueueSpawnAndCommit;
  let calls = 0;
  const spy = spyOn(policy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatch) => {
    calls++;
    const send = tx.send.bind(tx);
    tx.send = async (queries, opts) => { if (landed) await send(queries, opts); throw dropped(); };
    return orig(args, tx, dispatch);
  });
  const signal = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  try {
    const res = await create(`uncertain-${landed}`);
    expect(res.status).toBe(500);
    expect(calls).toBe(1);
    expect(signal).not.toHaveBeenCalled();
    expect(await count()).toBe(before + (landed ? 1 : 0));
  } finally { spy.mockRestore(); signal.mockRestore(); }
});
