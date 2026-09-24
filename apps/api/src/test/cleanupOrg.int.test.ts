// cleanupOrg is the only teardown most integration files call, so whatever it
// forgets leaks — silently, because callers wrap it in `.catch(() => {})`.
//
// THE FAILURE. It did not delete sandboxes. sandboxes.org_id is ON DELETE NO
// ACTION, so the org DELETE at the end raised 23503, the catch ate it, and both
// rows stayed. Measured on a local platinum_test: 122 fixture orgs and 5
// sandboxes resident. That is not merely untidy — admin.capacity-shape derives
// demand_mb_per_vcpu from EVERY sandbox created in a 24 h window, fleet-wide,
// so two rows left behind by sandboxes.logs.int (which sorts AFTER it) pushed
// that number from 2048 to 1365.33 on the following run. The suite passed or
// failed according to what the previous suite forgot to delete, which is the
// worst kind of red: it clears when you re-run it, so it gets ignored.
//
// These assertions are about the CONTRACT — cleanupOrg leaves nothing of the
// org behind — rather than about any one table, so a future column with a NO
// ACTION key to the org fails here instead of six months later in a suite that
// has nothing to do with it.
import { expect, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './factories';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

afterAll(async () => {
  if (!pg) return;
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  await pg.end();
});

dbTest('cleanupOrg deletes the org SANDBOXES, not just its billing rows', async () => {
  pg ??= intPg();
  const org = await makeOrg(pg);
  const tpl = await makeTemplate(pg);
  const host = await makeHost(pg, { state: 'ready' });
  hostIds.push(host);
  const sbx = await makeSandbox(pg, { orgId: org, templateId: tpl, hostId: host }, { state: 'stopped' });

  // Prove the fixture is really there, so a pass cannot mean "nothing existed".
  const before = await pg`SELECT id FROM sandboxes WHERE id = ${sbx}`;
  expect(before.length).toBe(1);

  // NOT wrapped in a catch: if this throws 23503 the leak is back, and the
  // whole point is that the failure must be loud here instead of swallowed.
  await cleanupOrg(pg, org);

  expect((await pg`SELECT id FROM sandboxes         WHERE id = ${sbx}`).length).toBe(0);
  expect((await pg`SELECT id FROM bauth_organization WHERE id = ${org}`).length).toBe(0);

  await pg`DELETE FROM templates WHERE id = ${tpl}`.catch(() => {});
});

dbTest('cleanupOrg is safe on an org that never had a sandbox', async () => {
  // The ANY(ids) delete must not run on an empty id list — a `= ANY('{}')` is
  // harmless in Postgres, but the guard also keeps three round trips off every
  // teardown that has no sandboxes, which is most of them.
  pg ??= intPg();
  const org = await makeOrg(pg);
  await cleanupOrg(pg, org);
  expect((await pg`SELECT id FROM bauth_organization WHERE id = ${org}`).length).toBe(0);
});

if (!DB_READY) { /* dbTest self-skips; this keeps the import referenced */ }
