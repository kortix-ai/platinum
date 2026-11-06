// The terminal delete INSERT evaluates the live-RW allowance in its own
// ordinary snapshot, after the tombstone. No mount locks or extra read flight.
import { beforeAll, afterAll, expect } from 'bun:test';
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { pipelinedTransaction } from './db/pipeline';
import { enqueueDeleteAndCommit, policyFor, VOL_FLUSH_EXTRA_S } from './hostCommandPolicy';

const pg = intPg();
let org = '', host = '', tpl = '', vol = '';
const ids: string[] = [];
const guard = `delete_allowance_guard_${process.pid}`;
const baseline = policyFor('sandbox.delete').visibilityTimeoutS;
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
  vol = `vol_delete_allowance_${process.pid}`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint)
    VALUES (${vol}, ${org}, ${vol}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'a'.repeat(64)})`;
  await pg.unsafe(`CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.payload->>'failAllowanceTest' = 'true' THEN RAISE EXCEPTION 'allowance insert refused'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${guard} BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION ${guard}()`);
});
afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg.unsafe(`DROP TRIGGER IF EXISTS ${guard} ON host_commands`);
  await pg.unsafe(`DROP FUNCTION IF EXISTS ${guard}()`);
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${vol}`;
  for (const id of ids) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM volumes WHERE id = ${vol}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org); await pg.end();
});
async function sandbox() {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host }, { state: 'stopped' });
  ids.push(id); return id;
}
let seq = 0;
async function mount(id: string, ro: boolean, departed = false) {
  const mid = `vm_delete_allowance_${process.pid}_${seq++}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, unmounted_at)
    VALUES (${mid}, ${vol}, ${org}, ${id}, ${host}, ${`/drive${seq}`}, ${ro}, ${departed ? new Date() : null})`;
  return mid;
}
async function terminal(id: string, options: { visibilityTimeoutS?: number; fail?: boolean; beside?: () => Promise<unknown> } = {}) {
  return pipelinedTransaction(db, async (tx) => {
    await tx.execute(sql`UPDATE sandboxes SET deleted_at = now(), state = 'stopping' WHERE id = ${id}`);
    await options.beside?.(); // deterministic barrier AFTER tombstone, BEFORE INSERT snapshot
    return enqueueDeleteAndCommit({ destroys: 'user-delete-sandbox', hostId: host, sandboxId: id,
      op: 'sandbox.delete', payload: { sandboxId: id, ...(options.fail ? { failAllowanceTest: true } : {}) },
      ...(options.visibilityTimeoutS === undefined ? {} : { visibilityTimeoutS: options.visibilityTimeoutS }),
    }, tx);
  });
}
async function allowance(cmd: string) {
  const [row] = await pg`SELECT visibility_timeout_s FROM host_commands WHERE id = ${cmd}`;
  return row!.visibility_timeout_s;
}
for (const [label, mounts, expected] of [
  ['none', [], baseline], ['RO only', [[true, false]], baseline],
  ['RW only', [[false, false]], baseline + VOL_FLUSH_EXTRA_S],
  ['mixed', [[true, false], [false, false]], baseline + VOL_FLUSH_EXTRA_S],
  ['departed RW', [[false, true]], baseline],
] as const) {
  dbTest(`terminal delete allowance: ${label}`, async () => {
    const id = await sandbox();
    for (const [ro, departed] of mounts) await mount(id, ro, departed);
    expect(await allowance(await terminal(id))).toBe(expected);
  });
}
dbTest('another sandbox RW mount does not extend this delete', async () => {
  await mount(await sandbox(), false);
  const id = await sandbox();
  expect(await allowance(await terminal(id))).toBe(baseline);
});
for (const visibilityTimeoutS of [0, 42]) {
  dbTest(`explicit override ${visibilityTimeoutS} wins over live RW`, async () => {
    const id = await sandbox(); await mount(id, false);
    expect(await allowance(await terminal(id, { visibilityTimeoutS }))).toBe(visibilityTimeoutS);
  });
}
dbTest('INSERT snapshot sees RW committed on another connection after tombstone', async () => {
  const id = await sandbox();
  expect(await allowance(await terminal(id, { beside: () => mount(id, false) }))).toBe(baseline + VOL_FLUSH_EXTRA_S);
});
dbTest('INSERT snapshot sees RO-to-RW change committed after tombstone', async () => {
  const id = await sandbox(), mid = await mount(id, true);
  expect(await allowance(await terminal(id, { beside: async () => {
    await pg`UPDATE volume_mounts SET read_only = false WHERE id = ${mid}`;
  } }))).toBe(baseline + VOL_FLUSH_EXTRA_S);
});
dbTest('uncommitted RW change does not block or replace visible RO snapshot', async () => {
  const id = await sandbox(), mid = await mount(id, true);
  const held = await pg.reserve();
  try {
    await held`BEGIN`;
    await held`UPDATE volume_mounts SET read_only = false WHERE id = ${mid}`;
    const cmd = await pipelinedTransaction(db, async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      await tx.execute(sql`UPDATE sandboxes SET deleted_at = now(), state = 'stopping' WHERE id = ${id}`);
      return enqueueDeleteAndCommit({ destroys: 'user-delete-sandbox', hostId: host, sandboxId: id,
        op: 'sandbox.delete', payload: { sandboxId: id } }, tx);
    });
    expect(await allowance(cmd)).toBe(baseline);
  } finally { await held`ROLLBACK`; held.release(); }
});
dbTest('immediate final-INSERT error rolls back tombstone and command; retry is usable', async () => {
  const id = await sandbox(); await mount(id, false);
  await expect(terminal(id, { fail: true })).rejects.toThrow('allowance insert refused');
  const [s] = await pg`SELECT deleted_at, state FROM sandboxes WHERE id = ${id}`;
  expect(s!.deleted_at).toBeNull(); expect(s!.state).toBe('stopped');
  const [count] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id}`;
  expect(count!.n).toBe(0);
  expect(await allowance(await terminal(id))).toBe(baseline + VOL_FLUSH_EXTRA_S);
});
dbTest('IS NOT TRUE preserves the helper null behavior (schema rejects null mount rows)', async () => {
  const rows = await pg`SELECT v, v IS NOT TRUE AS rw FROM (VALUES (true), (false), (NULL::boolean)) AS x(v)`;
  expect(rows.map((r) => r.rw)).toEqual([false, true, true]);
});
