import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { db } from '../db/client';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { claimAndEnqueueSandboxArchive } from '../sandboxArchiveAdmission';
import { reconcileStuckArchive } from '../reconciler';
import { billingSamplerCounters } from '../billingSamplerCounters';
import { __setConfigValueForTest, K } from '../config';
import { hostsRoute } from './hosts';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let orgId='', hostId='', otherHostId='', templateId='';
const ids: string[]=[];
const user = new Hono<{ Variables:{auth:any} }>();
user.use('*', async(c,next) => {c.set('auth',{role:'user',orgId,orgRole:'owner',apiKeyId:null,userId:null});await next();});
user.route('/v1/sandboxes',sandboxesRoute);
const host = new Hono<{ Variables:{auth:any} }>();
host.use('*', async(c,next) => {c.set('auth',{role:'host',hostId,orgId:'org_admin',apiKeyId:'k',scopes:['host:*']});await next();});
host.route('/',hostsRoute);

async function seed(state='stopped') {
  const id=await makeSandbox(pg!,{orgId,hostId,templateId},{state}); ids.push(id);
  await pg!`UPDATE sandboxes SET archive_s3_key='old/archive.tar.zst',archive_s3_etag='old-etag',stopped_at=now() WHERE id=${id}`;
  return id;
}
async function history(id:string, op='sandbox.archive', status='done') {
  const commandId=await makeHostCommand(pg!,{hostId,sandboxId:id},{op,status,finishedAt:new Date(Date.now()-60_000)});
  await pg!`UPDATE host_commands SET created_at=now()-interval '1 hour' WHERE id=${commandId}`;
  return commandId;
}
const row=async(id:string)=>(await pg!`SELECT state,host_id,lifecycle_claimed_at,archive_s3_key,archive_s3_etag,deleted_at FROM sandboxes WHERE id=${id}`)[0];
const complete=(id:string,commandId:string)=>host.request(`/${hostId}/commands/complete`,{
  method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({commandId,status:'done',
    result:{s3Key:'new/archive.tar.zst',s3ETag:'new-etag',s3Bucket:'test-bucket',sizeBytes:1024},
    sandboxStateUpdate:{sandboxId:id,state:'archived'}}),
});

