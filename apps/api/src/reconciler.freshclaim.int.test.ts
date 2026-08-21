// Replays the duplicate-start hand-off against a real migrated database. The
// production selector and production revert write are both invoked directly,
// bounded to this fixture so no unrelated integration row is touched.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { revertStaleStartWithoutCommand, selectStuckTransitionRows } from './reconciler';
import { makeHost, makeOrg, makeTemplate } from './test/factories';
import type postgres from 'postgres';

let pg: ReturnType<typeof postgres> | null = null;
const ID = 'sbx_fresh_claim_replay';
const HOST = 'host_fresh_claim_replay';
let org = '';
let template = '';

if (DB_READY) pg = intPg();
beforeAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${ID}`;
  await pg`DELETE FROM sandboxes WHERE id = ${ID}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await makeHost(pg, { id: HOST });
  org = await makeOrg(pg, { id: 'org_fresh_claim_replay' });
  template = await makeTemplate(pg, { id: 'tpl_fresh_claim_replay' });
  await pg`
    INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, lifecycle_claimed_at)
    VALUES (${ID}, ${org}, ${template}, 'starting', 1, 512, 2, NOW())`;
  await pg`
    INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, finished_at)
    VALUES ('cmd_fresh_claim_stop', ${HOST}, ${ID}, 'sandbox.stop', '{}'::jsonb, 'done', NOW(), NOW())`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${ID}`;
  await pg`DELETE FROM sandboxes WHERE id = ${ID}`;
  await pg`DELETE FROM templates WHERE id = ${template}`;
  await pg`DELETE FROM bauth_organization WHERE id = ${org}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg.end();
});

dbTest('fresh claim preserves the hand-off, stale claim reverts the exact production row', async () => {
  let [fresh] = await selectStuckTransitionRows(ID);
  expect(fresh?.claim_fresh).toBe(true);
  expect(await revertStaleStartWithoutCommand(fresh)).toBe(false);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${ID}`)[0]?.state).toBe('starting');

  // Database time, not the test process clock: this is the same 90s predicate
  // in selectStuckTransitionRows. The old terminal stop is intentionally kept.
  await pg!`UPDATE sandboxes SET lifecycle_claimed_at = NOW() - INTERVAL '91 seconds' WHERE id = ${ID}`;
  [fresh] = await selectStuckTransitionRows(ID);
  expect(fresh?.claim_fresh).toBe(false);
  expect(await revertStaleStartWithoutCommand(fresh)).toBe(true);
  expect((await pg!`SELECT state FROM sandboxes WHERE id = ${ID}`)[0]?.state).toBe('stopped');
});
