// Awaited, independently atomic terminal settlement on DELETE's owned checkout.
// The tombstone transaction stores facts only when it admits the deletion. They
// survive only its successful COMMIT; a random per-attempt marker fences reuse.
import { sql, type SQL } from 'drizzle-orm';
import { cfgBool, cfgNumber, billingSinks, BILLING_CONFIG_LOCK, K } from './config';
import { liveFlags } from './billingGate';
import { ledgerDedupReady } from './billingGuard';
import { livePrices } from './billingFinalize';
import { terminalSQLPlan } from './billingTerminalSQLPlan';
import { BILLABLE_COMPUTE_STATES } from './sandboxState';
import { BUILDER_ORG_ID } from './seedBaker';
import { nudgeSettlementShipper } from './billingSettlementShip';
import { noteForgiven } from './billingSamplerCounters';

const facts = sql`nullif(current_setting('pt.delete_terminal_facts',true),'')::jsonb`;
const input = sql`nullif(current_setting('pt.delete_terminal_input',true),'')::jsonb`;
const plan = sql`coalesce(nullif(current_setting('pt.delete_terminal_plan',true),''),'[]')::jsonb`;
const actions = sql`jsonb_array_elements(${plan})`;
const msTime = (v: SQL) => sql`to_timestamp((${v})::double precision/1000)`;
// Every mutation asserts its affected count against its prebuilt plan. A trigger
// refusing a row must abort the WHOLE financial transaction, never just omit it.
const checked = (q: SQL, expected: SQL) => sql`WITH changed AS (${q})
  SELECT 1/CASE WHEN count(*)=${expected} THEN 1 ELSE 0 END AS checked FROM changed`;

/** Returns null for unsupported cached modes/readiness. Locked SQL generation
 * is still authoritative: a transition after this choice causes safe fallback. */
export async function deleteTailOptions() {
  if (billingSinks().mode !== 'accumulators') return null;
  const flags = liveFlags();
  const ready = !flags.enforced || await ledgerDedupReady();
  if (!ready) return null;
  const { gpuVersions = [], ...prices } = livePrices();
  // The latest GPU price change, one about to happen included: this batch may commit after it.
  const gpuPriceSinceMs = Math.max(0, ...gpuVersions.map((v) => v.fromMs).filter((ms) => ms <= Date.now() + 60_000));
  return { flags, prices, gpuPriceSinceMs, billStorage: cfgBool(K.BILL_STORAGE),
    cap: Math.max(0, Math.round(cfgNumber(K.MAX_ARREARS_SECS))) };
}

