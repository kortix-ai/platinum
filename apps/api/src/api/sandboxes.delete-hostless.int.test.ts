// DELETING A SANDBOX WHOSE HOST IS GONE.
//
// sandboxes.host_id is ON DELETE SET NULL, and DELETE /v1/cluster/hosts/:id only
// refuses LIVE sandboxes, so every stopped or archived box on a removed host is
// left with host_id = NULL. The delete route enqueued sandbox.delete for that
// null host, host_commands.host_id is NOT NULL, the transaction rolled back, and
// the user's delete 500'd on every retry (prod, 2026-09-22). Driven through the
// real host removal and the real route against Postgres, because the defect is
// exactly the interaction of those two constraints.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { flushAudit } from '../audit';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'u_hostless', scopes: undefined }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg, { state: 'ready', hostId: null });
});
afterAll(async () => {
  if (!pg) return;
  await flushAudit();
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

dbTest('a stopped sandbox left on a removed host deletes, tombstoned with no host command', async () => {
  const hostId = await makeHost(pg!, { state: 'ready' });
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  await pg!`DELETE FROM hosts WHERE id = ${hostId}`;
  const [orphan] = await pg!`SELECT host_id FROM sandboxes WHERE id = ${id}`;
  expect(orphan.host_id).toBeNull();

  const res = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await res.json()).toEqual({ id, state: 'deleted' });

  // 'deleted', not 'stopping': no host will ever report the completion that
  // moves a stopping row on, so the tombstone has to be final by itself.
  const [row] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`;
  expect(row.state).toBe('deleted');
  expect(row.deleted_at).not.toBeNull();
  const [cmds] = await pg!`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id}`;
  expect(cmds.n).toBe(0);
});
