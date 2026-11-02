// Volumes, scratch disks and worker storage reach GET /v1/billing/events.
//
// Before migration 0165 the volume meter wrote only daily receipts
// (volume_billing_usage) and the settlement outbox. The feed customers are
// told to re-bill from read billing_events alone, so every volume, scratch
// and worker-storage charge was missing from it. Now the meter writes one
// immutable event per resource per UTC day (shorter at a resize, a price
// change or the resource's end), in the transaction that settles it, and
// the feed serves them beside the sandbox charges.
//
// Run:
//   DATABASE_URL=... bun test src/volumeBillingEvents.int.test.ts
import { expect, beforeAll, afterAll, setSystemTime } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig, __resetPolicyForTest } from './config';

const ACTOR = 'volumeBillingEvents.int';
let pg: ReturnType<typeof postgres> | null = null;
const RUN = `${process.pid}_${Date.now().toString(36)}`;
let configSnapshot: Array<{ key: string; value: unknown; updated_by: string; updated_at: string }> = [];
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.BILL_VOLUMES, K.VOLUME_PRICE, K.ENFORCE_ORG_ALLOWLIST] as const;
const GIB = 1024n ** 3n;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const RATE = 1_000_000n; // $1 per GiB-hour
const ORGS: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  configSnapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at
                              FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}` as any;
  __resetPolicyForTest();
  await setConfig(K.BILLING_WRITE_MODE, 'events', ACTOR);
  await setConfig(K.BILL_VOLUMES, true, ACTOR);
  await setConfig(K.VOLUME_PRICE, Number(RATE), ACTOR);
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  for (const org of ORGS) {
    await pg`DELETE FROM volume_billing_events WHERE org_id = ${org}`;
    await pg`DELETE FROM billing_events WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_billing_interval_closes WHERE interval_id IN (SELECT id FROM volume_billing_intervals WHERE org_id = ${org})`;
    await pg`DELETE FROM volume_billing_usage WHERE org_id = ${org}`;
    await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${org}`;
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_scratch_disks WHERE org_id = ${org}`;
    await pg`DELETE FROM worker_storage_usage WHERE org_id = ${org}`;
    await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${org}`.catch(() => {});
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${org}`.catch(() => {});
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS as unknown as string[])}`;
  __resetPolicyForTest();
  for (const row of configSnapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

async function newOrg(): Promise<string> {
  const org = await makeOrg(pg!);
  await makeCreditAccount(pg!, org, 1_000_000_000_000);
  ORGS.push(org);
  return org;
}

async function atClock(at: number, fn: (t: any) => Promise<unknown>): Promise<void> {
  await pg!.begin(async (t) => {
    await t`SELECT set_config('platinum.billing_at', ${new Date(at).toISOString()}, true)`;
    await fn(t);
  });
}

/** Run passes at `now` until every interval of `org` is settled through it. */
async function settle(org: string, now: number): Promise<void> {
  const { sampleVolumeBilling } = await import('./volumeMetering');
  for (let i = 0; i < 80; i++) {
    const [r] = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals
                           WHERE org_id = ${org} AND settled_through < LEAST(COALESCE(ended_at, ${new Date(now).toISOString()}::timestamptz), ${new Date(now).toISOString()}::timestamptz)` as any[];
    if (r.n === 0) return;
    await sampleVolumeBilling({ now: new Date(now) });
  }
  throw new Error('intervals never settled');
}

async function epochAt(): Promise<number> {
  const [e] = await pg!`SELECT max(effective_at) AS at FROM volume_billing_config_epochs` as any[];
  return new Date(e.at).getTime();
}

/** The feed holds back events younger than two minutes: age this org's. */
async function age(org: string): Promise<void> {
  await pg!`UPDATE volume_billing_events SET ts = ts - interval '10 minutes' WHERE org_id = ${org}`;
}

/** Every page of the org's feed, through the real reader and its cursor. */
async function readFeed(org: string, opts: { eventType?: string; limit?: number } = {}): Promise<any[]> {
  const { listBillingEvents, decodeEventCursor } = await import('./billingEvents');
  const out: any[] = [];
  let after = null as ReturnType<typeof decodeEventCursor>;
  for (let i = 0; i < 100; i++) {
    const page = await listBillingEvents(org, { eventType: opts.eventType, limit: opts.limit ?? 500, after });
    out.push(...page.events);
    if (!page.next_cursor) return out;
    after = decodeEventCursor(page.next_cursor);
  }
  throw new Error('feed never ended');
}

dbTest('every settled volume day is one feed event, and the events add up to the receipts exactly', async () => {
  const org = await newOrg();
  const T0 = Math.ceil((await epochAt() + HOUR) / 1000) * 1000;
  // Day boundaries after T0.
  const D1 = (Math.floor(T0 / DAY) + 1) * DAY;
  const RESIZE = D1 + 5 * HOUR;
  const END = D1 + 10 * HOUR;
  const DELETE = D1 + 8 * HOUR;
  const keep = `vol_be_${RUN}_k`.slice(0, 40);
  const gone = `vol_be_${RUN}_g`.slice(0, 40);
  await atClock(T0, (t) => t`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes)
    VALUES (${keep}, ${org}, ${'keep-' + RUN}, 10, 'available', 'vol', 'vold', ${(2n * GIB).toString()}),
           (${gone}, ${org}, ${'gone-' + RUN}, 10, 'available', 'vol', 'vold', ${GIB.toString()})`);
  // Settle part of the way, then the resize and the delete land, then the rest:
  // several passes, as the 60 s loop runs them.
  await settle(org, T0 + 2 * HOUR);
  await settle(org, D1 + 3 * HOUR);
  await atClock(RESIZE, (t) => t`UPDATE volumes SET unique_bytes = ${(4n * GIB).toString()} WHERE id = ${keep}`);
  await atClock(DELETE, (t) => t`UPDATE volumes SET deleted_at = now(), state = 'deleted' WHERE id = ${gone}`);
  await settle(org, END);
  await age(org);

  const events = await readFeed(org, { eventType: 'volume.storage' });
  const rows = events.map((e) => ({ id: e.resource.id, from: Date.parse(e.resource.started_at), to: Date.parse(e.resource.ended_at), bytes: e.resource.bytes }));
  // keep: [T0, D1) at 2 GiB, [D1, RESIZE) at 2 GiB, then RESIZE onward at 4 GiB
  // (still open, so not in the feed yet). gone: [T0, D1), [D1, DELETE).
  expect(rows.filter((r) => r.id === keep).sort((a, b) => a.from - b.from)).toEqual([
    { id: keep, from: T0, to: D1, bytes: Number(2n * GIB) },
    { id: keep, from: D1, to: RESIZE, bytes: Number(2n * GIB) },
  ]);
  expect(rows.filter((r) => r.id === gone).sort((a, b) => a.from - b.from)).toEqual([
    { id: gone, from: T0, to: D1, bytes: Number(GIB) },
    { id: gone, from: D1, to: DELETE, bytes: Number(GIB) },
  ]);
  for (const e of events) {
    expect(e.event_type).toBe('volume.storage');
    expect(e.size_class).toBe('volume');
    expect(e.sandbox_id).toBeNull();
    expect(e.unit_price_micros).toBe(Number(RATE));
    expect(e.resource.kind).toBe('volume');
    expect(e.resource.name).toBe(e.resource.id === keep ? `keep-${RUN}` : `gone-${RUN}`);
    expect(e.id).toMatch(/^vbe_\d+_\d+$/);
    // GiB-hours and money are the exact byte-time of the span.
    const hours = (e.resource.bytes / Number(GIB)) * (Date.parse(e.resource.ended_at) - Date.parse(e.resource.started_at)) / HOUR;
    expect(Math.abs(e.quantity - hours)).toBeLessThan(1e-9);
    expect(Math.abs(e.amount_micros - hours * Number(RATE))).toBeLessThanOrEqual(1);
    expect(e.resource.debited_micros).toBe(e.amount_micros);
  }

  // Closed days add up to their receipts exactly: the first day of both, the
  // second day of the deleted one.
  const day1 = new Date(T0).toISOString().slice(0, 10);
  const day2 = new Date(D1).toISOString().slice(0, 10);
  const receipt = async (res: string, day: string) => Number((await pg!`SELECT amount_micros FROM volume_billing_usage
     WHERE org_id = ${org} AND resource_id = ${res} AND usage_day = ${day}` as any[])[0].amount_micros);
  const sum = (res: string, day: string) => events.filter((e) => e.resource.id === res && e.resource.started_at.startsWith(day))
    .reduce((a, e) => a + e.amount_micros, 0);
  expect(sum(keep, day1)).toBe(await receipt(keep, day1));
  expect(sum(gone, day1)).toBe(await receipt(gone, day1));
  expect(sum(gone, day2)).toBe(await receipt(gone, day2));

  // Settling again changes nothing in the feed: the events are immutable and
  // written once, with the receipts.
  await settle(org, END);
  await age(org);
  const again = await readFeed(org, { eventType: 'volume.storage' });
  expect(again.map((e) => e.id)).toEqual(events.map((e) => e.id));

  // The open interval flushes at the next day boundary.
  const D2 = D1 + DAY;
  await settle(org, D2 + HOUR);
  await age(org);
  const later = (await readFeed(org, { eventType: 'volume.storage' })).filter((e) => e.resource.id === keep);
  const last = later.find((e) => Date.parse(e.resource.started_at) === RESIZE)!;
  expect(Date.parse(last.resource.ended_at)).toBe(D2);
  expect(last.resource.bytes).toBe(Number(4n * GIB));
  expect(Number((await pg!`SELECT amount_micros FROM volume_billing_usage WHERE org_id = ${org} AND resource_id = ${keep} AND usage_day = ${day2}` as any[])[0].amount_micros))
    .toBe(later.filter((e) => e.resource.started_at.startsWith(day2)).reduce((a, e) => a + e.amount_micros, 0));
}, 120_000);

dbTest('the feed pages sandbox and volume charges as one stream, oldest first, on one cursor', async () => {
  const org = await newOrg();
  const T0 = Math.ceil((await epochAt() + HOUR) / 1000) * 1000;
  const vol = `vol_bf_${RUN}`.slice(0, 40);
  await atClock(T0, (t) => t`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes)
    VALUES (${vol}, ${org}, ${'feed-' + RUN}, 10, 'available', 'vol', 'vold', ${GIB.toString()})`);
  await settle(org, (Math.floor(T0 / DAY) + 1) * DAY + HOUR);
  await age(org);
  const [ve] = await pg!`SELECT id, ts FROM volume_billing_events WHERE org_id = ${org}` as any[];
  expect(ve).toBeTruthy();
  // One sandbox charge a second before the volume event, one a second after.
  for (const [n, off] of [[1, -1], [2, 1]] as const) {
    await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
              VALUES (${`bill_feed_${RUN}_${n}`}, ${org}, ${'sbx_feed_' + RUN}, 'sandbox.uptime', 'cpu', 60, 9,
                      ${new Date(new Date(ve.ts).getTime() + off * 1000).toISOString()}::timestamptz)`;
  }
  const one = await readFeed(org, { limit: 1 });
  expect(one.map((e) => e.id)).toEqual([`bill_feed_${RUN}_1`, ve.id, `bill_feed_${RUN}_2`]);
  expect(one[0].resource).toBeNull();
  // event_type filters each source.
  expect((await readFeed(org, { eventType: 'sandbox.uptime' })).map((e) => e.id)).toEqual([`bill_feed_${RUN}_1`, `bill_feed_${RUN}_2`]);
  expect((await readFeed(org, { eventType: 'volume.storage' })).map((e) => e.id)).toEqual([ve.id]);
}, 60_000);

