// Research instrument only. No production caller, persistent function or writes.
// A future server-planned DELETE must first agree with the existing JS meter and
// segment planner. These SQL expressions are NOT authorization or settlement SQL:
// locks, fresh post-lock snapshots, CAS, outbox atomicity and rollback still need
// separate proofs before any implementation can consume such a plan.
import { afterAll, expect } from 'bun:test';
import { dbTest, intPg } from './test/integration';
import { buildRows, writerBoundaryMs, type Spec } from './billingFinalize';
import { boundedSecs, catchUpCapSecs, parkedFloorMs, settlementTruncated, type SamplePrices } from './billingMeter';
import { planSegments, settlementsFromRows, type OpenSegment } from './billingSegments';
import { periodStartMs } from './billingAccumulator';

const pg = intPg(1);
afterAll(() => pg.end());
const at = Date.parse('2026-10-31T23:59:00.000Z');
const prices: SamplePrices = { cpu: 7, ram: 3, storage: 11, requests: 0, archivedStorage: 2 };
const spec: Spec = { sandboxId: 'terminal-parity', orgId: 'terminal-parity-org', userId: null, cpu: 2, ramMb: 512, diskGb: 20 };
type Fixture = {
  name: string; compute: string; storage: string; endMs: number;
  computeUntil: boolean; billStorage: boolean; rootVolume: boolean;
  resumeMs: number | null; sinceMs: number | null; boundary: string | null;
  cap: number; shape: Spec; prices: SamplePrices; open: OpenSegment[]; version: number;
};
const base: Fixture = {
  name: 'ordinary', compute: new Date(at).toISOString(), storage: new Date(at).toISOString(), endMs: at + 60_000,
  computeUntil: true, billStorage: true, rootVolume: false, resumeMs: null, sinceMs: null,
  boundary: null, cap: 86_400, shape: spec, prices, open: [], version: 7,
};
function open(kind: 'compute' | 'storage', patch: Partial<OpenSegment> = {}): OpenSegment {
  return { id: `open-${kind}`, kind, cpu: kind === 'compute' ? spec.cpu : null,
    ramMb: kind === 'compute' ? spec.ramMb : null, diskGb: kind === 'storage' ? spec.diskGb : null,
    cpuPriceMicros: kind === 'compute' ? prices.cpu : null, ramPriceMicros: kind === 'compute' ? prices.ram : null,
    storagePriceMicros: kind === 'storage' ? prices.storage : null,
    periodStartMs: periodStartMs(base.endMs), settledThroughMs: at, ...patch };
}
const fixtures: Fixture[] = [
  base,
  { ...base, name: 'user attribution', shape: { ...spec, userId: 'terminal-user' } },
  { ...base, name: 'ordinary continuation', open: [open('compute'), open('storage')] },
  { ...base, name: 'compute ignores storage-only fields', open: [open('compute', { diskGb: 99, storagePriceMicros: 99 })] },
  { ...base, name: 'storage ignores compute-only fields', open: [open('storage', { cpu: 99, ramMb: 99, cpuPriceMicros: 99, ramPriceMicros: 99 })] },
  { ...base, name: 'compute resize', shape: { ...spec, cpu: 3, ramMb: 256 }, open: [open('compute'), open('storage')] },
  { ...base, name: 'storage resize', shape: { ...spec, diskGb: 31 }, open: [open('storage')] },
  { ...base, name: 'price change', prices: { ...prices, cpu: 13, storage: 17 }, open: [open('compute'), open('storage')] },
  { ...base, name: 'month boundary', open: [open('compute', { periodStartMs: periodStartMs(at) })] },
  { ...base, name: 'gap', open: [open('compute', { settledThroughMs: at - 1000 })] },
  { ...base, name: 'capped write-off', endMs: at + 100_000_000, cap: 900, open: [open('compute'), open('storage')] },
  { ...base, name: 'complete long catch-up', endMs: at + 960_000, open: [open('storage')] },
  { ...base, name: 'bound disabled retains legacy cap', endMs: at + 1_000_000, cap: 0 },
  { ...base, name: 'root volume excludes storage', rootVolume: true, open: [open('storage')] },
  { ...base, name: 'stopped storage only', computeUntil: false, open: [open('compute'), open('storage')] },
  { ...base, name: 'archived storage price and captured floor', computeUntil: false, sinceMs: at + 10_000,
    prices: { ...prices, storage: prices.archivedStorage! }, open: [open('compute'), open('storage')] },
  { ...base, name: 'pool or unknown end', endMs: 0, computeUntil: false, open: [open('compute'), open('storage')] },
  { ...base, name: 'storage disabled', billStorage: false, open: [open('storage')] },
  { ...base, name: 'resume floor', resumeMs: at + 30_000, open: [open('compute'), open('storage')] },
  { ...base, name: 'parked floor newer than resume', resumeMs: at + 10_000, sinceMs: at + 20_000 },
  { ...base, name: 'resume newer than parked floor', resumeMs: at + 20_000, sinceMs: at + 10_000 },
  { ...base, name: 'floor beyond end', sinceMs: base.endMs + 1000, open: [open('storage')] },
  { ...base, name: 'different resource anchors', storage: new Date(at - 20_000).toISOString() },
  { ...base, name: 'subsecond zero', endMs: at + 999, open: [open('compute'), open('storage')] },
  { ...base, name: 'ram rounds zero', endMs: at + 1000, shape: { ...spec, cpu: 0, ramMb: 256, diskGb: 0 } },
  { ...base, name: 'ram half rounds upward', endMs: at + 2000, shape: { ...spec, cpu: 0, ramMb: 256 } },
  { ...base, name: 'null shape', shape: { ...spec, cpu: null, ramMb: null, diskGb: null } },
  { ...base, name: 'zero prices still produce usage', prices: { ...prices, cpu: 0, ram: 0, storage: 0 } },
  { ...base, name: 'disk debit half rounds upward', endMs: at + 1000, computeUntil: false, shape: { ...spec, diskGb: 1800 }, prices: { ...prices, storage: 1 } },
  { ...base, name: 'low RAM and storage fractional debit', endMs: at + 3000, shape: { ...spec, cpu: 0, ramMb: 256, diskGb: 1 } },
  { ...base, name: 'microsecond anchors floor like driver', compute: '2026-10-31T23:59:00.000943Z', storage: '2026-10-31T23:59:00.999999Z' },
  { ...base, name: 'boundary inside settlement', boundary: new Date(at + 20_000).toISOString(), open: [open('storage')] },
  { ...base, name: 'boundary at end', boundary: new Date(base.endMs).toISOString(), open: [open('compute')] },
  { ...base, name: 'microsecond boundary above end', boundary: '2026-11-01T00:00:00.000001Z', open: [open('storage')] },
  { ...base, name: 'microsecond boundary below end', boundary: '2026-10-31T23:59:59.999999Z', open: [open('compute')] },
  { ...base, name: 'quoted boundary', boundary: JSON.stringify(new Date(at + 30_000).toISOString()) },
  { ...base, name: 'old segment across boundary', boundary: new Date(at).toISOString(), open: [open('storage', { settledThroughMs: at - 1 })] },
];

