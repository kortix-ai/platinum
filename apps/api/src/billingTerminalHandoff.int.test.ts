// Research only: joins the authorized COMMIT handoff to the read-only planner.
// No financial mutation, route hook, persistent function or production caller.
// Read-only transition-end/root/floor observation, still fixed test prices.
// Unsupported generations produce NULL or a failed read for future fallback;
// missing/finalized watermarks are NOT implementations of their write paths.
import { beforeAll, afterAll, beforeEach, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { DB_READY, dbTest, intPg, isDisposableTestDatabaseUrl } from './test/integration';
import { url } from './db/client';
import { pipelinedTransaction } from './db/pipeline';
import { withPreparedStatements } from './db/prepare';
import { terminalReadPlanSQL } from './test/terminalReadPlan';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { K, BILLING_CONFIG_LOCK } from './config';
import { isComputeState } from './billingFinalize';
import { BILLABLE_COMPUTE_STATES } from './sandboxState';
import { BUILDER_ORG_ID } from './seedBaker';

let admin: ReturnType<typeof intPg>, org = '', tpl = '';
let saved: any[] = [];
let volume = '';
const ids: string[] = [];
const keys = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM];
const ending = Date.parse('2026-11-01T00:00:00.000Z');
beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('research handoff requires disposable PostgreSQL');
  admin = intPg(4); org = await makeOrg(admin); tpl = await makeTemplate(admin);
  saved = await admin`SELECT * FROM app_config WHERE key=ANY(${keys})`;
  volume=`research_handoff_${process.pid}`;
  await admin`INSERT INTO volumes(id,org_id,name,type,driver,kind,state,size_gb,max_bytes,storage_config_fingerprint)
    VALUES(${volume},${org},${volume},'vol','vold','volume','available',1,1073741824,${'a'.repeat(64)})`;
});
beforeEach(async () => {
  if (!admin) return;
  await admin`DELETE FROM app_config WHERE key=ANY(${keys})`;
  await admin`INSERT INTO app_config(key,value,updated_by) VALUES (${K.BILLING_WRITE_MODE},'"accumulators"'::jsonb,'research-handoff')`;
});
afterAll(async () => {
  if (!admin) return;
  await admin`DELETE FROM app_config WHERE key=ANY(${keys})`;
  for (const r of saved) await admin`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES (${r.key},${admin.json(r.value)},${r.updated_by},${r.updated_at})`;
  await admin`DELETE FROM volume_mounts WHERE volume_id=${volume}`;
  await admin`DELETE FROM volume_billing_intervals WHERE org_id=${org}`;
  await admin`DELETE FROM volumes WHERE id=${volume}`;
  await admin`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=ANY(${ids})`;
  await admin`DELETE FROM sandboxes WHERE id=ANY(${ids})`;
  await admin`DELETE FROM templates WHERE id=${tpl}`;
  await cleanupOrg(admin, org); await admin.end();
});
async function seed() {
  const id = await makeSandbox(admin, { orgId: org, templateId: tpl }, { state: 'running' }); ids.push(id);
  await admin`UPDATE sandboxes SET cpu=1,ram_mb=512,disk_gb=2 WHERE id=${id}`;
  await admin`UPDATE sandbox_billing_watermark SET billed_through=${new Date(ending-60000)},
    storage_billed_through=${new Date(ending-60000)} WHERE sandbox_id=${id}`;
  return id;
}
function observedInput(id: string, token: string) {
  // Everything after FOR UPDATE is a distinct statement and gets a fresh
  // READ COMMITTED snapshot. This is NOT the eventual settlement writer.
  return sql`(SELECT jsonb_build_object(
    'compute',w.billed_through::text,'storage',coalesce(w.storage_billed_through,w.billed_through)::text,
    'version',w.open_ver,'open',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id',g.id,'kind',g.bill_state,'cpu',g.cpu,'ramMb',g.ram_mb,'diskGb',g.disk_gb,
      'cpuPriceMicros',g.cpu_price_micros,'ramPriceMicros',g.ram_price_micros,'storagePriceMicros',g.storage_price_micros,
      'periodStartMs',trunc(extract(epoch FROM g.period_start)*1000),
      'settledThroughMs',trunc(extract(epoch FROM g.settled_through)*1000)))
      FROM billing_usage_segments g WHERE g.sandbox_id=w.sandbox_id AND g.ended_at IS NULL),'[]'::jsonb),
    'boundary',(SELECT value #>> '{}' FROM app_config WHERE key=${K.COMPACT_READ_FROM}),
    'resumeMs',CASE WHEN coalesce((SELECT value #>> '{}' FROM app_config WHERE key=${K.BILLING_RESUME_AT}),'')='' THEN NULL
      ELSE trunc(extract(epoch FROM (SELECT trim(both '"' FROM value #>> '{}')::timestamptz
        FROM app_config WHERE key=${K.BILLING_RESUME_AT}))*1000)::bigint END,
    'sinceMs',trunc(extract(epoch FROM s.billable_since)*1000)::bigint,
    'rootVolume',EXISTS(SELECT 1 FROM volume_mounts m WHERE m.sandbox_id=w.sandbox_id AND m.mount_path='/')
  ) || current_setting('pt.research_terminal_facts',true)::jsonb
  FROM sandbox_billing_watermark w JOIN sandboxes s ON s.id=w.sandbox_id WHERE w.sandbox_id=${id} AND w.finalized_at IS NULL
    AND current_setting('pt.committed_audit',true)=${token}
    AND current_setting('pt.research_terminal_lock',true)='true'
    AND current_setting('pt.research_terminal_facts',true)<>''
    AND (SELECT value #>> '{}' FROM app_config WHERE key=${K.BILLING_WRITE_MODE})='accumulators'
    -- Narrow resume parser: invalid calendar dates still fail the read and
    -- MUST fall back. This is not production Date.parse compatibility.
    AND (NOT EXISTS (SELECT 1 FROM app_config WHERE key=${K.BILLING_RESUME_AT})
      OR (SELECT trim(both '"' FROM value #>> '{}') FROM app_config WHERE key=${K.BILLING_RESUME_AT})=''
      OR (SELECT trim(both '"' FROM value #>> '{}') FROM app_config WHERE key=${K.BILLING_RESUME_AT}) ~ '^20[0-9]{2}-[0-9]{2}-[0-9]{2}T')
    AND EXISTS (SELECT 1 FROM sandboxes WHERE id=${id} AND org_id=${org}))`;
}
async function run(db: any, id: string, opts: { refused?: boolean; bodyError?: boolean; tailError?: boolean; actualFacts?: boolean } = {}) {
  const token = crypto.randomUUID();
  let done!: Promise<PromiseSettledResult<any>[]>;
  let bodyError: any;
  try {
    await pipelinedTransaction(db, async tx => {
      const input = observedInput(id, token);
      const guard = sql`current_setting('pt.committed_audit',true)=${token}`;
      done = tx.setCommitTail(token, [sql`BEGIN`,
        // Try-generation lock precedes watermark. If refused, no row lock.
        sql`SELECT set_config('pt.research_terminal_lock',
          CASE WHEN ${guard} THEN pg_try_advisory_xact_lock_shared(hashtext(${BILLING_CONFIG_LOCK}))::text ELSE 'false' END,true)`,
        sql`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id}
          AND ${guard} AND current_setting('pt.research_terminal_lock',true)='true' FOR UPDATE`,
        // Capture actual post-lock input for inspection and classification.
        sql`SELECT ${input} AS input`, terminalReadPlanSQL(input),
        ...(opts.tailError ? [sql`SELECT 1/0`] : []), sql`COMMIT`]);
      await tx.send([
        // Session settings written INSIDE the durable unit persist only on its
        // COMMIT. Each attempt first clears prior facts on this checkout.
        sql`SELECT set_config('pt.research_terminal_facts','',false)`,
        sql`WITH prev AS MATERIALIZED (SELECT * FROM sandboxes WHERE id=${id} AND org_id=${org}),
          deleted AS (UPDATE sandboxes SET state='deleted',deleted_at=now() WHERE id=${id}
            AND org_id=${org} AND NOT ${!!opts.refused} RETURNING id,deleted_at)
          SELECT set_config('pt.research_terminal_facts',(jsonb_build_object(
            'shape',jsonb_build_object('sandboxId',p.id,'orgId',p.org_id,'userId',p.created_by,
              'cpu',p.cpu,'ramMb',p.ram_mb,'diskGb',p.disk_gb),
            'computeUntil',CASE WHEN ${!!opts.actualFacts}::boolean THEN p.state IN (${sql.join(BILLABLE_COMPUTE_STATES.map(state=>sql`${state}`),sql`,`)})
              AND coalesce(p.metadata->>'pool','')<>'true' AND p.org_id<>${BUILDER_ORG_ID}::text
              ELSE p.state IN (${sql.join(BILLABLE_COMPUTE_STATES.map(state=>sql`${state}`),sql`,`)}) END,
            'endMs',CASE WHEN NOT ${!!opts.actualFacts}::boolean THEN ${ending}::bigint
              WHEN coalesce(p.metadata->>'pool','')='true' OR p.org_id=${BUILDER_ORG_ID}::text THEN 0
              WHEN p.state IN (${sql.join(BILLABLE_COMPUTE_STATES.map(state=>sql`${state}`),sql`,`)}) OR p.state IN ('stopped','archived')
                THEN trunc(extract(epoch FROM d.deleted_at)*1000)::bigint
              ELSE coalesce(trunc(extract(epoch FROM p.stopped_at)*1000)::bigint,0) END,
            'billStorage',true,'cap',86400,
            'prices',jsonb_build_object('cpu',7,'ram',3,'storage',11))
            || CASE WHEN ${!!opts.actualFacts}::boolean THEN CASE WHEN p.state='archived'
              THEN jsonb_build_object('sinceMs',trunc(extract(epoch FROM p.billable_since)*1000)::bigint) ELSE '{}'::jsonb END
              ELSE jsonb_build_object('sinceMs',null,'rootVolume',false) END)::text,false)
          FROM prev p JOIN deleted d ON p.id=d.id`,
        ...(opts.bodyError ? [sql`SELECT 1/0`] : []),
      ], { commit: true });
    });
  } catch (e) { bodyError = e; }
  const replies = await done;
  const input = replies[3]?.status === 'fulfilled' ? replies[3].value[0]?.input : undefined;
  const plan = replies[4]?.status === 'fulfilled' ? [...replies[4].value] : [];
  return { bodyError, replies, input, plan };
}
async function fixture(prepare: boolean, fn: (db: any, peer: ReturnType<typeof postgres>) => Promise<void>) {
  const peer = postgres(url, { max: 1, prepare, onnotice() {} });
  try { await fn(drizzle(withPreparedStatements(peer,prepare)),peer); }
  finally { await peer.end({ timeout: 2 }); }
}
for (const prepare of [false,true]) {
  dbTest(`research terminal handoff: committed authorized facts plan behind lock, prepare=${prepare}`, async () => fixture(prepare, async db => {
    const id = await seed(), r = await run(db,id);
    expect(r.bodyError).toBeUndefined(); expect(r.replies.every(x=>x.status==='fulfilled')).toBe(true);
    expect(r.input.shape).toMatchObject({sandboxId:id,orgId:org,cpu:1,ramMb:512,diskGb:2});
    expect(r.input.computeUntil).toBe(true);
    expect(r.plan.map(p=>[p.kind,p.secs,p.cpuQty,p.ramQty,p.diskQty,p.action])).toEqual([
      ['compute',60,60,30,0,'open'],['storage',60,0,0,120,'open']]);
    // Read-only research leaves all financial state unclaimed.
    const [w] = await admin`SELECT finalized_at,life_sample_count FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
    expect(w.finalized_at).toBeNull(); expect(Number(w.life_sample_count)).toBe(0);
  }));
  for (const variant of ['refused','bodyError','tailError','missing','finalized','disabled','invalid','resume'] as const) {
    dbTest(`research terminal handoff: ${variant} isolation and reused checkout, prepare=${prepare}`, async () => fixture(prepare, async (db,peer) => {
      // Populate session settings first. A later attempt cannot consume them.
      await run(db,await seed());
      const id = await seed();
      if (variant==='missing') await admin`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
      if (variant==='finalized') await admin`UPDATE sandbox_billing_watermark SET finalized_at=now() WHERE sandbox_id=${id}`;
      if (variant==='disabled'||variant==='invalid') await admin`UPDATE app_config SET value=${admin.json(variant==='invalid'?'not-a-mode':'disabled')} WHERE key=${K.BILLING_WRITE_MODE}`;
      if (variant==='resume') await admin`INSERT INTO app_config(key,value,updated_by) VALUES (${K.BILLING_RESUME_AT},'"not-an-epoch"'::jsonb,'research-handoff')`;
      const r = await run(db,id,{[variant]:true});
      expect(!!r.bodyError).toBe(variant==='bodyError');
      if (variant==='bodyError') expect(r.bodyError.code).toBe('22012');
      if (variant==='tailError') {
        expect(r.replies.some(x=>x.status==='rejected')).toBe(true); expect(r.input).not.toBeNull();
      } else { expect(r.input).toBeNull(); expect(r.plan).toHaveLength(0); }
      const [s] = await admin`SELECT deleted_at FROM sandboxes WHERE id=${id}`;
      expect(s.deleted_at!==null).toBe(variant!=='bodyError'&&variant!=='refused');
      await peer.begin(async tx=>{ expect((await tx`SELECT 42 AS n`)[0].n).toBe(42); });
    }));
  }
  for(const state of ['running','stopping','starting','resizing','stopped','archived','failed-start'] as const) {
    dbTest(`research terminal handoff: actual ${state} end/floor semantics, prepare=${prepare}`,async()=>fixture(prepare,async db=>{
      const id=await seed();
      const stopped=new Date(Date.now()-25000);
      await admin`UPDATE sandboxes SET state=${state},stopped_at=${stopped},billable_since=now()-interval '20 seconds' WHERE id=${id}`;
      const [before]=await admin`SELECT * FROM sandboxes WHERE id=${id}`;
      const r=await run(db,id,{actualFacts:true});
      expect(r.bodyError).toBeUndefined();
      expect(r.replies.every(x=>x.status==='fulfilled')).toBe(true);
      expect(r.input.computeUntil).toBe(isComputeState(state));
      const [after]=await admin`SELECT deleted_at,billable_since FROM sandboxes WHERE id=${id}`;
      expect(r.input.endMs).toBe(isComputeState(state)||state==='stopped'||state==='archived'
        ? after.deleted_at.getTime():stopped.getTime());
      expect(r.input.sinceMs).toBe((state==='archived'?before.billable_since:after.billable_since)?.getTime()??null);
      expect(r.plan[0].secs>0).toBe(isComputeState(state));
    }));
  }
  for(const ended of [false,true]) dbTest(`research terminal handoff: root mount excludes disk even ended=${ended}, prepare=${prepare}`,async()=>fixture(prepare,async db=>{
    const id=await seed();
    await admin`INSERT INTO volume_mounts(id,volume_id,org_id,sandbox_id,mount_path,unmounted_at)
      VALUES(${`research_root_${id}`},${volume},${org},${id},'/',${ended?new Date():null})`;
    const r=await run(db,id,{actualFacts:true});
    expect(r.input.rootVolume).toBe(true); expect(r.plan[1].diskQty).toBe(0);
  }));
  dbTest(`research terminal handoff: pool closes without invented billable interval, prepare=${prepare}`,async()=>fixture(prepare,async db=>{
    const id=await seed(); await admin`UPDATE sandboxes SET metadata='{"pool":true}'::jsonb WHERE id=${id}`;
    const r=await run(db,id,{actualFacts:true});
    expect(r.input.endMs).toBe(0); expect(r.input.computeUntil).toBe(false);
    expect(r.plan.map(p=>p.secs)).toEqual([0,0]);
  }));
  for(const quoted of [false,true]) dbTest(`research terminal handoff: locked resume floor quoted=${quoted}, prepare=${prepare}`,async()=>fixture(prepare,async db=>{
    const id=await seed();
    const resume=new Date(ending-15000).toISOString();
    await admin`INSERT INTO app_config(key,value,updated_by) VALUES(${K.BILLING_RESUME_AT},${admin.json(quoted?JSON.stringify(resume):resume)},'research-handoff')`;
    const r=await run(db,id);
    expect(r.replies.every(x=>x.status==='fulfilled')).toBe(true);
    expect(r.input.resumeMs).toBe(ending-15000); expect(r.plan.map(p=>p.secs)).toEqual([15,15]);
  }));
  dbTest(`research terminal handoff: twenty queued attempts drain one checkout, prepare=${prepare}`, async () => fixture(prepare, async (db,peer) => {
    const fixtures=await Promise.all(Array.from({length:20},()=>seed()));
    const replies=await Promise.all(fixtures.map(id=>run(db,id)));
    for(let i=0;i<replies.length;i++) {
      expect(replies[i].bodyError).toBeUndefined();
      expect(replies[i].input.shape.sandboxId).toBe(fixtures[i]);
      expect(replies[i].replies.every(x=>x.status==='fulfilled')).toBe(true);
    }
    await peer.begin(async tx=>{ expect((await tx`SELECT 42 AS n`)[0].n).toBe(42); });
  }),15000);
  dbTest(`research terminal handoff: refused generation never takes watermark lock, prepare=${prepare}`, async () => fixture(prepare, async db => {
    const id=await seed();
    await admin.begin(async tx=>{
      await tx`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`;
      await tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE`;
      const r=await run(db,id); expect(r.input).toBeNull(); expect(r.bodyError).toBeUndefined();
    });
  }));
  dbTest(`research terminal handoff: plan uses post-wait watermark and boundary, prepare=${prepare}`, async () => fixture(prepare, async db => {
    const id=await seed();
    let release!:()=>void, ready!:()=>void;
    const hold=new Promise<void>(r=>{release=r}), taken=new Promise<void>(r=>{ready=r});
    const writer=admin.begin(async tx=>{
      await tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE`;
      ready(); await hold;
      await tx`UPDATE sandbox_billing_watermark SET billed_through=${new Date(ending-40000)},
        storage_billed_through=${new Date(ending-40000)},seg_writer_at=clock_timestamp() WHERE sandbox_id=${id}`;
      await tx`INSERT INTO app_config(key,value,updated_by) VALUES (${K.COMPACT_READ_FROM},${tx.json(new Date(ending-20000).toISOString())},'research-handoff')`;
    });
    await taken;
    const pending=run(db,id); pending.catch(()=>{});
    try {
      let blocked=false;
      for(let i=0;i<200&&!blocked;i++) {
        // Query text contains placeholders, not the bound sandbox id.
        const [s]=await admin`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock'
          AND query LIKE '%sandbox_billing_watermark%FOR UPDATE%') AS blocked`;
        blocked=s.blocked;
        if(!blocked) await Bun.sleep(10);
      }
      expect(blocked).toBe(true);
    } finally { release(); await writer; }
    const r=await pending;
    expect(r.plan.map(p=>[p.secs,p.openReason])).toEqual([[40,'cutover'],[40,'cutover']]);
  }),15000);
}
