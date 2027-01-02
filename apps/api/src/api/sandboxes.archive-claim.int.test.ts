import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { db } from '../db/client';
import { hosts } from '../db/schema';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { ARCHIVE_OPEN_PER_ORG, ARCHIVE_RETRY_AFTER_S, cancelQueuedSandboxArchive, claimAndEnqueueSandboxArchive } from '../sandboxArchiveAdmission';
import { claimHostCommands } from '../hostCommandClaim';
import { purgeEndedHostCommands, reconcileStuckArchive, reconcileStuckTransitions } from '../reconciler';
import { LIFETIME_KEY } from '../browsers/lifetimeKey';
import { billingSamplerCounters } from '../billingSamplerCounters';
import { __setConfigValueForTest, K } from '../config';
import * as policy from '../hostCommandPolicy';
import * as orgPool from '../orgPool';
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
    await pg`DELETE FROM volume_mounts WHERE sandbox_id=${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${id}`;
    await pg`DELETE FROM sandboxes WHERE id=${id}`;
  }
  await pg`DELETE FROM templates WHERE id=${templateId}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostId},${otherHostId})`;
  await pg`DELETE FROM volumes WHERE org_id=${orgId}`;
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
    await pg!`UPDATE host_commands SET status='in_progress',picked_at=now() WHERE sandbox_id=${id} AND finished_at IS NULL`;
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