beforeAll(async()=>{
  if(!DB_READY)return;
  pg=intPg(12);orgId=await makeOrg(pg);hostId=await makeHost(pg,{state:'ready'});
  otherHostId=await makeHost(pg,{state:'ready'});templateId=await makeTemplate(pg,{hostId});
});
afterAll(async()=>{
  if(!pg)return;
  for(const id of ids){
    await pg`DELETE FROM host_commands WHERE sandbox_id=${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
    await pg`DELETE FROM sandboxes WHERE id=${id}`;
  }
  await pg`DELETE FROM templates WHERE id=${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId},${otherHostId})`;
  await cleanupOrg(pg,orgId);await pg.end();
});

dbTest('concurrent archive requests publish one claim and one size-aware command',async()=>{
  const id=await seed();
  const replies=await Promise.all(Array.from({length:6},()=>user.request(`/v1/sandboxes/${id}/archive`,{method:'POST'})));
  expect(replies.filter(r=>r.status===200)).toHaveLength(1);
  expect(replies.filter(r=>r.status===409)).toHaveLength(5);
  expect((await row(id)).state).toBe('archiving');
  expect((await row(id)).lifecycle_claimed_at).not.toBeNull();
  const commands=await pg!`SELECT payload,visibility_timeout_s,max_attempts FROM host_commands WHERE sandbox_id=${id}`;
  expect(commands).toHaveLength(1);
  expect(commands[0].payload.sandboxId).toBe(id);
  expect(commands[0].visibility_timeout_s).toBeGreaterThanOrEqual(1800);
  expect(commands[0].max_attempts).toBe(3);
});

dbTest('the claim is invisible until its command INSERT commits; old success cannot open an old archive',async()=>{
  const id=await seed();await history(id);
  const blocker=intPg(1);const lockKey=9271146;
  await pg!`CREATE TABLE test_archive_admission_targets (sandbox_id text PRIMARY KEY)`;
  await pg!`INSERT INTO test_archive_admission_targets VALUES (${id})`;
  await pg!.unsafe(`CREATE FUNCTION test_block_archive_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.op='sandbox.archive' AND EXISTS(SELECT 1 FROM test_archive_admission_targets WHERE sandbox_id=NEW.sandbox_id)
      THEN PERFORM pg_advisory_xact_lock(9271146); END IF; RETURN NEW; END $$;
    CREATE TRIGGER test_block_archive_insert BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION test_block_archive_insert();`);
  let admitted:Promise<string|null>|undefined;
  let locked=false;
  try{
    await blocker`SELECT pg_advisory_lock(${lockKey})`;locked=true;
    admitted=claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId});
    let waiting=false;
    for(let i=0;i<100&&!waiting;i++){
      const [r]=await pg!`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=${lockKey} AND NOT granted) yes`;
      waiting=r.yes;if(!waiting)await Bun.sleep(10);
    }
    expect(waiting).toBe(true);
    expect((await row(id)).state).toBe('stopped');
    // This is the actual reconciler, with a complete older archive on the row.
    await reconcileStuckArchive();
    expect((await row(id)).state).toBe('stopped');
    await blocker`SELECT pg_advisory_unlock(${lockKey})`;locked=false;
    expect(await admitted).not.toBeNull();
    await reconcileStuckArchive();
    expect((await row(id)).state).toBe('archiving');
    const start=await user.request(`/v1/sandboxes/${id}/start`,{method:'POST'});
    expect(start.status).toBe(409);
    expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id=${id} AND op='sandbox.unarchive'`).toHaveLength(0);
  }finally{
    if(locked)await blocker`SELECT pg_advisory_unlock(${lockKey})`.catch(()=>{});
    await admitted?.catch(()=>{});await blocker.end();
    await pg!.unsafe('DROP TRIGGER IF EXISTS test_block_archive_insert ON host_commands; DROP FUNCTION IF EXISTS test_block_archive_insert(); DROP TABLE IF EXISTS test_archive_admission_targets');
  }
});

dbTest('archive command INSERT failure rolls back the transition',async()=>{
  const id=await seed();
  await pg!.unsafe(`CREATE FUNCTION test_fail_archive_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.sandbox_id='${id}' AND NEW.op='sandbox.archive' THEN RAISE EXCEPTION 'injected archive insert failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER test_fail_archive_insert BEFORE INSERT ON host_commands FOR EACH ROW EXECUTE FUNCTION test_fail_archive_insert();`);
  try{
    await expect(claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId})).rejects.toThrow('injected archive insert failure');
    expect((await row(id)).state).toBe('stopped');
    expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id=${id}`).toHaveLength(0);
  }finally{await pg!.unsafe('DROP TRIGGER IF EXISTS test_fail_archive_insert ON host_commands; DROP FUNCTION IF EXISTS test_fail_archive_insert()');}
});

dbTest('a concurrent start, deletion, or host move cannot be overwritten by an archive claim',async()=>{
  for(const state of ['starting','running','deleted']){
    const id=await seed(state);
    expect(await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId})).toBeNull();
    expect((await row(id)).state).toBe(state);
  }
  const moved=await seed();await pg!`UPDATE sandboxes SET host_id=${otherHostId} WHERE id=${moved}`;
  expect(await claimAndEnqueueSandboxArchive(db,{sandboxId:moved,hostId})).toBeNull();
  const deleted=await seed();await pg!`UPDATE sandboxes SET deleted_at=now() WHERE id=${deleted}`;
  expect(await claimAndEnqueueSandboxArchive(db,{sandboxId:deleted,hostId})).toBeNull();
});

dbTest('historical terminal archive and unarchive commands cannot settle a newer claim',async()=>{
  for(const [state,op] of [['archiving','sandbox.archive'],['unarchiving','sandbox.unarchive']]){
    const id=await seed(state);await history(id,op);
    await pg!`UPDATE sandboxes SET lifecycle_claimed_at=now() WHERE id=${id}`;
    await reconcileStuckArchive();expect((await row(id)).state).toBe(state);
    const cmd=await makeHostCommand(pg!,{hostId,sandboxId:id},{op,status:'in_progress'});
    await reconcileStuckArchive();expect((await row(id)).state).toBe(state);
    await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE id=${cmd}`;
    await reconcileStuckArchive();expect((await row(id)).state).toBe(state==='archiving'?'archived':'stopped');
  }
});

