// billingGate — the spend-gate predicate behind create/start/resume/clone/fork.
// Tested against the REAL database (throwaway orgs, cascade-cleaned): the gate
// is a SQL truth about credit_accounts + bauth_organization, so mocking the DB
// would test nothing. Flags are injected via the GateFlags DI param — the
// process-global config cache is never touched (the local CP shares this DB).

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { billingEnforcedFor, creditGateBlocked, creditGateBlockReason, orgIsPostpaid, type GateFlags } from './billingGate';

const ON: GateFlags = { enforced: true, allowlist: null };
const OFF: GateFlags = { enforced: false, allowlist: null };

let pg: ReturnType<typeof postgres> | null = null;
let ORG_FUNDED = '', ORG_BROKE = '', ORG_ZERO = '', ORG_NOROW = '', ORG_INTERNAL = '';
let ORG_POSTPAID = '', ORG_POSTPAID_TOMB = '';
let ORG_TOMB_FUNDED = '', ORG_TOMB_BROKE = '';
let ORG_SUSP_FUNDED = '', ORG_SUSP_LAPSED = '';
let ALL: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return; // local/opt-out skip — dbTest() skips too; don't connect
  pg = intPg();
  ORG_FUNDED   = await makeOrg(pg);
  ORG_BROKE    = await makeOrg(pg);
  ORG_ZERO     = await makeOrg(pg);
  ORG_NOROW    = await makeOrg(pg);                 // deliberately NO credit_accounts row
  ORG_INTERNAL = await makeOrg(pg, { internal: true });
  ORG_POSTPAID      = await makeOrg(pg, { postpaid: true });
  ORG_POSTPAID_TOMB = await makeOrg(pg, { postpaid: true });
  // Two tombstoned orgs: one with a healthy positive balance, one broke — the
  // block must hold either way, so both fixtures exist independently of the
  // balance assertions (test 1/2 below).
  ORG_TOMB_FUNDED = await makeOrg(pg);
  ORG_TOMB_BROKE  = await makeOrg(pg);
  // Suspended orgs: one live and well-funded (the block must outrank the money),
  // one whose suspension has already lapsed (the row survives, the block must not).
  ORG_SUSP_FUNDED = await makeOrg(pg);
  ORG_SUSP_LAPSED = await makeOrg(pg);
  ALL = [ORG_FUNDED, ORG_BROKE, ORG_ZERO, ORG_NOROW, ORG_INTERNAL, ORG_TOMB_FUNDED, ORG_TOMB_BROKE,
         ORG_SUSP_FUNDED, ORG_SUSP_LAPSED, ORG_POSTPAID, ORG_POSTPAID_TOMB];
  await makeCreditAccount(pg, ORG_POSTPAID, -465_260_000);
  await makeCreditAccount(pg, ORG_POSTPAID_TOMB, -1_000_000);
  await pg`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${ORG_POSTPAID_TOMB}, now())
           ON CONFLICT (org_id) DO NOTHING`;
  await makeCreditAccount(pg, ORG_FUNDED, 5_000_000);
  await makeCreditAccount(pg, ORG_BROKE, -1_200_000);
  await makeCreditAccount(pg, ORG_ZERO, 0);
  await makeCreditAccount(pg, ORG_INTERNAL, -900_000);
  await makeCreditAccount(pg, ORG_TOMB_FUNDED, 5_000_000);
  await makeCreditAccount(pg, ORG_TOMB_BROKE, -1_200_000);
  await pg`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${ORG_TOMB_FUNDED}, now())
           ON CONFLICT (org_id) DO NOTHING`;
  await pg`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${ORG_TOMB_BROKE}, now())
           ON CONFLICT (org_id) DO NOTHING`;
  await makeCreditAccount(pg, ORG_SUSP_FUNDED, 5_000_000);
  await makeCreditAccount(pg, ORG_SUSP_LAPSED, 5_000_000);
  await pg`INSERT INTO org_suspensions (org_id, reason, expires_at)
           VALUES (${ORG_SUSP_FUNDED}, 'abuse review', now() + interval '1 day')
           ON CONFLICT (org_id) DO NOTHING`;
  await pg`INSERT INTO org_suspensions (org_id, reason, expires_at)
           VALUES (${ORG_SUSP_LAPSED}, 'old hold', now() - interval '1 hour')
           ON CONFLICT (org_id) DO NOTHING`;
});

