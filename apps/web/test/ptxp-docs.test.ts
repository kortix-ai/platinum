// The PTXP docs at /ptxp/docs (app/ptxp/docs): rendered from ptxp/docs/*.md
// and ptxp/prompts/move-work.md, the same files `ptxp docs` embeds. Every page
// and its raw Markdown is private (proxy.ts gates it, test/ptxp-gate.test.ts),
// no-store and noindex, and nothing public links to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { linkTopics, PAGES, SLUGS } from '../app/ptxp/docs/pages';

const here = import.meta.dirname;
const repo = resolve(here, '..', '..', '..');
const ONE_LINER = 'Move this work to my PTXP box: run `ptxp docs move` and follow it.';

test('the pages are exactly ptxp/docs/*.md plus the move prompt, verbatim', () => {
  const files = readdirSync(join(repo, 'ptxp', 'docs')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort();
  assert.deepEqual([...SLUGS].filter((s) => s !== 'move').sort(), files);
  for (const p of PAGES) {
    const src = p.slug === 'move' ? join(repo, 'ptxp', 'prompts', 'move-work.md') : join(repo, 'ptxp', 'docs', `${p.slug}.md`);
    assert.equal(p.markdown, readFileSync(src, 'utf8'), p.slug);
    assert.ok(p.title.length > 0, p.slug);
  }
  // The binary embeds the same list (ptxp docs).
  const rs = readFileSync(join(repo, 'ptxp', 'crates', 'ptxp', 'src', 'docs.rs'), 'utf8');
  for (const s of SLUGS.filter((x) => x !== 'move')) assert.match(rs, new RegExp(`slug: "${s}"`), s);
});

test('every human page opens with the private-beta note; the one-liner is where people look', () => {
  for (const p of PAGES.filter((x) => x.slug !== 'move')) assert.match(p.markdown, /^> \*\*Private beta\*\*: enabled per organization by Platinum; ask an admin\./m, p.slug);
  for (const s of ['start', 'moving-work', 'agents']) assert.ok(PAGES.find((p) => p.slug === s)!.markdown.includes(ONE_LINER), s);
});

test('each page has its raw Markdown route: verbatim, private, no-store, noindex, prerendered', async () => {
  for (const p of PAGES) {
    const dir = join(here, '..', 'app', 'ptxp', 'docs', `${p.slug}.md`);
    assert.ok(existsSync(join(dir, 'route.ts')), `${p.slug}.md has no route`);
    const mod = await import(join(dir, 'route.ts'));
    assert.equal(mod.dynamic, 'force-static');
    const res: Response = mod.GET();
    assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(await res.text(), p.markdown);
  }
});

test('the pages are noindex, show the beta badge, and the app links to them', () => {
  const read = (p: string) => readFileSync(join(here, '..', p), 'utf8');
  assert.match(read('app/ptxp/docs/layout.tsx'), /robots: \{ index: false, follow: false \}/);
  assert.match(read('app/ptxp/docs/[slug]/page.tsx'), /dynamicParams = false/);
  assert.match(read('app/ptxp/docs/view.tsx'), /<BetaBadge \/>/);
  assert.match(read('app/ptxp/app/page.tsx'), /href="\/ptxp\/docs"/);
  // Public docs and the public CLI docs never mention it.
  for (const f of readdirSync(join(repo, 'docs')).filter((f) => f.endsWith('.md') || f.endsWith('.mdx'))) {
    assert.ok(!/\/ptxp\/docs|ptxp docs/.test(readFileSync(join(repo, 'docs', f), 'utf8')), `docs/${f} mentions the PTXP docs`);
  }
});

test('`ptxp docs <topic>` links to that page on the web; unknown topics stay text', () => {
  assert.equal(linkTopics('see `ptxp docs daily`.'), 'see [`ptxp docs daily`](/ptxp/docs/daily).');
  assert.equal(linkTopics('`ptxp docs nope`'), '`ptxp docs nope`');
});
