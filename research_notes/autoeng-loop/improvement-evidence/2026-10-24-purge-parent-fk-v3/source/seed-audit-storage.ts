import postgres from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/postgres';
const options={max:1,prepare:false,onnotice:()=>{}};
const pg=postgres('postgres://postgres@pt-pfkv3-pg/pfkv3_template',options),verify=postgres('postgres://postgres@pt-pfkv3-pg/pfkv3_template',options);
const traces=[];
for(const id of ['pfk-user31','pfk-system91','pfk-archived31','pfk-system45']){
 const descriptor=id==='pfk-system91'?'owned/system91/immutable-resume-v2.json':null;
 const archive=id==='pfk-user31'?'owned/user31/archive.tar.zst':null;
 const returned=[...await pg`UPDATE sandboxes SET backup_s3_bucket='pfk-backup',archive_s3_key=${archive},archive_s3_bucket=${archive?'pfk-archive':null},snap_refs_descriptor_key=${descriptor},snap_refs_bucket=${descriptor?'pfk-snapshot':null} WHERE id=${id} RETURNING id,org_id,backup_s3_key,backup_s3_bucket,archive_s3_key,archive_s3_bucket,snap_refs_descriptor_key,snap_refs_bucket`];
 const readback=[...await verify`SELECT id,org_id,backup_s3_key,backup_s3_bucket,archive_s3_key,archive_s3_bucket,snap_refs_descriptor_key,snap_refs_bucket FROM sandboxes WHERE id=${id}`];
 const expected={id,org_id:'pfk-target',backup_s3_key:'owned/'+id.slice(4),backup_s3_bucket:'pfk-backup',archive_s3_key:archive,archive_s3_bucket:archive?'pfk-archive':null,snap_refs_descriptor_key:descriptor,snap_refs_bucket:descriptor?'pfk-snapshot':null};
 const returnOracle=JSON.stringify(returned)===JSON.stringify([expected]),readbackOracle=JSON.stringify(readback)===JSON.stringify([expected]);
 traces.push({expected,returned,readback,returnOracle,readbackOracle});if(!returnOracle||!readbackOracle)throw Error('Exact bucket ownership fixture mismatch '+id);
}
await Bun.write('/proof/common-audit-storage-model.json',JSON.stringify({scope:'Identical owned DB metadata fixture for both arms, not S3 bytes or async completion timing.',traces},null,2));await pg.end();await verify.end();
