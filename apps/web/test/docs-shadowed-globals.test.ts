// A docs example that names a variable after a global breaks when a reader runs it. docs/processes.md opened with
// `const process = await sandbox.process.start(…)` and then `process.stdout.write(event.text)`: the handle shadowed
// Node's process, so the copied example threw "Cannot read properties of undefined (reading 'write')". Found
// 2026-11-16 by type-checking every published ```ts block against @platinum-dev/sdk 0.10.1 (TS2339 on that line).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const DOCS = resolve(WEB, '..', '..', 'docs');
const excluded = readFileSync(join(WEB, 'docs-site-exclude.txt'), 'utf8').split('\n').map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'));
const isExcluded = (rel: string) => excluded.some((e) => rel === e || rel.split('/').pop() === e || (e.endsWith('/') && rel.startsWith(e)));
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]);
const GLOBALS = ['process', 'console', 'window', 'document', 'globalThis', 'fetch', 'URL', 'Response', 'Request', 'Buffer', 'crypto'];

test('no published TypeScript or JavaScript example declares a variable named after a global', () => {
  const hits: string[] = [];
  let blocks = 0;
  for (const p of walk(DOCS).filter((f) => f.endsWith('.md'))) {
    const rel = relative(DOCS, p);
    if (isExcluded(rel)) continue;
    const src = readFileSync(p, 'utf8');
    for (const m of src.matchAll(/```(?:ts|typescript|js|javascript)[^\n]*\n([\s\S]*?)```/g)) {
      blocks++;
      for (const g of GLOBALS) {
        const decl = new RegExp(`\\b(?:const|let|var)\\s+${g}\\b|\\b(?:const|let|var)\\s*\\{[^}]*\\b${g}\\b[^}]*\\}\\s*=`);
        if (decl.test(m[1])) hits.push(`${rel}:${src.slice(0, m.index).split('\n').length + 1} declares ${g}`);
      }
    }
  }
  assert.ok(blocks > 100, `scanned the published examples (${blocks} blocks)`);
  assert.deepEqual(hits, []);
});
