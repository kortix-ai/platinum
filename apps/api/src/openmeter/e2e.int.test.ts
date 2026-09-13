// End-to-end against the REAL pinned OpenMeter stack.
//
// Everything else in this directory can be satisfied by a fake. This file is
// the only thing that proves the aggregator actually agrees with us, which is
// the entire point of the integration: a mock cannot tell us that a value it
// accepted with a 204 was silently dropped during aggregation.
//
// Skipped unless PT_USAGE_EXPORT_URL points at a running rig.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { buildUsageEvent, exportSubject } from './contract';
import { classify } from './exporter';

const OM = process.env.PT_USAGE_EXPORT_URL || '';
const DB = process.env.DATABASE_URL || '';
const RUN = !!OM && !!DB;
const it = RUN ? test : test.skip;

const METER = 'platinum_requests_v1';
// Dates are anchored inside the aggregator's lookback window on purpose.
// Meter aggregates are retained indefinitely, but the per-event lookup that
// proves an individual id arrived is bounded to roughly the deduplication
// window; a fixed historical date makes that half of the API unusable.
const HOUR_MS = 3600_000;
const nowHour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
const hoursAgo = (n: number) => new Date(nowHour - n * HOUR_MS).toISOString();
const plusHour = (iso: string) => new Date(new Date(iso).getTime() + HOUR_MS).toISOString();
// The most recent UTC month boundary, which stays inside the lookback window.
const monthStart = new Date(Date.UTC(new Date(nowHour).getUTCFullYear(), new Date(nowHour).getUTCMonth(), 1)).toISOString();
const prevMonthStart = new Date(Date.UTC(new Date(nowHour).getUTCFullYear(), new Date(nowHour).getUTCMonth() - 1, 1)).toISOString();
const nextMonthStart = new Date(Date.UTC(new Date(nowHour).getUTCFullYear(), new Date(nowHour).getUTCMonth() + 1, 1)).toISOString();
const lastHourOfPrevMonth = new Date(new Date(monthStart).getTime() - HOUR_MS).toISOString();
const ENV = 'e2etest';
const RUN_ID = Math.random().toString(36).slice(2, 8);

let pg: ReturnType<typeof postgres>;

const org = (n: string) => `org_e2e_${RUN_ID}_${n}`;

async function seed(id: string, orgId: string, from: number, to: number, hour: string, sandbox = 'sbx_1') {
  const ev = buildUsageEvent({ meter: 'requests', orgId, sandboxId: sandbox, userId: null,
    usageTs: hour, quantity: to - from, settlementRef: id, settlementFrom: from, settlementTo: to,
    environment: ENV });
  await pg`INSERT INTO billing_usage_outbox (id, schema_version, meter, org_id, sandbox_id, user_id,
      usage_ts, quantity, unit, settlement_ref, settlement_from, settlement_to, payload)
    VALUES (${ev.id}, 1, 'requests', ${orgId}, ${sandbox}, NULL, ${hour}::timestamptz,
      ${to - from}, 'request', ${id}, ${from}, ${to}, ${JSON.stringify(ev)}::jsonb)`;
  return ev;
}

/** Poll until the aggregate stops moving. Ingest acceptance and query
 *  visibility are different events; a fixed sleep would either be flaky or
 *  slow. */
async function meterTotal(orgId: string, from: string, to: string): Promise<number> {
  const u = new URL(`${OM}/api/v1/meters/${METER}/query`);
  u.searchParams.set('from', from); u.searchParams.set('to', to);
  u.searchParams.set('windowSize', 'HOUR'); u.searchParams.set('windowTimeZone', 'UTC');
  u.searchParams.set('subject', exportSubject(ENV, orgId));
  const res = await fetch(u.toString());
  if (!res.ok) throw new Error(`query ${res.status}`);
  const body: any = await res.json();
  const fromMs = new Date(from).getTime(), toMs = new Date(to).getTime();
  return (body.data ?? []).reduce((acc: number, d: any) => {
    const w = new Date(d.windowStart).getTime();
    return w >= fromMs && w < toMs ? acc + Number(d.value) : acc;
  }, 0);
}

async function settledTotal(orgId: string, from: string, to: string, expected: number, tries = 40): Promise<number> {
  let last = 0;
  for (let i = 0; i < tries; i++) {
    last = await meterTotal(orgId, from, to);
    if (last === expected) return last;
    await Bun.sleep(500);
  }
  return last;
}

beforeAll(async () => {
  if (!RUN) return;
  pg = postgres(DB, { max: 2, onnotice() {} });
});
afterAll(async () => {
  if (!RUN) return;
  await pg`DELETE FROM billing_usage_outbox WHERE org_id LIKE ${'org_e2e_' + RUN_ID + '%'}`;
  await pg.end();
});

