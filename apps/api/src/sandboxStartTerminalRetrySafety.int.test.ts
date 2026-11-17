// Deterministic 55P03 replay: a nontransactional sequence injects one lock
// refusal in the publication statement without rolling back the durable claim.
import { beforeAll, afterAll, expect } from 'bun:test';
import { sql, type SQL } from 'drizzle-orm';
import { claimResidentStart } from './sandboxStartClaim';
import { db } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
const pg = intPg();
const seq = `terminal_retry_safety_${process.pid}`;
const fn = `${seq}_gate`;
let org = '', host = '', tpl = '', id = '';
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg); host = await makeHost(pg); tpl = await makeTemplate(pg);
  id = await makeSandbox(pg, { orgId: org, hostId: host, templateId: tpl }, { state: 'stopped' });
  await pg.unsafe(`CREATE SEQUENCE ${seq}`);
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN
    IF nextval('${seq}') = 1 THEN RAISE EXCEPTION 'injected terminal owner lock refusal' USING ERRCODE = '55P03'; END IF;
    RETURN true; END $$`);
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM hosts WHERE id = ${host}`;
    await cleanupOrg(pg, org);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    await pg.unsafe(`DROP SEQUENCE IF EXISTS ${seq}`);
  }
  await pg.end();
});

const claim = () => sql`UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now()
  WHERE id = ${id} AND state = 'stopped' RETURNING id, state, extract(epoch from lifecycle_claimed_at)::text AS claim_token`;
for (const change of ['token', 'deleted', 'policy'] as const) dbTest(`terminal retry refuses changed ${change} without publication`, async () => {
  await pg`UPDATE sandboxes SET state = 'stopped', deleted_at = NULL, metadata = '{}' WHERE id = ${id}`;
  let attempts = 0;
  const out = await claimResidentStart(id, claim(), false, async token => {
    if (++attempts === 2) {
      if (change === 'token') await pg`UPDATE sandboxes SET lifecycle_claimed_at = lifecycle_claimed_at + interval '1 second' WHERE id = ${id}`;
      if (change === 'deleted') await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${id}`;
      if (change === 'policy') await pg`UPDATE sandboxes SET metadata = '{"changed":true}' WHERE id = ${id}`;
    }
    // First attempt is definitely rolled back; second must apply the same
    // ownership AND payload gates rather than blindly repeat an INSERT.
    return attempts === 1 ? sql`DO $$ BEGIN RAISE EXCEPTION 'lock' USING ERRCODE = '55P03'; END $$`
      : sql`WITH owned AS MATERIALIZED (SELECT id FROM sandboxes WHERE id = ${id}
          AND state = 'starting' AND deleted_at IS NULL AND metadata = '{}'::jsonb
          AND current_setting('pt.committed_audit', true) = ${token}
          AND current_setting('pt.start_claim', true) = ${token} || ':' || extract(epoch from lifecycle_claimed_at)::text
          FOR UPDATE NOWAIT)
        INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
        SELECT ${`cmd_${seq}`}, ${host}, id, 'sandbox.start', '{}'::jsonb, 'pending', 120, 3 FROM owned RETURNING id`;
  });
  expect(attempts).toBe(2);
  expect(out.publication?.status).toBe('fulfilled');
  expect(out.publication?.status === 'fulfilled' && out.publication.value).toHaveLength(0);
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(0);
  expect((await db.execute(sql`SELECT 1 AS clean`))[0]).toMatchObject({ clean: 1 });
});
dbTest('terminal lock retry is bounded and preserves durable ownership after another refusal', async () => {
  await pg`UPDATE sandboxes SET state = 'stopped', deleted_at = NULL WHERE id = ${id}`;
  let attempts = 0;
  const out = await claimResidentStart(id, claim(), false, () => {
    attempts++;
    return sql`DO $$ BEGIN RAISE EXCEPTION 'lock' USING ERRCODE = '55P03'; END $$`;
  });
  expect(attempts).toBe(2);
  expect(out.claimed).toHaveLength(1);
  expect(out.publication?.status).toBe('rejected');
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(0);
  expect((await pg`SELECT state FROM sandboxes WHERE id = ${id}`)[0]!.state).toBe('starting');
  expect((await db.execute(sql`SELECT 1 AS clean`))[0]).toMatchObject({ clean: 1 });
});
