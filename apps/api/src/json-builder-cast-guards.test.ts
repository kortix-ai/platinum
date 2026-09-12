// A bound parameter inside a JSON builder must carry an explicit ::type cast.
//
// THIS CLASS HAS SHIPPED THREE TIMES, and every time it was a silent, total
// outage of the feature that contained it:
//
//   hostHealth.ts:179       PR #473 — every host logged it, edgeOk was never
//                           written, so the edge containment could never fire.
//   api/hosts.ts:2580       PR #722 — caught and cast 29 minutes later.
//   templatePrewarm.ts:482  PR #722 — the SAME PR, the SAME construct, missed.
//                           456 errors an hour for nine days, zero prewarms.
//
// The mechanism: postgres.js sends plain JS strings, numbers and null with type
// OID 0 (unspecified). jsonb_build_object/_array are variadic "any" and to_jsonb
// is polymorphic, so Postgres has nothing to infer from and rejects the ENTIRE
// statement at PARSE time with 42P18 (or 42804 for to_jsonb). It fails 100% of
// the time, and every one of these call sites wraps its query in a catch that
// logs a warning — so the feature goes inert instead of loud.
//
// Booleans and Dates happen to survive because postgres.js types them (OID 16 /
// 1184). That is a driver implementation detail, not a contract, and it is why
// this guard requires a cast on ALL of them rather than trying to guess the JS
// type from source.
//
// WHY A GUARD AND NOT A COMMENT. #473 left a warning comment at the call site
// AND an integration test. Neither travelled: the comment lived in hostHealth.ts
// and the test hand-copied that one UPDATE, so #722 reintroduced the bug in two
// other files without either firing. A repo-wide source assertion travels.
// Same technique, and same rationale, as db-client-guards.test.ts next door.
//
// SCOPE, kept narrow so it stays free of false positives: only parameters in the
// builder's OWN argument list (paren depth 1). A parameter nested inside another
// call — coalesce(${x}, ''), make_interval(mins => ${n}) — takes its type from
// that call's signature and is genuinely safe. Fragments (${sql`...`}) and
// drizzle column references are SQL text, not bind parameters.
//
// `CASE WHEN ${x} THEN` is excluded on purpose and not by luck: WHEN supplies a
// boolean context, so Postgres resolves an unknown parameter there. Verified
// against real Postgres 16 — `jsonb_build_object('k', CASE WHEN $1 THEN 1 ELSE 0
// END)` parses with a bare string parameter, where a bare value argument does
// not. Without this rule the guard reports scripts/alert-cron.ts:965, which is
// correct code.
//
// Backstop for what a source scan cannot see (concatenated SQL, polymorphic
// nesting): templatePrewarm.prewarm.int.test.ts executes the real pass against a
// real Postgres.
import { test, expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// The same roots CI's api-unit / api-int lanes walk, so nothing a test runs can
// hide from the guard.
const API_ROOT = join(import.meta.dir, '..');
const ROOTS = ['src', 'scripts'].map((d) => join(API_ROOT, d));
const BUILDER = /\b(?:jsonb_build_object|json_build_object|jsonb_build_array|json_build_array|to_jsonb|to_json)\s*\(/g;

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) tsFiles(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** Names imported from db/schema: `${hosts.metadata}` is a column, not a param. */
function schemaNames(src: string): Set<string> {
  const names = new Set<string>();
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"][^'"]*(?:db\/)?schema['"]/g)) {
    for (const part of m[1].split(',')) names.add((part.split(/\s+as\s+/).pop() ?? '').trim());
  }
  return names;
}

/** Uncast `${...}` sitting directly in a JSON builder's argument list. */
function scan(file: string, src: string): string[] {
  const schema = schemaNames(src);
  const hits: string[] = [];
  BUILDER.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BUILDER.exec(src))) {
    const builder = m[0].replace(/\s*\($/, '');
    let depth = 0;
    for (let i = m.index + m[0].length - 1; i < src.length; i++) {
      const ch = src[i];
      // Step over SQL string literals so a paren or quote inside one cannot
      // desynchronise the depth counter.
      if (ch === "'") {
        i++;
        while (i < src.length && !(src[i] === "'" && src[i - 1] !== '\\')) i++;
        continue;
      }
      if (ch === '(') { depth++; continue; }
      if (ch === ')') { depth--; if (depth === 0) break; continue; }
      if (depth !== 1 || ch !== '$' || src[i + 1] !== '{') continue;
      const m2Start = i;
      let braces = 0;
      let j = i + 1;
      for (; j < src.length; j++) {
        if (src[j] === '{') braces++;
        else if (src[j] === '}') { braces--; if (braces === 0) break; }
      }
      const body = src.slice(i + 2, j).trim();
      i = j;
      if (src.slice(j + 1, j + 3) === '::') continue;             // already cast
      if (body.includes('`') || /^sql\b/.test(body)) continue;    // SQL fragment
      if (schema.has(body.split(/[.\[]/)[0])) continue;           // drizzle column
      if (/\bWHEN\s*$/.test(src.slice(Math.max(0, i - 40), m2Start))) continue; // CASE WHEN: boolean context
      hits.push(`${file.slice(API_ROOT.length + 1)}:${src.slice(0, j).split('\n').length}  ${builder}(… \${${body}} …)`);
    }
  }
  return hits;
}

test('every bound parameter inside a JSON builder carries an explicit ::type cast', () => {
  const hits = ROOTS.flatMap((r) => tsFiles(r)).flatMap((f) => scan(f, readFileSync(f, 'utf8')));
  expect(
    hits.join('\n'),
    'An uncast bind parameter inside a variadic-"any" JSON builder makes Postgres reject the WHOLE ' +
      'statement at parse time with 42P18 "could not determine data type of parameter $n". It fails ' +
      '100% of the time and these call sites swallow it into a log line, so the feature goes silently ' +
      'inert (prod: 456 errors/hour for nine days). Add an explicit cast: ${x}::text / ::int / ' +
      '::boolean / ::jsonb.',
  ).toBe('');
});
