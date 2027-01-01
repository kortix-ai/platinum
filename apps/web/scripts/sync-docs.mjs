// Mirror the repo's docs/ into content/docs/ for the docs site build.
//
// Replaces an `rsync -a --delete --delete-excluded --exclude-from=…` call:
// Vercel's build image has no rsync, so the deploy failed at `sync:docs`
// (exit 127, "rsync: command not found"). This uses only Node's fs, so it
// runs anywhere bun/node runs.
//
// Behaviour parity with the old rsync flags:
//   -a                 → recursive copy
//   --delete           → remove dest files that no longer exist in source
//   --delete-excluded  → also remove dest files that match the exclude list
//   --exclude-from     → docs-site-exclude.txt (basename patterns)
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, rmSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildLastmodManifest } from './docs-lastmod.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '..'); // apps/web
const SRC = join(webRoot, '..', '..', 'docs'); // repo docs/
const DEST = join(webRoot, 'content', 'docs');
const EXCLUDE_FILE = join(webRoot, 'docs-site-exclude.txt');

// Exclude list: one basename per line, '#' comments and blanks ignored. A line
// ending in '/' excludes that whole directory (e.g. `internal/`).
const excluded = new Set(
  readFileSync(EXCLUDE_FILE, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#')),
);
const excludedDirs = [...excluded].filter((l) => l.endsWith('/'));
const isExcluded = (relPath) => excluded.has(relPath) || excluded.has(relPath.split('/').pop())
  || excludedDirs.some((d) => relPath.startsWith(d));

function walk(dir, base = dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...walk(abs, base));
    else out.push(relative(base, abs));
  }
  return out;
}

const srcFiles = walk(SRC).filter((rel) => !isExcluded(rel));
const wanted = new Set(srcFiles);

// Copy wanted source files into dest.
mkdirSync(DEST, { recursive: true });
for (const rel of srcFiles) {
  const to = join(DEST, rel);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(join(SRC, rel), to);
}

// Delete dest files that aren't wanted (gone from source, or now excluded).
if (existsSync(DEST)) {
  for (const rel of walk(DEST)) {
    if (!wanted.has(rel)) rmSync(join(DEST, rel));
  }
  // Prune now-empty directories, deepest first.
  const dirs = walk(DEST)
    .map((rel) => dirname(join(DEST, rel)))
    .filter((d) => d !== DEST);
  for (const d of [...new Set(dirs)].sort((a, b) => b.length - a.length)) {
    try {
      if (readdirSync(d).length === 0) rmSync(d, { recursive: true });
    } catch {}
  }
}

console.log(`[sync:docs] ${srcFiles.length} files → content/docs (excluded ${excluded.size})`);

// Each page's last commit date, for the sitemap's <lastmod>, the docs TechArticle's dateModified and the
// visible "Last updated" line (scripts/docs-lastmod.mjs: from git, a date git cannot give is left out).
// PT_LASTMOD_GIT_DIR: the repository to read history from when this tree is a copy without .git (giga's local web
// build copies the checkout's apps/web and docs/ into a cache and sets it to the checkout).
const pages = srcFiles.filter((rel) => /\.mdx?$/.test(rel));
const lastmod = buildLastmodManifest(process.env.PT_LASTMOD_GIT_DIR || join(webRoot, '..', '..'), pages);
writeFileSync(join(webRoot, 'content', 'lastmod.json'), `${JSON.stringify(lastmod, null, 1)}\n`);
console.log(`[sync:lastmod] ${Object.keys(lastmod.sources).length}/${pages.length} docs pages and ${Object.keys(lastmod.routes).length} site pages dated from git (${lastmod.state})`);

// Publish the repo's canonical Platinum skill through the Agent Skills
// Discovery v0.2.0 well-known path. Generate the digest from the exact bytes
// copied into public/ so the index can never drift from the served artifact.
const skillSource = join(webRoot, '..', '..', 'skills', 'platinum', 'SKILL.md');
const skillPublicDir = join(webRoot, 'public', '.well-known', 'agent-skills');
const skillDestination = join(skillPublicDir, 'platinum', 'SKILL.md');
const skillBytes = readFileSync(skillSource);
const skillDigest = createHash('sha256').update(skillBytes).digest('hex');

mkdirSync(dirname(skillDestination), { recursive: true });
writeFileSync(skillDestination, skillBytes);
writeFileSync(join(skillPublicDir, 'index.json'), `${JSON.stringify({
  $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json',
  skills: [
    {
      name: 'platinum',
      type: 'skill-md',
      description: 'Use Platinum to run code and manage files in hardware-isolated microVM sandboxes.',
      url: '/.well-known/agent-skills/platinum/SKILL.md',
      digest: `sha256:${skillDigest}`,
    },
  ],
}, null, 2)}\n`);

console.log(`[sync:skills] platinum → public/.well-known/agent-skills (${skillDigest.slice(0, 12)}…)`);
