// The marketing pages' shared pieces: the site header and footer (lib/site-nav.ts, app/_site), the changelog
// (lib/changelog.ts, app/changelog) and the blog covers (lib/blog-covers.ts, app/blog-cover). These tests hold every
// link to a page that exists (a docs heading for every anchor), the changelog to its own rules (real PRs, no hype,
// grouped by week), and every published post to a cover drawn from the existing voxel set.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import GithubSlugger from 'github-slugger';
import { CHANGES, changesByWeek, changelogLlmsLines, changelogUpdated, weekLabel, weekOf } from '../lib/changelog';
import { PRODUCTS, SIGN_IN, START, footerColumns, headerLinks } from '../lib/site-nav';
import { BLOG_COVERS, blogCover } from '../lib/blog-covers';
import { SCENES } from '../components/sandbox-motion/scene-names';
import { blogFrontmatterSchema } from '../lib/blog-schema';
import { OG_ARTS } from '../lib/og-copy';
import { isApiProxyPath } from '../lib/api-proxy';

const WEB = resolve(import.meta.dirname, '..');
const DOCS = resolve(WEB, '../../docs');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');

/** The ids a docs page's headings get (the docs build slugs them with github-slugger). */
function docAnchors(file: string): Set<string> {
  const slugger = new GithubSlugger();
  const body = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
  return new Set([...body.matchAll(/^#{2,4}\s+(.+?)\s*$/gm)].map((m) => slugger.slug(m[1].replace(/`/g, ''))));
}

/** Fails unless an in-site href lands on something that exists: a docs page (and heading), a page route or the API proxy. */
function assertResolves(href: string, where: string) {
  if (/^https:\/\//.test(href)) return;   // an outside page (kortix.com): nothing on disk to check
  const [path, hash] = href.split('#');
  if (path === '/dashboard' || path === '/') return;   // the SPA routes by hash; "/" is the landing (#pricing is its section)
  if (path.startsWith('/docs/')) {
    const rel = path.slice('/docs/'.length);
    const file = [join(DOCS, `${rel}.md`), join(DOCS, rel, 'index.md')].find(existsSync);
    assert.ok(file, `${where}: ${href} has no docs page`);
    if (hash) assert.ok(docAnchors(file).has(hash), `${where}: ${href} names no heading in ${file}`);
    return;
  }
  if (path === '/docs') return;
  if (path.startsWith('/blog/')) {   // a post is a Markdown file the blog route renders
    assert.ok(existsSync(join(WEB, 'blog', `${path.slice('/blog/'.length)}.md`)), `${where}: ${href} has no blog post`);
    return;
  }
  if (isApiProxyPath(path)) return;   // /status is the API's page through the same-origin proxy
  assert.ok(existsSync(join(WEB, 'app', path.slice(1), 'page.tsx')), `${where}: ${href} has no page`);
}

test('the header lists the five products in brand order, then the pages; the footer adds the rest', () => {
  assert.deepEqual(PRODUCTS.map((p) => p.label), ['Sandboxes', 'Volumes', 'Runners', 'AI Gateway', 'Browsers']);
  assert.deepEqual(headerLinks(true).map((l) => l.label), ['Pricing', 'Docs', 'Blog', 'Changelog', 'Contact']);
  assert.deepEqual(footerColumns(true).map((c) => c.label), ['Products', 'Resources', 'Compare', 'Company', 'Legal']);
  assert.equal(SIGN_IN.href, '/dashboard#login');
  assert.equal(START.href, '/dashboard#signup');
  for (const l of [...PRODUCTS, ...headerLinks(true), ...footerColumns(true).flatMap((c) => c.links)]) assertResolves(l.href, l.label);
  const all = JSON.stringify([PRODUCTS, headerLinks(true), footerColumns(true)]);
  assert.doesNotMatch(all, /github\.com/i, 'the repository is private: no GitHub link');
});

test('the header marks the current page and keeps the brand menu; the menus are disclosures, not ARIA menus', () => {
  const chrome = src('app/_site/site-chrome.tsx');
  assert.match(chrome, /<BrandMenu\b/);
  assert.match(chrome, /aria-current=\{current === l\.id \? 'page' : undefined\}/);
  const nav = src('app/_site/site-nav.tsx');
  assert.match(nav, /aria-expanded=\{open\}/);
  assert.doesNotMatch(nav, /role="menu/);
  assert.match(nav, /e\.key === 'Escape'/);
  const css = src('app/_site/site.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /border-radius:\s*[1-9]/);
  assert.match(css, /prefers-reduced-motion: reduce/);
  for (const f of ['app/blog/shell.tsx', 'app/changelog/page.tsx', 'app/contact/page.tsx', 'app/design-system/page.tsx', 'app/_legal/legal-shell.tsx', 'app/not-found.tsx']) {
    assert.match(src(f), /<SiteShell\b/, f);
  }
});

test('every changelog entry is well formed, links to a page that exists and keeps the voice', () => {
  const HYPE = /\b(innovative|seamless(ly)?|cutting-edge|empower|unleash|revolutioni[sz]e|next-gen|blazing|lightning|world-class|effortless(ly)?|magic|simply|just|easily|unlimited|infinite|game-changer|AI-powered)\b|!/i;
  const seen = new Set<number>();
  for (const c of CHANGES) {
    const at = `${c.date} ${c.title}`;
    assert.match(c.date, /^\d{4}-\d{2}-\d{2}$/, at);
    assert.ok(c.prs.length > 0 && c.prs.every((n) => Number.isInteger(n) && n > 0), `${at}: PR numbers`);
    for (const n of c.prs) { assert.ok(!seen.has(n), `${at}: #${n} listed twice`); seen.add(n); }
    assert.ok(c.title.endsWith('.'), `${at}: a title is a sentence`);
    assert.ok(c.body.split(/(?<=\.)\s/).length <= 2, `${at}: at most two sentences`);
    assert.doesNotMatch(`${c.title} ${c.body}`, HYPE, at);
    assert.equal((`${c.title}${c.body}`.match(/`/g) ?? []).length % 2, 0, `${at}: code marks pair up`);
    if (c.link) assertResolves(c.link.href, at);
  }
});

test('the changelog groups by Monday-started week, newest first, new before improved before fixed', () => {
  assert.equal(weekOf('2026-11-23'), '2026-11-23', 'a Monday starts its own week');
  assert.equal(weekOf('2026-11-22'), '2026-11-16', 'a Sunday ends the week before');
  assert.equal(weekLabel('2026-11-16'), 'Nov 16 – 22, 2026');
  assert.equal(weekLabel('2026-10-26'), 'Oct 26 – Nov 1, 2026');
  const weeks = changesByWeek();
  assert.deepEqual(weeks.map((w) => w.week), [...weeks.map((w) => w.week)].sort().reverse());
  assert.equal(weeks.flatMap((w) => w.changes).length, CHANGES.length);
  const order = { New: 0, Improved: 1, Fixed: 2 } as const;
  for (const w of weeks) {
    for (const c of w.changes) assert.equal(weekOf(c.date), w.week);
    const kinds = w.changes.map((c) => order[c.kind]);
    assert.deepEqual(kinds, [...kinds].sort((a, b) => a - b), w.week);
  }
  assert.equal(changelogUpdated(), [...CHANGES.map((c) => c.date)].sort().at(-1));
  assert.match(changelogLlmsLines('https://www.platinum.dev').join('\n'), /\[Changelog\]\(https:\/\/www\.platinum\.dev\/changelog\)/);
  assert.match(src('app/llms.txt/route.ts'), /lines\.push\(\.\.\.changelogLlmsLines\(SITE_ORIGIN\)\);/);
});

test('every published post has a share piece from the voxel set and a sandbox scene, and `cover:` in front matter overrides the piece', () => {
  const slugs = readdirSync(join(WEB, 'blog')).filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => f.replace(/\.md$/, ''));
  for (const slug of slugs) assert.ok(BLOG_COVERS[slug], `blog/${slug}.md has no row in lib/blog-covers.ts`);
  for (const [slug, c] of Object.entries(BLOG_COVERS)) {
    assert.ok((OG_ARTS as readonly string[]).includes(c.art), slug);
    assert.ok(existsSync(join(WEB, `public/brand/voxel/platinum-voxel-${c.art}-dark.svg`)), `${slug}: dark piece`);
    assert.ok(existsSync(join(WEB, `public/brand/voxel/platinum-voxel-${c.art}-light.svg`)), `${slug}: light piece`);
    assert.ok((SCENES as readonly string[]).includes(c.scene), `${slug}: scene`);
  }
  assert.equal(blogCover({ slug: 'stop-keeps-memory', tags: [] }).art, 'pause');
  assert.equal(blogCover({ slug: 'stop-keeps-memory', tags: [], cover: 'fork' }).art, 'fork', 'front matter wins');
  assert.deepEqual(blogCover({ slug: 'unknown-post', tags: ['vector-search'] }), { art: 'hallmark', label: 'vector search', scene: 'create' });
  const base = { title: 'T', description: 'D', date: '2026-11-18', author: 'A', tags: [] };
  assert.ok(blogFrontmatterSchema.safeParse({ ...base, cover: 'fork' }).success);
  assert.equal(blogFrontmatterSchema.safeParse({ ...base, cover: 'photo' }).success, false, 'only a voxel piece');
});

test('the cover route draws one dark and one light PNG per post with the share-card renderer, and nothing else', () => {
  const route = src('app/blog-cover/[slug]/[ground]/route.tsx');
  assert.match(route, /from '@\/lib\/og-card'/);
  assert.match(route, /export const dynamicParams = false;/);
  assert.match(route, /GROUNDS\.map\(\(ground\) => \(\{ slug: p\.slug, ground \}\)\)/);
  assert.doesNotMatch(route, /new ImageResponse|backgroundColor|fontFamily/, 'the route styles nothing itself');
  const card = src('lib/og-card.tsx');
  for (const art of OG_ARTS) {
    assert.match(card, new RegExp(`'public/brand/voxel/platinum-voxel-${art}-dark\\.svg'`), art);
    assert.match(card, new RegExp(`'public/brand/voxel/platinum-voxel-${art}-light\\.svg'`), art);
  }
});
