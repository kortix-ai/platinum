// DELETE's final command INSERT carries COMMIT. These real-schema tests pin
// the whole admission, including a deferred failure AT COMMIT, not just an
// INSERT error before the transaction's final batch.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { flushAudit } from '../audit';
import { setRemoteWakeHook } from '../commandWake';

const pg = intPg();
let org = '', host = '', tpl = '';
const ids: string[] = [];
const blocked = `delete_commit_blocked_${process.pid}`;
const guard = `delete_commit_guard_${process.pid}`;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: org, apiKeyId: null, userId: null, scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const del = (id: string) => app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
  tpl = await makeTemplate(pg);
  await pg.unsafe(`CREATE TABLE ${blocked} (id text PRIMARY KEY)`);
  await pg.unsafe(`CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM ${blocked} WHERE id = NEW.sandbox_id) THEN
        RAISE EXCEPTION 'delete commit rejected by test';
      END IF;
      RETURN NEW;
    END $$`);
  await pg.unsafe(`CREATE CONSTRAINT TRIGGER ${guard} AFTER INSERT ON host_commands
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${guard}()`);
});
afterAll(async () => {
  setRemoteWakeHook(null);
  if (!DB_READY) return pg.end();
  await pg.unsafe(`DROP TRIGGER IF EXISTS ${guard} ON host_commands`);
  await pg.unsafe(`DROP FUNCTION IF EXISTS ${guard}()`);
  await pg.unsafe(`DROP TABLE IF EXISTS ${blocked}`);
  await flushAudit();
  for (const id of ids) {
    await pg`DELETE FROM sandbox_secret_bindings WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  await pg`DELETE FROM org_secrets WHERE org_id = ${org}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

async function fixture(hosted: boolean) {
  const id = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: hosted ? host : null }, { state: 'stopped' });
  ids.push(id);
  const secret = `sec_${ulid()}`;
  await pg`INSERT INTO org_secrets (id, org_id, name) VALUES (${secret}, ${org}, ${`s${ulid().toLowerCase()}`})`;
  await pg`INSERT INTO sandbox_secret_bindings (id, sandbox_id, org_id, secret_id, env_name, placeholder)
    VALUES (${`sb_${ulid()}`}, ${id}, ${org}, ${secret}, 'credential', ${`pt_secret_${ulid()}`})`;
  return id;
}
const facts = async (id: string) => {
  const [r] = await pg`SELECT state, deleted_at, secrets_epoch,
    (SELECT count(*)::int FROM sandbox_secret_bindings WHERE sandbox_id = s.id AND revoked_at IS NULL) AS live,
    (SELECT count(*)::int FROM host_commands WHERE sandbox_id = s.id AND op = 'sandbox.delete') AS commands
    FROM sandboxes s WHERE id = ${id}`;
  return r!;
};

dbTest('hosted delete commits bindings, epoch, tombstone and command before waking', async () => {
  const id = await fixture(true);
  let seen: ReturnType<typeof facts> | undefined;
  let wakes = 0;
  setRemoteWakeHook((h) => { if (h === host) { wakes++; seen = facts(id); } });
  try {
    const res = await del(id);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ id, state: 'stopping' });
    expect(wakes).toBe(1);
    const r = await seen!;
    expect(r.state).toBe('stopping');
    expect(r.deleted_at).not.toBeNull();
    expect(Number(r.secrets_epoch)).toBe(1);
    expect(r.live).toBe(0);
    expect(r.commands).toBe(1);
    const [cmd] = await pg`SELECT payload, visibility_timeout_s FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.delete'`;
    expect(cmd!.payload.sandboxId).toBe(id);
    expect(cmd!.visibility_timeout_s).toBe(120);
  } finally { setRemoteWakeHook(null); }
});

dbTest('hostless delete still commits automatically, with no command or wake', async () => {
  const id = await fixture(false);
  let wakes = 0;
  setRemoteWakeHook(() => { wakes++; });
  try {
    const res = await del(id);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ id, state: 'deleted' });
    const r = await facts(id);
    expect(r.state).toBe('deleted');
    expect(r.deleted_at).not.toBeNull();
    expect(Number(r.secrets_epoch)).toBe(1);
    expect(r.live).toBe(0);
    expect(r.commands).toBe(0);
    expect(wakes).toBe(0);
  } finally { setRemoteWakeHook(null); }
});

dbTest('deferred command failure at COMMIT rolls back the entire delete and never wakes', async () => {
  const id = await fixture(true);
  await pg.unsafe(`INSERT INTO ${blocked} (id) VALUES ($1)`, [id]);
  const meterBefore = await pg`SELECT * FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  let wakes = 0;
  setRemoteWakeHook(() => { wakes++; });
  try {
    const res = await del(id);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('delete commit rejected by test');
    const r = await facts(id);
    expect(r.state).toBe('stopped');
    expect(r.deleted_at).toBeNull();
    expect(Number(r.secrets_epoch)).toBe(0);
    expect(r.live).toBe(1);
    expect(r.commands).toBe(0);
    expect(wakes).toBe(0);
    const [audit] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE action = 'sandbox.delete' AND resource_id = ${id}`;
    expect(audit!.n).toBe(0);
    const meter = await pg`SELECT * FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    expect([...meter]).toEqual([...meterBefore]);
    // A rolled-back connection is usable and a retry can commit normally.
    await pg.unsafe(`DELETE FROM ${blocked} WHERE id = $1`, [id]);
    expect((await del(id)).status).toBe(200);
    expect((await facts(id)).commands).toBe(1);
  } finally { setRemoteWakeHook(null); }
});
