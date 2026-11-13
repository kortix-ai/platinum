// Exercise the production writer against the ordinary finalizer, not merely
// the research SELECT. Only disposable fixtures; both prepared protocol modes.
import { beforeAll, afterAll, beforeEach, expect, spyOn } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY, isDisposableTestDatabaseUrl } from './test/integration';
import { db, url } from './db/client';
import { Hono } from 'hono';
import { sandboxesRoute } from './api/sandboxes';
import { flushAudit } from './audit';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { K, loadConfig, BILLING_CONFIG_LOCK } from './config';
import { prepareDeleteInterval } from './billingFinalize';
import { deleteTailOptions, deleteTerminalTail } from './billingDeleteTail';
import { pipelinedTransaction } from './db/pipeline';
import { withPreparedStatements } from './db/prepare';
import { periodStartMs } from './billingAccumulator';
let pg: ReturnType<typeof intPg>, org='', tpl='';
let saved:any[]=[];
const ids:string[]=[], orgs:string[]=[], keys=[K.BILLING_ENFORCED,K.BILL_STORAGE,K.BILLING_WRITE_MODE,K.COMPACT_READ_FROM,K.BILLING_RESUME_AT,K.MAX_ARREARS_SECS];
const end=new Date('2026-11-01T00:00:00Z'), base=new Date(end.getTime()-60_000);
const prices={cpu:7,ram:3,storage:11,requests:0};
async function configure(key:string,value:any) {
  await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${key},${pg.json(value)},'delete-tail-parity')
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`; await loadConfig();
}
beforeAll(async()=>{
  if(!DB_READY) return;
  if(!isDisposableTestDatabaseUrl(url)) throw new Error('terminal writer requires disposable PostgreSQL');
  pg=intPg(4);tpl=await makeTemplate(pg);
  saved=await pg`SELECT * FROM app_config WHERE key=ANY(${keys})`;
});
beforeEach(async()=>{
  if(!DB_READY)return;
  // Scope caching in the ordinary finalizer is intentionally per organization.
  // Never reuse its cached debit answer across different internal-org fixtures.
  org=await makeOrg(pg);orgs.push(org);
  await pg`DELETE FROM app_config WHERE key=ANY(${keys})`;
  for(const [k,v] of [[K.BILLING_ENFORCED,false],[K.BILL_STORAGE,true],[K.BILLING_WRITE_MODE,'accumulators'],
    [K.COMPACT_READ_FROM,new Date(0).toISOString()],[K.MAX_ARREARS_SECS,86400]] as const) await configure(k,v);
});
afterAll(async()=>{
  if(!pg)return;
  await flushAudit();
  await pg`DELETE FROM app_config WHERE key=ANY(${keys})`;
  for(const r of saved) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES(${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig();
  for(const table of ['billing_writer_fence_hits','billing_settlement_outbox','billing_usage_segments','billing_events','sandbox_billing_watermark','sandboxes'])
    await pg.unsafe(`DELETE FROM ${table} WHERE ${table==='sandboxes'?'id':'sandbox_id'}=ANY($1)`,[ids]);
  await pg`DELETE FROM templates WHERE id=${tpl}`;
  for(const id of orgs)await cleanupOrg(pg,id);
  await pg.end();
});
type Fixture={state?:string;open?:boolean;replace?:boolean;micro?:boolean;since?:boolean;cap?:boolean;zero?:boolean;user?:boolean;storageOff?:boolean;enforced?:boolean;internal?:boolean;resume?:boolean;pool?:boolean};
async function seed(f:Fixture={}) {
  const id=await makeSandbox(pg,{orgId:org,templateId:tpl},{state:f.state??'running',createdBy:f.user?'terminal-writer-user':null});ids.push(id);
  const anchor=f.cap?new Date(end.getTime()-100_000_000):base;
  await pg`UPDATE sandbox_billing_watermark SET billed_through=${anchor},storage_billed_through=${anchor},
    open_ver=7,life_cpu_secs=100,life_ram_gib_secs=200,life_storage_gib_secs=300,life_sample_count=4 WHERE sandbox_id=${id}`;
  if(f.micro) await pg`UPDATE sandbox_billing_watermark SET billed_through=billed_through+interval '943 microseconds',
    storage_billed_through=storage_billed_through+interval '999999 microseconds' WHERE sandbox_id=${id}`;
  if(f.pool) await pg`UPDATE sandboxes SET metadata=${pg.json({pool:true})} WHERE id=${id}`;
  if(f.since) await pg`UPDATE sandboxes SET billable_since=${new Date(base.getTime()+10_000)} WHERE id=${id}`;
  if(f.open) for(const kind of ['compute','storage']) {
    await pg`INSERT INTO billing_usage_segments(id,sandbox_id,org_id,user_id,started_at,settled_through,period_start,bill_state,
      cpu,ram_mb,disk_gb,cpu_price_micros,ram_price_micros,storage_price_micros,segment_version)
      VALUES(${`${id}_${kind}`},${id},${org},${f.user?'terminal-writer-user':null},${anchor},${anchor},
        ${new Date(periodStartMs(end.getTime()))},${kind},${kind==='compute'?(f.replace?2:1):null},${kind==='compute'?512:null},
        ${kind==='storage'?2:null},${kind==='compute'?7:null},${kind==='compute'?3:null},${kind==='storage'?11:null},${kind==='compute'?14:15})`;
  }
  return id;
}
async function settle(id:string,prepare:boolean, f:Fixture={}, extra:ReturnType<typeof sql>[] = []) {
  const options=await deleteTailOptions();expect(options).not.toBeNull();
  const token=crypto.randomUUID(), tail=deleteTerminalTail(id,org,token,{...options!,prices:f.zero?{...prices,cpu:0,ram:0,storage:0}:prices});
  const peer=postgres(url,{max:1}),conn=drizzle(withPreparedStatements(peer,prepare));
  let replies!:Promise<PromiseSettledResult<any>[]>;
  try {
    await pipelinedTransaction(conn,async tx=>{
      replies=tx.setCommitTail(token, [...tail.queries.slice(0,-1),...extra,tail.queries.at(-1)!]);
      await tx.send([sql`SELECT set_config('pt.delete_admitted',${id},true)`,
        sql`WITH prev AS MATERIALIZED(SELECT * FROM sandboxes WHERE id=${id})
          UPDATE sandboxes SET deleted_at=${end.toISOString()}::timestamptz,state='deleted' WHERE id=${id}
          RETURNING ${tail.previous(sql`(SELECT jsonb_build_object('state',state,'metadata',metadata,'cpu',cpu,'ramMb',ram_mb,
            'diskGb',disk_gb,'createdBy',created_by,'billableSince',billable_since) FROM prev)`)}`,
        tail.capture],{commit:true});
    });
    const results=await replies, success=await tail.finish(results);
    await peer.begin(async tx=>expect((await tx`SELECT 42 AS n`)[0].n).toBe(42));
    return {success,results};
  } finally {await peer.end({timeout:1});}
}
async function ordinary(id:string,f:Fixture) {
  const prep=prepareDeleteInterval(id,org);
  const [alive]=await pg`SELECT billable_since,false AS root_volume FROM sandboxes WHERE id=${id}`;
  try {
    await prep.ready;
    return await prep.finish({spec:{sandboxId:id,orgId:org,userId:f.user?'terminal-writer-user':null,cpu:1,ramMb:512,diskGb:2},
      endAt:end,computeUntil:f.state!=='stopped',terminal:true,shipLater:true,
      prices:f.zero?{...prices,cpu:0,ram:0,storage:0}:prices},[alive]);
  } finally {await prep.cancel();}
}
async function snapshot(id:string) {
  const [w]=await pg`SELECT billed_through,storage_billed_through,org_id,user_id,life_cpu_secs,life_ram_gib_secs,
    life_storage_gib_secs,life_sample_count,open_ver,finalized_at IS NOT NULL AS finalized FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
  const seg=await pg`SELECT started_at,ended_at,period_start,bill_state,cpu,ram_mb,disk_gb,cpu_price_micros,ram_price_micros,
    storage_price_micros,cpu_secs,ram_gib_secs,storage_gib_secs,accrued_micros,billed_secs,settle_count,settled_through,close_reason,segment_version
    FROM billing_usage_segments WHERE sandbox_id=${id} ORDER BY bill_state,segment_version`;
  const outbox=await pg`SELECT kind,target,org_id,user_id,period_start,micros,settles,bump_debited,metadata-'sandboxId' AS metadata
    FROM billing_settlement_outbox WHERE sandbox_id=${id} ORDER BY target`;
  return {w,seg:[...seg],outbox:[...outbox]};
}
const fixtures:[string,Fixture][]=[['ordinary',{}],['continuation',{open:true}],['replacement',{open:true,replace:true}],
  ['microsecond anchors',{open:true,micro:true}],['parked floor',{open:true,since:true}],['cap',{cap:true,open:true}],
  ['stopped',{state:'stopped',open:true}],['zero prices',{zero:true,open:true}],['user',{user:true,open:true}],['storage off',{storageOff:true,open:true}],['enforced',{enforced:true,user:true,open:true}],
  ['internal',{enforced:true,internal:true,open:true}],['resume epoch',{resume:true,open:true}]];
