// A duplicate sandbox.stop completion must not rewrite a lifecycle state that
// an earlier stop already converged.  This replays the production ordering:
// stop A -> stopped, then stop B fails late with stateUpdate=running.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './hosts';
import { DB_READY, dbTest, intPg } from '../test/integration';
import {
  cleanupOrg,
  makeCreditAccount,
  makeHost,
  makeHostCommand,
  makeOrg,
  makeSandbox,
  makeTemplate,
} from '../test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
const sandboxIds: string[] = [];

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

const complete = (commandId: string, sandboxId: string, state: string, status: 'done' | 'failed') =>
  app.request(`/${hostId}/commands/complete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      commandId,
      status,
      errorMessage: status === 'failed' ? 'shared-volume pause quiesce lost sandbox ownership' : undefined,
      sandboxStateUpdate: {
        sandboxId,
        state,
        errorMessage: status === 'failed' ? 'late stop failure' : undefined,
        snapCaptureToken: state === 'stopped' ? commandId : undefined,
      },
    }),
  });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  orgId = await makeOrg(pg);
  await makeCreditAccount(pg, orgId, 1_000_000_000);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg, { hostId });
  currentAuth = { orgId: 'org_admin', apiKeyId: 'host-key', role: 'host', hostId, scopes: ['host:*'] };
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sandboxIds) await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  for (const id of sandboxIds) await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('late duplicate stop failure cannot resurrect an already-stopped sandbox', async () => {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopped' });
  sandboxIds.push(sandboxId);
  await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.stop', status: 'done', finishedAt: new Date(Date.now() - 1_000),
  });
  const late = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.stop', status: 'in_progress', createdAt: new Date(),
  });

  const response = await complete(late, sandboxId, 'running', 'failed');
  expect(response.status).toBe(200);

  const [sandbox] = await pg!`SELECT state, error_message FROM sandboxes WHERE id = ${sandboxId}`;
  const [command] = await pg!`SELECT status, finished_at FROM host_commands WHERE id = ${late}`;
  expect(sandbox.state).toBe('stopped');
  expect(sandbox.error_message).toBeNull();
  expect(command.status).toBe('failed'); // audit truth is retained
  expect(command.finished_at).not.toBeNull();
});

dbTest('late duplicate stop success cannot double-release host capacity', async () => {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopped' });
  sandboxIds.push(sandboxId);
  const late = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.stop', status: 'in_progress', createdAt: new Date(),
  });
  // These allocations represent other live guests. A stale completion for this
  // already-stopped row has no claim on them.
  await pg!`UPDATE hosts SET cpu_allocated=5, ram_allocated_mb=4096, disk_allocated_gb=20 WHERE id=${hostId}`;
  const [beforeSandbox] = await pg!`SELECT state FROM sandboxes WHERE id=${sandboxId}`;
  const [beforeCommand] = await pg!`SELECT op, status FROM host_commands WHERE id=${late}`;
  expect(beforeSandbox.state).toBe('stopped');
  expect(beforeCommand).toMatchObject({ op: 'sandbox.stop', status: 'in_progress' });

  const response = await complete(late, sandboxId, 'stopped', 'done');
  expect(response.status).toBe(200);
  const [host] = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id=${hostId}`;
  expect(host).toMatchObject({ cpu_allocated: 5, ram_allocated_mb: 4096, disk_allocated_gb: 20 });
});

dbTest('migration source-stop completion still owns the migrating transition', async () => {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(sandboxId);
  await pg!`UPDATE sandboxes SET state = 'migrating' WHERE id = ${sandboxId}`;
  const commandId = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.stop', status: 'in_progress', createdAt: new Date(),
  });

  const response = await complete(commandId, sandboxId, 'running', 'failed');
  expect(response.status).toBe(200);
  const [sandbox] = await pg!`SELECT state, error_message FROM sandboxes WHERE id = ${sandboxId}`;
  expect(sandbox.state).toBe('running');
  // Existing running-transition semantics clear the transient error after the
  // migration rolls back to a usable guest.
  expect(sandbox.error_message).toBeNull();
});

