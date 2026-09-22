// A sandbox.stop that completes AFTER the control plane timed its command out
// must still flip the row - the host is reporting the VM it owns is paused.
//
// Prod 2026-09-15 18:20-18:50 UTC, node-4: second stops queued on the host behind
// the first stop's S3 push; the reconciler marked each command failed at its
// visibility timeout and re-enqueued another; when the push finally failed the
// first queued goroutine paused the VM and posted state=stopped under a command
// id this handler had marked failed 18 minutes earlier. `duplicate: true`, HTTP
// 200, nothing applied. The row stayed 'stopping' with the VM paused; the user's
// /start answered 409 until an operator UPDATEd the row by hand.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, makeHostCommand, cleanupOrg } from '../test/factories';
import { hostsRoute } from './hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let otherHostId = '';
let tplId = '';
const sbxIds: string[] = [];
let currentAuth: any;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', hostsRoute);

const complete = (host: string, body: any) => {
  currentAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: host, scopes: ['host:*'] };
  return app.request(`/${host}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};
const stateOf = async (id: string) => (await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0]?.state as string;

/** A stop command the reconciler already timed out, for a sandbox in the given state. */
async function timedOutStop(sandboxState: string, host = hostId) {
  const sbx = await makeSandbox(pg!, { orgId, templateId: tplId, hostId: host }, { state: sandboxState });
  sbxIds.push(sbx);
  const cmd = await makeHostCommand(pg!, { hostId: host, sandboxId: sbx }, {
    op: 'sandbox.stop', status: 'failed', attempts: 1,
    finishedAt: new Date(Date.now() - 18 * 60_000),
    errorMessage: ' [reconcile: in_progress past visibility_timeout, host-agent crash?]',
  });
  return { sbx, cmd };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any);
  hostId = await makeHost(pg as any, { state: 'ready' });
  otherHostId = await makeHost(pg as any, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg([hostId, otherHostId])}`;
  await pg`DELETE FROM host_events WHERE host_id IN ${pg([hostId, otherHostId])}`;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg([hostId, otherHostId])}`;
  await cleanupOrg(pg as any, orgId);
  await pg.end();
});

dbTest('a stop that completes after its command was timed out still flips a stopping row to stopped', async () => {
  const { sbx, cmd } = await timedOutStop('stopping');
  const res = await complete(hostId, {
    commandId: cmd, status: 'done', result: { ok: true },
    sandboxStateUpdate: { sandboxId: sbx, state: 'stopped', snapCaptureToken: cmd },
  });
  expect(res.status).toBe(200);
  expect(await stateOf(sbx)).toBe('stopped');
});

dbTest('a row the user already started again is left alone', async () => {
  const { sbx, cmd } = await timedOutStop('running');
  const res = await complete(hostId, {
    commandId: cmd, status: 'done', result: { ok: true },
    sandboxStateUpdate: { sandboxId: sbx, state: 'stopped', snapCaptureToken: cmd },
  });
  expect(res.status).toBe(200);
  expect(await stateOf(sbx)).toBe('running');
});

dbTest('a host that no longer places the sandbox cannot flip it', async () => {
  const { sbx, cmd } = await timedOutStop('stopping');
  // The command belongs to hostId but the row has moved to otherHostId since.
  await pg!`UPDATE sandboxes SET host_id = ${otherHostId} WHERE id = ${sbx}`;
  const res = await complete(hostId, {
    commandId: cmd, status: 'done', result: { ok: true },
    sandboxStateUpdate: { sandboxId: sbx, state: 'stopped', snapCaptureToken: cmd },
  });
  expect(res.status).toBe(200);
  expect(await stateOf(sbx)).toBe('stopping');
});

dbTest('a late completion that is NOT a stop, or not stopped, is still a duplicate', async () => {
  const sbx = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'stopping' });
  sbxIds.push(sbx);
  const cmd = await makeHostCommand(pg!, { hostId, sandboxId: sbx }, {
    op: 'sandbox.stop', status: 'failed', attempts: 1, finishedAt: new Date(Date.now() - 60_000),
  });
  const res = await complete(hostId, {
    commandId: cmd, status: 'failed', errorMessage: 'late failure',
    sandboxStateUpdate: { sandboxId: sbx, state: 'running', errorMessage: 'late failure' },
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ duplicate: true });
  expect(await stateOf(sbx)).toBe('stopping');
});