afterAll(async () => {
  if (!pg) return;
  for (const id of ALL) await cleanupOrg(pg, id);
  await pg.end();
});

dbTest('flag off → nobody is blocked, even at negative balance', async () => {
  expect(await creditGateBlocked(ORG_BROKE, undefined, OFF)).toBe(false);
  expect(await creditGateBlocked(ORG_ZERO,  undefined, OFF)).toBe(false);
});

dbTest('flag on → positive balance passes, zero and negative block', async () => {
  expect(await creditGateBlocked(ORG_FUNDED, undefined, ON)).toBe(false);
  expect(await creditGateBlocked(ORG_ZERO,   undefined, ON)).toBe(true);
  expect(await creditGateBlocked(ORG_BROKE,  undefined, ON)).toBe(true);
});

dbTest('org with NO credit_accounts row reads as $0 → blocked', async () => {
  expect(await creditGateBlocked(ORG_NOROW, undefined, ON)).toBe(true);
});

dbTest('internal org (metadata.internal="true") is never enforced', async () => {
  expect(await billingEnforcedFor(ORG_INTERNAL, undefined, ON)).toBe(false);
  expect(await creditGateBlocked(ORG_INTERNAL, undefined, ON)).toBe(false);
});

// Postpaid is NOT internal: it stays enforced (so every meter debits it), and
// only the balance block is lifted. Tombstone and suspension still win.
dbTest('postpaid org: still enforced (debited), never blocked for credits', async () => {
  expect(await billingEnforcedFor(ORG_POSTPAID, undefined, ON)).toBe(true);
  expect(await creditGateBlockReason(ORG_POSTPAID, undefined, ON)).toBeNull();
  expect(await creditGateBlocked(ORG_POSTPAID, undefined, ON)).toBe(false);
  expect(await orgIsPostpaid(ORG_POSTPAID)).toBe(true);
  expect(await orgIsPostpaid(ORG_BROKE)).toBe(false);
});

dbTest('postpaid does not outrank a tombstone', async () => {
  expect(await creditGateBlockReason(ORG_POSTPAID_TOMB, undefined, ON)).toBe('org_deleted');
});

dbTest('allowlist scoping: only listed orgs are enforced', async () => {
  const scoped: GateFlags = { enforced: true, allowlist: [ORG_BROKE] };
  expect(await creditGateBlocked(ORG_BROKE, undefined, scoped)).toBe(true);   // listed + broke → blocked
  expect(await creditGateBlocked(ORG_ZERO,  undefined, scoped)).toBe(false);  // unlisted → exempt
});

dbTest('empty allowlist means ALL orgs enforced (not none)', async () => {
  const empty: GateFlags = { enforced: true, allowlist: [] };
  expect(await creditGateBlocked(ORG_BROKE, undefined, empty)).toBe(true);
});

dbTest('nonexistent org: enforced (no internal metadata to exempt it), blocked at $0', async () => {
  // An org id with no bauth_organization row can't be internal → enforced,
  // and its missing account row reads $0 → blocked. Fail-closed for garbage ids.
  expect(await creditGateBlocked(`org_gatetest_ghost_${process.pid}`, undefined, ON)).toBe(true);
});

// ── Tombstoned (soft-deleted) orgs ──────────────────────────────────────────
// A deleted tenant must never be able to start NEW compute — independent of
// the enforcement flag, allowlist scoping, or its balance.

dbTest('tombstoned org is blocked even with enforcement OFF', async () => {
  expect(await creditGateBlocked(ORG_TOMB_FUNDED, undefined, OFF)).toBe(true);
  expect(await creditGateBlocked(ORG_TOMB_BROKE,  undefined, OFF)).toBe(true);
});

dbTest('tombstoned org is blocked despite a healthy positive balance', async () => {
  expect(await creditGateBlocked(ORG_TOMB_FUNDED, undefined, ON)).toBe(true);
});

