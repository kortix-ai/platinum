// A HOST AGENT THAT RESTARTED GIVES BACK WHAT ITS PREDECESSOR HELD.
//
// Prod, 2026-10-17 00:17:24, the deploy-hosts canary roll of 51.158.248.122: a create
// claimed in the old agent's last poll was acked and never run. It stayed in_progress
// (its visibility timeout is 40 min) while the client's wait ran out on a box nothing
// was building. The new agent calls /commands/release-claims before its first poll;
// every acked claim older than that call belongs to a process that no longer exists.
//
// Real Postgres, the real route.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';
import { policyFor } from '../hostCommandPolicy';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', HOST = '', OTHER = '';

const app = new Hono<{ Variables: { auth: any } }>();
let asHost = '';
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: asHost, scopes: ['host:*'] });
  await next();
});
app.route('/', hostsRoute);

const release = (hostId: string) => {
  asHost = hostId;
  return app.request(`/${hostId}/commands/release-claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
};

/** A claim as the old agent left it: in_progress, picked and (unless told) acked. */
async function claim(hostId: string, op: string, o: { maxAttempts?: number; acked?: boolean } = {}) {
  const sbx = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'provisioning' });
  const id = await makeHostCommand(pg!, { hostId, sandboxId: sbx }, { op, status: 'in_progress', maxAttempts: o.maxAttempts ?? 1 });
  await pg!`UPDATE host_commands SET picked_at = now() - interval '5 seconds',
             acked_at = ${o.acked === false ? null : pg!`now() - interval '5 seconds'`} WHERE id = ${id}`;
  return id;
}
const row = async (id: string) => (await pg!`SELECT status, attempts, picked_at, acked_at, error_message FROM host_commands WHERE id = ${id}`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  OTHER = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN (${HOST}, ${OTHER})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST}, ${OTHER})`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a create the old agent acked and never ran fails NOW with the reason, not at its 40 min timeout', async () => {
  const create = await claim(HOST, 'sandbox.create');
  const res = await release(HOST);
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.failed).toBeGreaterThanOrEqual(1);
  expect(body.ops).toContain('sandbox.create');
  const r = await row(create);
  expect(r.status).toBe('failed');
  expect(r.error_message).toContain('host agent restarted');
});

dbTest('an op with attempts left is re-queued for the new agent, not failed', async () => {
  const del = await claim(HOST, 'sandbox.delete', { maxAttempts: 2 });
  await release(HOST);
  const r = await row(del);
  expect(r.status).toBe('pending');
  expect(r.picked_at).toBeNull();
  expect(r.acked_at).toBeNull();
  expect(r.attempts).toBe(1);
});

// Prod 2026-10-29 22:04:56, a deliberate roll of node-5: a drive mount's volume.sync
// died with the agent and was failed, leaving the mount behind head until the minute
// reconcile. A sync (and a change-log apply) is safe to run again, so the policy gives
// it the attempt the release needs.
for (const op of ['volume.sync', 'volume.logapply']) {
  dbTest(`a ${op} the old agent was running is re-queued for the new agent`, async () => {
    const id = await claim(HOST, op, { maxAttempts: policyFor(op).maxAttempts });
    const body = await (await release(HOST)).json() as any;
    expect(body.ops).toContain(op);
    const r = await row(id);
    expect(r.status).toBe('pending');
    expect(r.picked_at).toBeNull();
    expect(r.acked_at).toBeNull();
    expect(r.attempts).toBe(1);
  });
}

dbTest('an UNACKED claim is left to the poll redelivery, which hands it to the new agent', async () => {
  const create = await claim(HOST, 'sandbox.create', { acked: false });
  await release(HOST);
  expect((await row(create)).status).toBe('in_progress');
});

dbTest("another host's claims are not touched", async () => {
  const theirs = await claim(OTHER, 'sandbox.create');
  await release(HOST);
  expect((await row(theirs)).status).toBe('in_progress');
});

dbTest("a host cannot release another host's claims", async () => {
  const theirs = await claim(OTHER, 'sandbox.create');
  asHost = HOST;
  const res = await app.request(`/${OTHER}/commands/release-claims`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect((await row(theirs)).status).toBe('in_progress');
});

dbTest('nothing held: a no-op that says so', async () => {
  await pg!`UPDATE host_commands SET status = 'done' WHERE host_id = ${HOST} AND status = 'in_progress'`;
  const body = await (await release(HOST)).json() as any;
  expect(body).toMatchObject({ ok: true, retried: 0, failed: 0 });
});
