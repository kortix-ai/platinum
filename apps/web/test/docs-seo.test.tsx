// Search-engine signals of the docs, measured on www.platinum.dev 2026-11-18: the sitemap listed 204 URLs and not
// one <lastmod>; no docs page carried JSON-LD; the compare pages' <title>s ran 63 and 77 characters, past the
// ~60 Google shows before it truncates or rewrites. Now each page's source file's last commit date is the
// sitemap's lastModified, the TechArticle's dateModified and a visible "Last updated" line, and the title's
// brand suffix shrinks before the page's own words do.
//
// The dates come from git (scripts/docs-lastmod.mjs). CI checks out one commit, so these tests make their own
// repository with commits at known dates rather than read this one's history. node:test like the other web tests
// (the web tsconfig has no bun types).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { ROUTE_SOURCES, buildLastmodManifest, gitLastModified } from '../scripts/docs-lastmod.mjs';
import {
  TITLE_MAX, docsBreadcrumbs, docsJsonLd, docsTitle, formatUpdated, jsonLdScript, pageLastModified, routeLastModified,
  type LastmodManifest,
} from '../lib/docs-seo';
import { LastUpdated } from '../components/last-updated';

const WEB = resolve(import.meta.dirname, '..');
const REPO = resolve(WEB, '..', '..');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');
const ORIGIN = 'https://www.platinum.dev';
const TODAY = new Date().toISOString().slice(0, 10);

// A throwaway repository: each step writes files and commits them at its own date. No hooks, no signing.
function fixtureRepo(steps: { at: string; files: Record<string, string> }[]) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-lastmod-'));
  const g = (args: string[], env: Record<string, string> = {}) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', '-C', dir, ...args,
  ], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  g(['init', '-q', '-b', 'main']);
  for (const step of steps) {
    for (const [f, body] of Object.entries(step.files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), body);
    }
    g(['add', '-A']);
    g(['commit', '-q', '-m', `at ${step.at}`], { GIT_AUTHOR_DATE: step.at, GIT_COMMITTER_DATE: step.at });
  }
  return dir;
}

const STEPS: { at: string; files: Record<string, string> }[] = [
  { at: '2026-03-02T09:00:00+01:00', files: {
    'docs/sandboxes.md': '# Sandboxes\n', 'docs/compare/e2b-alternative.md': '# E2B\n',
    'apps/web/app/page.tsx': 'home', 'apps/web/app/contact/page.tsx': 'contact',
    'apps/web/app/design-system/page.tsx': 'ds', 'apps/web/app/docs/(guides)/index-page.tsx': 'index',
  } },
  { at: '2026-07-15T23:30:00-04:00', files: { 'docs/compare/e2b-alternative.md': '# E2B alternatives\n' } },
  { at: '2026-09-01T12:00:00Z', files: { 'apps/web/app/_landing/faq.tsx': 'faq' } },
  { at: '2026-10-20T08:15:00Z', files: { 'docs/self-hosting/index.md': '# Self-hosting\n' } },
];
const DOCS = ['sandboxes.md', 'compare/e2b-alternative.md', 'self-hosting/index.md'];

const PAGES = [
  { type: 'docs', path: 'sandboxes.md', url: '/docs/sandboxes' },
  { type: 'docs', path: 'compare/e2b-alternative.md', url: '/docs/compare/e2b-alternative' },
  { type: 'docs', path: 'self-hosting/index.md', url: '/docs/self-hosting' },
  { type: 'openapi', path: 'api/sandboxes/postV1Sandboxes.json', url: '/docs/api/sandboxes/postV1Sandboxes' },
];

let manifest: LastmodManifest;
test.before(() => {
  const dir = fixtureRepo(STEPS);
  manifest = buildLastmodManifest(dir, DOCS) as LastmodManifest;
  rmSync(dir, { recursive: true, force: true });
});

