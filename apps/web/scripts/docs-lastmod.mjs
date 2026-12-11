// Last-modified dates for the sitemap, the docs JSON-LD and the docs "Last updated" line, read from git at build
// time. sync-docs.mjs writes them to content/lastmod.json (gitignored), which the pages import, so the date is
// fixed into the build and a runtime without the repo (Vercel, the console image) still has it.
//
// One date per source file: the committer date of the last commit on this branch's first-parent line that
// changed it (a squash merge on main = the day the change landed). Google reads <lastmod> only "if it's
// consistently and verifiably accurate", so a date that cannot be known is left out, never guessed:
//   - no git, or no repository (the console Docker image copies docs/ without .git): no dates at all;
//   - a shallow clone: its boundary commits look as if they added every file, so a file whose newest commit is
//     a boundary commit gets no date. Files changed inside the fetched history keep their exact date.
// deploy-web.yml checks out with fetch-depth: 0, so the deployed site gets every date.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// The marketing URLs of app/sitemap.ts and the sources that make up each page. A route's date is the newest of
// its sources. test/docs-seo.test.ts keeps the keys equal to the sitemap's marketing URLs.
export const ROUTE_SOURCES = {
  '/': ['apps/web/app/page.tsx', 'apps/web/app/_landing'],
  '/pricing': ['apps/web/app/pricing', 'docs/billing.md'],
  '/contact': ['apps/web/app/contact'],
  '/roadmap': ['apps/web/app/roadmap', 'apps/web/lib/roadmap.ts'],
  '/design-system': ['apps/web/app/design-system'],
  '/docs': ['apps/web/app/docs/(guides)/index-page.tsx'],
};

/** "2026-11-18T05:20:33+01:00" -> "2026-11-18T04:20:33Z": one timezone everywhere the date is shown or read. */
export function toUtc(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * Last commit date (UTC ISO) of every file under `pathspecs`, repo-relative, as { dates, state }.
 * state: 'git' (full history), 'shallow' (boundary files left out) or 'none' (no git, no repository).
 */
export function gitLastModified(repo, pathspecs) {
  let top;
  try {
    top = git(repo, ['rev-parse', '--show-toplevel']).trim();
  } catch {
    return { dates: new Map(), state: 'none' };
  }
  // Commits a shallow clone cut its history at. `--git-path` resolves the common dir, so a worktree reads its
  // main repository's file.
  const boundary = new Set();
  try {
    const p = git(top, ['rev-parse', '--git-path', 'shallow']).trim();
    const file = isAbsolute(p) ? p : join(top, p);
    if (existsSync(file)) for (const h of readFileSync(file, 'utf8').split('\n')) if (h.trim()) boundary.add(h.trim());
  } catch {}
  let out;
  try {
    out = git(top, [
      'log', '--first-parent', '--diff-merges=first-parent', '--no-renames',
      '--format=commit %H %cI', '--name-only', '--', ...pathspecs,
    ]);
  } catch {
    return { dates: new Map(), state: 'none' };
  }
  const dates = new Map();
  const seen = new Set();
  let date;
  let cut = false;
  for (const line of out.split('\n')) {
    const m = /^commit ([0-9a-f]{40,64}) (\S+)$/.exec(line);
    if (m) {
      cut = boundary.has(m[1]);
      date = toUtc(m[2]);
      continue;
    }
    if (!line || seen.has(line)) continue;
    // Newest commit first: the first time a path appears is its last change. On a boundary commit that
    // "change" is the clone's cut, not an edit: remember the path so an older line cannot date it either.
    seen.add(line);
    if (!cut && date) dates.set(line, date);
  }
  return { dates, state: boundary.size ? 'shallow' : 'git' };
}

/** Newest date among the files at or under each path (a file path or a directory prefix). */
export function newestUnder(dates, paths) {
  let best;
  for (const [file, d] of dates) {
    if (!paths.some((p) => file === p || file.startsWith(`${p}/`))) continue;
    if (!best || d > best) best = d;
  }
  return best;
}

/**
 * The manifest the site imports: `sources` maps "docs/<file>" to its date, `routes` maps each marketing URL of
 * the sitemap to the newest date among its sources. A path git cannot date is absent, not dated "now".
 */
export function buildLastmodManifest(repo, docsFiles, routeSources = ROUTE_SOURCES) {
  const docsPaths = docsFiles.map((rel) => `docs/${rel}`);
  const routePaths = Object.values(routeSources).flat();
  const { dates, state } = gitLastModified(repo, ['docs', ...routePaths]);
  const sources = {};
  for (const p of docsPaths) if (dates.has(p)) sources[p] = dates.get(p);
  const routes = {};
  for (const [route, paths] of Object.entries(routeSources)) {
    const d = newestUnder(dates, paths);
    if (d) routes[route] = d;
  }
  return { state, sources, routes };
}
