// Outage and recovery against the REAL stack, stopping and starting real
// containers. A fake can return a 500; only this can prove that a genuine
// aggregator outage leaves the backlog intact, quarantines nothing, and
// converges to the exact total once the aggregator comes back.
//
// Skipped unless PT_USAGE_EXPORT_URL and PT_OM_RIG_SSH are both set.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { buildUsageEvent, exportSubject } from './contract';
import { exportTick, type ExporterDeps } from './exporter';

const OM = process.env.PT_USAGE_EXPORT_URL || '';
const RIG = process.env.PT_OM_RIG_SSH || '';
const DB = process.env.DATABASE_URL || '';
const RUN = !!OM && !!RIG && !!DB;
const it = RUN ? test : test.skip;

const ENV = 'outagetest';
const ID = Math.random().toString(36).slice(2, 8);
const ORG = `org_out_${ID}`;
const HOUR = new Date(Math.floor(Date.now() / 3600_000) * 3600_000 - 4 * 3600_000).toISOString();
const N = 120;

let pg: ReturnType<typeof postgres>;
let deps: ExporterDeps;

function rig(cmd: string) {
  return Bun.spawnSync(['ssh', '-i', `${process.env.HOME}/.ssh/id_ed25519`, '-o', 'BatchMode=yes', RIG, cmd]);
}
// The rig's directory is not fixed: it lives wherever the checkout under test
// was placed, and hardcoding one path silently pointed this file at a DIFFERENT
// compose file than the one it is meant to be exercising -- same project name,
// so `stop` and `start` still appeared to work.
const RIG_DIR = process.env.PT_OM_RIG_DIR || '/opt/pt-om-rig';
const compose = (args: string) => rig(`cd ${RIG_DIR} && docker compose -p ptom-shadow ${args}`);

async function seed(n: number) {
  for (let i = 0; i < n; i++) {
    const ev = buildUsageEvent({ meter: 'requests', orgId: ORG, sandboxId: 'sbx', userId: null,
      usageTs: HOUR, quantity: 1, settlementRef: `req_out_${ID}_${i}`, settlementFrom: 0,
      settlementTo: 1, environment: ENV });
    await pg`INSERT INTO billing_usage_outbox (id, schema_version, meter, org_id, sandbox_id, user_id,
        usage_ts, quantity, unit, settlement_ref, settlement_from, settlement_to, payload)
      VALUES (${ev.id}, 1, 'requests', ${ORG}, 'sbx', NULL, ${HOUR}::timestamptz, 1, 'request',
        ${`req_out_${ID}_${i}`}, 0, 1, ${JSON.stringify(ev)}::jsonb)`;
  }
}
const counts = async () => (await pg`SELECT state, count(*)::int n FROM billing_usage_outbox
  WHERE org_id = ${ORG} GROUP BY state`).reduce((a: any, r: any) => (a[r.state] = r.n, a), {} as any);

async function meterTotal(): Promise<number> {
  const u = new URL(`${OM}/api/v1/meters/platinum_requests_v1/query`);
  u.searchParams.set('from', HOUR);
  u.searchParams.set('to', new Date(new Date(HOUR).getTime() + 3600_000).toISOString());
  u.searchParams.set('windowSize', 'HOUR'); u.searchParams.set('windowTimeZone', 'UTC');
  u.searchParams.set('subject', exportSubject(ENV, ORG));
  const r = await fetch(u.toString()); if (!r.ok) return -1;
  const b: any = await r.json();
  return (b.data ?? []).reduce((a: number, d: any) => a + Number(d.value), 0);
}