dbTest('late archive completions cannot clobber a running guest, new placement, or newer archive epoch',async()=>{
  for(const change of ['running','moved','new-epoch']){
    const id=await seed();
    const commandId=(await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId}))!;
    if(change==='running')await pg!`UPDATE sandboxes SET state='running' WHERE id=${id}`;
    if(change==='moved')await pg!`UPDATE sandboxes SET host_id=${otherHostId} WHERE id=${id}`;
    if(change==='new-epoch')await pg!`UPDATE sandboxes SET lifecycle_claimed_at=now()+interval '1 second' WHERE id=${id}`;
    const before=await row(id);
    expect((await complete(id,commandId)).status).toBe(200);
    expect(await row(id)).toEqual(before);
    const [command]=await pg!`SELECT status FROM host_commands WHERE id=${commandId}`;
    expect(command.status).toBe('done');
  }
});

dbTest('the current archive completion commits the new object identity with archived',async()=>{
  const id=await seed();const commandId=(await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId}))!;
  expect((await complete(id,commandId)).status).toBe(200);
  expect(await row(id)).toMatchObject({state:'archived',archive_s3_key:'new/archive.tar.zst',archive_s3_etag:'new-etag'});
});

dbTest('usage an archive or a stop writes off is counted once it commits, and not when it rolls back',async()=>{
  __setConfigValueForTest(K.BILL_STORAGE,true);
  const fn='test_refuse_write_off';
  const forgiven=()=>billingSamplerCounters().forgivenSecs;
  try{
    for(const kind of ['archive','stop']){
      const id=await seed(kind==='archive'?'stopped':'stopping');
      // 100,000 s owed, against a bound of 86,400.
      await pg!`UPDATE sandboxes SET billable_since=now()-interval '100000 seconds' WHERE id=${id}`;
      await pg!`INSERT INTO sandbox_billing_watermark (sandbox_id,billed_through,storage_billed_through) VALUES (${id},now()-interval '100000 seconds',now()-interval '100000 seconds')
        ON CONFLICT (sandbox_id) DO UPDATE SET billed_through=excluded.billed_through,storage_billed_through=excluded.storage_billed_through,seg_writer_at=clock_timestamp()`;
      const stop=kind==='stop'?await makeHostCommand(pg!,{hostId,sandboxId:id},{op:'sandbox.stop',status:'in_progress'}):'';
      const act=async()=>{
        if(kind==='archive')return claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId});
        const res=await host.request(`/${hostId}/commands/complete`,{method:'POST',headers:{'content-type':'application/json'},
          body:JSON.stringify({commandId:stop,status:'done',result:{},sandboxStateUpdate:{sandboxId:id,state:'stopped',snapCaptureToken:stop}})});
        if(res.status!==200)throw new Error(`stop answered ${res.status}`);
      };
      const before=forgiven();
      // What the transaction writes after its settlement fails.
      const [table,when]=kind==='archive'?['host_commands',"NEW.op='sandbox.archive'"]:['sandboxes',"NEW.state='stopped'"];
      await pg!.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
        CREATE TRIGGER ${fn} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (NEW.${table==='sandboxes'?'id':'sandbox_id'}='${id}' AND ${when}) EXECUTE FUNCTION ${fn}()`);
      try{await expect(act()).rejects.toThrow();}
      finally{await pg!.unsafe(`DROP FUNCTION ${fn}() CASCADE`);}
      expect([kind,forgiven()-before]).toEqual([kind,0]);
      await act();
      expect((await row(id)).state).toBe(kind==='archive'?'archiving':'stopped');
      expect(Math.abs(forgiven()-before-13_600)).toBeLessThan(60);
    }
  }finally{__setConfigValueForTest(K.BILL_STORAGE,undefined);}
});