dbTest('scratch disks and worker storage are billed and in the feed, each at its own configured rate', async () => {
  const org = await newOrg();
  await setConfig('billing.worker_storage_charge_enabled', true, ACTOR);
  await loadConfig();
  const T0 = Math.ceil((await epochAt() + HOUR) / 1000) * 1000;
  const D1 = (Math.floor(T0 / DAY) + 1) * DAY;
  const sbx = `sbx_bs_${RUN}`.slice(0, 40);
  const worker = `wk-${RUN}`.replace(/_/g, '-').toLowerCase().slice(0, 40);
  await atClock(T0, async (t) => {
    await t`INSERT INTO sandbox_scratch_disks (id, org_id, size_gb, state, allocated_bytes) VALUES (${sbx}, ${org}, 20, 'present', ${GIB.toString()})`;
    await t`INSERT INTO worker_storage_usage (id, org_id, worker, stored_bytes, objects, measured_at)
            VALUES (${`${org}/${worker}`}, ${org}, ${worker}, ${(3n * GIB).toString()}, 12, now())`;
  });
  await settle(org, D1 + HOUR);
  await age(org);
  const events = await readFeed(org);
  const scratch = events.filter((e) => e.size_class === 'scratch');
  const wk = events.filter((e) => e.size_class === 'worker_storage');
  expect(scratch.length).toBe(1);
  expect(wk.length).toBe(1);
  // Scratch: the registry default (no operator row), 36 µ$ per GiB-hour, PROPOSED.
  const { REGISTRY } = await import('./config');
  expect(scratch[0].unit_price_micros).toBe(Number(REGISTRY['pricing.scratch_gb_hour_micros']!.default));
  expect(scratch[0].sandbox_id).toBe(sbx);
  expect(scratch[0].resource).toMatchObject({ kind: 'scratch', id: sbx, bytes: Number(GIB) });
  // Worker storage: the volume rate.
  expect(wk[0].unit_price_micros).toBe(Number(RATE));
  expect(wk[0].resource).toMatchObject({ kind: 'worker_storage', id: `${org}/${worker}`, name: worker, bytes: Number(3n * GIB) });
  const hours = 3 * (D1 - T0) / HOUR;
  expect(Math.abs(wk[0].amount_micros - hours * Number(RATE))).toBeLessThanOrEqual(1);
  // And the money reached the receipts the spend readers sum.
  const [r] = await pg!`SELECT sum(amount_micros)::bigint AS m FROM volume_billing_usage WHERE org_id = ${org} AND resource_kind = 'worker_storage'` as any[];
  expect(Number(r.m)).toBeGreaterThanOrEqual(wk[0].amount_micros);
  // A folder that is gone stops billing.
  await atClock(D1 + 2 * HOUR, (t) => t`UPDATE worker_storage_usage SET gone_at = now() WHERE org_id = ${org}`);
  await settle(org, D1 + 5 * HOUR);
  const [open] = await pg!`SELECT count(*)::int AS n FROM volume_billing_intervals WHERE org_id = ${org} AND resource_kind = 'worker_storage'` as any[];
  expect(open.n).toBe(0);
  await pg!`DELETE FROM app_config WHERE key = 'billing.worker_storage_charge_enabled'`;
  await loadConfig();
}, 60_000);

