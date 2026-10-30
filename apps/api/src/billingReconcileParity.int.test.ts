// The rows-vs-segments parity reads only what its inner join can return.
//
// reconcileSegments used to aggregate every segment ever written (first_seg) and
// every segment in the window (seg) before joining them to the raw side; on prod
// that was 6 GB and the sentinel's summary hit the statement timeout every run.
// It now reads segments only for the sandboxes and (org, period) pairs the raw
// side has. The answer must be exactly what the unrestricted statement gave, so
// this runs the previous statement verbatim next to the new one on a fixture
// that has every shape the restriction could get wrong: a
// pair in drift, segments with no raw twin, raw rows with no segment, a raw row
// from before the sandbox's first segment, and a first segment older than the
// window.
import { expect, beforeAll, afterAll } from 'bun:test';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { reconcileSegments } from './billingReconcile';
import { usageMicros } from './usageSource';
import { db } from './db/client';
import { makeOrg, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let A = '';
let B = '';
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const SBX: string[] = [];
const sbx = (t: string) => { const id = `sbx_par_${RUN}_${t}`; SBX.push(id); return id; };

const monthStart = (back: number) => {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1));
};

async function seg(id: string, org: string, sandboxId: string, start: Date, secs: number, cpu: number, micros: number) {
  const end = new Date(start.getTime() + secs * 1000);
  const period = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  await pg!`INSERT INTO billing_usage_segments
      (id, sandbox_id, org_id, started_at, ended_at, bill_state, cpu_price_micros, ram_price_micros,
       storage_price_micros, cpu_secs, ram_gib_secs, storage_gib_secs, accrued_micros, billed_secs,
       close_reason, segment_version, period_start, settled_through, settle_count)
    VALUES (${`${id}_${RUN}`}, ${sandboxId}, ${org}, ${start}, ${end}, 'compute', 10, 3, 72,
            ${cpu}, 0, 0, ${micros}, ${secs}, 'stop', ${Math.floor(Math.random() * 1e9)},
            ${period}, ${end}, 1)`;
}

