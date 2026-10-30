// Residential proxy against real rows: which sandboxes a host is granted the
// proxy URL for, how the host's residential counter becomes a charge, and the
// charge feed a re-billing consumer reads.
//
// Run:
//   DATABASE_URL=... bun test src/residentialProxy.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, makeHost, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig } from './config';
import { ingestNetUsage, sampleEgressBilling } from './egressMetering';
import { residentialGrants } from './residentialGrants';
import { decodeEventCursor, listBillingEvents } from './billingEvents';
import { normalizeNetwork } from './api/network';
import { applyCreditAdjustment } from './credits';

const ACTOR = 'residentialProxy.int';
const MIB = 1024 * 1024;
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.EGRESS_PRICE, K.RESIDENTIAL_PRICE];
const HOST = `host_resi_${process.pid}`, OTHER = `host_resi_other_${process.pid}`;
let pg: ReturnType<typeof postgres> | null = null;
let snapshot: any[] = [];
let ORG = '', BROKE = '', TPL = '', RESI = '', PLAIN = '', ELSEWHERE = '', BROKE_SBX = '';
const env = { u: process.env.IPROYAL_PROXY_USERNAME, p: process.env.IPROYAL_PROXY_PASSWORD };

beforeAll(async () => {
  if (!DB_READY) return;
  process.env.IPROYAL_PROXY_USERNAME = 'resiuser';
  process.env.IPROYAL_PROXY_PASSWORD = 'resipass';
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, ${ACTOR}, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  // Egress free and 1024 µ$ per GiB of residential = 1 µ$ per MiB, so amounts read in MiB.
  await setConfig(K.EGRESS_PRICE, 0, ACTOR);
  await setConfig(K.RESIDENTIAL_PRICE, 1024, ACTOR);
  await loadConfig();
  ORG = await makeOrg(pg);
  BROKE = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  await makeCreditAccount(pg, BROKE, 0);
  // The proxy is for orgs that have paid real money (residentialGrants.ts), so
  // ORG bought its credit; residentialProxy.paid.int.test.ts covers the rest.
  await applyCreditAdjustment({
    orgId: ORG, amountMicros: 10_000_000, cashDeltaCents: 1000, type: 'purchase',
    idempotencyKey: `purchase:resi-int:${ORG}`, actorType: 'stripe',
  });
  TPL = await makeTemplate(pg);
  await makeHost(pg, { id: HOST });
  await makeHost(pg, { id: OTHER });
  const network = normalizeNetwork({ network: { residential_proxy: { country: 'us' } } });
  RESI = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST }, { createdBy: 'usr_resi_int' });
  PLAIN = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
  ELSEWHERE = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: OTHER });
  BROKE_SBX = await makeSandbox(pg, { orgId: BROKE, templateId: TPL, hostId: HOST });
  for (const id of [RESI, ELSEWHERE, BROKE_SBX]) {
    await pg`UPDATE sandboxes SET metadata = metadata || ${pg.json({ network } as any)} WHERE id = ${id}`;
  }
});