// A single read-only statement over bound JSON. Dates from watermarks are
// truncated to the JS millisecond grid; compact boundary rounds UP instead.
// Explicit resource fields keep SQL NULL distinct from zero for shape identity.
async function serverPlan(f: Fixture) {
  return pg`
    WITH input AS (SELECT ${pg.json(f as any)}::jsonb AS v), p AS (
      SELECT v,
        trunc(extract(epoch FROM (v->>'compute')::timestamptz) * 1000)::bigint AS cb,
        trunc(extract(epoch FROM (v->>'storage')::timestamptz) * 1000)::bigint AS sb,
        (v->>'endMs')::bigint AS ending,
        CASE WHEN nullif(trim(both '"' FROM v->>'boundary'), '') IS NULL THEN NULL
          ELSE ceil(extract(epoch FROM trim(both '"' FROM v->>'boundary')::timestamptz) * 1000)::bigint END AS boundary,
        CASE WHEN (v->>'cap')::numeric <= 0 THEN 900 ELSE greatest(900, floor((v->>'cap')::numeric)) END AS cap,
        (v->'shape'->>'cpu')::numeric AS cpu, (v->'shape'->>'ramMb')::numeric AS ram,
        CASE WHEN (v->>'rootVolume')::boolean THEN 0 ELSE (v->'shape'->>'diskGb')::numeric END AS disk,
        (v->'prices'->>'cpu')::numeric AS cp, (v->'prices'->>'ram')::numeric AS rp, (v->'prices'->>'storage')::numeric AS sp
      FROM input
    ), bases AS (
      SELECT *, greatest(cb, (v->>'resumeMs')::bigint, (v->>'sinceMs')::bigint) AS cbase,
        greatest(sb, (v->>'resumeMs')::bigint, (v->>'sinceMs')::bigint) AS sbase FROM p
    ), seconds AS (
      SELECT *, CASE WHEN (v->>'computeUntil')::boolean THEN least(cap, greatest(0, floor((ending-cbase)::numeric/1000))) ELSE 0 END AS cs,
        CASE WHEN (v->>'billStorage')::boolean THEN least(cap, greatest(0, floor((ending-sbase)::numeric/1000))) ELSE 0 END AS ss
      FROM bases
    ), quantities AS (
      SELECT *, greatest(0, cs * coalesce(cpu,0)) AS cq,
        greatest(0, floor(cs * coalesce(ram,0) / 1024 + 0.5)) AS rq,
        greatest(0, ss * coalesce(disk,0)) AS sq FROM seconds
    ), resources AS (
      SELECT *, 'compute' AS kind, cbase AS base, cs AS secs, cq AS cpu_qty, rq AS ram_qty, 0::numeric AS disk_qty,
        cq*cp+rq*rp AS micros, cpu AS shape_cpu, ram AS shape_ram, NULL::numeric AS shape_disk,
        cp AS price_cpu, rp AS price_ram, NULL::numeric AS price_disk FROM quantities
      UNION ALL
      SELECT *, 'storage', sbase, ss, 0, 0, sq, sq*sp/3600, NULL, NULL, disk, NULL, NULL, sp FROM quantities
    ), previous AS (
      SELECT r.*, o.cur, (o.cur->>'settledThroughMs')::bigint AS settled,
        (cpu_qty+ram_qty+disk_qty)>0 AND secs>0 AS billed,
        floor((ending-base)::numeric/1000)>secs AS truncated,
        (date_trunc('month', to_timestamp(ending::double precision/1000) AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS period
      FROM resources r LEFT JOIN LATERAL (
        SELECT x AS cur FROM jsonb_array_elements(r.v->'open') x WHERE x->>'kind'=r.kind LIMIT 1
      ) o ON true
    ), decision AS (
      SELECT *, billed AND (truncated OR ending-base-secs*1000>=1000) AS isolated,
        billed AND boundary IS NOT NULL AND base<boundary AND ending>=boundary AS crossing,
        cur IS NOT NULL AND (
          (boundary IS NOT NULL AND (settled>=boundary) IS DISTINCT FROM (ending>=boundary))
          OR settled<>base OR truncated OR ending-base-secs*1000>=1000
          OR (cur->>'periodStartMs')::bigint<>extract(epoch FROM period)*1000
          OR (kind='compute' AND (
            (cur->>'cpu')::numeric IS DISTINCT FROM shape_cpu OR (cur->>'ramMb')::numeric IS DISTINCT FROM shape_ram
            OR (cur->>'cpuPriceMicros')::numeric IS DISTINCT FROM price_cpu
            OR (cur->>'ramPriceMicros')::numeric IS DISTINCT FROM price_ram))
          OR (kind='storage' AND (
            (cur->>'diskGb')::numeric IS DISTINCT FROM shape_disk
            OR (cur->>'storagePriceMicros')::numeric IS DISTINCT FROM price_disk))
        ) AS replace FROM previous
    ), payloads AS (
      SELECT *,
        CASE WHEN billed AND cur IS NOT NULL AND NOT replace THEN jsonb_build_object(
          'id', cur->>'id', 'cpuSecs', cpu_qty, 'ramGibSecs', ram_qty, 'storageGibSecs', disk_qty,
          'micros', micros, 'secs', secs, 'settledThroughMs', ending) ELSE NULL END AS accumulation,
        CASE WHEN cur IS NOT NULL AND (NOT billed OR replace) THEN jsonb_build_object(
          'id', cur->>'id', 'endedAtMs', settled,
          -- finalizeOwnedInterval overrides every planned close to delete.
          'reason', 'delete') ELSE NULL END AS closure,
        CASE WHEN billed AND (cur IS NULL OR replace) THEN jsonb_build_object(
          'sandboxId', v->'shape'->>'sandboxId', 'orgId', v->'shape'->>'orgId', 'userId', v->'shape'->'userId',
          'kind', kind, 'startedAtMs', base, 'settledThroughMs', ending,
          'periodStartMs', extract(epoch FROM period)*1000,
          'endedAtMs', CASE WHEN isolated OR crossing THEN ending ELSE NULL END,
          'closeReason', CASE WHEN isolated THEN 'cap' WHEN crossing THEN 'cutover' ELSE NULL END,
          'cpu', shape_cpu, 'ramMb', shape_ram, 'diskGb', shape_disk,
          'cpuPriceMicros', price_cpu, 'ramPriceMicros', price_ram, 'storagePriceMicros', price_disk,
          'cpuSecs', cpu_qty, 'ramGibSecs', ram_qty, 'storageGibSecs', disk_qty, 'micros', micros,
          'billedSecs', secs, 'segmentVersion', (v->>'version')::int*2+CASE WHEN kind='storage' THEN 1 ELSE 0 END
        ) ELSE NULL END AS opening FROM decision
    ) SELECT kind, secs::float8, base::float8, cpu_qty::float8 AS "cpuQty", ram_qty::float8 AS "ramQty", disk_qty::float8 AS "diskQty", micros::float8,
      CASE WHEN NOT billed THEN CASE WHEN cur IS NULL THEN 'none' ELSE 'close' END
        WHEN cur IS NULL THEN 'open' WHEN replace THEN 'replace' ELSE 'accumulate' END AS action,
      CASE WHEN billed AND (cur IS NULL OR replace) THEN
        CASE WHEN isolated THEN 'cap' WHEN crossing THEN 'cutover' ELSE NULL END ELSE NULL END AS "openReason",
      CASE WHEN billed AND (cur IS NULL OR replace) THEN (v->>'version')::int*2+CASE WHEN kind='storage' THEN 1 ELSE 0 END ELSE NULL END AS version,
      accumulation, closure, opening
      FROM payloads ORDER BY kind
  `;
}
function clientPlan(f: Fixture) {
  const floor = parkedFloorMs(f.resumeMs, f.sinceMs);
  const cb = Math.max(Date.parse(f.compute), floor ?? -Infinity), sb = Math.max(Date.parse(f.storage), floor ?? -Infinity);
  const cs = f.computeUntil ? boundedSecs(cb, f.endMs, catchUpCapSecs(f.cap)) : 0;
  const ss = f.billStorage ? boundedSecs(sb, f.endMs, catchUpCapSecs(f.cap)) : 0;
  const shape = f.rootVolume ? { ...f.shape, diskGb: 0 } : f.shape;
  const rows = buildRows(shape, { computeSecs: cs, storageSecs: ss, prices: f.prices, computeToMs: f.endMs, storageToMs: f.endMs });
  const settlements = settlementsFromRows({ rows, computeFromMs: cb, computeSecs: cs, storageFromMs: sb, storageSecs: ss,
    toMs: f.endMs, computeTruncated: settlementTruncated(cb, f.endMs, cs), storageTruncated: settlementTruncated(sb, f.endMs, ss), shape, prices: f.prices });
  const plan = planSegments({ sandboxId: f.shape.sandboxId, orgId: f.shape.orgId, userId: f.shape.userId, open: f.open, settlements,
    billable: { compute: false, storage: false }, newOpenVer: f.version, boundaryMs: writerBoundaryMs(f.boundary) });
  for (const c of plan.close) c.reason = 'delete';
  return (['compute', 'storage'] as const).map(kind => {
    const cur = f.open.find(o => o.kind === kind), s = settlements.find(s => s.kind === kind);
    const opened = plan.open.find(o => o.kind === kind), accumulated = cur && plan.accumulate.some(a => a.id === cur.id);
    return { kind, secs: kind === 'compute' ? cs : ss, base: kind === 'compute' ? cb : sb,
      cpuQty: s?.cpuSecs ?? 0, ramQty: s?.ramGibSecs ?? 0, diskQty: s?.storageGibSecs ?? 0, micros: s?.micros ?? 0,
      action: accumulated ? 'accumulate' : opened ? cur ? 'replace' : 'open' : cur ? 'close' : 'none',
      openReason: opened?.closeReason ?? null, version: opened?.segmentVersion ?? null,
      accumulation: cur ? plan.accumulate.find(a => a.id === cur.id) ?? null : null,
      closure: cur ? plan.close.find(c => c.id === cur.id) ?? null : null, opening: opened ?? null };
  });
}
for (const f of fixtures) dbTest(`terminal SQL planning parity: ${f.name}`, async () => {
  const actual = [...await serverPlan(f)], expected = clientPlan(f);
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    // JS's IEEE money calculation and SQL numeric differ only below the eventual
    // integer debit rounding; compare the decision/quantity fields exactly.
    const withoutMoney = (r: any) => ({ ...r, micros: 0,
      accumulation: r.accumulation ? { ...r.accumulation, micros: 0 } : null,
      opening: r.opening ? { ...r.opening, micros: 0 } : null });
    expect(withoutMoney(actual[i])).toEqual(withoutMoney(expected[i]));
    for (const field of ['accumulation', 'opening'] as const) {
      if (expected[i][field]) expect(actual[i][field].micros).toBeCloseTo(expected[i][field]!.micros, 7);
    }
    expect(actual[i].micros).toBeCloseTo(expected[i].micros, 7);
    expect(Math.round(actual[i].micros)).toBe(Math.round(expected[i].micros));
  }
  // Outbox debits round the SUM once, not each resource independently.
  expect(Math.round(actual.reduce((sum, r) => sum + r.micros, 0)))
    .toBe(Math.round(expected.reduce((sum, r) => sum + r.micros, 0)));
});

dbTest('terminal SQL planning refuses an unreadable compact boundary', async () => {
  const f = { ...base, boundary: 'not a timestamp' };
  expect(() => clientPlan(f)).toThrow('unparseable compact-read boundary');
  let code = '';
  try { await serverPlan(f); } catch (e: any) { code = e.code; }
  expect(code).toBe('22007');
});
