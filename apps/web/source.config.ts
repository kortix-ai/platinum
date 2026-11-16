// Fumadocs content source: the repo's own docs/ directory, consumed in place.
// Plain .md compiles as GFM markdown (no MDX escaping hazards) and the default
// frontmatter schema has an optional title, so the guides need no frontmatter —
// the page title falls back to each file's first H1 / filename.
import { defineConfig, defineDocs, frontmatterSchema } from 'fumadocs-mdx/config';
import { remarkMdxMermaid } from 'fumadocs-core/mdx-plugins';
import remarkCodeTabs from './lib/remark-code-tabs';
import remarkCallouts from './lib/remark-callouts';
import remarkMdLinks from './lib/remark-md-links';
import remarkExpandableTables from './lib/remark-expandable-tables';

// content/docs is an rsync'd copy of the repo-level docs/ (see the sync:docs
// script, run by dev/build). Turbopack's workspace root is pinned to this app
// and it rejects both paths and symlinks that escape it, so an in-tree copy is
// the only shape it accepts; the repo docs/ stays the single source of truth —
// never edit content/docs directly (it's gitignored and overwritten).
export const docs = defineDocs({
  dir: 'content/docs',
  docs: {
    // The repo guides carry no frontmatter — make every field optional and let
    // titles fall back to each file's first heading / filename.
    schema: frontmatterSchema.partial(),
  },
});

export default defineConfig({
  mdxOptions: {
    // Plain .md → Fumadocs components: adjacent multi-language code blocks
    // become Tabs; **Lead-in:** blockquotes become Callouts. Keeps the source
    // markdown portable (still renders fine as raw .md on the control plane).
    remarkPlugins: [remarkMdxMermaid, remarkCodeTabs, remarkCallouts, remarkMdLinks, remarkExpandableTables],
    // Code blocks keep Fumadocs' github-light / github-dark themes (its other
    // defaults stay: the options merge shallowly). Three of their token colours
    // fail WCAG AA on the docs card: light keywords #d73a49 4.46:1, light
    // variables/parameters #e36209 3.40:1, dark comments #6a737d 4.00:1 — about
    // 1,500 spans across the guides (axe on prod, 2026-11-16). Each is swapped
    // for the colour GitHub's current Primer theme gives the same token.
    // test/docs-code-contrast.test.ts checks every token colour of both themes.
    rehypeCodeOptions: {
      colorReplacements: {
        'github-light': { '#d73a49': '#cf222e', '#e36209': '#953800' },
        'github-dark': { '#6a737d': '#8b949e' },
      },
    },
  },
});
