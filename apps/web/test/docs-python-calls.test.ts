// Python examples that crash when a reader runs them. On 2026-11-16 a type-check of every published ```python block
// against platinum-sdk 0.7.1 (pyright, one file per block) found two calls that raise TypeError at the first line:
//   - client.request("PUT", "/v1/billing/limits", {...}): request() takes the body as `json=` only, so a third
//     positional argument raises "Platinum.request() takes 3 positional arguments but 4 were given" (api-keys.md,
//     billing.md x3);
//   - parent["id"] / sbx["id"]: a Sandbox is an object with .id, so subscripting it raises "'Sandbox' object is not
//     subscriptable" (sandboxes.md x3, api-keys.md).
// The TypeScript twins were right: the TS request() takes the body third and the TS Sandbox has .id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const DOCS = resolve(WEB, '..', '..', 'docs');

// The same exclude rule as scripts/sync-docs.mjs.
const excluded = new Set(readFileSync(join(WEB, 'docs-site-exclude.txt'), 'utf8').split('\n')
  .map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
const excludedDirs = [...excluded].filter((l) => l.endsWith('/'));
const isExcluded = (rel: string) => excluded.has(rel) || excluded.has(rel.split('/').pop()!)
  || excludedDirs.some((d) => rel.startsWith(d));
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) =>
  statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [relative(DOCS, join(dir, n))]);

type Block = { rel: string; line: number; code: string };
const blocks: Block[] = walk(DOCS).filter((r) => r.endsWith('.md') && !isExcluded(r)).flatMap((rel) => {
  const src = readFileSync(join(DOCS, rel), 'utf8');
  return [...src.matchAll(/```(?:python|py)[^\n]*\n([\s\S]*?)```/g)]
    .map((m) => ({ rel, line: src.slice(0, m.index).split('\n').length + 1, code: m[1] }));
});
/** doc:line of offset `i` inside block `b`, and the code there on one line. */
const where = (b: Block, i: number) => `${b.rel}:${b.line + b.code.slice(0, i).split('\n').length - 1}`;
const snippet = (s: string) => s.replace(/\s+/g, ' ').slice(0, 48);

/** The top-level arguments of the call whose "(" is at `open`, split on commas outside brackets and strings. */
function callArgs(code: string, open: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote = '';
  let start = open + 1;
  for (let i = open + 1; i < code.length; i++) {
    const c = code[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) {
      if (depth === 0) {
        if (code.slice(start, i).trim()) args.push(code.slice(start, i).trim());
        return args;
      }
      depth--;
    } else if (c === ',' && depth === 0) {
      args.push(code.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}
const isKeyword = (arg: string) => /^[A-Za-z_]\w*\s*=(?!=)/.test(arg) || arg.startsWith('*');

test('the argument splitter reads positional and keyword arguments', () => {
  const code = 'client.request("PUT", f"/v1/x/{a}", {"k": [1, 2]}, timeout=3)';
  const args = callArgs(code, code.indexOf('('));
  assert.deepEqual(args, ['"PUT"', 'f"/v1/x/{a}"', '{"k": [1, 2]}', 'timeout=3']);
  assert.deepEqual(args.map(isKeyword), [false, false, false, true]);
});

test('every Python client.request() passes only the method and path positionally, the body as json=', () => {
  const hits: string[] = [];
  let calls = 0;
  for (const b of blocks) {
    for (const m of b.code.matchAll(/\bclient\.request\(/g)) {
      calls++;
      const positional = callArgs(b.code, m.index + m[0].length - 1).filter((a) => !isKeyword(a));
      if (positional.length > 2) hits.push(`${where(b, m.index)}: ${positional.length} positional arguments, third: ${snippet(positional[2])}`);
    }
  }
  assert.ok(calls >= 10, `found the published request() examples (${calls})`);
  assert.deepEqual(hits, []);
});

test('no Python example subscripts a Sandbox: it has .id, not ["id"]', () => {
  // Names the published examples bind to a Sandbox (sandboxes.create and sandboxes.connect return one; get, fork and
  // clone return dicts). `parent` is never bound on its page; its TS twin reads parent.id off a created sandbox.
  const sandboxNames = new Set(['parent']);
  for (const b of blocks) {
    for (const m of b.code.matchAll(/^\s*([A-Za-z_]\w*)\s*=\s*\w+\.sandboxes\.(?:create|connect)\(/gm)) sandboxNames.add(m[1]);
  }
  assert.ok(sandboxNames.has('sbx'), `found the sandbox handles (${[...sandboxNames].join(', ')})`);
  const hits: string[] = [];
  for (const b of blocks) {
    for (const m of b.code.matchAll(/\b([A-Za-z_]\w*)\[["']/g)) {
      if (sandboxNames.has(m[1])) hits.push(`${where(b, m.index)}: ${snippet(b.code.slice(m.index))}`);
    }
  }
  assert.deepEqual(hits, []);
});
