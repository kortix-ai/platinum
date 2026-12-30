import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg, isDisposableTestDatabaseUrl } from './test/integration';
import { url } from './db/client';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { reconcileDriftedTombstones } from './reconciler';
import { setRemoteWakeHook } from './commandWake';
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

dbTest('a row is not called deleted without the command that has its host delete it', async () => {
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) ids.push(await makeSandbox(pg!, { orgId, templateId, hostId }));
  const [, refused, , busy] = ids;
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id IN ${pg!(ids)}`;
  await pg!`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status)
    VALUES (${`cmd_${busy}`}, ${hostId}, ${busy!}, 'sandbox.backup', '{}', 'in_progress')`;
  const states = async () => (await pg!`SELECT s.state || ', ' || (SELECT count(*) FROM host_commands c
      WHERE c.sandbox_id = s.id AND c.op = 'sandbox.delete') || ' sent' AS is
    FROM sandboxes s WHERE s.id IN ${pg!(ids)} ORDER BY s.created_at`).map((r) => r.is);
  const fn = `refuse_delete_${process.pid}`;
  await pg!.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.sandbox_id = '${refused}' THEN RAISE EXCEPTION 'injected insert failure'; END IF; RETURN NEW; END $$`);
  await pg!.unsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  let wakes = 0; setRemoteWakeHook(() => { wakes++; });
  try {
    await reconcileDriftedTombstones();
    expect(await states()).toEqual(['deleted, 1 sent', 'running, 0 sent', 'deleted, 1 sent', 'running, 0 sent']);
    expect(wakes).toBe(2);
  } finally {
    setRemoteWakeHook(null);
    await pg!.unsafe(`DROP TRIGGER ${fn} ON host_commands`); await pg!.unsafe(`DROP FUNCTION ${fn}()`);
  }
  await reconcileDriftedTombstones();
  expect(await states()).toEqual(['deleted, 1 sent', 'deleted, 1 sent', 'deleted, 1 sent', 'running, 0 sent']);
});