dbTest('GET /v1/billing/events and /v1/billing/volume-usage serve the volume charges over HTTP', async () => {
  const org = await newOrg();
  // After the config epoch (one rate), and on the epoch's UTC day: /volume-usage
  // reads up to today (until_ms is capped at now), and the epoch is set to about
  // now in beforeAll. An hour after it falls on tomorrow from ~23:00 UTC, so the
  // test failed in that hour every day (CI 2026-11-01 23:05 and 23:20: no row
  // for the volume). Near midnight the gap is half the time that is left.
  const epoch = await epochAt();
  const T0 = Math.ceil((epoch + Math.min(HOUR, ((Math.floor(epoch / DAY) + 1) * DAY - epoch) / 2)) / 1000) * 1000;
  const vol = `vol_bh_${RUN}`.slice(0, 40);
  await atClock(T0, (t) => t`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes)
    VALUES (${vol}, ${org}, ${'http-' + RUN}, 10, 'available', 'vol', 'vold', ${GIB.toString()})`);
  await settle(org, (Math.floor(T0 / DAY) + 1) * DAY + HOUR);
  await age(org);
  const { Hono } = await import('hono');
  const { billingRoute } = await import('./api/billing');
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', { role: 'org', orgId: org, userId: 'usr_be', apiKeyId: 'key_be' }); await next(); });
  app.route('/v1/billing', billingRoute);
  const res = await app.request('/v1/billing/events?event_type=volume.storage&limit=500');
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.next_cursor).toBeNull();
  expect(body.events.length).toBe(1);
  expect(body.events[0]).toMatchObject({ event_type: 'volume.storage', size_class: 'volume', sandbox_id: null,
    resource: { kind: 'volume', id: vol, name: `http-${RUN}`, bytes: Number(GIB) } });
  // The receipts sit on the UTC day of T0, which is tomorrow's when this runs
  // in the hour before midnight UTC (T0 is an hour after the config epoch),
  // and the route's window ends at the real now. Read it as of a moment after
  // the settled day, as a customer does once that day has come.
  setSystemTime(new Date((Math.floor(T0 / DAY) + 1) * DAY + HOUR));
  let usage: any;
  try {
    usage = await (await app.request(`/v1/billing/volume-usage?since_ms=${T0 - DAY}`)).json();
  } finally {
    setSystemTime();
  }
  const row = usage.resources.find((r: any) => r.resource_id === vol);
  expect(row.metered_micros).toBeGreaterThanOrEqual(body.events[0].amount_micros);
  expect(row.mount_image_pins).toBeNull();
}, 60_000);

