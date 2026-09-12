// The relocation queries EXECUTE.
//
// Five SELECTs in reconciler.ts grew `s.runtime` so the relocation paths place
// onto a host that can RUN the sandbox's backend rather than merely fit it.
// These are raw SQL in the most consequential file in the repo, and a typo in a
// SELECT list does not fail at build time, at import time, or in any unit test.
// It fails the first time a host dies — which is the worst possible moment to
// discover it and the least likely one to be watched.
//
// Three of the five already have integration coverage (phantom-restore, lost
// stop-snap, host-loss). These are the two that did not: the retarget of a
// stuck `restoring`, and the failover of a sandbox whose cold boots are
// exhausted. Both are called only from the reconciler's private cycle(), so
// they are exported for this.
//
// The assertion is deliberately weak — that they run. Strong assertions about
// what they DO belong with the behaviour tests next door; what nothing covered
// was whether the statements are valid against the real schema at all.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('reconcileRestoringFailures runs against the real schema', async () => {
  const { reconcileRestoringFailures } = await import('./reconciler');
  await reconcileRestoringFailures();
  expect(true).toBe(true);
});

dbTest('reconcileFailedColdBoots runs against the real schema', async () => {
  const { reconcileFailedColdBoots } = await import('./reconciler');
  await reconcileFailedColdBoots();
  expect(true).toBe(true);
});

dbTest('…and with rows present, not only against an empty table', async () => {
  // An empty result set can hide a broken projection: Postgres still parses the
  // SELECT list, but a row exercises the row-shape the caller then reads.
  const a = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'restoring' });
  const b = await makeSandbox(pg!, { orgId, templateId: tplId, hostId }, { state: 'failed-start' });
  await pg!`UPDATE sandboxes SET runtime = 'cell' WHERE id = ${a}`;
  try {
    const { reconcileRestoringFailures, reconcileFailedColdBoots } = await import('./reconciler');
    await reconcileRestoringFailures();
    await reconcileFailedColdBoots();
  } finally {
    await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${a}, ${b})`;
    await pg!`DELETE FROM sandboxes WHERE id IN (${a}, ${b})`;
  }
  expect(true).toBe(true);
});

dbTest('every s.runtime reference in reconciler.ts names a real column', async () => {
  // The specific typo class this whole file guards: a column added to a SELECT
  // list that does not exist. Checked against the live schema rather than a
  // copy of it.
  const cols = (await pg!`
    SELECT column_name FROM information_schema.columns WHERE table_name = 'sandboxes'
  `).map((r: any) => r.column_name as string);
  expect(cols).toContain('runtime');
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');
  const n = (src.match(/\bs\.runtime\b/g) ?? []).length;
  // EIGHT, and each one is deliberate:
  //   5  relocation SELECTs, so the scheduler can honour the runner-kind gate
  //   1  claimDueBackups predicate — the automatic backup sweep is limited to
  //      runtimes declaring `snapshot` (BACKUP_ELIGIBLE_RUNTIMES); a cell
  //      declares snapshot:false and its state lives in the bucket
  //   2  recreateHostManagedReaped — its SELECT list and its predicate. That
  //      path re-boots a reaped sandbox from its TEMPLATE for runtimes whose
  //      storage the host manages, which have no backup image to restore
  //
  // Pinned rather than merely non-zero because the typo class this guards is a
  // column that does not exist, and a new reference should be a deliberate edit
  // here as well as there.
  expect(n, 'five relocation SELECTs + backup sweep + the two in recreateHostManagedReaped').toBe(8);
});
