import postgres from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/postgres';
const pre=await Bun.file('/proof/baseline-state-main153-native.json').json();
const original=pre.children.find(row=>row.id==='pfk-child-live-0');
const pg=postgres('postgres://postgres@pt-pfkv3-pg/pfkv3_precision_control',{max:1,prepare:false,onnotice:()=>{}});
const rows=[...await pg`SELECT id,created_at::text AS actual_native_text,${original.created_at}::timestamptz::text AS inferred_timestamp_bind,${original.created_at}::text::timestamptz::text AS explicit_text_bind,created_at=${original.created_at}::timestamptz AS inferred_matches,created_at=${original.created_at}::text::timestamptz AS text_matches FROM sandboxes WHERE id=${original.id}`];
await Bun.write('/proof/native-bind-precision-diagnosis.json',JSON.stringify({scope:'Read-only diagnosis, not a new mutation/control/retry or rescore.',inputNativeJSON:original.created_at,rows,driverEvidence:'postgres/src/types.js:28-32 timestamp serialize converts string through new Date(x).toISOString(); connection.js:649-653 infers boundOID;971-984 applies OID serializer. Explicit::text keeps OID25 until server-side timestamp cast.'},null,2));
await pg.end();
