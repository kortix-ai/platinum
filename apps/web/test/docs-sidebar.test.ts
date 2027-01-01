// The docs sidebar's information architecture, as a careful reader checks it (2026-11-30). On www.platinum.dev:
// - "Run Docker in a sandbox" and "Browsers" sat under "Templates & state", and neither is a template or state;
// - "Work inside" named no thing, and held a tutorial ("Build a Python code interpreter") among reference pages;
// - the group heading and the entry under it said the same thing three times: "Self-hosting" over a "Self-hosting"
//   folder, "Inference" over "Inference", "API Reference" over a folder Fumadocs named "Api";
// - eight pages wore the same robot icon, three the same braces, and the Architecture folder named an icon the site
//   never imported, so it showed none;
// - the six self-hosting architecture pages were live but in no sidebar;
// - the /docs landing grouped pages under the old names, a group short.
// This file rebuilds the tree from the meta.json files the way Fumadocs does and holds the rules that fix all of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const DOCS = resolve(WEB, '..', '..', 'docs');
const LABEL_MAX = 24; // one line in the sidebar at its fixed width

// ---- the published pages: docs/ less docs-site-exclude.txt, the same rule as scripts/sync-docs.mjs
const excluded = new Set(
  readFileSync(join(WEB, 'docs-site-exclude.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')),
);
const excludedDirs = [...excluded].filter((l) => l.endsWith('/'));
const isExcluded = (rel: string) => excluded.has(rel) || excluded.has(rel.split('/').pop()!) || excludedDirs.some((d) => rel.startsWith(d));
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [relative(DOCS, join(dir, n))]));
const PUBLISHED = walk(DOCS).filter((r) => r.endsWith('.md') && !isExcluded(r)).map((r) => r.replace(/\.md$/, '')).sort();

// ---- frontmatter
function front(page: string): Record<string, string> {
  const raw = readFileSync(join(DOCS, `${page}.md`), 'utf8');
  const block = raw.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
  const out: Record<string, string> = {};
  for (const line of block.split('\n')) {
    const m = line.match(/^(\w+):\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^"(.*)"$/, '$1');
  }
  return out;
}

// ---- the tree, built the way fumadocs-core's loader builds it (pages, "---Heading---", "...folder", folder index)
type Entry =
  | { kind: 'page'; path: string; label: string; icon?: string; section: string }
  | { kind: 'folder'; path: string; label: string; icon?: string; section: string; index?: string; children: Entry[] };