async function raw(id: string, org: string, sandboxId: string, ts: Date, cpu: number) {
  await pg!`INSERT INTO billing_events (id, org_id, sandbox_id, event_type, size_class, quantity, unit_price_micros, ts)
    VALUES (${`${id}_${RUN}`}, ${org}, ${sandboxId}, 'sandbox.uptime', 'cpu', ${cpu}, 10, ${ts})`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  A = await makeOrg(pg);
  B = await makeOrg(pg);
  const m0 = monthStart(0), m1 = monthStart(1), m3 = monthStart(3);
  const at = (base: Date, mins: number) => new Date(base.getTime() + mins * 60_000);

  // In parity, current month.
  const s1 = sbx('parity');
  await seg('g1', A, s1, at(m0, 10), 600, 600, 6000);
  await raw('r1', A, s1, at(m0, 20), 600);
  // Drift, previous month; its first segment is older than the window.
  const s2 = sbx('drift');
  await seg('g2old', A, s2, at(m3, 5), 600, 600, 6000);
  await seg('g2', A, s2, at(m1, 10), 600, 600, 6000);
  await raw('r2', A, s2, at(m1, 20), 540);
  // A raw row from before this sandbox's first segment: excluded on both sides.
  const s3 = sbx('predual');
  await raw('r3pre', A, s3, at(m0, 1), 999);
  await seg('g3', A, s3, at(m0, 30), 600, 600, 6000);
  await raw('r3', A, s3, at(m0, 40), 600);
  // Raw rows with no segment at all, and segments with no raw twin.
  await raw('r4', A, sbx('rawonly'), at(m0, 50), 60);
  await seg('g5', A, sbx('segonly'), at(m0, 60), 600, 600, 6000);
  // An org with segments and no raw rows: no pair, on either side.
  await seg('g6', B, sbx('borg'), at(m0, 70), 600, 600, 6000);
  // Org B also drifts in the current month, so the unscoped call has two orgs.
  const s7 = sbx('bdrift');
  await seg('g7', B, s7, at(m0, 80), 600, 600, 6000);
  await raw('r7', B, s7, at(m0, 90), 300);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM billing_events WHERE sandbox_id = ANY(${SBX})`;
  await pg`DELETE FROM billing_usage_segments WHERE sandbox_id = ANY(${SBX})`;
  await cleanupOrg(pg, A);
  await cleanupOrg(pg, B);
  await pg.end();
});

/** The statement before the restriction, verbatim. */
async function previousParityRows(periods: number, limit: number, orgId?: string): Promise<any[]> {
  const orgScope = orgId ? sql` AND org_id = ${orgId}::text` : sql``;
  const orgScopeBe = orgId ? sql` AND be.org_id = ${orgId}::text` : sql``;
  return await db.execute(sql`
    WITH first_seg AS (
      SELECT sandbox_id, min(started_at) AS t0 FROM billing_usage_segments GROUP BY 1
    ),
    win AS (
      SELECT (date_trunc('month', now() AT TIME ZONE 'UTC')
              - ${sql.raw(String(periods - 1))} * interval '1 month') AT TIME ZONE 'UTC' AS t
    ),
    seg AS (
      SELECT org_id, period_start,
             sum(cpu_secs)::numeric cpu, sum(ram_gib_secs)::numeric ram,
             sum(storage_gib_secs)::numeric sto, sum(accrued_micros)::numeric micros
        FROM billing_usage_segments, win w
       WHERE period_start >= w.t${orgScope}
       GROUP BY 1, 2
    ),
    raw AS (
      SELECT be.org_id,
             (date_trunc('month', be.ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS period_start,
             COALESCE(sum(be.quantity) FILTER (WHERE be.size_class = 'cpu'), 0)::numeric cpu,
             COALESCE(sum(be.quantity) FILTER (WHERE be.size_class = 'ram_gib'), 0)::numeric ram,
             COALESCE(sum(be.quantity) FILTER (WHERE be.size_class = 'storage'), 0)::numeric sto,
             COALESCE(sum(${usageMicros('be')}), 0)::numeric micros
        FROM billing_events be
        JOIN first_seg f ON f.sandbox_id = be.sandbox_id
        CROSS JOIN win w
       WHERE be.event_type = 'sandbox.uptime'
         AND be.ts > f.t0
         AND be.ts >= w.t${orgScopeBe}
       GROUP BY 1, 2
    )
    SELECT seg.org_id, seg.period_start::text AS period_start,
           seg.cpu seg_cpu, raw.cpu raw_cpu, seg.ram seg_ram, raw.ram raw_ram,
           seg.sto seg_sto, raw.sto raw_sto,
           seg.micros seg_micros, raw.micros raw_micros
      FROM seg JOIN raw ON raw.org_id = seg.org_id AND raw.period_start = seg.period_start
     ORDER BY seg.period_start DESC, seg.org_id
     LIMIT ${limit}`) as any[];
}

/** reconcileSegments' findings, derived from rows the way it derives them. */
function findingsOf(rows: any[]) {
  const out: any[] = [];
  for (const r of rows) {
    const q: string[] = [];
    for (const [name, a, b] of [['cpu_secs', r.seg_cpu, r.raw_cpu], ['ram_gib_secs', r.seg_ram, r.raw_ram],
                                ['storage_gib_secs', r.seg_sto, r.raw_sto]] as const) {
      if (Number(a) !== Number(b)) q.push(`${name} segments=${a} rows=${b}`);
    }
    if (q.length) out.push({ orgId: r.org_id, periodStart: r.period_start, kind: 'quantity_drift', detail: q.join('; ') });
    const segM = Number(r.seg_micros), rawM = Number(r.raw_micros);
    if (Math.abs(segM - rawM) > 1e-6) {
      out.push({ orgId: r.org_id, periodStart: r.period_start, kind: 'money_drift', detail: `accrued_micros segments=${segM} rows=${rawM}` });
    }
  }
  return out;
}

dbTest('the restricted parity returns exactly what the unrestricted statement did', async () => {
  for (const orgId of [A, B, undefined]) {
    for (const periods of [1, 2, 4]) {
      const before = await previousParityRows(periods, 1000, orgId);
      const after = await reconcileSegments(db as any, { orgId, sincePeriods: periods, limit: 1000 });
      expect(after.checked, `checked, org=${orgId ?? 'all'} periods=${periods}`).toBe(before.length);
      expect(after.findings, `findings, org=${orgId ?? 'all'} periods=${periods}`).toEqual(findingsOf(before));
    }
  }
  // The fixture is not vacuous. A has two pairs: the current month counts the
  // segment-only sandbox's seconds against the pair (so it drifts), the
  // previous month drifts outright.
  const a = await reconcileSegments(db as any, { orgId: A, sincePeriods: 2 });
  expect(a.checked).toBe(2);
  expect(a.findings.map((f) => `${f.kind}`).sort()).toEqual(['money_drift', 'money_drift', 'quantity_drift', 'quantity_drift']);
  const b = await reconcileSegments(db as any, { orgId: B, sincePeriods: 2 });
  expect(b.checked).toBe(1);
});