test('each docs file is dated by its own last commit, in UTC', () => {
  assert.equal(manifest.state, 'git');
  assert.deepEqual(manifest.sources, {
    'docs/sandboxes.md': '2026-03-02T08:00:00Z',
    'docs/compare/e2b-alternative.md': '2026-07-16T03:30:00Z',   // 23:30 at -04:00 is the next day in UTC
    'docs/self-hosting/index.md': '2026-10-20T08:15:00Z',
  });
  // A marketing page is as new as the newest of its sources: the landing's faq.tsx moved "/".
  assert.deepEqual(manifest.routes, {
    '/': '2026-09-01T12:00:00Z',
    '/contact': '2026-03-02T08:00:00Z',
    '/design-system': '2026-03-02T08:00:00Z',
    '/docs': '2026-03-02T08:00:00Z',
  });
});

// app/sitemap.ts's marketing URLs, in order, with the route each one dates itself by.
function sitemapMarketing() {
  const sitemap = src('app/sitemap.ts');
  return [...sitemap.matchAll(/url: `\$\{base\}(\/[a-z-]*)`, lastModified: routeLastModified\(LASTMOD, '([^']*)'\)/g)]
    .map((m) => ({ path: m[1], route: m[2] }));
}

// The entries app/sitemap.ts returns, for the given pages and dates: its marketing URLs dated by their route, every
// docs page by pageLastModified (both asserted on the source below).
function sitemapEntries(pages: typeof PAGES, lastmod: LastmodManifest) {
  return [
    ...sitemapMarketing().map((m) => ({ url: `${ORIGIN}${m.path}`, lastModified: routeLastModified(lastmod, m.route) })),
    ...pages.map((p) => ({ url: `${ORIGIN}${p.url}`, lastModified: pageLastModified(lastmod, p) })),
  ];
}

test('app/sitemap.ts dates every marketing URL by its own route and every docs page by its source file', () => {
  const marketing = sitemapMarketing();
  assert.deepEqual(marketing.map((m) => m.path), ['/', '/pricing', '/contact', '/roadmap', '/design-system', '/docs']);
  for (const m of marketing) assert.equal(m.route, m.path, `${m.path} is dated by its own sources`);
  assert.deepEqual(Object.keys(ROUTE_SOURCES), marketing.map((m) => m.path), 'every marketing URL has sources to date it');
  const sitemap = src('app/sitemap.ts');
  assert.match(sitemap, /url: `\$\{base\}\$\{page\.url\}`,\n\s+lastModified: pageLastModified\(LASTMOD, page\),/);
  assert.match(sitemap, /import \{ LASTMOD \} from '@\/lib\/lastmod';/);
  assert.match(src('lib/lastmod.ts'), /import data from '@\/content\/lastmod\.json';/);
  // The build writes the dates before Next reads the pages (sync:source runs before dev, build and typecheck).
  assert.match(src('scripts/sync-docs.mjs'), /buildLastmodManifest\(process\.env\.PT_LASTMOD_GIT_DIR \|\| join\(webRoot, '\.\.', '\.\.'\), pages\)/);
  assert.match(src('scripts/sync-docs.mjs'), /writeFileSync\(join\(webRoot, 'content', 'lastmod\.json'\)/);
});

test('sitemap entries carry each file\'s date: different per file, none of them today, none for the API pages', () => {
  const entries = sitemapEntries(PAGES, manifest);
  const by = Object.fromEntries(entries.map((e) => [e.url, e.lastModified]));
  assert.equal(by[`${ORIGIN}/docs/sandboxes`], '2026-03-02T08:00:00Z');
  assert.equal(by[`${ORIGIN}/docs/compare/e2b-alternative`], '2026-07-16T03:30:00Z');
  assert.equal(by[`${ORIGIN}/`], '2026-09-01T12:00:00Z');
  const dated = entries.map((e) => e.lastModified).filter((d): d is string => typeof d === 'string');
  assert.equal(dated.length, 7, 'the 4 marketing URLs and the 3 guides');
  assert.ok(new Set(dated).size >= 4, `dates differ between files: ${dated}`);
  assert.ok(dated.every((d) => !d.startsWith(TODAY)), 'no date is "now"');
  // Generated from the live OpenAPI spec: no file to date, so no claim at all.
  assert.equal(by[`${ORIGIN}/docs/api/sandboxes/postV1Sandboxes`], undefined);
});

test('a shallow clone dates only what changed inside its history; no git dates nothing', () => {
  const dir = fixtureRepo(STEPS);
  const shallow = mkdtempSync(join(tmpdir(), 'pt-lastmod-shallow-'));
  try {
    execFileSync('git', ['clone', '-q', '--depth', '2', `file://${dir}`, shallow], { stdio: 'ignore' });
    const m = buildLastmodManifest(shallow, DOCS);
    assert.equal(m.state, 'shallow');
    // The newest commit changed self-hosting/index.md: exact. Its parent is the cut, which "adds" every file
    // there, so nothing older gets the cut's date.
    assert.deepEqual(m.sources, { 'docs/self-hosting/index.md': '2026-10-20T08:15:00Z' });
    assert.deepEqual(m.routes, {});
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    // No repository: git may not walk up out of the temp dir into one around it.
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = dirname(dir);
    let none: ReturnType<typeof gitLastModified>;
    try {
      none = gitLastModified(dir, ['docs']);
    } finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = ceiling;
    }
    assert.equal(none.state, 'none');
    assert.equal(none.dates.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(shallow, { recursive: true, force: true });
  }
});

test('a docs page\'s JSON-LD parses to a BreadcrumbList and a TechArticle dated like its sitemap entry', () => {
  const page = PAGES[1];
  const title = 'E2B alternatives for persistent agent sandboxes';
  const description = 'Compare E2B alternatives for AI agent code execution </script><script>alert(1)</script>';
  const updated = pageLastModified(manifest, page);
  const crumbs = docsBreadcrumbs([{ name: 'Compare' }], { url: page.url, title });
  const script = jsonLdScript(docsJsonLd({ origin: ORIGIN, url: page.url, title, description, dateModified: updated, crumbs }));
  assert.doesNotMatch(script, /<\//, 'page text cannot close the script tag');
  const ld = JSON.parse(script);
  assert.equal(ld['@context'], 'https://schema.org');
  const types = ld['@graph'].map((n: { '@type': string }) => n['@type']);
  assert.deepEqual(types, ['BreadcrumbList', 'TechArticle']);
  assert.doesNotMatch(script, /FAQPage|aggregateRating|Review/);

  const [trail, article] = ld['@graph'];
  // "Compare" has no page of its own (no URL to give), so the trail is Docs > the page.
  assert.deepEqual(trail.itemListElement, [
    { '@type': 'ListItem', position: 1, name: 'Docs', item: `${ORIGIN}/docs` },
    { '@type': 'ListItem', position: 2, name: title, item: `${ORIGIN}/docs/compare/e2b-alternative` },
  ]);
  const sitemapDate = sitemapEntries(PAGES, manifest).find((e) => e.url === `${ORIGIN}${page.url}`)!.lastModified;
  assert.equal(article.dateModified, sitemapDate);
  assert.equal(article.dateModified, '2026-07-16T03:30:00Z');
  assert.equal(article.headline, title);
  assert.equal(article.description, description);
  const org = { '@type': 'Organization', name: 'Platinum', url: 'https://www.platinum.dev' };
  assert.deepEqual(article.author, org);
  assert.deepEqual(article.publisher, org);
  assert.deepEqual(article.mainEntityOfPage, { '@type': 'WebPage', '@id': `${ORIGIN}/docs/compare/e2b-alternative` });
});

test('a folder with a page of its own is a crumb; an API page has no date to give', () => {
  const crumbs = docsBreadcrumbs(
    [{ name: 'Self hosting', url: '/docs/self-hosting' }, { name: 'Architecture', url: '/docs/self-hosting/architecture' }],
    { url: '/docs/self-hosting/architecture', title: 'Architecture overview' },
  );
  assert.deepEqual(crumbs.map((c) => c.name), ['Docs', 'Self hosting', 'Architecture overview']);
  const api = PAGES[3];
  const ld = docsJsonLd({ origin: ORIGIN, url: api.url, title: 'Create a sandbox', dateModified: pageLastModified(manifest, api),
    crumbs: docsBreadcrumbs([{ name: 'Api' }], { url: api.url, title: 'Create a sandbox' }) });
  const article = ld['@graph'][1] as Record<string, unknown>;
  assert.equal('dateModified' in article, false);
  assert.equal('description' in article, false);
  assert.equal((ld['@graph'][0] as { itemListElement: unknown[] }).itemListElement.length, 2);
});

test('the docs page renders the JSON-LD and the date line from the same date as the sitemap', () => {
  const page = src('app/docs/(guides)/[[...slug]]/page.tsx');
  assert.match(page, /const updated = pageLastModified\(LASTMOD, page\)/);
  assert.match(page, /<StructuredData page=\{page\} title=\{title\} description=\{page\.data\.description\} updated=\{updated\} \/>/);
  assert.match(page, /<LastUpdated iso=\{updated\} \/>/);
  assert.match(page, /type="application\/ld\+json" dangerouslySetInnerHTML=\{\{ __html: jsonLdScript\(data\) \}\}/);
});

// The compare pages' own titles, read from their frontmatter.
const frontTitle = (file: string) => {
  const m = readFileSync(join(REPO, 'docs', file), 'utf8').match(/^title:\s*"(.+)"\s*$/m);
  assert.ok(m, `${file} has a frontmatter title`);
  return m[1];
};

test('a compare page title fits 60 characters and keeps the page\'s own title first', () => {
  const e2b = frontTitle('compare/e2b-alternative.md');
  const daytona = frontTitle('compare/daytona-alternative.md');
  // Before: "<title> — Platinum Docs", 63 and 77 characters.
  assert.equal(`${e2b} — Platinum Docs`.length, 63);
  assert.equal(`${daytona} — Platinum Docs`.length, 77);
  // The suffix shortens to fit: the page's words untouched, then the brand.
  assert.equal(docsTitle(e2b), `${e2b} — Platinum`);
  assert.ok(docsTitle(e2b).length <= TITLE_MAX, `${docsTitle(e2b).length} characters`);
  // A title that alone passes 60 (61) loses the suffix, never a word.
  assert.equal(docsTitle(daytona), daytona);
  // Short titles keep the whole suffix.
  assert.equal(docsTitle('Sandboxes'), 'Sandboxes — Platinum Docs');
  assert.match(src('app/docs/(guides)/[[...slug]]/page.tsx'), /const title = docsTitle\(page\.data\.title \?\? slug\.join\('\/'\)\);/);
});

test('the visible date reads "Last updated Mon D, YYYY" with the machine date beside it', () => {
  const html = renderToStaticMarkup(<LastUpdated iso="2026-07-16T03:30:00Z" />);
  assert.match(html, /^<p class="pt-updated">Last updated <time datetime="2026-07-16T03:30:00Z">Jul 16, 2026<\/time><\/p>$/i);
  assert.equal(renderToStaticMarkup(<LastUpdated />), '', 'no date known, no line');
  // In UTC, like the ISO value, whatever the server's zone.
  assert.equal(formatUpdated('2026-11-17T23:30:00Z'), 'Nov 17, 2026');
  assert.equal(formatUpdated('2026-09-05T00:00:00Z'), 'Sep 5, 2026');
  // Styled as a quiet muted line in the docs' one face, Inter (owner call 2026-11-30: mono is for code only), in both
  // themes (docs.css tokens, no hex).
  const css = src('app/docs/(guides)/docs.css');
  const rule = css.slice(css.indexOf('.pt-updated {'), css.indexOf('}', css.indexOf('.pt-updated {')));
  assert.match(rule, /font-family: var\(--pt-docs-sans\)/);
  assert.match(rule, /color: var\(--color-fd-muted-foreground\)/);
  assert.doesNotMatch(rule, /text-transform: uppercase|--font-obel/);
  assert.doesNotMatch(rule, /#[0-9a-f]{3,6}\b|white-space: nowrap/i);
});
