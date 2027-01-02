// THE DEPRECATED-TEMPLATE PURGE RUNS HOURLY, ON THE CONTROL POOL.
//
// Prod 2026-11-05: every 30 reconciler ticks it probed 2,009 deprecated
// templates against sandboxes on a request-pool connection, deleting nothing;
// at 00:26 one pass sat 6.1 s in IO/DataFileRead while user reads queued
// behind it hedged at 5 s. Here the templates table is locked so the purge cannot finish, and
// the test asks Postgres which client the waiting DELETE came from.
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { DEPRECATED_TPL_PURGE_MS, purgeDeprecatedTemplates, resetDeprecatedTemplatePurgeForTests } from './deprecatedTemplatePurge';

let pg: ReturnType<typeof postgres> | null = null;
const made: string[] = [];
const orgs: string[] = [];
beforeAll(() => { if (DB_READY) pg = intPg(4); });
afterAll(async () => {
  if (!pg) return;
  for (const o of orgs) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${o})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  if (made.length) await pg`DELETE FROM templates WHERE id IN ${pg(made)}`;
  await pg.end();
});

const CONTROL = `platinum-cp-ctl-vms-crons-${process.pid}`;

async function tpl(state: string): Promise<string> {
  const id = await makeTemplate(pg!, { state });
  made.push(id);
  return id;
}
const exists = async (id: string) => (await pg!`SELECT 1 FROM templates WHERE id = ${id}`).length === 1;

dbTest('the purge waits on the control pool, not on a request connection', async () => {
  resetDeprecatedTemplatePurgeForTests();
  let run: Promise<unknown> | null = null;
  await pg!.begin(async (tx) => {
    await tx.unsafe('LOCK TABLE templates IN ACCESS EXCLUSIVE MODE');
    run = purgeDeprecatedTemplates().catch(() => null);
    let hit: { application_name: string } | undefined;
    for (const until = Date.now() + 10_000; !hit && Date.now() < until; await Bun.sleep(25)) {
      [hit] = await pg!`SELECT application_name FROM pg_stat_activity
                         WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()
                           AND query LIKE '%DELETE FROM templates t%'
                           AND application_name LIKE ${`%-${process.pid}`}` as any[];
    }
    expect(hit, 'the purge never reached the lock').toBeDefined();
    expect(hit!.application_name).toBe(CONTROL);
  });
  await run;
}, 30_000);

dbTest('it deletes an unreferenced deprecated template, keeps referenced and live ones, and runs at most once an hour', async () => {
  const org = await makeOrg(pg!);
  orgs.push(org);
  const gone = await tpl('deprecated');
  const referenced = await tpl('deprecated');
  const box = await makeSandbox(pg!, { orgId: org, templateId: referenced });
  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${box}`; // a soft-deleted sandbox still references it
  const live = await tpl('ready');

  resetDeprecatedTemplatePurgeForTests();
  const t0 = Date.now();
  expect(await purgeDeprecatedTemplates(t0)).toBeGreaterThanOrEqual(1);
  expect(await exists(gone)).toBe(false);
  expect(await exists(referenced)).toBe(true);
  expect(await exists(live)).toBe(true);

  // Within the hour: not due, nothing read or deleted.
  const later = await tpl('deprecated');
  expect(await purgeDeprecatedTemplates(t0 + DEPRECATED_TPL_PURGE_MS - 1)).toBeNull();
  expect(await exists(later)).toBe(true);
  // An hour on: due again.
  expect(await purgeDeprecatedTemplates(t0 + DEPRECATED_TPL_PURGE_MS)).toBeGreaterThanOrEqual(1);
  expect(await exists(later)).toBe(false);
});
