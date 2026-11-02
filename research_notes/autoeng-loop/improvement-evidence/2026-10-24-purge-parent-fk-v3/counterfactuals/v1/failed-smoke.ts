import postgres from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/postgres';
const admin=postgres('postgres://postgres@pt-pfk-pg/postgres',{max:1,prepare:false,onnotice:()=>{}});
const name=process.argv[2];if(!/^pfk_failed_[a-z]+$/.test(name))throw Error('Invalid owned DB name');
await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE pfk_template`);
const pg=postgres('postgres://postgres@pt-pfk-pg/'+name,{max:2,prepare:false,onnotice:()=>{}}),verify=postgres('postgres://postgres@pt-pfk-pg/'+name,{max:1,prepare:false,onnotice:()=>{}});
const captured=await Bun.file('/proof/failed-start-source-queries.json').json();
const ids=['emptyold','emptyyoung','dataold','datayoung'];
for(const kind of ids){
 await pg`INSERT INTO sandboxes(id,org_id,template_id,state,cpu,ram_mb,disk_gb,stopped_at,backup_s3_key,backup_state,error_message) VALUES (${'fs-'+kind},'pfk-target','pfk-template','failed-start',1,512,2,now()-make_interval(hours=>${kind==='emptyold'?48:kind==='emptyyoung'?12:kind==='dataold'?31*24:29*24}),${kind.startsWith('data')?'owned/fs-'+kind:null},${kind.startsWith('data')?'completed':null},'preserve audit')`;
 if(kind.endsWith('old'))for(const child of ['live','soft','foreign'])await pg`INSERT INTO sandboxes(id,org_id,template_id,state,cpu,ram_mb,disk_gb,parent_id,deleted_at) VALUES (${'fs-child-'+kind+'-'+child},${child==='foreign'?'pfk-foreign':'pfk-target'},'pfk-template','archived',1,512,2,${'fs-'+kind},${child==='soft'?new Date(Date.now()-86400000):null})`;
}
const before=[...await verify`SELECT * FROM sandboxes WHERE id LIKE 'fs-%' ORDER BY id`],auditBefore=[...await verify`SELECT * FROM sandbox_deletions ORDER BY id`];
const returned=[];
for(const q of captured.queries)returned.push([...await pg.unsafe(q.sql,q.params)]);
const after=[...await verify`SELECT * FROM sandboxes WHERE id LIKE 'fs-%' ORDER BY id`],auditAfter=[...await verify`SELECT * FROM sandbox_deletions ORDER BY id`];
const eligible=['fs-emptyold','fs-dataold'];
const expected=before.filter(r=>!eligible.includes(r.id)).map(r=>({...r,parent_id:r.id.startsWith('fs-child-')?null:r.parent_id}));
if(JSON.stringify(after)!==JSON.stringify(expected))throw Error('Full failed-start retained/child rows changed');
if(JSON.stringify(returned[0].map(r=>r.id))!==JSON.stringify(['fs-emptyold'])||JSON.stringify(returned[1].map(r=>r.id))!==JSON.stringify(['fs-dataold']))throw Error('Failed-start RETURNING identity mismatch');
const old=auditAfter.filter(r=>!r.hard_deleted),hard=auditAfter.filter(r=>r.hard_deleted);
if(JSON.stringify(old)!==JSON.stringify(auditBefore)||hard.length!==2)throw Error('Failed-start audit preservation mismatch');
for(const row of hard){const original=before.find(r=>r.id===row.sandbox_id);if(!original||!eligible.includes(row.sandbox_id)||row.org_id!==original.org_id||row.error_message!==original.error_message||row.backup_s3_key!==original.backup_s3_key||row.prev_state!=='failed-start'||row.new_state!==null)throw Error('Failed-start audit preimage mismatch')}
await Bun.write('/proof/'+name+'.json',JSON.stringify({scope:'Source-extracted production failed-start DELETE correctness only; not a latency experiment.',before,returned,after,auditBefore,auditAfter},null,2));
await pg.end();await verify.end();await admin.unsafe(`DROP DATABASE "${name}"`);const absent=await admin`SELECT datname FROM pg_database WHERE datname=${name}`;if(absent.length)throw Error('Owned failed-start DB remains');await Bun.write('/proof/'+name+'-cleanup.json',JSON.stringify({name,absent}));await admin.end();
