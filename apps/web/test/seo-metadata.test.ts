// Page metadata that search engines and link previews read. Until 2026-11-14 the root layout set
// `alternates: { canonical: "/" }` and `openGraph.url: "/"`, which every page inherits unless it sets its own:
// 188 of the 189 sitemap URLs on platinum.dev (all but /design-system) declared the HOME PAGE as their
// canonical, so /contact and every docs page told search engines it was a copy of "/". And the layout's
// "%s — Platinum" title template doubled the brand on pages whose own title already ended in it:
// "Privacy Policy — Platinum — Platinum", "CLI — Platinum Docs — Platinum".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');
// The source without its whole-line // comments (which explain the old values by name).
const code = (p: string) => src(p).replace(/^\s*\/\/.*$/gm, '');

test('the root layout names no canonical and no og:url for the pages under it', () => {
  const layout = code('app/layout.tsx');
  const meta = layout.slice(layout.indexOf('export const metadata'), layout.indexOf('export const viewport'));
  assert.ok(meta.length > 100, 'found the metadata object');
  assert.doesNotMatch(meta, /canonical/);
  assert.doesNotMatch(meta, /\burl:/);
});

test('every marketing URL in the sitemap names itself as canonical', () => {
  const sitemap = src('app/sitemap.ts');
  const paths = [...sitemap.matchAll(/url: `\$\{base\}(\/[a-z-]*)`/g)].map((m) => m[1]);
  assert.deepEqual(paths, ['/', '/pricing', '/contact', '/changelog', '/roadmap', '/design-system', '/docs']);
  const file: Record<string, string> = {
    '/': 'app/page.tsx',
    '/pricing': 'app/pricing/page.tsx',
    '/contact': 'app/contact/page.tsx',
    '/changelog': 'app/changelog/page.tsx',
    '/roadmap': 'app/roadmap/page.tsx',
    '/design-system': 'app/design-system/page.tsx',
    '/docs': 'app/docs/(guides)/[[...slug]]/page.tsx',
  };
  for (const p of paths) assert.match(code(file[p]), new RegExp(`canonical: '${p}'`), `${file[p]} names ${p}`);
  assert.match(code('app/privacy/page.tsx'), /canonical: '\/privacy'/);
  assert.match(code('app/terms/page.tsx'), /canonical: '\/terms'/);
});

test('every docs page names its own URL, the one the sitemap lists', () => {
  const docs = code('app/docs/(guides)/[[...slug]]/page.tsx');
  assert.match(docs, /alternates: \{ canonical: page\.url \}/);
  assert.match(src('app/sitemap.ts'), /url: `\$\{base\}\$\{page\.url\}`/);
});

test('no page title doubles the brand: a title naming Platinum is absolute', () => {
  const files = (dir: string): string[] => readdirSync(join(WEB, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(join(dir, d.name)) : /^(page|layout)\.tsx$/.test(d.name) ? [join(dir, d.name)] : []);
  const pages = files('app').filter((f) => f !== 'app/layout.tsx' && !/^app\/(dashboard|admin)\//.test(f));
  assert.ok(pages.length > 10);
  const doubled = pages.flatMap((f) => code(f).split('\n')
    .filter((l) => /title:\s*['"`][^'"`]*Platinum/.test(l) && !/absolute/.test(l))
    .map((l) => `${f}: ${l.trim()}`));
  assert.deepEqual(doubled, [], 'the layout template appends "— Platinum"; use { absolute: ... }');
  assert.match(code('app/docs/(guides)/[[...slug]]/page.tsx'), /title: \{ absolute: title \}/, 'docs titles end in "Platinum Docs"');
});