const post=(id:string,verb:string)=>user.request(`/v1/sandboxes/${id}/${verb}`,{method:'POST'});
const archives=(id:string)=>pg!`SELECT id,status,finished_at,error_message FROM host_commands WHERE sandbox_id=${id} AND op='sandbox.archive' ORDER BY created_at`;
/** `n` archives of the org still open: every other one is with the host already. */
async function openArchives(n:number){
  await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE host_id=${hostId} AND finished_at IS NULL`;
  const out:string[]=[];
  for(let i=0;i<n;i++)out.push(await makeHostCommand(pg!,{hostId,sandboxId:await seed('archiving')},{op:'sandbox.archive',status:i%2?'pending':'in_progress'}));
  return out;
}

dbTest('an org at its limit of open archives is refused, and nothing is claimed or queued',async()=>{
  const open=await openArchives(ARCHIVE_OPEN_PER_ORG),id=await seed();
  const refused=await post(id,'archive');
  expect(refused.status).toBe(429);
  expect(refused.headers.get('retry-after')).toBe(String(ARCHIVE_RETRY_AFTER_S));
  expect(((await refused.json()) as any).code).toBe('archive_queue_full');
  expect((await row(id)).state).toBe('stopped');
  expect(await archives(id)).toHaveLength(0);
  // The reconciler's sweeps are not held to it: they bound themselves per host.
  expect(await claimAndEnqueueSandboxArchive(db,{sandboxId:await seed(),hostId})).not.toBeNull();
  await openArchives(0);
  for(const c of open.slice(1))await pg!`UPDATE host_commands SET status='pending',finished_at=NULL WHERE id=${c}`;
  expect((await post(id,'archive')).status).toBe(200);
  expect(await archives(id)).toHaveLength(1);
  await openArchives(0);
});

dbTest('the SDK waits out a refused archive by itself, and it goes through once a place is free',async()=>{
  await openArchives(ARCHIVE_OPEN_PER_ORG);
  const id=await seed(),answers:number[]=[],waits:number[]=[];
  // By path, not by a literal specifier: the SDK is checked by its own tsconfig.
  const src='../../../../packages/sdk-ts/src';
  const {Platinum,Sandbox}=await import(`${src}/index`);
  const {retryRuntime}=await import(`${src}/retry`);
  const sdk=new Platinum({apiUrl:'http://sdk.test',token:'t',fetch:(async(url:any,init:any)=>{
    const res=await user.request(String(url).replace('http://sdk.test',''),init);answers.push(res.status);return res;
  }) as any});
  const sleep=spyOn(retryRuntime as {sleep:(ms:number)=>Promise<boolean>},'sleep').mockImplementation(async ms=>{waits.push(ms);await openArchives(0);return true;});
  try{await new Sandbox(sdk,id,{state:'stopped'}).archive();}finally{sleep.mockRestore();}
  expect([answers,waits]).toEqual([[429,200],[ARCHIVE_RETRY_AFTER_S*1000]]);
  expect((await row(id)).state).toBe('archiving');
  await openArchives(0);
});

dbTest('two archives at once for the last free place: one gets it',async()=>{
  await openArchives(ARCHIVE_OPEN_PER_ORG-1);
  const ids=[await seed(),await seed()],blocker=intPg(1);
  const waiting=async()=>(await pg!`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND wait_event='advisory'`)[0].n;
  let replies:Promise<Response[]>|undefined;
  try{
    // Both have counted and wait for their turn before either is let on.
    await blocker`SELECT pg_advisory_lock(hashtextextended(${`org-archives:${orgId}`},0))`;
    replies=Promise.all(ids.map(id=>post(id,'archive') as Promise<Response>));
    for(let i=0;i<500&&await waiting()<2;i++)await Bun.sleep(10);
    expect(await waiting()).toBe(2);
  }finally{await blocker`SELECT pg_advisory_unlock_all()`;await blocker.end();}
  expect((await replies!).map(r=>r.status).sort()).toEqual([200,429]);
  await openArchives(0);
});

dbTest('a start or a resume takes back an archive that no host has been handed, and not one a host has',async()=>{
  await pg!`UPDATE hosts SET cpu_total=64,ram_total_mb=262144,disk_total_gb=2000,cpu_allocated=0,ram_allocated_mb=0,disk_allocated_gb=0,
    gpu_total=0,gpu_allocated=0,family='x86',region='test-dc',secret_policy_v=0,proxy_reachable=true,public_ip='198.51.100.40',last_heartbeat=now(),
    metadata=jsonb_build_object('cpu_used_pct',1,'load1',0.5,'s3Configured',true,'dataRoot','/var/platinum/data') WHERE id=${hostId}`;
  for(const verb of ['start','resume']){
    const id=await seed();
    await pg!`UPDATE sandboxes SET started_at=now()-interval '1 hour' WHERE id=${id}`;
    const queued=(await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId}))!;
    const r=await post(id,verb);
    expect([verb,r.status]).toEqual([verb,200]);
    expect((await row(id)).state).toBe('starting');
    expect(await archives(id)).toMatchObject([{id:queued,status:'cancelled'}]);
    expect(await pg!`SELECT id FROM host_commands WHERE sandbox_id=${id} AND finished_at IS NULL AND op IN ('sandbox.start','sandbox.resume')`).toHaveLength(1);
    await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE sandbox_id=${id}`;

    // Picked; or picked once and put back by the visibility reaper, when the host may still be at it.
    for(const how of ['picked','put back']){
      const held=await seed(),command=(await claimAndEnqueueSandboxArchive(db,{sandboxId:held,hostId}))!;
      if(how==='picked')await pg!`UPDATE host_commands SET status='in_progress',picked_at=now(),acked_at=now() WHERE id=${command}`;
      else await pg!`UPDATE host_commands SET attempts=1 WHERE id=${command}`;
      expect([verb,how,(await post(held,verb)).status]).toEqual([verb,how,409]);
      expect((await row(held)).state).toBe('archiving');
      expect(await archives(held)).toMatchObject([{id:command,status:how==='picked'?'in_progress':'pending'}]);
      await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE id=${command}`;
    }
  }
});

dbTest('a start or a resume that is refused leaves the queued archive in its place',async()=>{
  const suspended=(on:boolean)=>on
    ?pg!`INSERT INTO org_suspensions (org_id,reason,expires_at) VALUES (${orgId},'test',now()+interval '1 hour')`
    :pg!`DELETE FROM org_suspensions WHERE org_id=${orgId}`;
  for(const verb of ['start','resume'])for(const [why,status] of [['suspended',403],['its runtime is off',501]] as const){
    const id=await seed();
    await pg!`UPDATE sandboxes SET started_at=now()-interval '1 hour',runtime=CASE WHEN ${status}=501 THEN 'cell' ELSE runtime END WHERE id=${id}`;
    const queued=(await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId}))!;
    if(why==='suspended')await suspended(true);
    try{expect([verb,why,(await post(id,verb)).status]).toEqual([verb,why,status]);}finally{await suspended(false);}
    expect((await row(id)).state).toBe('archiving');
    expect(await archives(id)).toMatchObject([{id:queued,status:'pending',finished_at:null}]);
    await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE id=${queued}`;
  }
});