afterAll(async () => {
  if (env.u === undefined) delete process.env.IPROYAL_PROXY_USERNAME; else process.env.IPROYAL_PROXY_USERNAME = env.u;
  if (env.p === undefined) delete process.env.IPROYAL_PROXY_PASSWORD; else process.env.IPROYAL_PROXY_PASSWORD = env.p;
  if (!pg) return;
  const ids = [RESI, PLAIN, ELSEWHERE, BROKE_SBX];
  await pg`DELETE FROM sandbox_egress_cursor WHERE sandbox_id IN ${pg(ids)}`;
  await pg`DELETE FROM sandbox_egress_hourly WHERE sandbox_id IN ${pg(ids)}`;
  await pg`DELETE FROM billing_events WHERE org_id IN ${pg([ORG, BROKE])}`;
  for (const o of [ORG, BROKE]) {
    await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${o}`;
  }
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(ids)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(ids)}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg([HOST, OTHER])}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await cleanupOrg(pg, BROKE);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

dbTest('a host gets the proxy URL only for its own residential sandboxes of orgs that can pay', async () => {
  const grants = await residentialGrants(HOST, [RESI, PLAIN, ELSEWHERE, BROKE_SBX, 'sbx_does_not_exist']);
  expect(grants.map((g) => g.sandboxId)).toEqual([RESI]);
  const pw = decodeURIComponent(new URL(grants[0].url).password);
  expect(pw).toMatch(/^resipass_country-us_session-[0-9a-f]{8}_lifetime-7d$/);
  // The credential lives only in the answer, never on the row.
  const [row] = await pg!`SELECT metadata::text AS m FROM sandboxes WHERE id = ${RESI}`;
  expect(row.m).not.toContain('resipass');
  // The other host is granted its own sandbox and nothing of this one's.
  expect((await residentialGrants(OTHER, [RESI, ELSEWHERE])).map((g) => g.sandboxId)).toEqual([ELSEWHERE]);
});

dbTest('residential bytes become one charge per increase, separate from egress', async () => {
  const report = (bytes: number, final = false) =>
    ingestNetUsage(HOST, [{ sandboxId: RESI, epoch: 'rpabcdef12', egressBytes: 0, residentialBytes: bytes, final }]);
  expect((await report(30 * MIB)).acked).toEqual([{ sandboxId: RESI, epoch: 'rpabcdef12' }]);
  await report(30 * MIB); // replay
  await report(20 * MIB); // backwards: nothing added
  await report(45 * MIB, true);
  const [h] = await pg!`SELECT SUM(bytes)::bigint AS e, SUM(residential_bytes)::bigint AS r FROM sandbox_egress_hourly WHERE sandbox_id = ${RESI}`;
  expect([Number(h.e), Number(h.r)]).toEqual([0, 45 * MIB]);

  await sampleEgressBilling();
  await sampleEgressBilling();
  const events = await pg!`SELECT event_type, size_class, quantity, unit_price_micros, user_id FROM billing_events WHERE sandbox_id = ${RESI}`;
  expect(events.map((e: any) => [e.event_type, e.size_class, Number(e.quantity), Number(e.unit_price_micros), e.user_id]))
    .toEqual([['sandbox.residential_proxy', 'residential_bytes', 45 * MIB, 1024, 'usr_resi_int']]);
  const ledger = await pg!`SELECT amount_micros, description FROM credit_ledger WHERE org_id = ${ORG} AND type = 'usage'`;
  expect(ledger.map((l: any) => [Number(l.amount_micros), l.description])).toEqual([[-45, 'Residential proxy']]);
});

dbTest('the charge feed pages oldest first, resumes from a cursor, and holds back the last two minutes', async () => {
  const at = (minAgo: number) => new Date(Date.now() - minAgo * 60_000);
  for (const [id, minAgo, qty] of [['bill_feed_a', 30, MIB], ['bill_feed_b', 20, 2 * MIB], ['bill_feed_c', 10, 3 * MIB], ['bill_feed_new', 0, 4 * MIB]] as const) {
    await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
              VALUES (${id}, ${ORG}, ${RESI}, 'sandbox.residential_proxy', 'residential_bytes', ${qty}, 1024, ${at(minAgo)})`;
  }
  // Two events share a millisecond: the exact-microsecond order must not lose one.
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
            SELECT 'bill_feed_c2', org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts + interval '1 microsecond'
              FROM billing_events WHERE id = 'bill_feed_c'`;

  const seen: string[] = [];
  let after = null as ReturnType<typeof decodeEventCursor>;
  for (let i = 0; i < 10; i++) {
    const page = await listBillingEvents(ORG, { eventType: 'sandbox.residential_proxy', limit: 2, after });
    for (const e of page.events) {
      if (e.id.startsWith('bill_feed')) seen.push(e.id);
      expect(e.amount_micros).toBe(Math.round(e.quantity / MIB)); // 1 µ$ per MiB at 1024 µ$/GiB
    }
    if (!page.events.length) break;
    after = decodeEventCursor(page.events[page.events.length - 1].cursor);
    if (!page.next_cursor) break;
  }
  expect(seen).toEqual(['bill_feed_a', 'bill_feed_b', 'bill_feed_c', 'bill_feed_c2']);
  // Resuming from the end returns nothing until something new is old enough.
  expect((await listBillingEvents(ORG, { eventType: 'sandbox.residential_proxy', limit: 10, after })).events).toEqual([]);
  // Other orgs and other event types are not in this org's feed.
  expect((await listBillingEvents(BROKE, { limit: 10, after: null })).events).toEqual([]);
  expect(decodeEventCursor('not-a-cursor')).toBeNull();
});
