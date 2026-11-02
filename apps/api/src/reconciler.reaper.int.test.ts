// Negative-balance reaper — against the real DB (throwaway org/host/sandbox,
// cleaned after). Exists because the adversarial audit caught a driver-level
// bug the unit layer couldn't: `= ANY(${jsArray})` throws with this postgres
// stack, so the allowlisted (pilot!) rollout crashed the reaper every cycle.
// These tests run reapNegativeBalances with a NON-EMPTY allowlist for real.
// Flags are DI'd (ReapFlags) so the process-global config cache stays
// untouched; enfSince is pinned to epoch so the app_config timestamps of the
// live dev DB can't mask the grace logic under test.

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';
import { reapNegativeBalances, type ReapFlags } from './reconciler';

const EPOCH = new Date(0);
const FLAGS = (over: Partial<ReapFlags> = {}): ReapFlags =>
  ({ enforced: true, allowlist: null, graceMin: 60, enfSince: EPOCH, ...over });

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '', SBX = '';

const state = async () => (await pg!`SELECT state FROM sandboxes WHERE id = ${SBX}`)[0]?.state;
const reset = async (negHoursAgo: number | null) => {
  await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${SBX}`;
  await pg!`UPDATE credit_accounts SET balance_micros = -500000,
            negative_since = ${negHoursAgo == null ? null : new Date(Date.now() - negHoursAgo * 3600_000)}
            WHERE org_id = ${ORG}`;
};

beforeAll(async () => {
  if (!DB_READY) return; // local/opt-out skip — dbTest() skips too; don't connect
  pg = intPg();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, -500000);
  HOST = await makeHost(pg);
  TPL = await makeTemplate(pg); // sandboxes.template_id has a FK — own it, don't borrow
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('non-empty allowlist including the org: query RUNS (no ANY-binding throw) and stops the box', async () => {
  await reset(2);
  await reapNegativeBalances(FLAGS({ allowlist: [ORG, 'org_other'] }));
  expect(await state()).toBe('stopping');
});

dbTest('non-empty allowlist EXCLUDING the org: box survives', async () => {
  await reset(2);
  await reapNegativeBalances(FLAGS({ allowlist: ['org_other'] }));
  expect(await state()).toBe('running');
});

dbTest('malformed allowlist entries degrade to matches-nothing, never a throw', async () => {
  await reset(2);
  await reapNegativeBalances(FLAGS({ allowlist: ["bad'value; DROP--", '{}', ORG] as any }));
  expect(await state()).toBe('stopping');   // valid entry still matched, junk ignored
});

dbTest('within grace: survives; past grace: stopped', async () => {
  await reset(0.5);                                    // 30min negative, 60min grace
  await reapNegativeBalances(FLAGS());
  expect(await state()).toBe('running');
  await reset(2);
  await reapNegativeBalances(FLAGS());
  expect(await state()).toBe('stopping');
});

dbTest('scope-transition anchor: fresh enfSince restarts the grace clock (no instant mass-stop on flag re-enable)', async () => {
  await reset(24 * 21);                                // negative_since three weeks old
  await reapNegativeBalances(FLAGS({ enfSince: new Date() }));  // scope just changed
  expect(await state()).toBe('running');               // grace re-anchored, not reaped
});

// A postpaid org's negative balance is money owed: debt of any age stops nothing.
dbTest('postpaid org: never stopped, however long it has been negative', async () => {
  await reset(24 * 21);
  await pg!`UPDATE bauth_organization SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"postpaid": true}'::jsonb
            WHERE id = ${ORG}`;
  try {
    await reapNegativeBalances(FLAGS());
    expect(await state()).toBe('running');
  } finally {
    await pg!`UPDATE bauth_organization SET metadata = metadata - 'postpaid' WHERE id = ${ORG}`;
  }
  await reapNegativeBalances(FLAGS());
  expect(await state()).toBe('stopping');   // the same debt on a prepaid org is reaped
});

dbTest('flag off: inert regardless of debt age', async () => {
  await reset(24 * 21);
  await reapNegativeBalances(FLAGS({ enforced: false }));
  expect(await state()).toBe('running');
});
