// Emit CJS-flavored declaration twins (.d.cts) so TypeScript consumers using
// require() under module:node16/nodenext typecheck (TS1479 otherwise: with
// "type":"module", a lone index.d.ts is ESM-flavored and cannot be required).
// The twins are byte-identical apart from relative specifiers: .js → .cjs, so
// each .d.cts resolves its siblings' .d.cts instead of the ESM .d.ts.
//
// The file list is DISCOVERED, not hardcoded: a hardcoded one silently omits
// the twin for every module added later, and the failure surfaces only in a
// consumer's require() build as TS1479 on an import the package's own tests
// never exercise.
import { readdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';

const mods = readdirSync('dist')
  .filter((f) => f.endsWith('.d.ts'))
  .map((f) => f.slice(0, -'.d.ts'.length));
for (const f of mods) {
  const src = readFileSync(`dist/${f}.d.ts`, 'utf8');
  writeFileSync(`dist/${f}.d.cts`, src.replace(/\.js(?=['"])/g, '.cjs'));
}
copyFileSync('dist/generated/schema.d.ts', 'dist/generated/schema.d.cts');
console.log(`build-cts: wrote dist/{${mods.join(',')}}.d.cts + generated/schema.d.cts`);
