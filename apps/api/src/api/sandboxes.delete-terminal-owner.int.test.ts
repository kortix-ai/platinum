// Frozen pre-change regression for the proposed terminal-tail lever.
// Financial success, durable deletion, audit and pool drain must hold while
// removing the second, speculative billing owner (not just a source grep).
import { beforeAll, afterAll, expect, spyOn } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { db, url } from '../db/client';
import { sandboxesRoute } from './sandboxes';
import { dbTest, DB_READY, intPg, isDisposableTestDatabaseUrl } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { flushAudit } from '../audit';
import { K, loadConfig } from '../config';
import { withPreparedStatements } from '../db/prepare';
let pg: ReturnType<typeof intPg>, org='', tpl='';
let saved: any[]=[];
const ids: string[]=[], keys=[K.BILLING_ENFORCED,K.BILLING_WRITE_MODE,K.COMPACT_READ_FROM,K.BILLING_RESUME_AT];
const app=new Hono();
app.use('*',async(c:any,next)=>{ c.set('auth',{role:'org',orgId:org,scopes:['*']}); await next(); });
app.route('/v1/sandboxes',sandboxesRoute);
app.onError((e,c)=>c.json({error:String(e)},500));
beforeAll(async()=>{
  if(!DB_READY) return;
  if(!isDisposableTestDatabaseUrl(url)) throw new Error('terminal owner proof requires disposable PostgreSQL');
  pg=intPg(); org=await makeOrg(pg); tpl=await makeTemplate(pg);
  saved=await pg`SELECT * FROM app_config WHERE key=ANY(${keys})`;
  for(const [key,value] of [[K.BILLING_ENFORCED,false],[K.BILLING_WRITE_MODE,'accumulators'],
    [K.COMPACT_READ_FROM,new Date(0).toISOString()],[K.BILLING_RESUME_AT,'']] as const) {
    await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${key},${pg.json(value)},'terminal-owner-proof')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  }
  await loadConfig();
});
afterAll(async()=>{
  if(!pg) return;
  await flushAudit();
  await pg`DELETE FROM app_config WHERE key=ANY(${keys})`;
  for(const r of saved) await pg`INSERT INTO app_config(key,value,updated_by,updated_at)
    VALUES(${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;
  await loadConfig();
  for(const table of ['billing_settlement_outbox','billing_usage_segments','billing_events','host_commands','sandbox_billing_watermark','sandboxes']) {
    await pg.unsafe(`DELETE FROM ${table} WHERE ${table==='sandboxes'?'id':'sandbox_id'}=ANY($1)`,[ids]);
  }
  await pg`DELETE FROM templates WHERE id=${tpl}`; await cleanupOrg(pg,org); await pg.end();
});
for(const prepare of [false,true]) dbTest(`DELETE accumulator settlement drains its one terminal owner, prepare=${prepare}`,async()=>{
  const id=await makeSandbox(pg,{orgId:org,templateId:tpl},{state:'running'}); ids.push(id);
  await pg`UPDATE sandbox_billing_watermark SET billed_through=now()-interval '60 seconds',
    storage_billed_through=now()-interval '60 seconds' WHERE sandbox_id=${id}`;
  const peer=postgres(url,{max:1}), conn=drizzle(withPreparedStatements(peer,prepare));
  let owners=0;
  const spy=spyOn(db,'transaction').mockImplementation(((fn:any)=>{
    owners++; return conn.transaction(fn);
  }) as any);
  try {
    const response=await app.request(`/v1/sandboxes/${id}`,{method:'DELETE'});
    expect(response.status,await response.clone().text()).toBe(200);
    const [s]=await pg`SELECT deleted_at,state FROM sandboxes WHERE id=${id}`;
    expect(s.deleted_at).not.toBeNull(); expect(s.state).toBe('deleted');
    const [w]=await pg`SELECT finalized_at,life_cpu_secs FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
    expect(w.finalized_at).not.toBeNull(); expect(Number(w.life_cpu_secs)).toBeGreaterThanOrEqual(60);
    const [a]=await pg`SELECT count(*)::int AS n FROM audit_events WHERE action='sandbox.delete' AND resource_id=${id}`;
    expect(a.n).toBe(1);
    // Check the one-connection pool was drained before inspecting send shape.
    await peer.begin(async tx=>{ expect((await tx`SELECT 42 AS n`)[0].n).toBe(42); });
    expect(owners,'DELETE still opens a separate billing owner after claiming its own checkout').toBe(1);
  } finally { spy.mockRestore(); await peer.end({timeout:1}); }
},10000);
