import postgres from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/postgres';
import {drizzle} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/drizzle-orm/postgres-js';
import {migrate} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/drizzle-orm/postgres-js/migrator';
const root='/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/drizzle/migrations';
const journal=await Bun.file(root+'/meta/_journal.json').json();
const base={...journal,entries:journal.entries.filter(entry=>entry.idx<=152)};
// Historical journal indices have gaps; use the actual immutable entries, not idx+1 as a row count.
if(base.entries[0]?.idx!==0||base.entries.at(-1)?.idx!==152||base.entries.at(-1)?.tag!=='0152_sandbox_worker_associations')throw Error('Unexpected immutable base journal');
for(const entry of base.entries)await Bun.write('/proof/base152/'+entry.tag+'.sql',Bun.file(root+'/'+entry.tag+'.sql'));
await Bun.write('/proof/base152/meta/_journal.json',JSON.stringify(base,null,2));
const pg=postgres('postgres://postgres@pt-pfkv3-pg/pfkv3_template',{max:1,prepare:false,onnotice:()=>{}});
await migrate(drizzle(pg),{migrationsFolder:'/proof/base152'});
await Bun.write('/proof/base152-migration-readback.json',JSON.stringify(await pg`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`,null,2));
await pg.end();
