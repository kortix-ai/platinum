// Inter is split by script (scripts/build-inter-subsets.py → app/fonts/inter.ts). Until 2026-11-16 every page
// preloaded the complete 350,460-byte Inter.woff2 (Greek, Cyrillic, Vietnamese, IPA...) to show Latin text; a Latin
// page now downloads the Latin file alone and any other script still renders in Inter, fetched on demand through its
// face's unicode-range. These tests keep the committed files, the generated module and the layout in step.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const MOD = readFileSync(join(WEB, 'app/fonts/inter.ts'), 'utf8');
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

type Face = { ident: string; file: string; preload: boolean; cps: Set<number> };
function parseRange(spec: string) {
  const out = new Set<number>();
  for (const part of spec.split(',').map((s) => s.trim().replace('U+', ''))) {
    const [a, b] = part.split('-').map((h) => parseInt(h, 16));
    for (let c = a; c <= (b ?? a); c++) out.add(c);
  }
  return out;
}
const faces: Face[] = [...MOD.matchAll(/export const (\w+) = localFont\(\{\s*src: '\.\/inter\/([\w-]+\.woff2)',[\s\S]*?preload: (true|false),[\s\S]*?unicode-range', value: '([^']+)'/g)]
  .map((m) => ({ ident: m[1], file: m[2], preload: m[3] === 'true', cps: parseRange(m[4]) }));
const latin = faces.find((f) => f.file === 'Inter-latin.woff2')!;

test('every face file is the one the generator wrote, from the complete font it names', () => {
  assert.equal(faces.length, 5);
  const [, srcSha] = MOD.match(/\/\/ source {2}Inter\.woff2 {2}sha256 ([0-9a-f]{64})/)!;
  assert.equal(sha(join(WEB, 'app/fonts/inter/Inter.woff2')), srcSha, 'Inter.woff2 changed: re-run the script');
  for (const f of faces) {
    const path = join(WEB, 'app/fonts/inter', f.file);
    assert.ok(existsSync(path), f.file);
    const m = MOD.match(new RegExp(`// file {4}${f.file.replace('.', '\\.')} {2}(\\d+) codepoints {2}(\\d+) bytes {2}sha256 ([0-9a-f]{64})`))!;
    assert.ok(m, `${f.file} has a header line`);
    assert.equal(sha(path), m[3], `${f.file} is not the file the generator wrote`);
    assert.equal(statSync(path).size, Number(m[2]));
    assert.equal(f.cps.size, Number(m[1]), `${f.file}: unicode-range and header disagree`);
  }
});

test('the faces cover the complete font once each: no codepoint lost, none in two faces', () => {
  const [, total] = MOD.match(/cover\s*\/\/ the (\d+) codepoints of app\/fonts\/inter\/Inter\.woff2/)!;
  const seen = new Set<number>();
  for (const f of faces) for (const c of f.cps) {
    assert.ok(!seen.has(c), `U+${c.toString(16)} is in two faces`);
    seen.add(c);
  }
  assert.equal(seen.size, Number(total));
});

test('only the Latin face is preloaded, it leads the stack, and it alone makes the fallback face', () => {
  assert.deepEqual(faces.filter((f) => f.preload).map((f) => f.file), ['Inter-latin.woff2']);
  assert.match(MOD, /const faces = \[interLatin, /);
  assert.match(MOD, /\.\.\.families\(interLatin\)\.slice\(1\)/);
  for (const f of faces.filter((x) => !x.preload)) {
    assert.match(MOD, new RegExp(`export const ${f.ident} = localFont\\(\\{[\\s\\S]*?adjustFontFallback: false,`));
  }
});

test('every character the published docs print is in the preloaded Latin face, ASCII included', () => {
  const excluded = readFileSync(join(WEB, 'docs-site-exclude.txt'), 'utf8').split('\n').map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const DOCS = resolve(WEB, '..', '..', 'docs');
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]);
  const missing = new Map<string, string>();
  for (const p of walk(DOCS).filter((p) => p.endsWith('.md'))) {
    const rel = relative(DOCS, p);
    if (excluded.some((e) => rel === e || rel.split('/').pop() === e || (e.endsWith('/') && rel.startsWith(e)))) continue;
    for (const ch of readFileSync(p, 'utf8')) {
      const c = ch.codePointAt(0)!;
      if (c >= 0x20 && c !== 0x7f && !latin.cps.has(c)) missing.set(ch, rel);
    }
  }
  // ✕ (dev-sandbox.md) is not in Inter at all: it falls back to a system font, as it did with the complete font.
  missing.delete('✕');
  assert.deepEqual([...missing].map(([ch, rel]) => `${ch} U+${ch.codePointAt(0)!.toString(16)} (${rel})`), []);
});

test('app/layout.tsx stacks every face in --font-inter and loads no complete font', () => {
  const layout = readFileSync(join(WEB, 'app/layout.tsx'), 'utf8');
  assert.match(layout, /import \{ interStack, interVariables \} from "\.\/fonts\/inter";/);
  assert.match(layout, /className=\{`\$\{jetbrains\.variable\} \$\{interVariables\}`\}/);
  assert.match(layout, /style=\{\{ \["--font-inter" as string\]: interStack \}\}/);
  assert.doesNotMatch(layout + MOD, /Inter\.woff2['"]/, 'nothing loads the complete font');
});