dbTest('a start or a resume that is refused once it has the sandbox puts the archive back in the queue',async()=>{
  // Nowhere has room: known only after the claim.
  await pg!`UPDATE hosts SET cpu_total=0,ram_total_mb=0,disk_total_gb=0 WHERE id=${hostId}`;
  try{
    for(const [verb,viaStart] of [['start',false],['resume',false],['resume',true]] as const){
      __setConfigValueForTest(K.RESUME_VIA_START,viaStart);
      const id=await seed();
      await pg!`UPDATE sandboxes SET started_at=now()-interval '1 hour' WHERE id=${id}`;
      const first=(await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId}))!;
      expect([verb,(await post(id,verb)).status]).toEqual([verb,503]);
      expect([verb,(await row(id)).state]).toEqual([verb,'archiving']);
      expect(await archives(id)).toMatchObject([{id:first,status:'cancelled'},{status:'pending',finished_at:null}]);
      await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE sandbox_id=${id}`;
    }
  }finally{__setConfigValueForTest(K.RESUME_VIA_START,undefined);await pg!`UPDATE hosts SET cpu_total=64,ram_total_mb=262144,disk_total_gb=2000 WHERE id=${hostId}`;}
});

dbTest('a refused start gives its claim back and queues the archive again in one step: never stopped without it',async()=>{
  await pg!`UPDATE hosts SET cpu_total=0,ram_total_mb=0,disk_total_gb=0 WHERE id=${hostId}`;
  const enqueue=policy.enqueueHostCommand,seen:string[]=[];
  try{
    for(const verb of ['start','resume']){
      const id=await seed();
      await pg!`UPDATE sandboxes SET started_at=now()-interval '1 hour' WHERE id=${id}`;
      await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId});
      // What everybody else, and a control plane that comes up after this one died here, sees.
      const queue=spyOn(policy,'enqueueHostCommand').mockImplementation(async(cmd,ex)=>{
        if(cmd.op==='sandbox.archive'&&cmd.sandboxId===id)seen.push((await row(id)).state);return enqueue(cmd,ex);
      });
      try{expect((await post(id,verb)).status).toBe(503);}finally{queue.mockRestore();}
      expect((await row(id)).state).toBe('archiving');
      await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE sandbox_id=${id}`;
    }
    expect(seen).toEqual(['starting','starting']);
  }finally{await pg!`UPDATE hosts SET cpu_total=64,ram_total_mb=262144,disk_total_gb=2000 WHERE id=${hostId}`;}
});

/** A box whose archive waits, with the stop it came from. */
async function queuedBox(){
  const id=await seed();await history(id,'sandbox.stop');
  await pg!`UPDATE sandboxes SET started_at=now()-interval '1 hour' WHERE id=${id}`;
  return {id,first:(await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId}))!};
}

dbTest('a resume that fails once it has the sandbox puts the archive back in the queue, wherever it fails',async()=>{
  const select=db.select.bind(db) as any,enqueue=policy.enqueueHostCommand,gone=()=>Promise.reject(new Error('write CONNECTION_CLOSED'));
  for(const [where,fail] of [
    ['the pool check',()=>spyOn(orgPool,'orgPoolViolation').mockImplementation(gone)],
    ['the read of its host',()=>spyOn(db,'select').mockImplementation(((f:any)=>{
      const q=select(f),from=q.from.bind(q);q.from=(t:any)=>!f&&t===hosts?{where:()=>({limit:gone})}:from(t);return q;
    }) as any)],
    ['the start command',()=>spyOn(policy,'enqueueHostCommand').mockImplementation((cmd,ex)=>cmd.op==='sandbox.start'?gone():enqueue(cmd,ex))],
  ] as const){
    const {id,first}=await queuedBox(),broken=fail();
    try{expect([where,(await post(id,'resume')).status]).toEqual([where,500]);}finally{broken.mockRestore();}
    expect([where,(await row(id)).state]).toEqual([where,'archiving']);
    expect(await archives(id)).toMatchObject([{id:first,status:'cancelled'},{status:'pending',finished_at:null}]);
    await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE sandbox_id=${id}`;
  }
});

dbTest('a control plane that dies with the claim: the reconciler puts the archive back, and not once a move has begun',async()=>{
  for(const moving of [false,true]){
    const {id,first}=await queuedBox();
    let die=()=>{};
    const pool=spyOn(orgPool,'orgPoolViolation').mockImplementation(()=>new Promise((_,no)=>{die=()=>no(new Error('gone'));}));
    const request=post(id,'resume');
    try{
      for(let i=0;i<500&&!pool.mock.calls.length;i++)await Bun.sleep(10);
      expect((await row(id)).state).toBe('starting');
      await reconcileStuckTransitions(id);
      expect((await row(id)).state).toBe('starting');   // a claim this young is somebody's
      await pg!`UPDATE sandboxes SET lifecycle_claimed_at=lifecycle_claimed_at-interval '20 minutes' WHERE id=${id}`;
      await pg!`UPDATE host_commands SET finished_at=finished_at-interval '20 minutes',created_at=created_at-interval '20 minutes' WHERE id=${first}`;
      if(moving)await pg!`UPDATE host_commands SET created_at=now()-interval '10 minutes' WHERE id=${await makeHostCommand(pg!,{hostId:otherHostId,sandboxId:id},{op:'sandbox.fetch_snap',status:'done',finishedAt:new Date(Date.now()-300_000)})}`;
      await reconcileStuckTransitions(id);
      expect((await row(id)).state).toBe(moving?'stopped':'archiving');
    }finally{die();await request;pool.mockRestore();}
    // The request itself, had it only been slow, changes nothing any more.
    expect((await row(id)).state).toBe(moving?'stopped':'archiving');
    expect(await archives(id)).toMatchObject([{id:first,status:'cancelled'},...(moving?[]:[{status:'pending',finished_at:null}])]);
    await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE sandbox_id=${id}`;
  }
});