beforeAll(async () => {
  if (!RUN) return;
  pg = postgres(DB, { max: 3, onnotice() {} });
  const ddb = drizzle(pg);
  // Delivery must be on for exportTick to do anything.
  await pg`INSERT INTO app_config (key, value) VALUES ('flags.usage_export_delivery_enabled','true'::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await pg`INSERT INTO app_config (key, value) VALUES ('limits.usage_export_batch_size','25'::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  const { loadConfig } = await import('../config');
  await loadConfig();
  deps = { db: { execute: (q: any) => ddb.execute(q) as any }, endpoint: () => OM, token: () => null,
    now: () => Date.now(), fetch, dedupWindowMs: () => 768 * 3600_000 };
});

afterAll(async () => {
  if (!RUN) return;
  compose('up -d --wait --wait-timeout 180');
  await pg`DELETE FROM billing_usage_outbox WHERE org_id = ${ORG}`;
  await pg`DELETE FROM app_config WHERE key IN ('flags.usage_export_delivery_enabled','limits.usage_export_batch_size')`;
  await pg.end();
});

describe('aggregator outage and recovery (real containers)', () => {
  it('a full outage defers every row, quarantines nothing, and converges exactly on recovery', async () => {
    await seed(N);
    // Only this tenant's rows are asserted on, but the exporter is deliberately
    // left free to work on whatever else is in the outbox.

    compose('stop openmeter');
    // Every tick during the outage is an unknown outcome, not a rejection.
    for (let i = 0; i < 6; i++) {
      const r = await exportTick(deps, `worker_out_${i}`);
      expect(r.quarantined).toBe(0);
      expect(r.delivered).toBe(0);
    }
    let c = await counts();
    expect(c.quarantined ?? 0).toBe(0);
    expect(c.delivered ?? 0).toBe(0);
    // Nothing was lost: the backlog is still the whole seed.
    expect((c.pending ?? 0) + (c.delivering ?? 0)).toBe(N);

    compose('start openmeter');
    compose('up -d --wait --wait-timeout 180');

    // The exporter applied backoff during the outage. The property under test
    // is that the backlog converges once the aggregator returns, not the shape
    // of the delay curve, so the wait is short-circuited each pass instead of
    // slept through.
    // Progress is measured from this tenant's own rows, not from the tick's
    // return value: the exporter claims fleet-wide by design, so a tick's
    // delivered count legitimately includes other tenants.
    let mine = 0;
    for (let i = 0; i < 60 && mine < N; i++) {
      await pg`UPDATE billing_usage_outbox SET available_at = now(),
                 lease_expires_at = now() - interval '1 minute'
               WHERE org_id = ${ORG} AND state <> 'delivered'`;
      const r = await exportTick(deps, 'worker_recover');
      mine = Number((await counts()).delivered ?? 0);
      if (r.delivered === 0) await Bun.sleep(500);
    }
    c = await counts();
    expect(c.delivered ?? 0).toBe(N);
    expect(c.quarantined ?? 0).toBe(0);

    // And the aggregator agrees on the quantity, which is the actual claim.
    let total = -1;
    for (let i = 0; i < 40; i++) { total = await meterTotal(); if (total === N) break; await Bun.sleep(500); }
    expect(total).toBe(N);
  }, 300_000);

  it('a sink outage still converges: ingest buffers in the log', async () => {
    const org2 = ORG + '_b';
    const ev = buildUsageEvent({ meter: 'requests', orgId: org2, sandboxId: 'sbx', userId: null,
      usageTs: HOUR, quantity: 42, settlementRef: `req_sink_${ID}`, settlementFrom: 0, settlementTo: 42,
      environment: ENV });
    compose('stop sink-worker');
    // Ingest still accepts while the sink is down: Kafka is the buffer.
    const res = await fetch(`${OM}/api/v1/events`, { method: 'POST',
      headers: { 'content-type': 'application/cloudevents+json' }, body: JSON.stringify(ev) });
    expect(res.status).toBe(204);
    compose('start sink-worker');
    compose('up -d --wait --wait-timeout 180');
    const u = new URL(`${OM}/api/v1/meters/platinum_requests_v1/query`);
    u.searchParams.set('from', HOUR);
    u.searchParams.set('to', new Date(new Date(HOUR).getTime() + 3600_000).toISOString());
    u.searchParams.set('windowSize', 'HOUR'); u.searchParams.set('subject', exportSubject(ENV, org2));
    let v = -1;
    for (let i = 0; i < 40; i++) {
      const r = await fetch(u.toString());
      if (r.ok) { const b: any = await r.json(); v = (b.data ?? []).reduce((a: number, d: any) => a + Number(d.value), 0); }
      if (v === 42) break; await Bun.sleep(500);
    }
    expect(v).toBe(42);
  }, 300_000);
});