for(const prepare of [false,true]) {
  for(const [name,f] of fixtures) dbTest(`terminal writer matches ordinary ${name}, prepare=${prepare}`,async()=>{
    if(f.cap)await configure(K.MAX_ARREARS_SECS,900);
    if(f.storageOff)await configure(K.BILL_STORAGE,false);
    if(f.enforced)await configure(K.BILLING_ENFORCED,true);
    await pg`UPDATE bauth_organization SET metadata=${pg.json({internal:f.internal??false})} WHERE id=${org}`;
    if(f.resume)await configure(K.BILLING_RESUME_AT,new Date(base.getTime()+20_000).toISOString());
    const a=await seed(f),b=await seed(f);
    expect((await settle(a,prepare,f)).success).toBe(true);
    await ordinary(b,f);
    expect(await snapshot(a)).toEqual(await snapshot(b));
  });
  dbTest(`terminal writer rollback independent of deletion, prepare=${prepare}`,async()=>{
    const id=await seed({open:true}),before=await snapshot(id);
    const result=await settle(id,prepare,{},[sql`SELECT 1/0`]);expect(result.success).toBe(false);
    expect(await snapshot(id)).toEqual(before);
    expect((await pg`SELECT deleted_at FROM sandboxes WHERE id=${id}`)[0].deleted_at).not.toBeNull();
  });
  dbTest(`terminal writer generation refusal does not take watermark, prepare=${prepare}`,async()=>{
    const id=await seed(),before=await snapshot(id);
    await pg.begin(async tx=>{
      await tx`SELECT pg_advisory_xact_lock(hashtext(${BILLING_CONFIG_LOCK}))`;
      await tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE`;
      expect((await settle(id,prepare)).success).toBe(false);
    });
    expect(await snapshot(id)).toEqual(before);
  });
  for (const mode of ['disabled','events','dual','invalid-generation']) dbTest(`terminal writer refuses locked ${mode}, prepare=${prepare}`,async()=>{
    const id=await seed({open:true}),before=await snapshot(id);
    // Construct options from the old cache, but change the authoritative DB
    // generation before the tail begins. It must never finalize against it.
    await pg`UPDATE app_config SET value=${pg.json(mode)} WHERE key=${K.BILLING_WRITE_MODE}`;
    expect((await settle(id,prepare)).success).toBe(false);
    expect(await snapshot(id)).toEqual(before);
  });
  for (const table of ['sandbox_billing_watermark','billing_usage_segments','billing_settlement_outbox']) dbTest(`terminal writer ${table} refused write rolls back all money, prepare=${prepare}`,async()=>{
    const id=await seed({open:true}),before=await snapshot(id);
    const trigger=`terminal_refuse_${process.pid}`;
    try {
      await pg.unsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.sandbox_id='${id}' THEN RETURN NULL; END IF; RETURN NEW; END $$`);
      await pg.unsafe(`CREATE TRIGGER ${trigger} BEFORE ${table==='billing_settlement_outbox'?'INSERT':'UPDATE'} ON ${table}
        FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
      expect((await settle(id,prepare)).success).toBe(false);
      expect(await snapshot(id)).toEqual(before);
      expect((await pg`SELECT deleted_at FROM sandboxes WHERE id=${id}`)[0].deleted_at).not.toBeNull();
    } finally {
      await pg.unsafe(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
      await pg.unsafe(`DROP FUNCTION IF EXISTS ${trigger}()`);
    }
  });
  dbTest(`terminal writer sees predecessor watermark and boundary, prepare=${prepare}`,async()=>{
    const id=await seed({open:true});let release!:()=>void,taken!:()=>void;
    const wait=new Promise<void>(r=>release=r),ready=new Promise<void>(r=>taken=r);
    const owner=pg.begin(async tx=>{
      const [pid]=await tx`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT sandbox_id FROM sandbox_billing_watermark WHERE sandbox_id=${id} FOR UPDATE`;
      taken();await wait;
      await tx`UPDATE sandbox_billing_watermark SET billed_through=${new Date(base.getTime()+10_000)},
        storage_billed_through=${new Date(base.getTime()+10_000)},seg_writer_at=clock_timestamp() WHERE sandbox_id=${id}`;
      await tx`UPDATE app_config SET value=${tx.json(new Date(base.getTime()+30_000).toISOString())} WHERE key=${K.COMPACT_READ_FROM}`;
      return pid.pid;
    });
    await ready;const pending=settle(id,prepare);pending.catch(()=>{});
    try {
      let blocked=false;
      for(let i=0;i<200&&!blocked;i++) {
        const [r]=await pg`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock'
          AND query LIKE '%pt.delete_terminal_lock%FOR UPDATE%') AS blocked`;
        blocked=r.blocked;if(!blocked)await Bun.sleep(10);
      }
      expect(blocked).toBe(true);
    } finally {release();await owner;}
    expect((await pending).success).toBe(true);
    const after=await snapshot(id);expect(Number(after.w.life_cpu_secs)).toBe(150);
    expect(after.seg).toHaveLength(4);
    for(const g of after.seg.filter(g=>g.segment_version>=16))expect(g.close_reason).toBe('cutover');
  });
}

const app=new Hono();
app.use('*',async(c:any,next)=>{c.set('auth',{role:'org',orgId:org,scopes:['*']});await next();});
app.route('/v1/sandboxes',sandboxesRoute);
app.onError((e,c)=>c.json({error:String(e)},500));
for(const prepare of [false,true]) for(const phase of ['finance','commit','admission']) dbTest(`DELETE terminal route ${phase} refusal, prepare=${prepare}`,async()=>{
  const id=await seed({open:true}),before=await snapshot(id),trigger=`tail_route_${process.pid}`;
  const peer=postgres(url,{max:1}),conn=drizzle(withPreparedStatements(peer,prepare));
  const spy=spyOn(db,'transaction').mockImplementation(((fn:any)=>conn.transaction(fn)) as any);
  try {
    if(phase==='admission') {
      const child=await seed();await pg`UPDATE sandboxes SET parent_id=${id} WHERE id=${child}`;
    } else {
      const table=phase==='finance'?'sandbox_billing_watermark':'sandboxes';
      const key=phase==='finance'?'sandbox_id':'id';
      await pg.unsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.${key}='${id}' THEN RAISE EXCEPTION 'terminal route ${phase} rejected'; END IF; RETURN NEW; END $$`);
      await pg.unsafe(phase==='finance'?`CREATE TRIGGER ${trigger} BEFORE UPDATE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION ${trigger}()`:
        `CREATE CONSTRAINT TRIGGER ${trigger} AFTER UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    }
    const r=await app.request(`/v1/sandboxes/${id}`,{method:'DELETE'});
    expect(r.status,await r.clone().text()).toBe(phase==='finance'?200:phase==='commit'?500:409);
    expect(await snapshot(id)).toEqual(before);
    const [sbx]=await pg`SELECT deleted_at FROM sandboxes WHERE id=${id}`;
    expect(sbx.deleted_at!==null).toBe(phase==='finance');
    const [audit]=await pg`SELECT count(*)::int AS n FROM audit_events WHERE resource_id=${id} AND action='sandbox.delete'`;
    expect(audit.n).toBe(phase==='finance'?1:0);
    await peer.begin(async tx=>expect((await tx`SELECT 42 AS n`)[0].n).toBe(42));
  } finally {
    spy.mockRestore();await peer.end({timeout:1});
    const table=phase==='finance'?'sandbox_billing_watermark':'sandboxes';
    await pg.unsafe(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
    await pg.unsafe(`DROP FUNCTION IF EXISTS ${trigger}()`);
    await pg`UPDATE sandboxes SET parent_id=NULL WHERE parent_id=${id}`;
  }
},10000);
