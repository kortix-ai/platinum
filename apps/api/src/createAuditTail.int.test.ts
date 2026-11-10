import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { sql } from 'drizzle-orm';
import type postgres from 'postgres';
import { Hono } from 'hono';
import { createAuditTail } from './audit';
import { db } from './db/client';
import { pipelinedTransaction } from './db/pipeline';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeHost, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import * as policy from './hostCommandPolicy';

let pg: ReturnType<typeof postgres>;
let org = '', host = '', template = '';
let n = 0;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, apiKeyId: null, userId: 'u_tail', impersonatedBy: 'u_admin', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const create = (name: string, key?: string) => app.request('/v1/sandboxes', {
  method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'platinum-sdk/1', ...(key ? { 'Idempotency-Key': key } : {}) },
  body: JSON.stringify({ template, name, cpu: 1, ram_mb: 512, disk_gb: 2 }),
});
const ctx = () => {
  const vars: Record<string, any> = { auth: { orgId: org, apiKeyId: null, userId: 'u_tail', impersonatedBy: 'u_admin', role: 'org' } };
  return { req: { raw: { headers: new Headers({ 'user-agent': 'platinum-sdk/1' }) } }, get: (key: string) => vars[key], set: (key: string, value: unknown) => { vars[key] = value; } };
};
const rows = (id: string) => pg`SELECT * FROM audit_events WHERE org_id=${org} AND resource_id=${id} AND action='sandbox.create'`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); org = await makeOrg(pg); host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total=200, ram_total_mb=131072, disk_total_gb=1000,
    metadata=${pg.json({ cpu_used_pct: 5, mem_used_pct: 20, s3Configured: 'true' })} WHERE id=${host}`;
  template = await makeTemplate(pg, { hostId: host });
  await pg`UPDATE templates SET org_id=${org} WHERE id=${template}`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM audit_events WHERE org_id=${org}`;
  await pg`DELETE FROM host_commands WHERE host_id=${host}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id=${org})`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id=${org}`;
  await pg`DELETE FROM sandboxes WHERE org_id=${org}`;
  await pg`DELETE FROM templates WHERE id=${template}`;
  await pg`DELETE FROM hosts WHERE id=${host}`;
  await cleanupOrg(pg, org); await pg.end();
});

dbTest('create response has exactly one durable correctly attributed audit; replay and duplicate have none', async () => {
  const name = `tail_named_${++n}`;
  const response = await create(name, `tail_key_${n}`);
  expect(response.status, await response.clone().text()).toBe(201);
  const { id } = await response.json() as any;
  const [row] = await rows(id);
  expect(row).toBeDefined(); expect(row!.status).toBe('ok');
  expect(row!.resource_type).toBe('sandbox'); expect(row!.actor_user_id).toBe('u_tail');
  expect(row!.actor_type).toBe('system'); expect(row!.source).toBe('sdk');
  expect(row!.metadata).toEqual({ impersonated_by: 'u_admin' });
  expect((await create(name, `tail_key_${n}`)).status).toBe(200);
  expect((await create(name)).status).toBe(409);
  expect(await rows(id)).toHaveLength(1);
});

dbTest('terminal SQL failure emits no success audit or sandbox', async () => {
  const name = `tail_failed_${++n}`;
  const before = (await pg`SELECT id FROM audit_events WHERE org_id=${org}`).length;
  const orig = policy.enqueueSpawnAndCommit;
  const spy = spyOn(policy, 'enqueueSpawnAndCommit').mockImplementation(async (args, tx, dispatch) => {
    const send = tx.send.bind(tx);
    tx.send = (queries, opts) => send([sql`SELECT 1/0`, ...queries], opts);
    return orig(args, tx, dispatch);
  });
  try { expect((await create(name)).status).toBe(500); } finally { spy.mockRestore(); }
  expect(await pg`SELECT id FROM sandboxes WHERE org_id=${org} AND name=${name}`).toHaveLength(0);
  expect((await pg`SELECT id FROM audit_events WHERE org_id=${org}`).length).toBe(before);
});

dbTest('audit SQL failure falls back idempotently after COMMIT, not creation retry', async () => {
  const id = `tail_fallback_${++n}`;
  const c = ctx(), tail = createAuditTail(c, id);
  let replies!: Promise<PromiseSettledResult<any>[]>;
  await pipelinedTransaction(db, async tx => {
    replies = tx.setCommitTail(tail.token, [sql`SELECT 1/0`]);
    await tx.send([sql`SELECT 1`], { commit: true });
  });
  await tail.finish(replies); await tail.finish(replies);
  expect(c.get('audited')).toBe(true); expect(await rows(id)).toHaveLength(1);
});

dbTest('lost audit acknowledgement retries the same ID without duplicate', async () => {
  const id = `tail_lost_ack_${++n}`;
  const tail = createAuditTail(ctx(), id);
  let replies!: Promise<PromiseSettledResult<any>[]>;
  await pipelinedTransaction(db, async tx => {
    replies = tx.setCommitTail(tail.token, [tail.query]);
    await tx.send([sql`SELECT 1`], { commit: true });
  });
  const result = await replies;
  if (result[0]?.status === 'rejected') throw result[0].reason;
  expect(await rows(id)).toHaveLength(1);
  await tail.finish(Promise.resolve([{ status: 'rejected', reason: new Error('ack lost') }]));
  expect(await rows(id)).toHaveLength(1);
});
