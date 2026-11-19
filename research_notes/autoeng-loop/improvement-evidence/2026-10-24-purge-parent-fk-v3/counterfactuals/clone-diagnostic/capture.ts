import {mock} from 'bun:test';
import {PgDialect} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/drizzle-orm/pg-core';
import type {SQL} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/drizzle-orm';
const captured:{sql:string;params:unknown[]}[]=[];
const db={execute:async(query:SQL)=>{captured.push(new PgDialect().sqlToQuery(query));return []}};
mock.module('/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/src/db/client.ts',()=>({db,dbControl:db}));
// Capture boundary: load the production module only after registering its execute interceptor.
const {purgeSoftDeletedSandboxes}=await import('/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/src/reconciler.ts');
const result=await purgeSoftDeletedSandboxes();
await Bun.write('/proof/production-query-audit154.json',JSON.stringify({method:'Fresh invocation of unmodified production export with dbControl.execute capture through production PgDialect. Capture has no DB or timing claim.',result,captured},null,2));
process.exit(0);
