// platinum.dev/blog: posts are apps/web/blog/<slug>.md (source.config.ts `blog`, guide in blog/README.md). These
// tests drive the blog's logic (lib/blog.ts) with the fixture posts in test/fixtures/blog, parsed by the same
// front matter parser and schema the build uses, and pin the wiring of every route that names the blog. The rule
// they hold: no published post, no blog (404, and no sitemap row, llms line or nav link); a draft is never
// published; a post names its own www canonical and carries BlogPosting JSON-LD.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { frontmatter } from 'fumadocs-core/content/md/frontmatter';
import { remark } from 'remark';
import { VFile } from 'vfile';
import type { Root } from 'mdast';
import { blogFrontmatterSchema } from '../lib/blog-schema';
import {
  blogIndexMetadata, blogLlmsLines, blogOgParams, blogParams, blogPostJsonLd, blogPostMarkdown, blogPostMetadata,
  blogRss, blogRssResponse, blogSitemapEntries, jsonLdScript, lastModified, publishedPosts, readingMinutes, requirePosts,
  shownUpdate, type BlogEntryLike,
} from '../lib/blog';
import { BLOG_MD_REWRITE } from '../lib/blog-routes';
import { SITE_ORIGIN } from '../lib/site';
import { contrast, parseLandingTokens } from '../lib/brand-kit';
import remarkBlog from '../lib/remark-blog';
import { siteTabs } from '../app/_landing/right-pane';
import { footerColumns, headerLinks } from '../lib/site-nav';

const WEB = resolve(import.meta.dirname, '..');
const FIXTURES = join(WEB, 'test', 'fixtures', 'blog');
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');
const WWW = 'https://www.platinum.dev';

/** A post file as the build reads it: fumadocs' front matter parser, then the collection's schema. */
function entry(file: string, raw = readFileSync(join(FIXTURES, file), 'utf8')): BlogEntryLike {
  return { ...blogFrontmatterSchema.parse(frontmatter(raw).data), info: { path: file } };
}
const fixtureEntries = () => readdirSync(FIXTURES).filter((f) => f.endsWith('.md')).map((f) => entry(f));
const fixturePosts = () => publishedPosts(fixtureEntries());
const parse = (yaml: string) => blogFrontmatterSchema.safeParse(frontmatter(`---\n${yaml}\n---\n\nBody.\n`).data);
const BASE = 'title: T\ndescription: D\ndate: 2026-11-18\nauthor: A\ntags: [x]';

test('the fixture posts parse with the build schema; the draft is left out and the rest are newest first', () => {
  const all = fixtureEntries();
  assert.equal(all.length, 3, 'two published fixture posts and one draft');
  assert.equal(all.find((e) => e.info.path === 'unfinished-draft.md')?.draft, true);
  const posts = fixturePosts();
  assert.deepEqual(posts.map((p) => p.slug), ['fork-a-sandbox-per-eval', 'stop-keeps-processes']);
  const [first, second] = posts;
  assert.equal(first.url, '/blog/fork-a-sandbox-per-eval');
  assert.equal(first.date, '2026-11-12', 'an unquoted YAML date stays the YYYY-MM-DD day');
  assert.deepEqual(first.tags, ['snapshots', 'evals', 'cli']);
  assert.equal(first.image, '/brand/3d/platinum-3d-lattice-1920x1200.jpg');
  assert.equal(first.imageAlt, 'A platinum lattice of cubes on a dark field');
  assert.equal(first.draft, false);
  assert.equal(second.image, undefined);
  assert.equal(second.draft, false, 'draft defaults to false');
});

test('the schema refuses a post it cannot publish, naming the field', () => {
  assert.ok(parse(BASE).success);
  const refused = (yaml: string, field: string) => {
    const r = parse(yaml);
    assert.equal(r.success, false, yaml);
    assert.ok(r.error!.issues.some((i) => i.path.join('.') === field), `${field}: ${JSON.stringify(r.error!.issues)}`);
  };
  refused(BASE.replace('description: D\n', ''), 'description');
  refused(BASE.replace('2026-11-18', '2026-02-30'), 'date');
  refused(BASE.replace('2026-11-18', '18/11/2026'), 'date');
  refused(BASE.replace('2026-11-18', '2026-13-01'), 'date');
  refused(BASE.replace('tags: [x]', 'tags: x'), 'tags');
  refused(`${BASE}\ntag: [typo]`, '');
  refused(`${BASE}\nimage: /blog/t/cover.png`, 'imageAlt');
  refused(`${BASE}\nimage: https://example.com/a.png\nimageAlt: A`, 'image');
  refused(`${BASE}\nimage: /../secret.png\nimageAlt: A`, 'image');
  refused(`${BASE}\ndraft: "no"`, 'draft');
  // A YAML parser that types timestamps hands over a Date: it is the same day.
  const r = blogFrontmatterSchema.safeParse({ title: 'T', description: 'D', date: new Date('2026-11-18T00:00:00Z'), author: 'A', tags: [] });
  assert.ok(r.success && r.data.date === '2026-11-18');
});

