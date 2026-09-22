import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg, isDisposableTestDatabaseUrl } from './test/integration';
import { url } from './db/client';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { reconcileDriftedTombstones } from './reconciler';
import { keepableJailDirs } from './api/hosts';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', templateId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) {
    throw new Error('failed-resume reconciliation tests require a disposable database');
  }
  pg = intPg();
  const ambient = await pg`SELECT id FROM sandboxes WHERE deleted_at IS NOT NULL AND state <> 'deleted' LIMIT 1`;
  if (ambient.length) throw new Error('refusing to reconcile pre-existing tombstones in this database');
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('failed resume survives reconciliation and heartbeat cleanup despite an old archive', async () => {
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'failed-start' });
  await pg!`UPDATE sandboxes SET started_at = now() - interval '2 days',
    stopped_at = now() - interval '1 day', archive_s3_key = 'test/old-archive.tar.zst',
    error_message = 'guest not ready post-resume' WHERE id = ${id}`;

  await reconcileDriftedTombstones();
  await reconcileDriftedTombstones();
  const [row] = await pg!`SELECT state, error_message FROM sandboxes WHERE id = ${id}`;
  expect(row.state).toBe('failed-start');
  expect(row.error_message).toBe('guest not ready post-resume');
  expect(await keepableJailDirs([id], hostId)).toContain(id);
  expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(0);
});

dbTest('a genuinely completed archive still releases its local files', async () => {
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'archived' });
  await pg!`UPDATE sandboxes SET archive_s3_key = 'test/complete-archive.tar.zst' WHERE id = ${id}`;
  await reconcileDriftedTombstones();
  expect(await keepableJailDirs([id], hostId)).not.toContain(id);
});

dbTest('an explicitly deleted failed start still converges to deletion', async () => {
  const id = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'failed-start' });
  await pg!`UPDATE sandboxes SET archive_s3_key = 'test/old-archive.tar.zst',
    deleted_at = now() WHERE id = ${id}`;
  await reconcileDriftedTombstones();
  const [row] = await pg!`SELECT state FROM sandboxes WHERE id = ${id}`;
  expect(row.state).toBe('deleted');
  const commands = await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id}`;
  expect(commands).toHaveLength(1);
  expect(commands[0].op).toBe('sandbox.delete');
  // The existing forensic grace still applies to explicitly deleted sandboxes.
  expect(await keepableJailDirs([id], hostId)).toContain(id);
  await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE sandbox_id = ${id}`;
  await pg!`UPDATE sandboxes SET deleted_at = now() - interval '31 minutes' WHERE id = ${id}`;
  expect(await keepableJailDirs([id], hostId)).not.toContain(id);
});