const meta = (dir: string) => {
  const p = join(DOCS, dir, 'meta.json');
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { title?: string; icon?: string; root?: boolean; pages?: string[] }) : {};
};
const isDir = (rel: string) => existsSync(join(DOCS, rel)) && statSync(join(DOCS, rel)).isDirectory();
const pageEntry = (path: string, section: string): Entry => {
  const f = front(path);
  return { kind: 'page', path, label: f.sidebarTitle ?? f.title ?? path, icon: f.icon, section };
};
function folder(dir: string, section: string): Entry {
  const m = meta(dir);
  const listed = m.pages ?? readdirSync(join(DOCS, dir)).map((n) => n.replace(/\.md$/, '')).sort();
  const hasIndex = existsSync(join(DOCS, dir, 'index.md')) && !listed.includes('index');
  const label = m.title ?? (hasIndex ? front(`${dir}/index`).title : undefined) ?? dir;
  const children = items(dir, listed.filter((n) => n !== 'index' || !hasIndex), label);
  return { kind: 'folder', path: dir, label, icon: m.icon ?? (hasIndex ? front(`${dir}/index`).icon : undefined), section,
    index: hasIndex ? `${dir}/index` : undefined, children };
}
function items(dir: string, list: string[], section: string): Entry[] {
  const out: Entry[] = [];
  for (const item of list) {
    const heading = item.match(/^---(.+)---$/);
    if (heading) { section = heading[1]; continue; }
    const rel = (name: string) => (dir ? `${dir}/${name}` : name);
    if (item.startsWith('...')) {
      const f = folder(rel(item.slice(3)), section) as Extract<Entry, { kind: 'folder' }>;
      if (f.index) out.push(pageEntry(f.index, section));
      out.push(...f.children.map((c) => ({ ...c, section })));
    } else if (item === 'api' && !dir) {
      // the generated API pages (lib/source.ts names this folder, a root of its own; it is not in docs/)
      out.push({ kind: 'folder', path: 'api', label: 'Endpoints', icon: 'BracketsAngle', section: '', children: [] });
    } else if (isDir(rel(item))) {
      // a root folder is a tab of its own, in no group
      out.push(folder(rel(item), meta(rel(item)).root ? '' : section));
    } else {
      assert.ok(existsSync(join(DOCS, `${rel(item)}.md`)), `meta.json names "${rel(item)}", which is no docs page`);
      out.push(pageEntry(rel(item), section));
    }
  }
  return out;
}
const ROOT = meta('').pages ?? [];
// A folder whose meta.json says `root: true` is a tab of its own (Self-hosting): Fumadocs mounts it whether or not the
// root list names it, and naming it would also show it as an entry in the Documentation sidebar.
const ROOT_TABS = readdirSync(DOCS).filter((n) => isDir(n) && !isExcluded(`${n}/`) && meta(n).root && !ROOT.includes(n));
const TREE = [...items('', ROOT, ''), ...ROOT_TABS.map((n) => folder(n, ''))];
const flat = (es: Entry[]): Entry[] => es.flatMap((e) => (e.kind === 'folder' ? [e, ...flat(e.children)] : [e]));
const ALL = flat(TREE);
const SIDEBAR_PAGES = ALL.flatMap((e) => (e.kind === 'page' ? [e.path] : e.index ? [e.index] : []));
const HEADINGS = ROOT.flatMap((i) => i.match(/^---(.+)---$/)?.[1] ?? []);
// A group of one page is a product (Volumes, Browsers, Runners, Inference): lib/source.ts shows that page as a
// top-level link instead of a dropdown, so its name and its page's label may be the same word.
const ONE_PAGE_GROUPS = HEADINGS.filter((h) => TREE.filter((e) => e.section === h).length === 1);

test('every published docs page is in the sidebar exactly once, and the sidebar names no page that does not exist', () => {
  const seen = new Map<string, number>();
  for (const p of SIDEBAR_PAGES) seen.set(p, (seen.get(p) ?? 0) + 1);
  assert.deepEqual(PUBLISHED.filter((p) => !seen.has(p)), [], 'published but in no sidebar group');
  assert.deepEqual([...seen].filter(([, n]) => n > 1).map(([p]) => p), [], 'in the sidebar twice');
  assert.deepEqual(SIDEBAR_PAGES.filter((p) => !PUBLISHED.includes(p)), [], 'in the sidebar but not published');
});

test('every sidebar label and group name fits one line', () => {
  for (const e of ALL) assert.ok(e.label.length <= LABEL_MAX, `"${e.label}" (${e.path}) is ${e.label.length} characters; give it a sidebarTitle`);
  for (const h of HEADINGS) assert.ok(h.length <= LABEL_MAX, `group "${h}"`);
});

test('no group heading repeats as the entry right under it', () => {
  assert.match(SOURCE_TS, /n\.children\.length === 1 && n\.children\[0\]\.type === 'page' \? n\.children\[0\]/, 'a one-page group shows as its page');
  for (const h of HEADINGS) {
    if (ONE_PAGE_GROUPS.includes(h)) continue;
    const first = TREE.find((e) => e.section === h);
    assert.ok(first, `group "${h}" is empty`);
    assert.notEqual(first.label.toLowerCase(), h.toLowerCase(), `"${h}" then "${first.label}"`);
  }
});

test('group names are in sentence case, like every other heading on the site', () => {
  // Product names keep their capitals.
  for (const h of HEADINGS.filter((h) => h !== 'AI Gateway')) {
    const rest = h.split(/\s+/).slice(1).filter((w) => !/^(API|SDKs?|MCP|CLI)$/.test(w));
    assert.ok(rest.every((w) => w === w.toLowerCase() || w === '&'), `"${h}"`);
  }
});