dbTest('worker storage is recorded at $0 until billing.worker_storage_charge_enabled is on, then charged at the volume rate', async () => {
  const { setConfig: set } = await import('./config');
  const org = await newOrg();
  const worker = `wc-${RUN}`.replace(/_/g, '-').toLowerCase().slice(0, 40);
  // Off (the shipped default): an epoch that names the key false, as an operator would leave it.
  await set('billing.worker_storage_charge_enabled', false, ACTOR);
  await loadConfig();
  const T0 = Math.ceil((await epochAt() + HOUR) / 1000) * 1000;
  const D1 = (Math.floor(T0 / DAY) + 1) * DAY;
  await atClock(T0, (t) => t`INSERT INTO worker_storage_usage (id, org_id, worker, stored_bytes, objects, measured_at)
          VALUES (${`${org}/${worker}`}, ${org}, ${worker}, ${(2n * GIB).toString()}, 3, now())`);
  await settle(org, D1 + HOUR);
  await age(org);
  const off = (await readFeed(org)).filter((e) => e.size_class === 'worker_storage');
  expect(off.length).toBe(1);
  expect(off[0].quantity).toBeGreaterThan(0);                 // measured and recorded
  expect(off[0]).toMatchObject({ unit_price_micros: 0, amount_micros: 0, resource: { debited_micros: 0 } });
  const [r0] = await pg!`SELECT COALESCE(sum(amount_micros), 0)::bigint AS m, COALESCE(sum(debited_micros), 0)::bigint AS d, sum(gib_hours)::float8 AS h
                           FROM volume_billing_usage WHERE org_id = ${org} AND resource_kind = 'worker_storage'` as any[];
  expect(Number(r0.m)).toBe(0);
  expect(Number(r0.d)).toBe(0);
  expect(Number(r0.h)).toBeGreaterThan(0);

  // On: charged from that moment, at the volume rate.
  await set('billing.worker_storage_charge_enabled', true, ACTOR);
  await loadConfig();
  const ON = await epochAt();
  await settle(org, Math.max(ON, D1 + HOUR) + DAY + HOUR);
  await age(org);
  const on = (await readFeed(org)).filter((e) => e.size_class === 'worker_storage' && e.unit_price_micros > 0);
  expect(on.length).toBeGreaterThan(0);
  expect(on.every((e) => e.unit_price_micros === Number(RATE) && e.amount_micros > 0)).toBe(true);
  await pg!`DELETE FROM app_config WHERE key = 'billing.worker_storage_charge_enabled'`;
  await loadConfig();
}, 60_000);
