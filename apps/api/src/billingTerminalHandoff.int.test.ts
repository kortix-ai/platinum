// Research only: joins the authorized COMMIT handoff to the read-only planner.
// No financial mutation, route hook, persistent function or production caller.
// Narrow running/hostless fixture only: fixed end/prices, no root or parked
// floor. Unsupported modes/resume epochs produce NULL for future fallback;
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

let admin: ReturnType<typeof intPg>, org = '', tpl = '';
let saved: any[] = [];
const ids: string[] = [];
const keys = [K.BILLING_WRITE_MODE, K.BILLING_RESUME_AT, K.COMPACT_READ_FROM];
const ending = Date.parse('2026-11-01T00:00:00.000Z');
beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('research handoff requires disposable PostgreSQL');
  admin = intPg(4); org = await makeOrg(admin); tpl = await makeTemplate(admin);
  saved = await admin`SELECT * FROM app_config WHERE key=ANY(${keys})`;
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
    'resumeMs',null
  ) || current_setting('pt.research_terminal_facts',true)::jsonb
  FROM sandbox_billing_watermark w WHERE w.sandbox_id=${id} AND w.finalized_at IS NULL
    AND current_setting('pt.committed_audit',true)=${token}
    AND current_setting('pt.research_terminal_lock',true)='true'
    AND current_setting('pt.research_terminal_facts',true)<>''
    AND (SELECT value #>> '{}' FROM app_config WHERE key=${K.BILLING_WRITE_MODE})='accumulators'
    -- Unsupported generations are classified for fallback, not guessed.
    AND NOT EXISTS (SELECT 1 FROM app_config WHERE key=${K.BILLING_RESUME_AT})
    AND EXISTS (SELECT 1 FROM sandboxes WHERE id=${id} AND org_id=${org}))`;
}
async function run(db: any, id: string, opts: { refused?: boolean; bodyError?: boolean; tailError?: boolean } = {}) {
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
            AND org_id=${org} AND NOT ${!!opts.refused} RETURNING id)
          SELECT set_config('pt.research_terminal_facts',jsonb_build_object(
            'shape',jsonb_build_object('sandboxId',p.id,'orgId',p.org_id,'userId',p.created_by,
              'cpu',p.cpu,'ramMb',p.ram_mb,'diskGb',p.disk_gb),
            'computeUntil',p.state IN ('running','starting','stopping','resizing'),
            'endMs',${ending}::bigint,'sinceMs',null,'rootVolume',false,'billStorage',true,'cap',86400,
            'prices',jsonb_build_object('cpu',7,'ram',3,'storage',11))::text,false)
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