export function deleteTerminalTail(id: string, orgId: string, token: string,
  opts: NonNullable<Awaited<ReturnType<typeof deleteTailOptions>>>) {
  const guard = sql`current_setting('pt.committed_audit',true)=${token}`;
  const allowed = sql`${guard} AND current_setting('pt.delete_terminal_lock',true)='true'
    AND ${facts}->>'id'=${id} AND ${facts}->>'orgId'=${orgId}`;
  const allow = opts.flags.allowlist;
  const enforce = opts.flags.enforced && !(allow && allow.length && !allow.includes(orgId));
  const capture = sql`SELECT set_config('pt.delete_terminal_facts',
    CASE WHEN current_setting('pt.delete_admitted',true)=${id}
      AND nullif(current_setting('pt.delete_terminal_previous',true),'')::jsonb->>'attempt'=${token} THEN
      jsonb_build_object('id',${id}::text,'orgId',${orgId}::text,
        'sandbox',current_setting('pt.delete_terminal_previous',true)::jsonb)::text ELSE '' END,false)`;
  // Called in the tombstone's RETURNING expression; its CTE is the exact same
  // pretransition observation already returned to the handler, not an auth read.
  const previous = (row: SQL) => sql`set_config('pt.delete_terminal_previous',
    ((${row})||jsonb_build_object('attempt',${token}::text))::text,false)`;
  const generation = (key: string) => sql`trim(both '"' FROM trim(coalesce((SELECT value #>> '{}' FROM app_config WHERE key=${key}),'')))`;
  const resume = generation(K.BILLING_RESUME_AT), boundary = generation(K.COMPACT_READ_FROM);
  const state = sql`${facts}->'sandbox'->>'state'`;
  const pool = sql`coalesce(${facts}->'sandbox'->'metadata'->>'pool','')='true' OR ${orgId}=${BUILDER_ORG_ID}`;
  const compute = sql`NOT (${pool}) AND ${state} IN (${sql.join(BILLABLE_COMPUTE_STATES.map(s=>sql`${s}`),sql`,`)})`;
  const ending = sql`CASE WHEN ${pool} THEN 0 WHEN ${compute} OR ${state} IN ('stopped','archived')
    THEN trunc(extract(epoch FROM s.deleted_at)*1000)::bigint
    ELSE coalesce((${facts}->'sandbox'->>'stoppedAt')::bigint,0) END`;
  const observe = sql`SELECT set_config('pt.delete_terminal_input',coalesce((
    SELECT (jsonb_build_object(
      'compute',w.billed_through::text,'storage',coalesce(w.storage_billed_through,w.billed_through)::text,
      'version',w.open_ver+1,'computeUntil',(${compute})::boolean,'endMs',(${ending})::bigint,
      'shape',jsonb_build_object('sandboxId',s.id,'orgId',s.org_id,
        'userId',${facts}::jsonb->'sandbox'->'createdBy',
        'cpu',${facts}::jsonb->'sandbox'->'cpu','ramMb',${facts}::jsonb->'sandbox'->'ramMb','diskGb',${facts}::jsonb->'sandbox'->'diskGb',
        'gpus',s.gpus,'gpuModel',s.gpu_model),
      'open',coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'kind',g.bill_state,
        'cpu',g.cpu,'ramMb',g.ram_mb,'diskGb',g.disk_gb,'cpuPriceMicros',g.cpu_price_micros,
        'ramPriceMicros',g.ram_price_micros,'storagePriceMicros',g.storage_price_micros,
        'gpus',g.gpus,'gpuModel',g.gpu_model,'gpuPriceMicros',g.gpu_price_micros,'periodStartMs',trunc(extract(epoch FROM g.period_start)*1000),
        'settledThroughMs',trunc(extract(epoch FROM g.settled_through)*1000)))
        FROM billing_usage_segments g WHERE g.sandbox_id=w.sandbox_id AND g.ended_at IS NULL),'[]'::jsonb),
      'boundary',(${boundary})::text,'resumeMs',CASE WHEN ${resume}='' THEN NULL ELSE trunc(extract(epoch FROM ${resume}::timestamptz)*1000)::bigint END,
      'sinceMs',trunc(extract(epoch FROM CASE WHEN ${state}='archived'
        THEN (${facts}->'sandbox'->>'billableSince')::timestamptz ELSE s.billable_since END)*1000)::bigint,
      'rootVolume',EXISTS(SELECT 1 FROM volume_mounts m WHERE m.sandbox_id=s.id AND m.mount_path='/'),
      'billStorage',${opts.billStorage}::boolean,'cap',${opts.cap}::bigint,'prices',${JSON.stringify(opts.prices)}::jsonb,
      'enforced',${enforce}::boolean AND coalesce((SELECT metadata->>'internal' FROM bauth_organization WHERE id=${orgId}),'')<>'true',
      'billedTxt',w.billed_through::text,'storageTxt',coalesce(w.storage_billed_through,w.billed_through)::text))::text
    FROM sandbox_billing_watermark w JOIN sandboxes s ON s.id=w.sandbox_id AND s.org_id=${orgId}
    WHERE w.sandbox_id=${id} AND w.finalized_at IS NULL AND s.deleted_at IS NOT NULL AND ${allowed}
      AND ${generation(K.BILLING_WRITE_MODE)}='accumulators'
      -- Narrow fast-path parser. Unsupported spelling/calendars roll back this
      -- tail and use the ordinary Date.parse-based finalizer, never write zero.
      AND (${resume}='' OR ${resume} ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}T')
      AND ${state}<>'archived'
      -- One batch settles at one price. GPU time from before a price change is
      -- split by the ordinary finalizer (billingMeter.ts gpuPriceSpan).
      AND (s.gpus=0 OR NOT (${compute}) OR w.billed_through>=${msTime(sql`${opts.gpuPriceSinceMs}::bigint`)})
  ),''),true)`;
  const active = sql`${input} IS NOT NULL`;
  const selectActions = (key: string) => sql`SELECT a->${key} AS v FROM ${actions} a WHERE a->${key}<>'null'::jsonb`;
  const expected = (key: string) => sql`(SELECT count(*) FROM (${selectActions(key)}) x)`;
  const accumulate = sql`UPDATE billing_usage_segments g SET
    cpu_secs=g.cpu_secs+(v->>'cpuSecs')::bigint, ram_gib_secs=g.ram_gib_secs+(v->>'ramGibSecs')::bigint,
    storage_gib_secs=g.storage_gib_secs+(v->>'storageGibSecs')::bigint,
    accrued_micros=g.accrued_micros+(v->>'micros')::numeric,
    billed_secs=g.billed_secs+(v->>'secs')::bigint,settle_count=g.settle_count+1,
    settled_through=${msTime(sql`v->>'settledThroughMs'`)}
    FROM (${selectActions('accumulation')}) x WHERE g.id=v->>'id' AND g.ended_at IS NULL RETURNING g.id`;
  const close = sql`UPDATE billing_usage_segments g SET ended_at=g.settled_through,close_reason='delete'
    FROM (${selectActions('closure')}) x WHERE g.id=v->>'id' AND g.ended_at IS NULL RETURNING g.id`;
  const open = sql`INSERT INTO billing_usage_segments
    (id,sandbox_id,org_id,user_id,started_at,ended_at,period_start,bill_state,cpu,ram_mb,disk_gb,
     cpu_price_micros,ram_price_micros,storage_price_micros,cpu_secs,ram_gib_secs,storage_gib_secs,
     accrued_micros,billed_secs,settle_count,settled_through,close_reason,segment_version,gpus,gpu_model,gpu_price_micros)
    SELECT ${token}||'_'||(v->>'kind'),v->>'sandboxId',v->>'orgId',v->>'userId',
      ${msTime(sql`v->>'startedAtMs'`)},${msTime(sql`v->>'endedAtMs'`)},${msTime(sql`v->>'periodStartMs'`)},v->>'kind',
      (v->>'cpu')::int,(v->>'ramMb')::int,(v->>'diskGb')::int,
      (v->>'cpuPriceMicros')::bigint,(v->>'ramPriceMicros')::bigint,(v->>'storagePriceMicros')::bigint,
      (v->>'cpuSecs')::bigint,(v->>'ramGibSecs')::bigint,(v->>'storageGibSecs')::bigint,
      (v->>'micros')::numeric,(v->>'billedSecs')::bigint,1,${msTime(sql`v->>'settledThroughMs'`)},
      v->>'closeReason',(v->>'segmentVersion')::int,
      coalesce((v->>'gpus')::int,0),v->>'gpuModel',(v->>'gpuPriceMicros')::bigint FROM (${selectActions('opening')}) x RETURNING id`;
  const totals = sql`SELECT coalesce(sum((a->>'cpuQty')::numeric),0) AS cpu,
    coalesce(sum((a->>'ramQty')::numeric),0) AS ram,coalesce(sum((a->>'diskQty')::numeric),0) AS disk,
    coalesce(sum((a->>'micros')::float8),0) AS micros,
    max((a->>'secs')::bigint) FILTER(WHERE a->>'kind'='compute') AS cs,
    max((a->>'secs')::bigint) FILTER(WHERE a->>'kind'='storage') AS ss FROM ${actions} a`;
  const claim = sql`UPDATE sandbox_billing_watermark w SET
    billed_through=CASE WHEN t.cs>0 THEN greatest(w.billed_through,${msTime(sql`${input}->>'endMs'`)}) ELSE w.billed_through END,
    storage_billed_through=CASE WHEN t.ss>0 THEN greatest(coalesce(w.storage_billed_through,w.billed_through),${msTime(sql`${input}->>'endMs'`)}) ELSE coalesce(w.storage_billed_through,w.billed_through) END,
    org_id=coalesce(w.org_id,${orgId}),user_id=coalesce(w.user_id,${input}->'shape'->>'userId'),
    opened_at=coalesce(w.opened_at,now()),life_cpu_secs=w.life_cpu_secs+t.cpu,
    life_ram_gib_secs=w.life_ram_gib_secs+t.ram,life_storage_gib_secs=w.life_storage_gib_secs+t.disk,
    life_sample_count=w.life_sample_count+1,open_ver=w.open_ver+1,seg_writer_at=clock_timestamp(),finalized_at=now(),updated_at=now()
    FROM (${totals}) t WHERE w.sandbox_id=${id} AND ${active} AND w.finalized_at IS NULL
      AND w.open_ver=(${input}->>'version')::int-1 AND w.billed_through=(${input}->>'billedTxt')::timestamptz
      AND coalesce(w.storage_billed_through,w.billed_through)=(${input}->>'storageTxt')::timestamptz RETURNING w.sandbox_id,w.open_ver`;
  const key = sql`'flush:'||${id}||':'||(${input}->>'billedTxt')||'|'||(${input}->>'storageTxt')`;
  const outbox = sql`INSERT INTO billing_settlement_outbox
    (key,kind,target,org_id,user_id,sandbox_id,period_start,micros,settles,bump_debited,metadata)
    SELECT ${key}||CASE WHEN target='debit' THEN '' ELSE '#'||target END,'flush',target,${orgId},
      CASE WHEN target='user' THEN ${input}->'shape'->>'userId' ELSE NULL END,${id},
      date_trunc('month',${msTime(sql`${input}->>'endMs'`)} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
      floor(t.micros+0.5)::bigint,1,target='debit',jsonb_build_object('sandboxId',${id}::text,
        'computeSecs',t.cs,'storageSecs',t.ss,'terminal',true,'source','flush',
        'period',to_char(date_trunc('month',${msTime(sql`${input}->>'endMs'`)} AT TIME ZONE 'UTC'),'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    FROM (${totals}) t CROSS JOIN (VALUES('org'),('user'),('debit')) targets(target)
    WHERE ${active} AND floor(t.micros+0.5)>0
      AND (target<>'user' OR ${input}->'shape'->>'userId' IS NOT NULL)
      AND (target<>'debit' OR (${input}->>'enforced')::boolean)
    ON CONFLICT(key) DO NOTHING RETURNING key`;
  const queries: SQL[] = [sql`BEGIN`,
    sql`SELECT set_config('pt.delete_terminal_input','',true),set_config('pt.delete_terminal_plan','',true),
      set_config('pt.delete_terminal_lock',CASE WHEN ${guard} AND ${facts}->>'id'=${id}
        THEN pg_try_advisory_xact_lock_shared(hashtext(${BILLING_CONFIG_LOCK}))::text ELSE 'false' END,true)`,
    sql`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} AND ${allowed}
      AND ${generation(K.BILLING_WRITE_MODE)}='accumulators' FOR UPDATE`,
    observe,
    sql`SELECT set_config('pt.delete_terminal_plan',coalesce(jsonb_agg(p),'[]'::jsonb)::text,true) FROM (${terminalSQLPlan(input)}) p`,
    sql`WITH changed AS (${claim}) SELECT 1/CASE WHEN count(*)=CASE WHEN ${active} THEN 1 ELSE 0 END
      AND coalesce(bool_and(open_ver=(${input}->>'version')::int),NOT (${active})) THEN 1 ELSE 0 END AS checked FROM changed`,
    checked(accumulate,expected('accumulation')),checked(close,expected('closure')),checked(open,expected('opening')),
    sql`UPDATE billing_usage_segments SET ended_at=settled_through,close_reason='delete'
      WHERE sandbox_id=${id} AND ended_at IS NULL AND ${active}`,
    outbox,
    sql`SELECT 1/CASE WHEN (SELECT count(*) FROM billing_settlement_outbox o
      WHERE o.key IN (${key}||'#org',${key}||'#user',${key})
        AND o.sandbox_id=${id} AND o.org_id=${orgId}) =
      CASE WHEN ${active} AND (SELECT floor(t.micros+0.5) FROM (${totals}) t)>0
        THEN 1+CASE WHEN ${input}->'shape'->>'userId' IS NOT NULL THEN 1 ELSE 0 END
          +CASE WHEN (${input}->>'enforced')::boolean THEN 1 ELSE 0 END
        ELSE 0 END THEN 1 ELSE 0 END AS checked`,
    // Read the summary before COMMIT, consume it only after COMMIT has been
    // positively acknowledged. Failed/unsupported tails always use fallback.
    sql`SELECT ${input} AS input,coalesce((SELECT sum(greatest(0,
      floor(((${input}->>'endMs')::numeric-(a->>'base')::numeric)/1000)-(a->>'secs')::numeric))
      FROM ${actions} a WHERE a->>'kind'='storage' AND (${input}->>'billStorage')::boolean
        OR a->>'kind'='compute' AND (${input}->>'computeUntil')::boolean),0) AS forgiven`,
    sql`COMMIT`];
  return { capture, previous, queries,
    async finish(replies: PromiseSettledResult<any>[]) {
      if (replies.some(r=>r.status==='rejected')) return false;
      const last = replies.at(-1);
      if (last?.status!=='fulfilled' || last.value.command!=='COMMIT') return false;
      const summary = replies.at(-2);
      const row = summary?.status==='fulfilled' ? summary.value[0] : null;
      if (!row?.input) return false;
      if (Number(row.forgiven)>0) {
        noteForgiven(Number(row.forgiven));
        console.error(`[billing] WRITING OFF ${row.forgiven}s on terminal flush of ${id} (org=${orgId})`);
      }
      nudgeSettlementShipper();
      return true;
    } };
}