// alias → component, from lib/source.ts's DOC_ICONS
const SOURCE = readFileSync(join(WEB, 'lib/source.ts'), 'utf8');
const SOURCE_TS = SOURCE;
const ICONS = Object.fromEntries(
  [...(SOURCE.match(/const DOC_ICONS = \{([\s\S]*?)\} as const/)?.[1] ?? '').matchAll(/(\w+):\s*(\w+)/g)].map((m) => [m[1], m[2]]),
);

test('every icon a sidebar entry names exists, and no two entries share one', () => {
  assert.ok(Object.keys(ICONS).length > 20, 'DOC_ICONS parsed out of lib/source.ts');
  // its index is /docs/api: without it that page's sidebar showed the guides
  assert.match(SOURCE, /folderPath === 'api' \? \{ \.\.\.node, name: 'Endpoints', icon: createElement\(BracketsAngle\), root: true, index: \{ type: 'page', name: 'API reference', url: '\/docs\/api' \} \}/);
  const owner = new Map<string, string>();
  for (const e of ALL) {
    if (!e.icon) continue;
    if (e.kind === 'folder' && (e.path === 'api' || meta(e.path).root)) continue; // a tab, not a sidebar entry
    const glyph = e.icon === 'BracketsAngle' ? 'BracketsAngle' : ICONS[e.icon];
    assert.ok(glyph, `${e.path}: icon "${e.icon}" is not in DOC_ICONS (lib/source.ts), so the sidebar shows none`);
    assert.ok(!owner.has(glyph), `${e.path} and ${owner.get(glyph)} both show ${glyph}`);
    owner.set(glyph, e.path);
  }
});

test('within a group, every page has an icon or none does', () => {
  const bySection = new Map<string, Entry[]>();
  for (const e of TREE) bySection.set(e.section, [...(bySection.get(e.section) ?? []), e]);
  for (const [section, es] of bySection) {
    const withIcon = es.filter((e) => e.icon).map((e) => e.path);
    assert.ok(withIcon.length === 0 || withIcon.length === es.length, `${section || '(top)'}: icons on ${withIcon.join(', ')} only`);
  }
});

test('the Claude mark in the sidebar is the landing\'s own mark', () => {
  const marks = readFileSync(join(WEB, 'components/doc-marks.tsx'), 'utf8');
  for (const name of ['claude']) {
    const svg = readFileSync(join(WEB, 'public/landing/agents', `${name}.svg`), 'utf8');
    const d = svg.match(/<path[^>]*\sd="([^"]+)"/)?.[1];
    assert.ok(d && marks.includes(`d="${d}"`), `${name}.svg path`);
  }
});

test('the /docs landing shows the sidebar\'s groups, in its order, each card titled as its page is in the sidebar', () => {
  const src = readFileSync(join(WEB, 'app/docs/(guides)/index-page.tsx'), 'utf8');
  const body = src.slice(src.indexOf('const SECTIONS'));
  const sections = [...body.matchAll(/label: '([^']+)',\s*items: \[([\s\S]*?)\n\s*\],/g)].map((m) => ({
    label: m[1],
    items: [...m[2].matchAll(/href: '\/docs\/([^']+)', title: '([^']+)'/g)].map((i) => ({ page: i[1], title: i[2] })),
  }));
  assert.ok(sections.length >= 6, 'SECTIONS parsed');
  // "Products" is the landing's one row for the one-page groups; it sits where the first of them sits in the sidebar.
  const sectionOfPage = (page: string) => ALL.find((x) => x.kind === 'page' && x.path === page)?.section ?? '';
  const order = sections.map((s) => HEADINGS.indexOf(s.label === 'Products' ? sectionOfPage(s.items[0]?.page ?? '') : s.label));
  assert.ok(order.every((i) => i >= 0), `every landing group is a sidebar group: ${sections.map((s) => s.label).join(', ')}`);
  // the product map above the groups: one card per product, every one-page group among them, in the sidebar's order
  const productMap = src.slice(src.indexOf('const PRODUCTS'), src.indexOf('const GROUP_ICON'));
  const productPages = [...productMap.matchAll(/href: '\/docs\/([^']+)'/g)].map((m) => m[1]);
  const productGroups = productPages.map(sectionOfPage).filter((g) => ONE_PAGE_GROUPS.includes(g));
  assert.deepEqual(productGroups, ONE_PAGE_GROUPS, 'the product map has a card for every one-page group, in order');
  for (const p of productPages) assert.ok(ALL.some((e) => e.kind === 'page' && e.path === p), `/docs/${p} on the product map is a sidebar page`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'in the sidebar\'s order');
  for (const s of sections) {
    for (const { page, title } of s.items) {
      const e = ALL.find((x) => x.kind === 'page' && x.path === page);
      assert.ok(e, `/docs/${page} is a sidebar page`);
      if (s.label !== 'Products') assert.equal(e.section, s.label, `/docs/${page} sits under "${e.section}" in the sidebar, "${s.label}" on /docs`);
      assert.equal(title, e.label, `/docs/${page}'s card title`);
    }
  }
});

