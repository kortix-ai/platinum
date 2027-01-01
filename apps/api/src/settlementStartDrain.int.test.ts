// A process that starts (or becomes the region leader) ships at once the settlement
// rows an earlier process failed to ship because the link to the home region was
// down, instead of waiting out a backoff computed from that outage. Prod us-east
// 2026-12-29: after the 23:58:39 restart the global database answered, and 1,558
// rows that had failed on the stuck breaker stayed unshipped until 00:25-00:58.
// A row whose failure was an answer from the home region keeps its backoff.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { DB_READY, intPg } from './test/integration';
import type postgres from 'postgres';
import { makeOrg, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { recordSettlementRows, startSettlementShipper, stopSettlementShipperForTests } from './billingSettlementShip';

let q: postgres.Sql;
let orgId = '';
beforeAll(async () => {
  if (!DB_READY) return;
  q = intPg();
  orgId = await makeOrg(q);
});
afterAll(async () => {
  stopSettlementShipperForTests();
  if (!DB_READY) return;
  await q`DELETE FROM billing_settlement_claims WHERE org_id = ${orgId}`;
  await q`DELETE FROM billing_settlement_outbox WHERE org_id = ${orgId}`;
  await cleanupOrg(q, orgId);
});

test.skipIf(!DB_READY)('held by a link failure ships at start; held by an answer keeps its backoff', async () => {
  const period = '2020-01-01T00:00:00.000Z';
  const link = `start-drain:${orgId}:link`;
  const answer = `start-drain:${orgId}:answer`;
  // A settlement's debit and its accrual (`${key}#org`): the accrual was held by the link,
  // and the debit waits for it with the accrual's next attempt as its own.
  const debit = `start-drain:${orgId}:debit`;
  // And a debit whose accrual the home region refused (quarantined): neither is the link's.
  const refused = `start-drain:${orgId}:refused`;
  await db.transaction((tx) => recordSettlementRows(tx as any, [
    { key: `${refused}#org`, kind: 'flush', target: 'org', orgId, periodStart: period, micros: 600 },
    { key: refused, kind: 'flush', target: 'debit', orgId, periodStart: period, micros: 600, bumpDebited: true, metadata: { period } },
  ]));
  await db.transaction((tx) => recordSettlementRows(tx as any, [
    { key: link, kind: 'flush', target: 'org', orgId, periodStart: period, micros: 300 },
    { key: answer, kind: 'flush', target: 'org', orgId, periodStart: period, micros: 400 },
    { key: `${debit}#org`, kind: 'flush', target: 'org', orgId, periodStart: period, micros: 500 },
    { key: debit, kind: 'flush', target: 'debit', orgId, periodStart: period, micros: 500, bumpDebited: true, metadata: { period } },
  ]));
  await q`UPDATE billing_settlement_outbox SET attempts = 10, next_attempt_at = now() + interval '6 hours',
            last_error = 'organization not found in the home region' WHERE key = ${`${refused}#org`}`;
  await q`UPDATE billing_settlement_outbox SET next_attempt_at = now() + interval '6 hours',
            last_error = 'waiting for its accrual to ship' WHERE key = ${refused}`;
  await q`UPDATE billing_settlement_outbox SET attempts = 6, next_attempt_at = now() + interval '1 hour',
            last_error = 'global database did not answer within 10000ms' WHERE key = ${`${debit}#org`}`;
  await q`UPDATE billing_settlement_outbox SET next_attempt_at = now() + interval '1 hour',
            last_error = 'waiting for its accrual to ship' WHERE key = ${debit}`;
  // Both failed six times and are due in an hour, as on 12-29.
  await q`UPDATE billing_settlement_outbox SET attempts = 6, next_attempt_at = now() + interval '1 hour',
            last_error = 'global database is unreachable — circuit open for another 0ms (last: CONNECT_TIMEOUT)' WHERE key = ${link}`;
  await q`UPDATE billing_settlement_outbox SET attempts = 6, next_attempt_at = now() + interval '1 hour',
            last_error = 'permission denied for table credit_ledger' WHERE key = ${answer}`;
  // The shipper starting, as on a fresh process or a new region leader.
  startSettlementShipper();
  const shipped = async () => (await q`SELECT key, shipped_at IS NOT NULL AS shipped FROM billing_settlement_outbox
                                         WHERE key IN (${link}, ${answer}, ${debit}, ${`${debit}#org`}, ${refused}, ${`${refused}#org`})
                                         ORDER BY key`).map((x: any) => [x.key, x.shipped]);
  const linkHeld = new Set([link, debit, `${debit}#org`]);
  for (let i = 0; i < 40 && (await shipped()).some(([k, s]) => linkHeld.has(k) && !s); i++) await Bun.sleep(100);
  // main: every one false — all wait out their backoff.
  expect(await shipped()).toEqual([[answer, false], [debit, true], [`${debit}#org`, true], [link, true],
    [refused, false], [`${refused}#org`, false]]);
});
