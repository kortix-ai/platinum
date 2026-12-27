// Accumulator-only terminal SQL plan. The independent frozen research planner
// pins its payload against the ordinary JavaScript meter and segment planner.
import { sql, type SQL } from 'drizzle-orm';
export function terminalSQLPlan(input: SQL): SQL {
  return sql`${sql.raw(`
    WITH input AS (SELECT v FROM (SELECT `)}${input}::jsonb${sql.raw(` AS v) source WHERE v IS NOT NULL), p AS (
      SELECT v,
        trunc(extract(epoch FROM (v->>'compute')::timestamptz) * 1000)::bigint AS cb,
        trunc(extract(epoch FROM (v->>'storage')::timestamptz) * 1000)::bigint AS sb,
        (v->>'endMs')::bigint AS ending,
        CASE WHEN nullif(trim(both '"' FROM v->>'boundary'), '') IS NULL THEN NULL
          ELSE ceil(extract(epoch FROM trim(both '"' FROM v->>'boundary')::timestamptz) * 1000)::bigint END AS boundary,
        CASE WHEN (v->>'cap')::numeric <= 0 THEN 900 ELSE greatest(900, floor((v->>'cap')::numeric)) END AS cap,
        (v->'shape'->>'cpu')::numeric AS cpu, (v->'shape'->>'ramMb')::numeric AS ram,
        CASE WHEN (v->>'rootVolume')::boolean THEN 0 ELSE (v->'shape'->>'diskGb')::numeric END AS disk,
        (v->'prices'->>'cpu')::numeric AS cp, (v->'prices'->>'ram')::numeric AS rp, (v->'prices'->>'storage')::numeric AS sp,
        coalesce((v->'shape'->>'gpus')::numeric, 0) AS gpus,
        -- billingMeter.ts gpuPriceFor: the model's own price, else the default. NULL = not priced, or no GPU.
        CASE WHEN (v->'shape'->>'gpus')::numeric > 0 THEN nullif(coalesce(v->'prices'->'gpuHour'->>(v->'shape'->>'gpuModel'),
          v->'prices'->'gpuHour'->>'default')::numeric, 0) END AS gp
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
        greatest(0, ss * coalesce(disk,0)) AS sq,
        CASE WHEN gp IS NOT NULL THEN cs * gpus ELSE 0 END AS gq FROM seconds
    ), resources AS (
      SELECT *, 'compute' AS kind, cbase AS base, cs AS secs, cq AS cpu_qty, rq AS ram_qty, 0::numeric AS disk_qty,
        CASE WHEN gp IS NULL THEN cq*cp+rq*rp ELSE cq*cp+rq*rp+gq*gp/3600 END AS micros, cpu AS shape_cpu, ram AS shape_ram, NULL::numeric AS shape_disk,
        cp AS price_cpu, rp AS price_ram, NULL::numeric AS price_disk, gq AS gpu_qty, gp AS price_gpu FROM quantities
      UNION ALL
      SELECT *, 'storage', sbase, ss, 0, 0, sq, sq*sp/3600, NULL, NULL, disk, NULL, NULL, sp, 0, NULL FROM quantities
    ), previous AS (
      SELECT r.*, o.cur, (o.cur->>'settledThroughMs')::bigint AS settled,
        (cpu_qty+ram_qty+disk_qty+gpu_qty)>0 AND secs>0 AS billed,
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
            OR coalesce((cur->>'gpus')::numeric, 0) <> gpus
            OR (cur->>'gpuModel') IS DISTINCT FROM (CASE WHEN gpus > 0 THEN v->'shape'->>'gpuModel' END)
            OR (cur->>'gpuPriceMicros')::numeric IS DISTINCT FROM price_gpu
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
        ) || CASE WHEN kind='compute' AND gpus > 0 THEN jsonb_strip_nulls(jsonb_build_object(
          'gpus', gpus, 'gpuModel', v->'shape'->>'gpuModel', 'gpuPriceMicros', price_gpu)) ELSE '{}'::jsonb END
        ELSE NULL END AS opening FROM decision
    ) SELECT kind, secs::float8, base::float8, cpu_qty::float8 AS "cpuQty", ram_qty::float8 AS "ramQty", disk_qty::float8 AS "diskQty", micros::float8,
      CASE WHEN NOT billed THEN CASE WHEN cur IS NULL THEN 'none' ELSE 'close' END
        WHEN cur IS NULL THEN 'open' WHEN replace THEN 'replace' ELSE 'accumulate' END AS action,
      CASE WHEN billed AND (cur IS NULL OR replace) THEN
        CASE WHEN isolated THEN 'cap' WHEN crossing THEN 'cutover' ELSE NULL END ELSE NULL END AS "openReason",
      CASE WHEN billed AND (cur IS NULL OR replace) THEN (v->>'version')::int*2+CASE WHEN kind='storage' THEN 1 ELSE 0 END ELSE NULL END AS version,
      accumulation, closure, opening
      FROM payloads ORDER BY kind
  `)}`;
}
