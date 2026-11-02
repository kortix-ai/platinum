import ts from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/typescript';
import {PgDialect} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/drizzle-orm/pg-core';
import {sql} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/drizzle-orm';
import type {SQL} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/node_modules/drizzle-orm';
import {sandboxes} from '/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/src/db/schema';
const path='/Users/vukasinkubet/dev/platinum-purge-parent-fk/apps/api/src/reconciler.ts';
const source=await Bun.file(path).text();
const tree=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true);
const wanted=['NEVER_HELD_DATA_SQL','FAILED_START_KEEP_DAYS','FAILED_START_KEEP_MAX','failedStartTTL','reapedFailedStart','reapedWithData'];
const declarations=new Map<string,{source:string;line:number}>();
function visit(node:ts.Node){
 if(ts.isVariableStatement(node))for(const declaration of node.declarationList.declarations){
  if(ts.isIdentifier(declaration.name)&&wanted.includes(declaration.name.text))declarations.set(declaration.name.text,{source:node.getText(tree),line:tree.getLineAndCharacterOfPosition(node.getStart(tree)).line+1});
 }
 ts.forEachChild(node,visit);
}
visit(tree);
const fragments=wanted.map(name=>{const fragment=declarations.get(name);if(!fragment)throw Error('Missing production declaration '+name);return {name,...fragment}});
const queries:ReturnType<PgDialect['sqlToQuery']>[]=[];
const db={execute:async(query:SQL)=>{queries.push(new PgDialect().sqlToQuery(query));return []}};
const program=new Bun.Transpiler({loader:'ts'}).transformSync(fragments.map(f=>f.source).join('\n'));
// Runtime-selected AST declarations are executed verbatim; not a hand-rewritten SQL predicate.
await new Function('db','sql','sandboxes','return (async()=>{'+program+'})()')(db,sql,sandboxes);
await Bun.write('/proof/failed-start-source-queries.json',JSON.stringify({scope:'Correctness only, never the timing objective. Execute verbatim source AST statements and production Drizzle expressions; not the whole control loop.',path,fragments,queries},null,2));