describe('openmeter e2e (real pinned stack)', () => {
  it('a delivered batch produces the exact aggregate quantity', async () => {
    const HOUR = hoursAgo(30);
    const A = org('a');
    const evs = [] as any[];
    let expected = 0;
    for (let i = 0; i < 25; i++) {
      const q = i + 1; expected += q;
      evs.push(await seed(`req_${RUN_ID}_a_${i}`, A, 0, q, HOUR));
    }
    const res = await fetch(`${OM}/api/v1/events`, {
      method: 'POST', headers: { 'content-type': 'application/cloudevents-batch+json' },
      body: JSON.stringify(evs),
    });
    expect(classify(res.status, null).kind).toBe('accepted');
    const total = await settledTotal(A, HOUR, plusHour(HOUR), expected);
    expect(total).toBe(expected);
  }, 60_000);

  it('a same-id replay inside the dedup window does not double count', async () => {
    const HOUR = hoursAgo(29);
    const B = org('b');
    const ev = await seed(`req_${RUN_ID}_b_0`, B, 0, 40, HOUR);
    const send = () => fetch(`${OM}/api/v1/events`, { method: 'POST',
      headers: { 'content-type': 'application/cloudevents+json' }, body: JSON.stringify(ev) });
    for (let i = 0; i < 3; i++) expect((await send()).status).toBe(204);
    const total = await settledTotal(B, HOUR, plusHour(HOUR), 40);
    // Three identical sends, one aggregate. This is what makes an at-least-once
    // exporter safe, and it is a property of the aggregator, not of us.
    expect(total).toBe(40);
  }, 60_000);

  it('tenants stay isolated: one org total never includes another', async () => {
    const HOUR = hoursAgo(28);
    const C = org('c'), D = org('d');
    const evs = [await seed(`req_${RUN_ID}_c_0`, C, 0, 11, HOUR), await seed(`req_${RUN_ID}_d_0`, D, 0, 23, HOUR)];
    expect((await fetch(`${OM}/api/v1/events`, { method: 'POST',
      headers: { 'content-type': 'application/cloudevents-batch+json' }, body: JSON.stringify(evs) })).status).toBe(204);
    expect(await settledTotal(C, HOUR, plusHour(HOUR), 11)).toBe(11);
    expect(await settledTotal(D, HOUR, plusHour(HOUR), 23)).toBe(23);
  }, 60_000);

  it('a month boundary does not double count the boundary hour', async () => {
    const E = org('e');
    const sep = lastHourOfPrevMonth;
    const oct = monthStart;
    const evs = [await seed(`req_${RUN_ID}_e_0`, E, 0, 7, sep), await seed(`req_${RUN_ID}_e_1`, E, 0, 9, oct)];
    expect((await fetch(`${OM}/api/v1/events`, { method: 'POST',
      headers: { 'content-type': 'application/cloudevents-batch+json' }, body: JSON.stringify(evs) })).status).toBe(204);
    // The half-open client-side filter is what makes these disjoint. The API
    // documents both bounds as inclusive, so summing the response unfiltered
    // would put the 00:00 event in both months.
    const prevMonth = await settledTotal(E, prevMonthStart, monthStart, 7);
    const thisMonth = await settledTotal(E, monthStart, nextMonthStart, 9);
    expect(prevMonth).toBe(7);
    expect(thisMonth).toBe(9);
    expect(prevMonth + thisMonth).toBe(16);
  }, 90_000);

  it('a late-arriving event lands in the hour it was consumed, not the hour it was sent', async () => {
    const F = org('f');
    const OLD = hoursAgo(24 * 20);
    const ev = await seed(`req_${RUN_ID}_f_0`, F, 0, 13, OLD);
    expect((await fetch(`${OM}/api/v1/events`, { method: 'POST',
      headers: { 'content-type': 'application/cloudevents+json' }, body: JSON.stringify(ev) })).status).toBe(204);
    expect(await settledTotal(F, OLD, plusHour(OLD), 13)).toBe(13);
  }, 60_000);

  it('accepts a batch but silently drops a value it cannot aggregate', async () => {
    // The reason reconciliation exists. A 204 is not evidence.
    const G = org('g');
    const HOUR = hoursAgo(26);
    const bad = { specversion: '1.0', id: `bad_${RUN_ID}`, source: `platinum/${ENV}`,
      type: 'platinum.usage.requests.v1', subject: exportSubject(ENV, G),
      time: HOUR, datacontenttype: 'application/json',
      data: { schema_version: 1, quantity: 'not-a-number', unit: 'request',
        environment: ENV, org_id: G, sandbox_id: 'sbx_1' } };
    const res = await fetch(`${OM}/api/v1/events`, { method: 'POST',
      headers: { 'content-type': 'application/cloudevents+json' }, body: JSON.stringify(bad) });
    expect(res.status).toBe(204);
    await Bun.sleep(3000);
    expect(await meterTotal(G, HOUR, plusHour(HOUR))).toBe(0);
    const look: any = await (await fetch(`${OM}/api/v1/events?id=bad_${RUN_ID}`)).json();
    expect(String(look?.[0]?.validationError ?? '')).toContain('parsed as float64');
  }, 60_000);

  it('a malformed event fails its whole batch and stores nothing from it', async () => {
    const H = org('h');
    const HOUR = hoursAgo(25);
    const good = await seed(`req_${RUN_ID}_h_0`, H, 0, 17, HOUR);
    const malformed = { specversion: '1.0', source: `platinum/${ENV}`,
      type: 'platinum.usage.requests.v1', subject: exportSubject(ENV, H) }; // no id
    const res = await fetch(`${OM}/api/v1/events`, { method: 'POST',
      headers: { 'content-type': 'application/cloudevents-batch+json' },
      body: JSON.stringify([good, malformed]) });
    expect(res.status).toBe(400);
    await Bun.sleep(2500);
    // The healthy event in that batch did NOT land. This is exactly why the
    // exporter bisects a rejected batch instead of quarantining all of it.
    expect(await meterTotal(H, HOUR, plusHour(HOUR))).toBe(0);
    // Resending it alone succeeds, which is what bisect does.
    expect((await fetch(`${OM}/api/v1/events`, { method: 'POST',
      headers: { 'content-type': 'application/cloudevents+json' }, body: JSON.stringify(good) })).status).toBe(204);
    expect(await settledTotal(H, HOUR, plusHour(HOUR), 17)).toBe(17);
  }, 90_000);
});