test('the sidebar switcher shows on every guide, not only on Quickstart', () => {
  const layout = readFileSync(join(WEB, 'app/docs/(guides)/layout.tsx'), 'utf8');
  assert.match(layout, /title: 'Documentation', description: '[^']+', url: '\/docs', urls: DOCS_URLS/);
  assert.match(layout, /const DOCS_URLS = new Set\(\['\/docs', \.\.\.source\.getPages\(\)/);
  assert.doesNotMatch(layout, /title: 'Guides'/, 'the switcher\'s half and the "Guides" group would share a name');
  // Self-hosting is a tab of its own while it is published; docs-site-exclude.txt keeps it off the site until the
  // repository and images it installs from are public.
  const selfHostingTab = /title: 'Self-hosting', description: '[^']+', url: '\/docs\/self-hosting'/.test(layout);
  assert.equal(selfHostingTab, !isExcluded('self-hosting/'), 'the Self-hosting tab shows exactly when its pages are published');
  assert.equal(meta('self-hosting').root, true, 'docs/self-hosting/meta.json is a root');
});

test('a folder\'s own index page takes the group the folder sits in as its eyebrow, not "Documentation"', () => {
  const page = readFileSync(join(WEB, 'app/docs/(guides)/[[...slug]]/page.tsx'), 'utf8');
  assert.match(page, /n\.type === 'folder' && n\.index\?\.url === page\.url\) return section;/);
  // (no published folder opens its own index page while Self-hosting is off the site; the rule above still holds)
});

test('every dropdown group has its own icon, for its sidebar row and the eyebrow over its pages', () => {
  const named = [...(SOURCE.match(/export const GROUP_ICONS[^=]*= \{([\s\S]*?)\n\};/)?.[1] ?? '').matchAll(/^\s*'?([^':]+)'?:\s*(\w+),/gm)]
    .map((m) => [m[1], m[2]] as const);
  const icons = new Map(named);
  for (const h of HEADINGS.filter((x) => !ONE_PAGE_GROUPS.includes(x))) assert.ok(icons.has(h), `group "${h}" has no icon in GROUP_ICONS`);
  const pageGlyphs = new Set(ALL.flatMap((e) => (e.icon && ICONS[e.icon] ? [ICONS[e.icon]] : [])));
  for (const [g, glyph] of named) assert.ok(!pageGlyphs.has(glyph), `group "${g}" reuses a page's icon (${glyph})`);
  const page = readFileSync(join(WEB, 'app/docs/(guides)/[[...slug]]/page.tsx'), 'utf8');
  assert.match(page, /<span className="pt-docs-eyebrow">\s*\{icon \?/, 'the eyebrow shows the group\'s icon');
  assert.match(page, /position && position\.of > 1 \? <span className="pt-docs-eyebrow-pos">· \{position\.at\} of \{position\.of\}/,
    'the eyebrow says where the page sits in its group, and nothing for a one-page group');
});

test('retired Docker and interpreter tutorials are absent, and Browsers is its own group', () => {
  for (const page of ['docker', 'code-interpreter']) {
    assert.ok(!PUBLISHED.includes(page), `${page} is retired`);
    assert.ok(!SIDEBAR_PAGES.includes(page), `${page} must not appear in navigation`);
  }
  assert.equal(ALL.find((e) => e.path === 'browsers')?.section, 'Browsers');
});
