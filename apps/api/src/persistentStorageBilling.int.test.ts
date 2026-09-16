import { beforeAll, afterAll, beforeEach, afterEach, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY, isDisposableTestDatabaseUrl } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { samplePersistentStorageBilling } from './persistentStorageBilling';
import { url } from './db/client';
const pg=intPg(4);
const base=new Date('2026-09-01T00:00:00Z');
const hour=(h:number)=>new Date(base.getTime()+h*3600000);
const keys=['flags.bill_persistent_storage','billing.write_mode','flags.billing_enforced','billing.enforce_org_allowlist','billing.local_volume_gib_hour_micros','billing.shared_volume_gib_hour_micros','billing.snapshot_retention_gib_hour_micros','billing.snapshot_retention_grace_hours','billing.shared_volume_basis','billing.shared_volume_measurement_max_age_seconds'];
let savedConfig:any[]=[];let savedEpochs:any[]=[];let orgs:string[]=[];
beforeAll(async()=>{if(!DB_READY)return;if(!isDisposableTestDatabaseUrl(url)||!new URL(url).pathname.includes('test'))throw new Error('Persistent storage integration requires an explicitly disposable test database');savedConfig=await pg`SELECT * FROM app_config WHERE key=ANY(${keys})`;savedEpochs=await pg`SELECT * FROM persistent_storage_config_epochs`;});
afterAll(async()=>{if(DB_READY){await pg`DELETE FROM app_config WHERE key=ANY(${keys})`;for(const r of savedConfig)await pg`INSERT INTO app_config(key,value,updated_by,updated_at) VALUES(${r.key},${pg.json(r.value)},${r.updated_by},${r.updated_at})`;await pg`DELETE FROM persistent_storage_config_epochs`;for(const r of savedEpochs)await pg`INSERT INTO persistent_storage_config_epochs(id,effective_at,settings) VALUES(${r.id},${r.effective_at},${pg.json(r.settings)})`;}await pg.end();});
async function config(values:Record<string,unknown>={}){
 for(const [key,value]of Object.entries({'flags.bill_persistent_storage':true,'billing.write_mode':'events','flags.billing_enforced':true,'billing.enforce_org_allowlist':[],'billing.local_volume_gib_hour_micros':1000,'billing.shared_volume_gib_hour_micros':2000,'billing.snapshot_retention_gib_hour_micros':3000,'billing.snapshot_retention_grace_hours':0,'billing.shared_volume_basis':'used',...values}))await pg`INSERT INTO app_config(key,value,updated_by) VALUES(${key},${pg.json(value)},'storage-test') ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
 const [last]=await pg`SELECT id FROM persistent_storage_config_epochs ORDER BY id DESC LIMIT 1`;
 await pg`DELETE FROM persistent_storage_config_epochs WHERE id<>${last.id}`;await pg`UPDATE persistent_storage_config_epochs SET effective_at=${base}`;
}
beforeEach(async()=>{if(DB_READY)await config();});
afterEach(async()=>{if(!DB_READY)return;for(const org of orgs){await pg`DELETE FROM retained_sandbox_backups WHERE org_id=${org}`;await pg`DELETE FROM volumes WHERE org_id=${org}`;await cleanupOrg(pg,org);}orgs=[];});
async function org(internal=false){const o=await makeOrg(pg,{internal});orgs.push(o);await makeCreditAccount(pg,o,1000000);return o;}
async function volume(o:string,type='local',driver=type==='local'?'local':'object_fuse'){
 const id=`vol_storage_${crypto.randomUUID()}`;
 await pg`INSERT INTO volumes(id,org_id,name,type,driver,size_gb,state,usage_bytes,usage_updated_at,usage_reconciled_at) VALUES(${id},${o},${id},${type},${driver},2,'available',1073741824,${base},${base})`;
 await pg`UPDATE persistent_storage_intervals SET started_at=${base},settled_through=${base} WHERE resource_id=${id}`;
 return id;
}
async function totals(o:string){const [r]=await pg`SELECT coalesce(sum(amount_micros),0)::int AS amount,coalesce(sum(debited_micros),0)::int AS debit,coalesce(sum(gib_hours),0)::float AS hours FROM persistent_storage_usage WHERE org_id=${o}`;return r;}
dbTest('local capacity and shared actual bytes debit once per volume independent of mounts',async()=>{const o=await org();await volume(o);await volume(o,'shared');await samplePersistentStorageBilling({now:hour(1)});expect(await totals(o)).toEqual({amount:4000,debit:4000,hours:3});const [a]=await pg`SELECT balance_micros::int AS n FROM credit_accounts WHERE org_id=${o}`;expect(a.n).toBe(996000);});
dbTest('concurrent replay cannot duplicate daily receipts, wallet debits or watermarks',async()=>{const o=await org();await volume(o);await Promise.all(Array.from({length:4},()=>samplePersistentStorageBilling({now:hour(1)})));expect((await totals(o)).debit).toBe(2000);const [r]=await pg`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id=${o} AND type='usage'`;expect(r.n).toBe(1);});
dbTest('resize preserves former size and deletion retains the final interval',async()=>{const o=await org();const id=await volume(o);await pg`UPDATE volumes SET size_gb=4 WHERE id=${id}`;const rows=await pg`SELECT id FROM persistent_storage_intervals WHERE resource_id=${id} ORDER BY id`;expect(rows.length).toBe(2);await pg`UPDATE persistent_storage_intervals SET ended_at=${hour(1)} WHERE id=${rows[0]!.id}`;await pg`UPDATE persistent_storage_intervals SET started_at=${hour(1)},settled_through=${hour(1)} WHERE id=${rows[1]!.id}`;await pg`DELETE FROM volumes WHERE id=${id}`;await pg`UPDATE persistent_storage_intervals SET ended_at=${hour(2)} WHERE id=${rows[1]!.id}`;await samplePersistentStorageBilling({now:hour(3)});expect((await totals(o)).debit).toBe(6000);expect(await pg`SELECT id FROM persistent_storage_intervals WHERE resource_id=${id}`).toHaveLength(0);});
dbTest('disabled epochs and rate changes are not retroactively priced',async()=>{const o=await org();await volume(o);const [e]=await pg`SELECT settings FROM persistent_storage_config_epochs ORDER BY id DESC LIMIT 1`;await pg`INSERT INTO persistent_storage_config_epochs(effective_at,settings) VALUES(${hour(1)},${pg.json({...e.settings,'billing.write_mode':'disabled'})}),(${hour(3)},${pg.json({...e.settings,'billing.local_volume_gib_hour_micros':2000})})`;await samplePersistentStorageBilling({now:hour(4)});expect((await totals(o)).debit).toBe(6000);const [r]=await pg`SELECT uniform FROM persistent_storage_usage WHERE org_id=${o}`;expect(r.uniform).toBe(false);});
dbTest('kill switch advances no watermark and writes no usage',async()=>{const o=await org();const id=await volume(o);await config({'billing.write_mode':'disabled'});await samplePersistentStorageBilling({now:hour(5)});expect((await totals(o)).hours).toBe(0);const [r]=await pg`SELECT settled_through FROM persistent_storage_intervals WHERE resource_id=${id}`;expect(new Date(r.settled_through).toISOString()).toBe(base.toISOString());});
dbTest('allowlist and internal exemptions still meter without debiting',async()=>{const o=await org();const internal=await org(true);await volume(o);await volume(internal);await config({'billing.enforce_org_allowlist':[internal]});await samplePersistentStorageBilling({now:hour(1)});expect((await totals(o)).amount).toBe(2000);expect((await totals(o)).debit).toBe(0);expect((await totals(internal)).debit).toBe(0);});
dbTest('sub-microdollar usage carries forward instead of rounding every tick',async()=>{const o=await org();await volume(o);await config({'billing.local_volume_gib_hour_micros':1});for(let minute=1;minute<=60;minute++)await samplePersistentStorageBilling({now:new Date(base.getTime()+minute*60000)});expect((await totals(o)).debit).toBe(2);expect((await totals(o)).amount).toBe(2);});
dbTest('wallet failure rolls back receipts and watermark and retry settles once',async()=>{const o=await org();const id=await volume(o);await pg.unsafe("ALTER TABLE credit_ledger ADD CONSTRAINT storage_test_reject_usage CHECK(org_id <> '" + o.replaceAll("'","''") + "') NOT VALID");try{await expect(samplePersistentStorageBilling({now:hour(1)})).rejects.toThrow();expect((await totals(o)).amount).toBe(0);const [r]=await pg`SELECT settled_through FROM persistent_storage_intervals WHERE resource_id=${id}`;expect(new Date(r.settled_through).getTime()).toBe(base.getTime());}finally{await pg`ALTER TABLE credit_ledger DROP CONSTRAINT storage_test_reject_usage`;}await samplePersistentStorageBilling({now:hour(1)});expect((await totals(o)).debit).toBe(2000);});
dbTest('backup retention charges only ready explicit copies after grace, not pending copies',async()=>{const o=await org();await config({'billing.snapshot_retention_grace_hours':24});const id=`rb_${crypto.randomUUID()}`;await pg`INSERT INTO retained_sandbox_backups(id,org_id,bucket,object_key,source_key,source_etag,size_bytes,state,ready_at) VALUES(${id},${o},'test',${id},'source','etag',1073741824,'pending',${base})`;await samplePersistentStorageBilling({now:hour(26)});expect((await totals(o)).amount).toBe(0);await pg`UPDATE retained_sandbox_backups SET state='ready' WHERE id=${id}`;await pg`UPDATE persistent_storage_intervals SET started_at=${base},settled_through=${base} WHERE resource_id=${id}`;await samplePersistentStorageBilling({now:hour(26)});await samplePersistentStorageBilling({now:hour(26)});expect((await totals(o)).debit).toBe(6000);});
dbTest('receipt totals reconcile with storage ledger without contaminating compute accumulators',async()=>{const o=await org();await volume(o);await samplePersistentStorageBilling({now:hour(1)});const [r]=await pg`SELECT p.debited_micros::int AS debit,p.amount_micros::int AS accrued,l.metadata->>'period' AS period FROM persistent_storage_usage p JOIN credit_ledger l ON p.org_id=l.org_id WHERE p.org_id=${o}`;expect(r).toEqual({debit:2000,accrued:2000,period:base.toISOString()});expect(await pg`SELECT * FROM billing_usage_period_org WHERE org_id=${o}`).toHaveLength(0);});
dbTest('authoritative stable shared bytes remain billable and sampled JuiceFS expires conservatively',async()=>{
 const o=await org();await volume(o,'shared');const sampled=await volume(o,'shared','juicefs');
 await samplePersistentStorageBilling({now:hour(2)});
 // object_fuse: 1GiB x 2h x2000; JuiceFS: first30min x2000.
 expect((await totals(o)).debit).toBe(5000);
 const [s]=await pg`SELECT gib_hours::float AS n FROM persistent_storage_usage WHERE resource_id=${sampled}`;
 expect(s.n).toBe(0.5);
});
dbTest('repeated overlapping equal-size usage evidence renews one interval and stale gap opens another',async()=>{
 const o=await org();const id=await volume(o,'shared','juicefs');
 // Fixture moves sample to wall-clock; later receipts can use the actual trigger.
 const now=new Date();await pg`UPDATE volumes SET usage_reconciled_at=${now} WHERE id=${id}`;
 const before=await pg`SELECT id FROM persistent_storage_intervals WHERE resource_id=${id}`;
 await pg`UPDATE volumes SET usage_reconciled_at=${new Date(now.getTime()+1000)} WHERE id=${id}`;
 expect(await pg`SELECT id FROM persistent_storage_intervals WHERE resource_id=${id}`).toHaveLength(before.length);
 await pg`UPDATE volumes SET usage_reconciled_at=${new Date(now.getTime()+3600000)} WHERE id=${id}`;
 expect(await pg`SELECT id FROM persistent_storage_intervals WHERE resource_id=${id}`).toHaveLength(before.length+1);
});
dbTest('cross-month settlement splits receipt and ledger metadata',async()=>{
 const o=await org();const id=await volume(o);const start=new Date('2026-09-30T23:00:00Z');
 await pg`UPDATE persistent_storage_intervals SET started_at=${start},settled_through=${start} WHERE resource_id=${id}`;
 await samplePersistentStorageBilling({now:new Date('2026-10-01T01:00:00Z')});
 const rows=await pg`SELECT usage_day,amount_micros::int AS n FROM persistent_storage_usage WHERE org_id=${o} ORDER BY usage_day`;
 expect([...rows]).toEqual([{usage_day:'2026-09-30',n:2000},{usage_day:'2026-10-01',n:2000}]);
 const ledger=await pg`SELECT metadata->>'period' AS period,(-amount_micros)::int AS n FROM credit_ledger WHERE org_id=${o} ORDER BY metadata->>'period'`;
 expect([...ledger]).toEqual([{period:'2026-09-01T00:00:00.000Z',n:2000},{period:'2026-10-01T00:00:00.000Z',n:2000}]);
});
dbTest('config row insert/update/delete all capture immutable billing epochs',async()=>{
 const before=await pg`SELECT count(*)::int AS n FROM persistent_storage_config_epochs`;
 await pg`UPDATE app_config SET value='false'::jsonb WHERE key='flags.bill_persistent_storage'`;
 await pg`DELETE FROM app_config WHERE key='billing.local_volume_gib_hour_micros'`;
 await pg`INSERT INTO app_config(key,value,updated_by) VALUES('billing.local_volume_gib_hour_micros','2500'::jsonb,'storage-test')`;
 const rows=await pg`SELECT settings FROM persistent_storage_config_epochs ORDER BY id`;
 expect(rows.length).toBe(before[0]!.n+3);
 expect(rows.at(-1)!.settings['billing.local_volume_gib_hour_micros']).toBe(2500);
 expect(rows.at(-2)!.settings['billing.local_volume_gib_hour_micros']).toBeUndefined();
 expect(rows.at(-3)!.settings['flags.bill_persistent_storage']).toBe(false);
});
dbTest('enforcement off defers owed history; resume bills old debt but never the off interval',async()=>{
 const o=await org();const id=await volume(o);const [e]=await pg`SELECT settings FROM persistent_storage_config_epochs ORDER BY id DESC LIMIT 1`;
 await pg`INSERT INTO persistent_storage_config_epochs(effective_at,settings) VALUES(${hour(1)},${pg.json({...e.settings,'flags.billing_enforced':false})})`;
 const off=await samplePersistentStorageBilling({now:hour(2)});expect(off.deferred).toBe(1);expect((await totals(o)).debit).toBe(0);
 const [r]=await pg`SELECT settled_through FROM persistent_storage_intervals WHERE resource_id=${id}`;expect(new Date(r.settled_through).getTime()).toBe(base.getTime());
 await pg`INSERT INTO persistent_storage_config_epochs(effective_at,settings) VALUES(${hour(2)},${pg.json(e.settings)})`;
 await samplePersistentStorageBilling({now:hour(3)});expect((await totals(o)).amount).toBe(6000);expect((await totals(o)).debit).toBe(4000);
});
dbTest('allowlist removal preserves debt without starving an eligible org',async()=>{
 const paused=await org();const active=await org();await volume(paused);await volume(active);const [e]=await pg`SELECT settings FROM persistent_storage_config_epochs ORDER BY id DESC LIMIT 1`;
 await pg`INSERT INTO persistent_storage_config_epochs(effective_at,settings) VALUES(${hour(1)},${pg.json({...e.settings,'billing.enforce_org_allowlist':[active]})})`;
 await samplePersistentStorageBilling({now:hour(2),limit:1});await samplePersistentStorageBilling({now:hour(2),limit:1});
 expect((await totals(paused)).debit).toBe(0);expect((await totals(active)).debit).toBe(4000);
 await pg`INSERT INTO persistent_storage_config_epochs(effective_at,settings) VALUES(${hour(2)},${pg.json(e.settings)})`;
 await samplePersistentStorageBilling({now:hour(3)});expect((await totals(paused)).debit).toBe(4000);
});
