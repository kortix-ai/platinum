// Exercise the new two-statement terminal batch against real Postgres. No
// timers stand in for ordering: lock waits are observed in pg_stat_activity.
import { beforeAll, afterAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { Hono } from 'hono';
import { url } from './db/client';
import { withPreparedStatements } from './db/prepare';
import { pipelinedTransaction } from './db/pipeline';
import { dbTest, DB_READY, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { enqueueDeleteWithTombstone, policyFor, VOL_FLUSH_EXTRA_S } from './hostCommandPolicy';
import { sandboxesRoute } from './api/sandboxes';
import { setRemoteWakeHook } from './commandWake';
import { flushAudit } from './audit';

const pg = intPg();
const name = `delete_tombstone_${process.pid}`;
const driver = postgres(url, { max: 1, connection: { application_name: name } });
const database = drizzle(withPreparedStatements(driver, true));
const guard = `${name}_guard`;
let org = '', tpl = '', host = '', other = '', vol = '';
const ids: string[] = [];
let seq = 0;
const base = policyFor('sandbox.delete').visibilityTimeoutS;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, apiKeyId: null, userId: null, scopes: undefined }); await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); tpl = await makeTemplate(pg); host = await makeHost(pg); other = await makeHost(pg);
  vol = `${name}_volume`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint)
    VALUES (${vol}, ${org}, ${vol}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${'a'.repeat(64)})`;
  await pg.unsafe(`CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.payload->>'deleteTombstoneFail' = 'true' THEN RAISE EXCEPTION 'terminal insert refused'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE TRIGGER ${guard} BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION ${guard}()`);
  // Change host inside the route's actual tombstone, after its loadSbx read.
  await pg.unsafe(`CREATE FUNCTION ${guard}_host() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.deleted_at IS NOT NULL AND NEW.metadata->>'deleteHostTest' = '${name}' THEN
        NEW.host_id := NEW.metadata->>'nextHost';
        NEW.state := CASE WHEN NEW.host_id IS NULL THEN 'deleted' ELSE 'stopping' END;
      END IF;
      RETURN NEW;
    END $$`);
  await pg.unsafe(`CREATE TRIGGER ${guard}_host BEFORE UPDATE ON sandboxes FOR EACH ROW EXECUTE FUNCTION ${guard}_host()`);
});
afterAll(async () => {
  setRemoteWakeHook(null);
  if (DB_READY) {
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${guard} ON host_commands`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${guard}()`);
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${guard}_host ON sandboxes`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${guard}_host()`);
    await flushAudit();
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${vol}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg`DELETE FROM volumes WHERE id = ${vol}`;
    for (const id of ids) {
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id IN (${host}, ${other})`;
    await cleanupOrg(pg, org);
  }
  await driver.end(); await pg.end();
});
async function sandbox(hosted = true) {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: hosted ? host : null }, { state: 'stopped' });
  ids.push(id); return id;
}
async function mount(id: string, ro: boolean, departed = false) {
  const mid = `${name}_mount_${seq++}`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, read_only, unmounted_at)
    VALUES (${mid}, ${vol}, ${org}, ${id}, ${host}, ${`/drive${seq}`}, ${ro}, ${departed ? new Date() : null})`;
  return mid;
}
const tombstone = (id: string) => sql`UPDATE sandboxes SET deleted_at = now(), state = CASE WHEN host_id IS NULL THEN 'deleted' ELSE 'stopping' END
  WHERE id = ${id} RETURNING host_id, deleted_at`;
function terminal(id: string, options: { override?: number; fail?: boolean; firstFail?: boolean } = {}) {
  return pipelinedTransaction(database, async (tx) => {
    return enqueueDeleteWithTombstone({ destroys: 'user-delete-sandbox', sandboxId: id, op: 'sandbox.delete',
      payload: { sandboxId: id, nested: { quote: '"\\', list: [1, null, true] }, deleteTombstoneFail: options.fail ?? false },
      ...(options.override === undefined ? {} : { visibilityTimeoutS: options.override }),
    }, tx, options.firstFail ? sql`SELECT 1 / 0 AS fail_first` : tombstone(id));
  });
}
async function command(id: string) {
  const rows = await pg`SELECT host_id, payload, status, max_attempts, visibility_timeout_s FROM host_commands WHERE sandbox_id = ${id}`;
  expect(rows).toHaveLength(1); return rows[0]!;
}
async function waiting() {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const rows = await pg`SELECT 1 FROM pg_stat_activity WHERE application_name = ${name} AND wait_event_type = 'Lock' AND query LIKE '%deleted_at%'`;
    if (rows.length) return;
    await Bun.sleep(5);
  }
  throw new Error('tombstone did not reach the lock barrier');
}
for (const [label, mounts, expected] of [
  ['none', [], base], ['RO', [[true, false]], base], ['RW', [[false, false]], base + VOL_FLUSH_EXTRA_S],
  ['mixed', [[true, false], [false, false]], base + VOL_FLUSH_EXTRA_S], ['departed', [[false, true]], base],
] as const) {
  dbTest(`new terminal batch allowance ${label}`, async () => {
    const id = await sandbox();
    for (const [ro, departed] of mounts) await mount(id, ro, departed);
    const previous = await terminal(id);
    expect(previous[0].host_id).toBe(host);
    const row = await command(id);
    expect(row.visibility_timeout_s).toBe(expected);
    expect(row.status).toBe('pending');
    expect(row.max_attempts).toBe(policyFor('sandbox.delete').maxAttempts);
    expect(row.payload).toEqual({ sandboxId: id, nested: { quote: '"\\', list: [1, null, true] }, deleteTombstoneFail: false });
  });
}
for (const override of [0, 42]) {
  dbTest(`new terminal batch preserves explicit timeout ${override}`, async () => {
    const id = await sandbox(); await mount(id, false); await terminal(id, { override });
    expect((await command(id)).visibility_timeout_s).toBe(override);
  });
}
dbTest('other sandbox RW cannot extend this delete', async () => {
  await mount(await sandbox(), false);
  const id = await sandbox(); await terminal(id);
  expect((await command(id)).visibility_timeout_s).toBe(base);
});
dbTest('hostless terminal batch commits captured facts without a command', async () => {
  const id = await sandbox(false); const previous = await terminal(id);
  expect(previous[0].host_id).toBeNull(); expect(previous[0].deleted_at).not.toBeNull();
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(0);
});
for (const firstFail of [true, false]) {
  dbTest(`${firstFail ? 'first' : 'INSERT'} statement failure retains original error and rollback; connection reusable`, async () => {
    const id = await sandbox();
    await expect(terminal(id, { fail: true, firstFail })).rejects.toThrow(firstFail ? 'division by zero' : 'terminal insert refused');
    const [s] = await pg`SELECT state, deleted_at FROM sandboxes WHERE id = ${id}`;
    expect(s!.state).toBe('stopped'); expect(s!.deleted_at).toBeNull();
    expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(0);
    await terminal(id); expect((await command(id)).host_id).toBe(host);
  });
}
for (const rwAfter of [true, false]) {
  dbTest(`queued INSERT gets a fresh mount snapshot after blocked tombstone (RW=${rwAfter})`, async () => {
    const id = await sandbox(), mid = await mount(id, rwAfter);
    const held = await pg.reserve(); let run: ReturnType<typeof terminal> | undefined;
    try {
      await held`BEGIN`; await held`SELECT id FROM sandboxes WHERE id = ${id} FOR UPDATE`;
      run = terminal(id); run.catch(() => {}); await waiting();
      // Tombstone's statement snapshot already exists. Its following INSERT
      // must see this committed change, not reuse that earlier snapshot.
      await pg`UPDATE volume_mounts SET read_only = ${!rwAfter} WHERE id = ${mid}`;
      await held`COMMIT`; await run;
      expect((await command(id)).visibility_timeout_s).toBe(rwAfter ? base + VOL_FLUSH_EXTRA_S : base);
    } finally { await held`ROLLBACK`; held.release(); await run?.catch(() => {}); }
  });
}
dbTest('uncommitted mount write does not block the new ordinary INSERT snapshot', async () => {
  const id = await sandbox(), mid = await mount(id, true);
  const held = await pg.reserve();
  try {
    await held`BEGIN`; await held`UPDATE volume_mounts SET read_only = false WHERE id = ${mid}`;
    await pipelinedTransaction(database, async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
      return enqueueDeleteWithTombstone({ destroys: 'user-delete-sandbox', sandboxId: id,
        op: 'sandbox.delete', payload: { sandboxId: id } }, tx, tombstone(id));
    });
    expect((await command(id)).visibility_timeout_s).toBe(base);
  } finally { await held`ROLLBACK`; held.release(); }
});
for (const nextHost of ['replacement', 'removed']) {
  dbTest(`host ${nextHost} before blocked tombstone is authoritative for the queued command`, async () => {
    const id = await sandbox(); const target = nextHost === 'replacement' ? other : null;
    const held = await pg.reserve(); let run: ReturnType<typeof terminal> | undefined;
    try {
      await held`BEGIN`; await held`UPDATE sandboxes SET host_id = ${target} WHERE id = ${id}`;
      run = terminal(id); run.catch(() => {}); await waiting();
      await held`COMMIT`; const previous = await run;
      expect(previous[0].host_id).toBe(target);
      if (target) expect((await command(id)).host_id).toBe(target);
      else expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(0);
    } finally { await held`ROLLBACK`; held.release(); await run?.catch(() => {}); }
  });
  dbTest(`route wakes only the committed ${nextHost} host, never its stale loaded host`, async () => {
    const id = await sandbox(); const target = nextHost === 'replacement' ? other : null;
    await pg`UPDATE sandboxes SET metadata = ${pg.json({ deleteHostTest: name, nextHost: target })} WHERE id = ${id}`;
    const wakes: string[] = []; const observations: Promise<any>[] = [];
    setRemoteWakeHook((h) => {
      wakes.push(h);
      observations.push(pg`SELECT deleted_at, host_id,
        (SELECT host_id FROM host_commands WHERE sandbox_id = ${id}) AS command_host FROM sandboxes WHERE id = ${id}`);
    });
    try {
      const res = await app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toEqual({ id, state: target ? 'stopping' : 'deleted' });
      expect(wakes).toEqual(target ? [target] : []);
      for (const observation of observations) {
        const [s] = await observation; expect(s.deleted_at).not.toBeNull();
        expect(s.host_id).toBe(target); expect(s.command_host).toBe(target);
      }
    } finally { setRemoteWakeHook(null); }
  });
}
