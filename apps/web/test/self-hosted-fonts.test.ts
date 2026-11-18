// No web font is fetched from Google at build time. next/font/google downloads its files from Google Fonts while
// `next build` runs, and two of the last 100 web deploys failed there with "next/font/google queries have exactly
// one entry": main on 2026-11-14 and the prod deploy of 3af3d0691 on 2026-11-16, which needed a rerun before the
// release reached www.platinum.dev. Inter had already moved to next/font/local for the same error (README.md);
// JetBrains Mono and IBM Plex Sans now ship as the files prod served, one face per script.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]);

test('no source file loads a font through next/font/google', () => {
  const hits = ['app', 'components', 'lib'].flatMap((d) => walk(join(WEB, d)))
    .filter((f) => /\.(tsx?|mjs|jsx?)$/.test(f))
    .filter((f) => /from\s+['"]next\/font\/google['"]/.test(readFileSync(f, 'utf8')))
    .map((f) => relative(WEB, f));
  assert.deepEqual(hits, []);
});

const MODULES = [
  { module: 'app/fonts/jetbrains-mono.ts', dir: 'app/fonts/jetbrains-mono', file: 'JetBrainsMono', stack: 'jetbrainsStack' },
  { module: 'app/fonts/ibm-plex-sans.ts', dir: 'app/fonts/ibm-plex-sans', file: 'IBMPlexSans', stack: 'plexStack' },
];
const SUBSETS = ['latin', 'latin-ext', 'vietnamese', 'cyrillic', 'cyrillic-ext', 'greek'];

for (const m of MODULES) {
  test(`${m.module}: one WOFF2 face per script, each file the one its header names, only Latin preloaded`, () => {
    const src = readFileSync(join(WEB, m.module), 'utf8');
    for (const sub of SUBSETS) {
      const name = `${m.file}-${sub}.woff2`;
      const bytes = readFileSync(join(WEB, m.dir, name));
      assert.equal(bytes.subarray(0, 4).toString('latin1'), 'wOF2', `${name} is WOFF2`);
      const pinned = src.match(new RegExp(`// file    ${name}  (\\d+) bytes  sha256 ([0-9a-f]{64})`));
      assert.ok(pinned, `${m.module} pins ${name}`);
      assert.equal(bytes.length, Number(pinned[1]), `${name} size`);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), pinned[2], `${name} sha256`);
      const face = src.slice(src.indexOf(`src: './${m.dir.split('/').pop()}/${name}'`));
      assert.match(face.slice(0, 400), new RegExp(`preload: ${sub === 'latin'}`), `${name} preload`);
    }
    assert.ok(readFileSync(join(WEB, m.dir, 'OFL.txt'), 'utf8').includes('SIL Open Font License, Version 1.1'));
  });
}

test('the layouts stack each face into the variable the CSS reads', () => {
  const root = readFileSync(join(WEB, 'app/layout.tsx'), 'utf8');
  assert.match(root, /\["--font-jetbrains" as string\]: jetbrainsStack/);
  assert.match(root, /className=\{`\$\{jetbrainsVariables\}/);
  const docs = readFileSync(join(WEB, 'app/docs/(guides)/layout.tsx'), 'utf8');
  assert.match(docs, /\['--font-plex' as string\]: plexStack/);
  assert.match(docs, /className=\{`\$\{plexVariables\} pt-docs-root`\}/);
});
