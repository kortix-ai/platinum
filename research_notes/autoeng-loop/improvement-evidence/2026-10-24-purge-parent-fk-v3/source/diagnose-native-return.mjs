import postgres from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/postgres';
const pg=postgres('postgres://postgres@pt-pfkv3-pg/pfkv3_precision_control',{max:1,prepare:false,onnotice:()=>{}});
const record={scope:'Diagnostic only on retained failed owned clone: SET created_at=created_at inside transaction then ROLLBACK. Does not repeat original+1us control or change any committed row.'};
try{
 await pg.begin(async tx=>{
  record.before=[...await tx`SELECT id,created_at::text AS timestamp_text,date_trunc('milliseconds',created_at)::text AS millisecond_text,to_jsonb(s) AS data FROM sandboxes s WHERE id='pfk-child-live-0'`];
  record.returned=[...await tx`UPDATE sandboxes s SET created_at=created_at WHERE id='pfk-child-live-0' RETURNING id,created_at::text AS timestamp_text,date_trunc('milliseconds',created_at)::text AS millisecond_text,to_jsonb(s) AS data`];
  record.readback=[...await tx`SELECT id,created_at::text AS timestamp_text,date_trunc('milliseconds',created_at)::text AS millisecond_text,to_jsonb(s) AS data FROM sandboxes s WHERE id='pfk-child-live-0'`];
  throw Error('ROLLBACK_DIAGNOSTIC_ONLY');
 });
}catch(error){if(!(error instanceof Error)||error.message!=='ROLLBACK_DIAGNOSTIC_ONLY')throw error;record.rolledBack=true}
record.independentAfterRollback=[...await pg`SELECT id,created_at::text AS timestamp_text,date_trunc('milliseconds',created_at)::text AS millisecond_text,to_jsonb(s) AS data FROM sandboxes s WHERE id='pfk-child-live-0'`];
record.returnKeys=Object.keys(record.returned[0]);record.readbackKeys=Object.keys(record.readback[0]);
record.directEqual=JSON.stringify(record.returned)===JSON.stringify(record.readback);
record.returnJson=JSON.stringify(record.returned);record.readbackJson=JSON.stringify(record.readback);
record.committedStateUnchanged=JSON.stringify(record.before)===JSON.stringify(record.independentAfterRollback);
await Bun.write('/proof/native-return-rollback-diagnosis.json',JSON.stringify(record,null,2));await pg.end();