dbTest('a start or a resume whose claim is refused never takes the archive back',async()=>{
  for(const verb of ['start','resume']){
    const id=await seed();
    await pg!`UPDATE sandboxes SET started_at=now()-interval '1 hour' WHERE id=${id}`;
    const queued=(await claimAndEnqueueSandboxArchive(db,{sandboxId:id,hostId}))!;
    // The delete of an expired browser takes the sandbox after the request has read it.
    const transaction=db.transaction.bind(db) as any;
    const claim=spyOn(db,'transaction').mockImplementationOnce((async(...a:any[])=>{
      claim.mockRestore();await pg!`UPDATE sandboxes SET metadata=metadata||${pg!.json({[LIFETIME_KEY]:{deleting:Date.now()}})} WHERE id=${id}`;return transaction(...a);
    }) as any);
    try{expect([verb,(await post(id,verb)).status]).toEqual([verb,409]);}finally{claim.mockRestore();}
    expect((await row(id)).state).toBe('archiving');
    expect(await archives(id)).toMatchObject([{id:queued,status:'pending',finished_at:null}]);
    await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE id=${queued}`;
  }
});

dbTest('commands that ended more than seven days ago are purged, a taken-back archive too',async()=>{
  const id=await seed(),days=(n:number)=>new Date(Date.now()-n*86_400_000);
  const old=await Promise.all(['done','failed','cancelled'].map(status=>makeHostCommand(pg!,{hostId,sandboxId:id},{op:'sandbox.archive',status,createdAt:days(8),finishedAt:days(8)})));
  const kept=[await makeHostCommand(pg!,{hostId,sandboxId:id},{op:'sandbox.archive',status:'cancelled',createdAt:days(8),finishedAt:days(6)}),
    await makeHostCommand(pg!,{hostId,sandboxId:id},{op:'sandbox.archive',status:'pending',createdAt:days(8)})];
  await purgeEndedHostCommands();
  expect((await pg!`SELECT id FROM host_commands WHERE id=ANY(${[...old,...kept]})`).map(r=>r.id).sort()).toEqual([...kept].sort());
  await pg!`DELETE FROM host_commands WHERE id=ANY(${kept})`;
});

dbTest('the host takes the archive while a start takes it back: exactly one of them has it',async()=>{
  // The host's claim has the command and has not committed yet.
  const first=await seed(),one=(await claimAndEnqueueSandboxArchive(db,{sandboxId:first,hostId}))!,other=intPg(1);
  try{
    await other.begin(async tx=>{
      await tx`UPDATE host_commands SET status='in_progress',picked_at=now() WHERE id=${one}`;
      expect(await cancelQueuedSandboxArchive(db,first)).toBe(false);
    });
  }finally{await other.end();}
  expect((await row(first)).state).toBe('archiving');
  expect(await archives(first)).toMatchObject([{id:one,status:'in_progress'}]);
  await pg!`UPDATE host_commands SET status='done',finished_at=now() WHERE id=${one}`;
  // The start has it and has not committed yet: the host is handed nothing, then or later.
  const second=await seed();await claimAndEnqueueSandboxArchive(db,{sandboxId:second,hostId});
  await db.transaction(async(tx:any)=>{
    expect(await cancelQueuedSandboxArchive(tx,second)).toBe(true);
    expect((await claimHostCommands(hostId,8)).filter(c=>c.sandbox_id===second)).toEqual([]);
  });
  expect((await claimHostCommands(hostId,8)).filter(c=>c.sandbox_id===second)).toEqual([]);
  expect((await row(second)).state).toBe('stopped');
  // And it can be archived again: the older command's end says nothing about the new claim.
  expect(await claimAndEnqueueSandboxArchive(db,{sandboxId:second,hostId})).not.toBeNull();
  await reconcileStuckArchive();
  expect((await row(second)).state).toBe('archiving');
});

dbTest('a sandbox whose root disk is a volume is archived also when the org is at its limit',async()=>{
  await openArchives(ARCHIVE_OPEN_PER_ORG);
  const id=await seed();
  const volume=`vol_${id.slice(4)}`;
  await pg!`INSERT INTO volumes (id,org_id,name,size_gb,state) VALUES (${volume},${orgId},${volume},1,'available')`;
  await pg!`INSERT INTO volume_mounts (id,volume_id,sandbox_id,org_id,mount_path,state) VALUES (${`vmt_${id.slice(4)}`},${volume},${id},${orgId},'/','unmounted')`;
  const r=await post(id,'archive');
  expect([r.status,((await r.json()) as any).state]).toEqual([200,'archived']);
  expect(await archives(id)).toHaveLength(0);
  await openArchives(0);
});
