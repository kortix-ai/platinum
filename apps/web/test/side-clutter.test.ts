// The side columns of the docs and the blog. On 2026-11-22 the owner called both "visual clutter":
// - the docs sidebar showed a COMPARE heading, then a "Compare" folder under it, then four compare pages whose titles,
//   written for search, wrapped to two or three lines each;
// - every blog post had an "On this page" column of 3-7 headings at 168 px, most wrapping to three lines, on posts
//   that read in 2-3 minutes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const DOCS = resolve(WEB, '..', '..', 'docs');
const field = (raw: string, key: string) => raw.match(new RegExp(`^${key}:\\s*"?([^"\\n]+)"?\\s*$`, 'm'))?.[1];

test('the compare pages sit straight under the COMPARE heading, not in a second "Compare" folder', () => {
  const root = JSON.parse(readFileSync(join(DOCS, 'meta.json'), 'utf8')) as { pages: string[] };
  const at = root.pages.indexOf('---Compare---');
  assert.notEqual(at, -1);
  assert.equal(root.pages[at + 1], '...compare');
  assert.ok(!root.pages.includes('compare'));
});

test('every compare page has a one-line sidebar label; its search title stays the <title> and h1', () => {
  const pages = readdirSync(join(DOCS, 'compare')).filter((n) => n.endsWith('.md'));
  assert.ok(pages.length >= 4);
  for (const name of pages) {
    const raw = readFileSync(join(DOCS, 'compare', name), 'utf8');
    const title = field(raw, 'title');
    const label = field(raw, 'sidebarTitle');
    assert.ok(title && title.length > 24, `${name}: the long title is still the page title`);
    assert.ok(label, `${name}: sidebarTitle`);
    assert.ok(label.length <= 24, `${name}: "${label}" fits one sidebar line (24 characters)`);
  }
});

test('the docs loader labels a page with its sidebarTitle, and the schema keeps the field', () => {
  const source = readFileSync(join(WEB, 'lib', 'source.ts'), 'utf8');
  assert.match(source, /pageTree:\s*\{\s*transformers:/);
  assert.match(source, /name: data\.sidebarTitle/);
  assert.match(readFileSync(join(WEB, 'source.config.ts'), 'utf8'), /sidebarTitle: z\.string\(\)\.optional\(\)/);
});

test('a blog post shorter than TOC_MIN_MINUTES has no "On this page" column', () => {
  const page = readFileSync(join(WEB, 'app', 'blog', '[slug]', 'page.tsx'), 'utf8');
  const min = Number(page.match(/const TOC_MIN_MINUTES = (\d+);/)?.[1]);
  assert.ok(min >= 5, `TOC_MIN_MINUTES is ${min}`);
  assert.match(page, /const sections = minutes >= TOC_MIN_MINUTES \?/);
});
