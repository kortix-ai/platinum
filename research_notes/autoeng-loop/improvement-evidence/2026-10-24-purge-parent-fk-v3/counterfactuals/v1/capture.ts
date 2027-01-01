import {mock} from 'bun:test';
import {PgDialect} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/drizzle-orm/pg-core';
const captured:any[]=[];
const db={execute:async(q:any)=>{captured.push(new PgDialect().sqlToQuery(q));return []}};
mock.module('/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/src/db/client.ts',()=>({db,dbControl:db}));
// Capture boundary: register the execute interceptor before loading the production module.
const {purgeSoftDeletedSandboxes}=await import('/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/src/reconciler.ts');
const result=await purgeSoftDeletedSandboxes();
await Bun.write('/proof/production-query-audit154.json',JSON.stringify({method:'Invoke unmodified exported purgeSoftDeletedSandboxes; capture its dbControl.execute SQL via production PgDialect. Capture has no database and no timing claim.',result,captured},null,2));
process.exit(0);