dbTest("a completion's state lands only on its own command's sandbox", async () => {
  // Two sandboxes on the reporting host. A command for A that names B in its
  // state payload must not touch B, and 'deleted' from an op that does not
  // delete must not tombstone even A.
  const a = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const b = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(a, b);
  const foreign = await makeHostCommand(pg!, { hostId, sandboxId: a }, { op: 'sandbox.backup', status: 'in_progress' });
  expect((await complete(foreign, b, 'deleted', 'done')).status).toBe(200);
  const own = await makeHostCommand(pg!, { hostId, sandboxId: a }, { op: 'sandbox.backup', status: 'in_progress' });
  expect((await complete(own, a, 'deleted', 'done')).status).toBe(200);

  const rows = await pg!`SELECT id, state, deleted_at FROM sandboxes WHERE id IN (${a}, ${b})`;
  for (const r of rows) expect(r).toMatchObject({ state: 'running', deleted_at: null });
  const cmds = await pg!`SELECT status, finished_at FROM host_commands WHERE id IN (${foreign}, ${own})`;
  for (const cmd of cmds) { expect(cmd.status).toBe('done'); expect(cmd.finished_at).not.toBeNull(); }

  // A synthetic death report must name the sandbox in its own id.
  const res = await app.request(`/${hostId}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: `synthetic-death-${a}`, status: 'failed',
      sandboxStateUpdate: { sandboxId: b, state: 'failed-start' } }),
  });
  expect(res.status).toBe(400);
  const [stillB] = await pg!`SELECT state FROM sandboxes WHERE id = ${b}`;
  expect(stillB.state).toBe('running');
});

dbTest('a failed-start onto a tombstone releases no capacity', async () => {
  // DELETE already released this box's allocation. The create's late failure
  // matches no row (deleted_at is set), so it must not release it again.
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'provisioning' });
  sandboxIds.push(sandboxId);
  await pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sandboxId}`;
  const cmd = await makeHostCommand(pg!, { hostId, sandboxId }, { op: 'sandbox.create', status: 'in_progress' });
  await pg!`UPDATE hosts SET cpu_allocated=5, ram_allocated_mb=4096, disk_allocated_gb=20 WHERE id=${hostId}`;

  expect((await complete(cmd, sandboxId, 'failed-start', 'failed')).status).toBe(200);
  const [host] = await pg!`SELECT cpu_allocated, ram_allocated_mb, disk_allocated_gb FROM hosts WHERE id=${hostId}`;
  expect(host).toMatchObject({ cpu_allocated: 5, ram_allocated_mb: 4096, disk_allocated_gb: 20 });
  const [sbx] = await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}`;
  expect(sbx.state).toBe('deleted');
});

dbTest("a template.snapshot completion tombstones its own builder, and only its own", async () => {
  // The seed-baker's builder is consumed by its snapshot: host-agent main.go
  // `case "template.snapshot"` reports it deleted. Refused, the builder row stayed
  // live until the orphan reaper (~90 s) and pinned its template (pre-prod gate
  // 4b93f5d05: DELETE /v1/templates/:id -> 409 template_in_use).
  const builder = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const other = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  sandboxIds.push(builder, other);
  await pg!`UPDATE sandboxes SET metadata = '{"pool": true, "snapshotBuilder": true}'::jsonb WHERE id = ${builder}`;

  const foreign = await makeHostCommand(pg!, { hostId, sandboxId: builder }, { op: 'template.snapshot', status: 'in_progress' });
  expect((await complete(foreign, other, 'deleted', 'done')).status).toBe(200);
  const [o] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${other}`;
  expect(o).toMatchObject({ state: 'running', deleted_at: null });   // still bound to its own sandbox

  const snap = await makeHostCommand(pg!, { hostId, sandboxId: builder }, { op: 'template.snapshot', status: 'in_progress' });
  expect((await complete(snap, builder, 'deleted', 'done')).status).toBe(200);
  const [b] = await pg!`SELECT state, deleted_at FROM sandboxes WHERE id = ${builder}`;
  expect(b.state).toBe('deleted');
  expect(b.deleted_at).not.toBeNull();
  const refused = await pg!`SELECT 1 FROM host_events WHERE kind = 'state_update_refused' AND sandbox_id = ${builder}
                             AND context->>'commandId' = ${snap}`;
  expect(refused.length).toBe(0);
});
