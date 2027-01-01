// Links from the site and the dashboard into the docs. The dashboard's API keys screen linked "API key docs ↗" to
// /docs/auth since a893bb06a; no docs/auth.md was ever published, so every click opened the 404 page (prod,
// 2026-11-16). The page is /docs/api-keys. This reads every literal /docs link in app/, components/ and lib/ and
// checks it reaches a published page, and its heading when it names one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const DOCS = resolve(WEB, '..', '..', 'docs');

// The same exclude rule as scripts/sync-docs.mjs.
const excluded = new Set(readFileSync(join(WEB, 'docs-site-exclude.txt'), 'utf8').split('\n')
  .map((l) => l.trim()).filter((l) => l && !l.startsWith('#')));
const excludedDirs = [...excluded].filter((l) => l.endsWith('/'));
const isExcluded = (rel: string) => excluded.has(rel) || excluded.has(rel.split('/').pop()!)
  || excludedDirs.some((d) => rel.startsWith(d));

/** The repo doc a /docs/<slug> URL serves, or null when none is published. */
function docFor(slug: string): string | null {
  for (const rel of [`${slug}.md`, `${slug}/index.md`]) {
    if (existsSync(join(DOCS, rel)) && !isExcluded(rel)) return rel;
  }
  return null;
}

/** GitHub/Fumadocs heading ids, as test/docs-links.test.ts computes them. */
function headingIds(rel: string): Set<string> {
  const prose = readFileSync(join(DOCS, rel), 'utf8').replace(/```[\s\S]*?```/g, '');
  const seen = new Map<string, number>();
  const ids = new Set<string>();
  for (const [, h] of prose.matchAll(/^#{1,6} (.+)$/gm)) {
    const s = h.trim().toLowerCase().replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*]/g, '')
      .replace(/[^\p{L}\p{N}\- _]/gu, '').replace(/ /g, '-');
    const n = seen.get(s) ?? 0;
    ids.add(n ? `${s}-${n}` : s);
    seen.set(s, n + 1);
  }
  return ids;
}

const SKIP = new Set(['lib/source.ts', 'lib/remark-md-links.ts', 'lib/api-proxy.ts']);
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) =>
  statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]);
const sources = ['app', 'components', 'lib'].flatMap((d) => walk(join(WEB, d)))
  .map((f) => relative(WEB, f))
  .filter((r) => /\.(tsx?|mjs)$/.test(r) && !r.startsWith('app/docs/') && !SKIP.has(r));

test('every literal /docs link in the site and the dashboard reaches a published page and heading', () => {
  const hits: string[] = [];
  let links = 0;
  for (const rel of sources) {
    const lines = readFileSync(join(WEB, rel), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const [, url] of line.matchAll(/['"`](\/docs(?:\/[^'"`\s#$?]*)?(?:#[^'"`\s$]*)?)['"`]/g)) {
        links++;
        const [path, anchor] = url.split('#');
        const slug = path.replace(/^\/docs\/?/, '').replace(/\/$/, '');
        if (slug === '' || slug === 'api' || slug.startsWith('api/')) continue;
        const doc = docFor(slug);
        if (!doc) hits.push(`${rel}:${i + 1}: ${url} (no published docs/${slug}.md)`);
        else if (anchor && !headingIds(doc).has(anchor)) hits.push(`${rel}:${i + 1}: ${url} (no heading #${anchor} in ${doc})`);
      }
    });
  }
  assert.ok(links >= 20, `found the site's docs links (${links})`);
  assert.deepEqual(hits, []);
});
