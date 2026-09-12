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
