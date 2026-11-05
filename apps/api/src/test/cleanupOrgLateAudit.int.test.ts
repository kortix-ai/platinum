// cleanupOrg survives an audit row written for the org while it runs.
//
// The audit writer is asynchronous: a late event for a test's org can land
// after cleanupOrg cleared the org's audit rows and before it deletes the org,
// and the org DELETE then raises 23503 on audit_events_org_id. Prod deploy
// 41975520900 (2026-11-05) failed on exactly that in an afterAll whose tests
// had all passed. Here a trigger plays the late writer: on the first DELETE of
// the org it inserts an audit row for it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, DB_READY, intPg } from './integration';
import { cleanupOrg, makeOrg } from './factories';

const pg = intPg();
let org = '';

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await pg.unsafe(`
    CREATE SEQUENCE IF NOT EXISTS late_audit_fires;
    -- A sequence, not a table: nextval survives the failed DELETE's rollback,
    -- so the late writer fires once, as a real one (another connection) does.
    CREATE OR REPLACE FUNCTION late_audit() RETURNS trigger AS $$
    BEGIN
      IF nextval('late_audit_fires') = 1 THEN
        INSERT INTO audit_events (id, org_id, action) VALUES ('aud_late_' || OLD.id, OLD.id, 'late.event');
      END IF;
      RETURN OLD;
    END $$ LANGUAGE plpgsql;
    CREATE TRIGGER late_audit_on_org_delete BEFORE DELETE ON bauth_organization
      FOR EACH ROW WHEN (OLD.id LIKE 'org_test_%') EXECUTE FUNCTION late_audit();
  `);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg.unsafe(`DROP TRIGGER IF EXISTS late_audit_on_org_delete ON bauth_organization; DROP FUNCTION IF EXISTS late_audit(); DROP SEQUENCE IF EXISTS late_audit_fires;`);
  await pg.end();
});

dbTest('an audit row written for the org during cleanup does not fail it', async () => {
  await cleanupOrg(pg, org);
  const [o] = await pg`SELECT count(*)::int AS n FROM bauth_organization WHERE id = ${org}`;
  const [a] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${org}`;
  const [f] = await pg`SELECT last_value::int AS n FROM late_audit_fires`;
  // The late writer fired on the first DELETE (which then failed on the key)
  // and once more on the retry, which it let through.
  expect({ org: o.n, audit: a.n, deleteAttempts: f.n }).toEqual({ org: 0, audit: 0, deleteAttempts: 2 });
});