dbTest('tombstoned org is blocked even when excluded by allowlist scoping', async () => {
  // ORG_TOMB_FUNDED is deliberately NOT in the allowlist — the tombstone
  // override outranks allowlist scoping too, not just the flag.
  const scoped: GateFlags = { enforced: true, allowlist: [ORG_BROKE] };
  expect(await creditGateBlocked(ORG_TOMB_FUNDED, undefined, scoped)).toBe(true);
});

dbTest('creditGateBlockReason distinguishes org_deleted from insufficient_credits', async () => {
  expect(await creditGateBlockReason(ORG_TOMB_FUNDED, undefined, OFF)).toBe('org_deleted');
  expect(await creditGateBlockReason(ORG_TOMB_BROKE,  undefined, ON)).toBe('org_deleted');
  expect(await creditGateBlockReason(ORG_ZERO,        undefined, ON)).toBe('insufficient_credits');
  expect(await creditGateBlockReason(ORG_FUNDED,      undefined, ON)).toBeNull();
});

// ── Suspended orgs ──────────────────────────────────────────────────────────
// Same absolute-override class as the tombstone, and for the same reason: a
// frozen tenant must not start new compute whatever the flag, the scoping, or
// the balance says. It differs only in being reversible — which is why the
// lapsed case below matters as much as the live one.

dbTest('suspended org is blocked even with enforcement OFF', async () => {
  expect(await creditGateBlocked(ORG_SUSP_FUNDED, undefined, OFF)).toBe(true);
});

dbTest('suspended org is blocked despite a healthy positive balance', async () => {
  expect(await creditGateBlocked(ORG_SUSP_FUNDED, undefined, ON)).toBe(true);
});

dbTest('suspended org is blocked even when excluded by allowlist scoping', async () => {
  const scoped: GateFlags = { enforced: true, allowlist: [ORG_BROKE] };
  expect(await creditGateBlocked(ORG_SUSP_FUNDED, undefined, scoped)).toBe(true);
});

// The expiry is the whole reversibility story: once it passes the org spends
// again with nobody having to remember to delete the row.
dbTest('a LAPSED suspension does not block, even though its row still exists', async () => {
  expect(await creditGateBlocked(ORG_SUSP_LAPSED, undefined, ON)).toBe(false);
  expect(await creditGateBlockReason(ORG_SUSP_LAPSED, undefined, ON)).toBeNull();
  const [row] = await pg!`SELECT count(*)::int AS n FROM org_suspensions WHERE org_id = ${ORG_SUSP_LAPSED}`;
  expect(row.n).toBe(1);
});

dbTest('creditGateBlockReason names org_suspended distinctly', async () => {
  expect(await creditGateBlockReason(ORG_SUSP_FUNDED, undefined, OFF)).toBe('org_suspended');
  expect(await creditGateBlockReason(ORG_SUSP_FUNDED, undefined, ON)).toBe('org_suspended');
  // Deletion still outranks suspension: a tenant that is both should be told the
  // permanent thing, not the temporary one.
  expect(await creditGateBlockReason(ORG_TOMB_FUNDED, undefined, ON)).toBe('org_deleted');
});

dbTest('a normal org with a positive balance is still allowed (no regression)', async () => {
  expect(await creditGateBlocked(ORG_FUNDED, undefined, ON)).toBe(false);
});

dbTest('a normal org at <= 0 with enforcement on is still blocked (no regression)', async () => {
  expect(await creditGateBlocked(ORG_ZERO,  undefined, ON)).toBe(true);
  expect(await creditGateBlocked(ORG_BROKE, undefined, ON)).toBe(true);
});

dbTest('a DB error in the tombstone/balance lookup fails OPEN, matching the existing posture', async () => {
  const throwingEx = { execute: async () => { throw new Error('boom: simulated DB blip'); } };
  // Even a tombstoned org must NOT read as blocked when the lookup itself
  // fails — fail-open beats fail-closed here, same reasoning as the
  // internal-org and balance lookups above.
  expect(await creditGateBlocked(ORG_TOMB_FUNDED, throwingEx, ON)).toBe(false);
  expect(await creditGateBlocked(ORG_BROKE, throwingEx, ON)).toBe(false);
  expect(await creditGateBlockReason(ORG_TOMB_FUNDED, throwingEx, ON)).toBeNull();
});
