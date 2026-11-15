// Deterministic 55P03 replay: a nontransactional sequence injects one lock
// refusal in the publication statement without rolling back the durable claim.
import { beforeAll, afterAll, expect } from 'bun:test';
import { sql, type SQL } from 'drizzle-orm';
import { claimResidentStart } from './sandboxStartClaim';
import { db } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
const pg = intPg();
const seq = `terminal_retry_${process.pid}`;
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
dbTest('one rolled-back terminal lock refusal retries only the exact durable owner', async () => {
  const claim = sql`UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now()
    WHERE id = ${id} AND state = 'stopped' RETURNING id, state, extract(epoch from lifecycle_claimed_at)::text AS claim_token`;
  const publication = (token: string): SQL => sql`WITH owned AS MATERIALIZED (
    SELECT id FROM sandboxes WHERE id = ${id} AND state = 'starting' AND deleted_at IS NULL
      AND current_setting('pt.committed_audit', true) = ${token}
      AND current_setting('pt.start_claim', true) = ${token} || ':' || extract(epoch from lifecycle_claimed_at)::text
      AND ${sql.raw(`${fn}()`)} FOR UPDATE NOWAIT
  ) INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
    SELECT ${`cmd_${seq}`}, ${host}, id, 'sandbox.start', '{}'::jsonb, 'pending', 120, 3 FROM owned RETURNING id`;
  const out = await claimResidentStart(id, claim, false, publication);
  expect(out.claimed).toHaveLength(1);
  expect(out.publication?.status).toBe('fulfilled');
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id = ${id}`).toHaveLength(1);
  expect((await pg`SELECT last_value::int AS n FROM ${pg(seq)}`)[0]!.n).toBe(2);
  expect((await db.execute(sql`SELECT 1 AS clean`))[0]).toMatchObject({ clean: 1 });
});
