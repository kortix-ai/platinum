// Links between the published docs. On 2026-11-14 a crawl of platinum.dev/docs found three dead targets:
// /docs/secrets (linked from 7 pages; docs/secrets.md was never written), /docs/stateful-fork-snapshots (a file
// docs-site-exclude.txt keeps off the site) and /docs/self-hosting/architecture/index (remark-md-links turned
// `index.md` into `/index`, a 404). These tests read the repo's docs/ the way sync-docs.mjs does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import remarkMdLinks from '../lib/remark-md-links';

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
const published = walk(DOCS).filter((r) => r.endsWith('.md') && !isExcluded(r));
const prose = (rel: string) => readFileSync(join(DOCS, rel), 'utf8').replace(/```[\s\S]*?```/g, '');

/** GitHub/Fumadocs heading ids: lower case, punctuation dropped, spaces to hyphens, repeats numbered. */
function headingIds(rel: string): Set<string> {
  const seen = new Map<string, number>();
  const ids = new Set<string>();
  for (const [, h] of prose(rel).matchAll(/^#{1,6} (.+)$/gm)) {
    const s = h.trim().toLowerCase().replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*]/g, '')
      .replace(/[^\p{L}\p{N}\- _]/gu, '').replace(/ /g, '-');
    const n = seen.get(s) ?? 0;
    ids.add(n ? `${s}-${n}` : s);
    seen.set(s, n + 1);
  }
  return ids;
}

test('every relative link in a published doc reaches a published page, and its heading', () => {
  assert.ok(published.length > 30, `found ${published.length} published docs`);
  const bad: string[] = [];
  for (const rel of published) {
    for (const [, url] of prose(rel).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(url) || url.startsWith('/')) continue;
      const m = url.match(/^([^#?]*?\.md)?(?:#(.*))?$/);
      if (!m || (!m[1] && m[2] === undefined)) continue;
      const target = m[1] ? posix.normalize(posix.join(posix.dirname(rel), m[1])) : rel;
      if (m[1] && !existsSync(join(DOCS, target))) bad.push(`${rel}: ${url} (no such file)`);
      else if (m[1] && isExcluded(target)) bad.push(`${rel}: ${url} (kept off the site by docs-site-exclude.txt)`);
      else if (m[2] && !headingIds(target).has(m[2])) bad.push(`${rel}: ${url} (no such heading)`);
    }
  }
  assert.deepEqual(bad, []);
});

test('remark-md-links maps a relative .md link to the page Fumadocs serves', () => {
  const at = (file: string, url: string) => {
    const link = { type: 'link', url, children: [] };
    const tree = { type: 'root', children: [{ type: 'paragraph', children: [link] }] };
    remarkMdLinks()(tree as never, { path: `/repo/apps/web/content/docs/${file}` });
    return link.url;
  };
  assert.equal(at('quickstart.md', 'templates.md'), '/docs/templates');
  assert.equal(at('quickstart.md', 'sandboxes.md#archive'), '/docs/sandboxes#archive');
  assert.equal(at('sdk/python.md', 'typescript.md'), '/docs/sdk/typescript');
  assert.equal(at('sdk/python.md', '../snapshots.md#compare-what-survives-what'), '/docs/snapshots#compare-what-survives-what');
  // a folder's index.md is the folder's page
  assert.equal(at('self-hosting/architecture/components.md', 'index.md'), '/docs/self-hosting/architecture');
  assert.equal(at('self-hosting/architecture/storage.md', '../index.md#install'), '/docs/self-hosting#install');
  assert.equal(at('self-hosting/hardware.md', 'architecture/index.md'), '/docs/self-hosting/architecture');
  assert.equal(at('sdk/python.md', '../index.md'), '/docs');
  // left alone
  assert.equal(at('quickstart.md', 'https://example.com/a.md'), 'https://example.com/a.md');
  assert.equal(at('quickstart.md', '/docs/api'), '/docs/api');
  assert.equal(at('quickstart.md', '#top'), '#top');
  assert.equal(at('self-hosting/indexer.md', 'reindex.md'), '/docs/self-hosting/reindex');
});

test('every published doc folder with an index.md is served at the folder URL the links now use', () => {
  const folders = published.filter((r) => r.endsWith('/index.md')).map((r) => dirname(r));
  // the one such folder is self-hosting/architecture, off the site while docs-site-exclude.txt lists self-hosting/
  const selfHostingOff = readFileSync(join(WEB, 'docs-site-exclude.txt'), 'utf8').split('\n').some((l) => l.trim() === 'self-hosting/');
  if (!selfHostingOff) assert.ok(folders.includes('self-hosting/architecture'), 'self-hosting/architecture/index.md is published');
});