test('a post file name that is not a slug fails loudly instead of publishing an odd URL', () => {
  const ok = entry('stop-keeps-processes.md');
  assert.throws(() => publishedPosts([{ ...ok, info: { path: 'Stop_Keeps.md' } }]), /not a post file name/);
  assert.throws(() => publishedPosts([{ ...ok, info: { path: 'nested/post.md' } }]), /not a post file name/);
});

test('the collection reads apps/web/blog with the same schema, skips its README, and the fixture only by PT_BLOG_DIR', () => {
  const config = src('source.config.ts');
  assert.match(config, /export const blog = defineCollections\(\{/);
  assert.match(config, /dir: process\.env\.PT_BLOG_DIR \|\| 'blog'/);
  assert.match(config, /files: \['!\(README\)\.md'\]/);
  assert.match(config, /schema: blogFrontmatterSchema/);
  assert.match(src('lib/blog-source.ts'), /export const posts = publishedPosts\(blog\)/);
});

test('with no published post the index, the feed, every post URL and every card are 404', async () => {
  assert.throws(() => requirePosts([]), (e: { digest?: string }) => e.digest === 'NEXT_HTTP_ERROR_FALLBACK;404');
  const posts = fixturePosts();
  assert.equal(requirePosts(posts), posts);
  assert.equal(blogRssResponse([], WWW).status, 404);
  const feed = blogRssResponse(posts, WWW);
  assert.equal(feed.status, 200);
  assert.equal(feed.headers.get('content-type'), 'application/rss+xml; charset=utf-8');
  assert.deepEqual(blogParams([]), []);
  assert.deepEqual(blogParams(posts), [{ slug: 'fork-a-sandbox-per-eval' }, { slug: 'stop-keeps-processes' }]);
  assert.deepEqual(blogOgParams([]), []);
  assert.deepEqual(blogOgParams(posts).map((p) => p.slug.join('/')), ['', 'fork-a-sandbox-per-eval', 'stop-keeps-processes']);
  // ... and the routes use exactly that: the index requires a post, the others write no page without one.
  assert.match(src('app/blog/page.tsx'), /const list = requirePosts\(posts\);/);
  const post = src('app/blog/[slug]/page.tsx');
  assert.match(post, /export const dynamicParams = false;/);
  assert.match(post, /return blogParams\(posts\);/);
  const og = src('app/blog-og/[[...slug]]/route.tsx');
  assert.match(og, /export const dynamicParams = false;/);
  assert.match(og, /return blogOgParams\(posts\);/);
  assert.match(og, /if \(posts\.length === 0 \|\| slug\.length > 1\) notFound\(\);/);
  assert.match(src('app/blog/rss.xml/route.ts'), /return blogRssResponse\(posts, SITE_ORIGIN\);/);
});

test('the sitemap and llms.txt name the blog only once a post is published, and never a draft', () => {
  assert.deepEqual(blogSitemapEntries([], WWW), []);
  assert.deepEqual(blogLlmsLines([], WWW), []);
  const posts = fixturePosts();
  assert.deepEqual(blogSitemapEntries(posts, WWW).map((e) => [e.url, e.lastModified]), [
    [`${WWW}/blog`, '2026-11-12'],
    [`${WWW}/blog/fork-a-sandbox-per-eval`, '2026-11-12'],
    [`${WWW}/blog/stop-keeps-processes`, '2026-10-30'],
  ]);
  const lines = blogLlmsLines(posts, WWW);
  assert.equal(lines[1], '## Blog');
  assert.equal(lines[3], `- [Fork a sandbox for every eval run](${WWW}/blog/fork-a-sandbox-per-eval) — 2026-11-12: ${posts[0].description}`);
  for (const out of [JSON.stringify(blogSitemapEntries(posts, WWW)), lines.join('\n'), blogRss(posts, WWW)]) {
    assert.doesNotMatch(out, /unfinished-draft|An unfinished draft/);
  }
  // Wired into the real routes: sitemap.ts, llms.txt, llms-full.txt (each post's text) and the /md twin.
  assert.match(src('app/sitemap.ts'), /return \[\.\.\.marketing, \.\.\.docs, \.\.\.blogSitemapEntries\(posts, base\)\];/);
  assert.match(src('app/llms.txt/route.ts'), /lines\.push\(\.\.\.blogLlmsLines\(posts, SITE_ORIGIN\)\);/);
  const full = src('app/llms-full.txt/route.ts');
  assert.match(full, /posts\.map\(async \(p\) => blogPostMarkdown\(p, await p\.entry\.getText\('raw'\)\)\)/);
  assert.match(full, /const parts = \[AUTOMATION_MD, corpus, \.\.\.blog\];/);
  assert.match(src('app/md/[...slug]/route.ts'), /\.\.\.posts\.map\(\(p\) => \(\{ slug: \['blog', p\.slug\] \}\)\)/);
});

test('a post names its own www canonical, an article card and its Markdown twin', () => {
  assert.equal(SITE_ORIGIN, process.env.NEXT_PUBLIC_SITE_URL ?? WWW, 'canonicals are built on SITE_ORIGIN, www by default');
  const [post] = fixturePosts();
  const meta = blogPostMetadata(post, WWW);
  assert.deepEqual(meta.title, { absolute: 'Fork a sandbox for every eval run — Platinum Blog' });
  assert.equal(meta.description, post.description);
  assert.equal(meta.alternates?.canonical, `${WWW}/blog/fork-a-sandbox-per-eval`);
  assert.deepEqual(meta.alternates?.types?.['text/markdown'], [{ url: '/blog/fork-a-sandbox-per-eval.md', title: 'Fork a sandbox for every eval run (Markdown)' }]);
  assert.deepEqual(meta.alternates?.types?.['application/rss+xml'], [{ url: '/blog/rss.xml', title: 'Platinum Blog' }]);
  const og = meta.openGraph as Record<string, any>;
  assert.equal(og.type, 'article');
  assert.equal(og.url, `${WWW}/blog/fork-a-sandbox-per-eval`);
  assert.equal(og.publishedTime, '2026-11-12');
  assert.deepEqual(og.images, [{ url: '/blog-og/fork-a-sandbox-per-eval', width: 1200, height: 630, alt: post.title }]);
  assert.equal((meta.twitter as Record<string, any>).card, 'summary_large_image');
  assert.equal(blogIndexMetadata(WWW).alternates?.canonical, `${WWW}/blog`);
  // The page passes SITE_ORIGIN (never a relative path or a request host) to both.
  const page = src('app/blog/[slug]/page.tsx');
  assert.match(page, /return blogPostMetadata\(post, SITE_ORIGIN\);/);
  assert.match(page, /jsonLdScript\(blogPostJsonLd\(post, SITE_ORIGIN\)\)/);
  assert.match(src('app/blog/page.tsx'), /export const metadata: Metadata = blogIndexMetadata\(SITE_ORIGIN\);/);
});

test('a post carries BlogPosting JSON-LD with its facts, safe inside a script tag', () => {
  const [post, second] = fixturePosts();
  const ld = blogPostJsonLd(post, WWW);
  assert.equal(ld['@type'], 'BlogPosting');
  assert.equal(ld.headline, post.title);
  assert.equal(ld.description, post.description);
  assert.equal(ld.datePublished, '2026-11-12');
  assert.deepEqual(ld.author, { '@type': 'Person', name: 'Platinum team' });
  assert.deepEqual(ld.mainEntityOfPage, { '@type': 'WebPage', '@id': `${WWW}/blog/fork-a-sandbox-per-eval` });
  assert.equal(ld.publisher.name, 'Platinum');
  assert.equal(ld.image, `${WWW}/brand/3d/platinum-3d-lattice-1920x1200.jpg`, 'the cover, absolute');
  assert.equal(blogPostJsonLd(second, WWW).image, `${WWW}/blog-og/stop-keeps-processes`, 'no cover: the generated card');
  assert.equal(ld.keywords, 'snapshots, evals, cli');
  const script = jsonLdScript({ ...ld, headline: '</script><script>alert(1)</script>' });
  assert.doesNotMatch(script, /</);
  assert.equal(JSON.parse(script).headline, '</script><script>alert(1)</script>');
});

test('the feed is RSS 2.0 with every published post, escaped, newest first', () => {
  const posts = fixturePosts();
  const rss = blogRss([{ ...posts[0], title: 'Fork & <run>' }, posts[1]], WWW);
  assert.match(rss, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<rss version="2\.0"/);
  assert.match(rss, /<atom:link href="https:\/\/www\.platinum\.dev\/blog\/rss\.xml" rel="self" type="application\/rss\+xml"\/>/);
  assert.match(rss, /<title>Fork &amp; &lt;run&gt;<\/title>/);
  assert.match(rss, /<lastBuildDate>Thu, 12 Nov 2026 00:00:00 GMT<\/lastBuildDate>/);
  const links = [...rss.matchAll(/<guid isPermaLink="true">([^<]+)<\/guid>/g)].map((m) => m[1]);
  assert.deepEqual(links, [`${WWW}/blog/fork-a-sandbox-per-eval`, `${WWW}/blog/stop-keeps-processes`]);
  assert.equal((rss.match(/<category>/g) ?? []).length, 5);
});

test('a post has a Markdown twin at /blog/<slug>.md: the docs header, its byline, then the file without front matter', async () => {
  const [post] = fixturePosts();
  const raw = readFileSync(join(FIXTURES, 'fork-a-sandbox-per-eval.md'), 'utf8');
  const md = blogPostMarkdown(post, raw);
  assert.ok(md.startsWith(`# Fork a sandbox for every eval run\n${post.description}\nURL: /blog/fork-a-sandbox-per-eval\nPublished 2026-11-12 by Platinum team · snapshots, evals, cli\n\nThis is a test fixture`));
  assert.doesNotMatch(md, /^imageAlt:/m);
  assert.ok(readingMinutes(raw) >= 1);
  // next.config's rewrite, run through Next's own path-to-regexp: the twin is the /md route; the page is not.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { match, compile } = require('next/dist/compiled/path-to-regexp');
  const m = match(BLOG_MD_REWRITE.source, { decode: decodeURIComponent });
  assert.equal(compile(BLOG_MD_REWRITE.destination)(m('/blog/fork-a-sandbox-per-eval.md').params), '/md/blog/fork-a-sandbox-per-eval');
  assert.equal(m('/blog/fork-a-sandbox-per-eval'), false);
  assert.equal(m('/blog/rss.xml'), false);
  assert.match(src('next.config.ts'), /\n\s+BLOG_MD_REWRITE,\n/);
});

test('remark-blog: a lone image becomes a captioned figure; a missing alt or a body h1 fails the build', async () => {
  const run = async (md: string) => {
    const file = new VFile({ path: '/repo/apps/web/blog/p.md', value: md });
    const proc = remark().use(remarkBlog);
    return (await proc.run(proc.parse(file), file)) as Root;
  };
  const tree = await run('Intro.\n\n![A chart of boot times](/blog/p/chart.png "Boot time by template.")\n');
  const figure = tree.children[1] as any;
  assert.equal(figure.type, 'mdxJsxFlowElement');
  assert.equal(figure.name, 'figure');
  assert.equal(figure.children[0].type, 'image');
  assert.equal(figure.children[0].alt, 'A chart of boot times');
  assert.equal(figure.children[0].title, null, 'the caption is not repeated as a tooltip');
  assert.deepEqual([figure.children[1].name, figure.children[1].children[0].value], ['figcaption', 'Boot time by template.']);
  const inline = await run('Text with ![an icon](/blog/p/i.png) inline.\n');
  assert.equal((inline.children[0] as any).type, 'paragraph', 'an image inside a sentence stays inline');
  await assert.rejects(run('![](/blog/p/chart.png)\n'), /blog\/p\.md: image \/blog\/p\/chart\.png needs alt text/);
  await assert.rejects(run('# A second title\n\nBody.\n'), /blog\/p\.md: start sections at "##"/);
});

test('the blog code card reads 4.5:1 for every Shiki token in both themes (the docs pair on --pt-900)', async () => {
  const tokens = parseLandingTokens(src('app/_landing/landing.css'));
  assert.match(src('app/blog/blog.css'), /\.landing-root \.pt-blog-code \{[^}]*background: var\(--pt-900\)/);
  const config = src('source.config.ts');
  const themes = config.match(/themes: \{ light: '([a-z-]+)', dark: '([a-z-]+)' \}/)!;
  const replaced: Record<string, Record<string, string>> = Object.fromEntries(
    [...config.matchAll(/'([a-z-]+)': \{ '(#[0-9a-f]{6})': '(#[0-9a-f]{6})' \}/g)].map(([, theme, from, to]) => [theme, { [from]: to }]));
  const bad: string[] = [];
  for (const [name, bg] of [[themes[1], tokens.light['--pt-900']], [themes[2], tokens.dark['--pt-900']]] as const) {
    const theme = (await import(`@shikijs/themes/${name}`)).default as {
      colors: Record<string, string>; tokenColors: { scope?: string | string[]; settings: { foreground?: string; background?: string } }[];
    };
    const colours = new Set([theme.colors['editor.foreground'].toLowerCase()]);
    for (const t of theme.tokenColors) if (t.settings.foreground && !t.settings.background) colours.add(t.settings.foreground.toLowerCase());
    for (const fg of colours) {
      const shown = replaced[name]?.[fg] ?? fg;
      if (contrast(shown.slice(0, 7), bg) < 4.5) bad.push(`${name}: ${shown} on ${bg} is ${contrast(shown.slice(0, 7), bg).toFixed(2)}:1`);
    }
  }
  assert.deepEqual(bad, []);
});

test('the site navigation links the blog only once a post is published', () => {
  assert.ok(!siteTabs(false).some((t) => t.href === '/blog'));
  const withBlog = siteTabs(true);
  assert.deepEqual(withBlog.at(-1), { id: 'blog', label: 'Blog', href: '/blog', wide: true });
  assert.equal(withBlog.at(-2)?.href, '/docs', 'after Docs');
  assert.equal(siteTabs(true), siteTabs(true), 'one array, so the tab bar effect does not re-run per render');
  assert.match(src('app/page.tsx'), /<RightPane blog=\{hasPosts\}>/);
  // Every other Site page wears the shared header and footer (app/_site/site-chrome.tsx), whose links come from
  // lib/site-nav.ts: Blog is in the header and the footer only with a published post.
  const ids = (links: { id: string }[]) => links.map((l) => l.id);
  assert.ok(!ids(headerLinks(false)).includes('blog'));
  assert.deepEqual(ids(headerLinks(true)), ['pricing', 'docs', 'blog', 'changelog', 'contact']);
  const resources = (blog: boolean) => ids(footerColumns(blog).find((c) => c.id === 'resources')!.links);
  assert.ok(!resources(false).includes('blog'));
  assert.ok(resources(true).includes('blog'));
  const chrome = src('app/_site/site-chrome.tsx');
  assert.match(chrome, /headerLinks\(hasPosts\)/);
  assert.match(chrome, /footerColumns\(hasPosts\)/);
  for (const f of ['app/_legal/legal-shell.tsx', 'app/contact/page.tsx', 'app/design-system/page.tsx']) {
    assert.doesNotMatch(src(f), /href="\/blog"/, `${f}: no Blog link of its own`);
    assert.match(src(f), /<SiteShell\b/, `${f}: the shared header`);
  }
});

test('a refreshed post (`updated`) reports that day as dateModified, lastmod and a visible "Updated" date', () => {
  assert.ok(parse(`${BASE}\nupdated: 2026-12-02`).success);
  for (const bad of ['2026-11-17', '2026-13-01', 'soon']) {
    const r = parse(`${BASE}\nupdated: ${bad}`);
    assert.equal(r.success, false, bad);
    assert.ok(r.error!.issues.some((i) => i.path.join('.') === 'updated'), bad);
  }
  const [newest, older] = fixturePosts();
  assert.equal(newest.updated, undefined, 'the fixtures were never refreshed');
  assert.equal(blogPostJsonLd(newest, WWW).dateModified, newest.date, 'no refresh: modified = published');
  assert.equal(shownUpdate(newest), undefined);

  const refreshed = { ...older, updated: '2026-12-02' };
  assert.equal(lastModified(refreshed), '2026-12-02');
  assert.equal(shownUpdate(refreshed), '2026-12-02');
  assert.equal(shownUpdate({ ...older, updated: older.date }), undefined, 'same day as published: one date');
  assert.equal(blogPostJsonLd(refreshed, WWW).dateModified, '2026-12-02');
  assert.equal(blogPostJsonLd(refreshed, WWW).datePublished, older.date);
  assert.equal((blogPostMetadata(refreshed, WWW).openGraph as { modifiedTime?: string }).modifiedTime, '2026-12-02');
  const rows = blogSitemapEntries([newest, refreshed], WWW);
  assert.equal(rows[0].lastModified, '2026-12-02', 'the index changed when any post did');
  assert.equal(rows.find((r) => r.url.endsWith(refreshed.url))?.lastModified, '2026-12-02');
  assert.match(blogPostMarkdown(refreshed, '---\ntitle: x\n---\nBody.\n'), new RegExp(`Published ${older.date}, updated 2026-12-02 by `));
  assert.match(src('app/blog/[slug]/page.tsx'), /shownUpdate\(post\) \? <span><time dateTime=\{post\.updated\}>Updated /);
});
