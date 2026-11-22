// A host the reconciler wrote off (host-loss failover, no backup) and that then
// came back still holds the disks of the rows it marked failed-start "disk left
// INTACT on that host — recoverable if it returns". The heartbeat that lists a
// row's jaildir returns it to stopped; nothing else does (prod node-4
// 2026-10-29: three rows stranded after an 18-minute kernel stall).
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { hostsRoute } from './api/hosts';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', OTHER = '', TPL = '';
const sbxIds: string[] = [];

const LOST = 'host hardware unreachable > 10 min; no backup configured to restore '
  + '(disk left INTACT on that host — recoverable if it returns)';

// IDs must match the route's `^sbx_[A-Z0-9]+$` dir filter, or the walk-back never sees them.
let seq = 0;
const upperId = () => `sbx_01HLOSS${Date.now().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, '')}${seq++}`;

async function failedStart(hostId: string, error: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'failed-start', id: upperId() });
  await pg!`UPDATE sandboxes SET state = 'failed-start', error_message = ${error}, stopped_at = now() WHERE id = ${id}`;
  sbxIds.push(id);
  return id;
}

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'host', hostId: c.req.header('x-test-host-id') ?? '', apiKeyId: 'key_test', orgId: 'org_admin' });
  await next();
});
app.route('/h', hostsRoute);

async function heartbeat(hostId: string, dirs: string[]): Promise<void> {
  const res = await app.request(`/h/${hostId}/heartbeat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-host-id': hostId },
    body: JSON.stringify({ vms: [], diskJailDirs: dirs }),
  });
  expect(res.status).toBe(200);
}

async function row(id: string): Promise<{ state: string; error_message: string | null }> {
  const [r] = await pg!`SELECT state, error_message FROM sandboxes WHERE id = ${id}`;
  return r as any;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  OTHER = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id IN (${HOST}, ${OTHER})`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('a host-loss row whose disk the returning host lists goes back to stopped', async () => {
  const id = await failedStart(HOST, LOST);
  await heartbeat(HOST, [id]);
  expect(await row(id)).toEqual({ state: 'stopped', error_message: null });
});

dbTest('a stale-backup host-loss row whose disk the returning host lists goes back to stopped', async () => {
  // prod us-east 2026-11-19: §1.5's other keep-the-disk branch. Five boxes with
  // hourly backups sat failed-start 3 h on a healthy host because only the
  // no-backup mark was walked back. Their kept rootfs was newer than S3.
  const id = await failedStart(HOST, 'backup too stale to restore (last completed 143 min ago, interval=60 min)'
    + ' — disk left INTACT on that host, backup still in S3');
  await heartbeat(HOST, [id]);
  expect(await row(id)).toEqual({ state: 'stopped', error_message: null });
});

dbTest('a host-loss row whose disk the host does not list stays failed-start', async () => {
  const id = await failedStart(HOST, LOST);
  const other = await failedStart(HOST, LOST);
  await heartbeat(HOST, [other]);
  expect((await row(id)).state).toBe('failed-start');
  expect((await row(other)).state).toBe('stopped');
});

dbTest('a boot failure on disk is not a host loss and stays failed-start', async () => {
  const id = await failedStart(HOST, 'guest not ready post-resume (disk-only boot)');
  await heartbeat(HOST, [id]);
  expect((await row(id)).state).toBe('failed-start');
});

dbTest("another host listing a lost row's id does not return it", async () => {
  const id = await failedStart(HOST, LOST);
  await heartbeat(OTHER, [id]);
  expect((await row(id)).state).toBe('failed-start');
});
