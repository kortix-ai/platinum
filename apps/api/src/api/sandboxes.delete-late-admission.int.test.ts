// DELETE's admission stays at the handler boundary, not an auth-prefetched
// child snapshot. Refusals fence ALL writes in the already-sent terminal batch.
import { beforeAll, afterAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { setRemoteWakeHook } from '../commandWake';
import { flushAudit } from '../audit';

const pg = intPg();
let org = '', other = '', host = '', tpl = '';
const ids: string[] = [];
const rollbackGuard = `delete_admission_${process.pid}`;
let auth: AuthCtx;
let beforeHandler: (() => Promise<void>) | undefined;
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', auth);
  await beforeHandler?.();
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));
const del = (id: string) => app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
const owner = () => ({ orgId: org, apiKeyId: null, role: 'org', scopes: ['*'] }) as AuthCtx;
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); other = await makeOrg(pg);
  host = await makeHost(pg); tpl = await makeTemplate(pg);
  auth = owner();
  await pg.unsafe(`CREATE TABLE ${rollbackGuard} (id text primary key, step text not null)`);
  await pg.unsafe(`CREATE FUNCTION ${rollbackGuard}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME = 'sandboxes' THEN
        IF NEW.deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM ${rollbackGuard} WHERE id = NEW.id AND step = 'tombstone') THEN
          RAISE EXCEPTION 'admission tombstone refused';
        END IF;
      ELSE
        IF EXISTS (SELECT 1 FROM ${rollbackGuard} WHERE id = NEW.sandbox_id AND step = 'command') THEN
          RAISE EXCEPTION 'admission command refused';
        END IF;
      END IF;
      RETURN NEW;
    END $$`);
  await pg.unsafe(`CREATE TRIGGER ${rollbackGuard} BEFORE UPDATE ON sandboxes FOR EACH ROW EXECUTE FUNCTION ${rollbackGuard}()`);
  await pg.unsafe(`CREATE TRIGGER ${rollbackGuard} BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION ${rollbackGuard}()`);
});
afterAll(async () => {
  setRemoteWakeHook(null);
  if (DB_READY) {
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${rollbackGuard} ON sandboxes`);
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${rollbackGuard} ON host_commands`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${rollbackGuard}()`);
    await pg.unsafe(`DROP TABLE IF EXISTS ${rollbackGuard}`);
    await flushAudit();
    for (const id of ids) {
      await pg`DELETE FROM sandbox_secret_bindings WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM org_secrets WHERE org_id IN (${org}, ${other})`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg, org); await cleanupOrg(pg, other);
  }
  await pg.end();
});
async function fixture(orgId = org, hosted = true) {
  const id = await makeSandbox(pg, { orgId, templateId: tpl, hostId: hosted ? host : null }, { state: 'stopped' });
  ids.push(id);
  const secret = `sec_${ulid()}`;
  await pg`INSERT INTO org_secrets (id, org_id, name) VALUES (${secret}, ${orgId}, ${ulid().toLowerCase()})`;
  await pg`INSERT INTO sandbox_secret_bindings (id, sandbox_id, org_id, secret_id, env_name, placeholder)
    VALUES (${`sb_${ulid()}`}, ${id}, ${orgId}, ${secret}, 'cred', ${`pt_secret_${ulid()}`})`;
  return id;
}
async function facts(id: string) {
  const [r] = await pg`SELECT state, deleted_at, secrets_epoch,
    (SELECT count(*)::int FROM sandbox_secret_bindings WHERE sandbox_id = s.id AND revoked_at IS NULL) AS bindings,
    (SELECT count(*)::int FROM host_commands WHERE sandbox_id = s.id) AS commands,
    (SELECT count(*)::int FROM audit_events WHERE resource_id = s.id AND action = 'sandbox.delete') AS audits,
    (SELECT finalized_at FROM sandbox_billing_watermark WHERE sandbox_id = s.id) AS finalized
    FROM sandboxes s WHERE id = ${id}`;
  return r;
}
async function refused(id: string, status: number, code: string) {
  const before = await facts(id);
  let wakes = 0;
  setRemoteWakeHook(() => { wakes++; });
  try {
    const res = await del(id);
    expect(res.status, await res.clone().text()).toBe(status);
    expect((await res.json() as any).code).toBe(code);
    await flushAudit();
    expect(await facts(id)).toEqual(before);
    expect(wakes).toBe(0);
  } finally { setRemoteWakeHook(null); }
}

dbTest('missing and already deleted rows refuse before scope-root or children', async () => {
  const missing = `sbx_${ulid()}`;
  auth = { ...owner(), scopes: [`sandbox:${missing}`] };
  await refused(missing, 404, 'sandbox_not_found');
  const id = await fixture();
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
  auth = { ...owner(), scopes: [`sandbox:${id}`] };
  await refused(id, 404, 'sandbox_not_found');
  auth = owner();
});

dbTest('wrong org stays 404 with a live binding and live children', async () => {
  const id = await fixture(other), child = await fixture(other);
  await pg`UPDATE sandboxes SET parent_id = ${id} WHERE id = ${child}`;
  auth = owner();
  await refused(id, 404, 'sandbox_not_found');
});

dbTest('scope root wins over children, including mixed full-access scope sets', async () => {
  const id = await fixture(), child = await fixture();
  await pg`UPDATE sandboxes SET parent_id = ${id} WHERE id = ${child}`;
  for (const scopes of [[`sandbox:${id}`], ['*', `sandbox:${id}`]]) {
    auth = { ...owner(), scopes };
    await refused(id, 403, 'cannot_delete_scope_root');
  }
  auth = owner();
});

dbTest('live children refuse with IDs and no binding/epoch/tombstone/command changes', async () => {
  const id = await fixture(), child = await fixture();
  await pg`UPDATE sandboxes SET parent_id = ${id} WHERE id = ${child}`;
  auth = owner();
  await refused(id, 409, 'sandbox_has_children');
  const res = await del(id);
  expect((await res.json() as any).children).toEqual([child]);
});

dbTest('a child committed during upstream gates is observed by late admission', async () => {
  const id = await fixture(), child = await fixture();
  auth = owner();
  beforeHandler = async () => { await pg`UPDATE sandboxes SET parent_id = ${id} WHERE id = ${child}`; };
  try { await refused(id, 409, 'sandbox_has_children'); }
  finally { beforeHandler = undefined; }
});

dbTest('deleted children do not block and command takes vsockCid from the row', async () => {
  const id = await fixture(), child = await fixture();
  await pg`UPDATE sandboxes SET parent_id = ${id}, deleted_at = now() WHERE id = ${child}`;
  await pg`UPDATE sandboxes SET vsock_cid = 987654 WHERE id = ${id}`;
  auth = owner();
  const res = await del(id);
  expect(res.status, await res.clone().text()).toBe(200);
  const [r] = await pg`SELECT host_id, payload FROM host_commands WHERE sandbox_id = ${id}`;
  expect(r!.host_id).toBe(host);
  expect(r!.payload).toEqual({ sandboxId: id, vsockCid: 987654, capacityFreed: true });
  expect((await facts(id))!.bindings).toBe(0);
});

dbTest('bare admin can delete cross org but session admin and host credential cannot', async () => {
  const id = await fixture(other);
  for (const actor of [
    { ...owner(), role: 'admin', sessionId: 'session' },
    { ...owner(), role: 'host', hostId: host },
    { ...owner(), role: 'admin', hostId: host },
  ]) {
    auth = actor as AuthCtx;
    await refused(id, 404, 'sandbox_not_found');
  }
  auth = { ...owner(), role: 'admin' };
  expect((await del(id)).status).toBe(200);
  auth = owner();
});

dbTest('a scope-root credential can delete its child, not its own machine', async () => {
  const id = await fixture(), child = await fixture();
  await pg`UPDATE sandboxes SET parent_id = ${id} WHERE id = ${child}`;
  auth = { ...owner(), scopes: [`sandbox:${id}`] };
  expect((await del(child)).status).toBe(200);
  await refused(id, 403, 'cannot_delete_scope_root');
  auth = owner();
});

for (const step of ['tombstone', 'command']) dbTest(`${step} failure rolls back admission, bindings, epoch and terminal side effects`, async () => {
  auth = owner();
  const id = await fixture();
  const before = await facts(id);
  await pg.unsafe(`INSERT INTO ${rollbackGuard} VALUES ($1, $2)`, [id, step]);
  let wakes = 0;
  setRemoteWakeHook(() => { wakes++; });
  try {
    const res = await del(id);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain(`admission ${step} refused`);
    await flushAudit();
    expect(await facts(id)).toEqual(before);
    expect(wakes).toBe(0);
  } finally {
    setRemoteWakeHook(null);
    await pg.unsafe(`DELETE FROM ${rollbackGuard} WHERE id = $1`, [id]);
  }
  // The failed terminal batch must be drained before returning its connection.
  // A refusal after it may never inherit the transaction-local admitted ID.
  await refused(await fixture(other), 404, 'sandbox_not_found');
  expect((await del(id)).status).toBe(200);
  const after = await facts(id);
  expect(after!.bindings).toBe(0);
  expect(BigInt(after!.secrets_epoch)).toBe(BigInt(before!.secrets_epoch) + 1n);
  expect(after!.commands).toBe(1);
});

dbTest('success then refusal cannot reuse the admitted ID through pooled connections', async () => {
  auth = owner();
  for (let i = 0; i < 3; i++) {
    const yes = await fixture(), no = await fixture(other);
    expect((await del(yes)).status).toBe(200);
    await refused(no, 404, 'sandbox_not_found');
    await refused(yes, 404, 'sandbox_not_found');
  }
});
