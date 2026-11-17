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
    // GitHub's "-default" themes, not Fumadocs' default github-light/github-dark. The old pair fails WCAG AA on
    // the docs code blocks: dark comments #6a737d on #0e0e11 are 4.0:1, light keywords #d73a49 on #fcfcfd are
    // 4.46:1, and there is a comment or a keyword in nearly every block. The -default pair is GitHub's AA
    // rework of the same palette, tuned for pure white: its comment grey #6e7781 is still 4.43:1 on our
    // #fcfcfd paper, so it becomes GitHub's current muted grey #656d76 (5.1:1). Merged over Fumadocs' defaults
    // (transformers, defaultColor: false stay). test/docs-contrast.test.ts holds every token colour at 4.5:1.
    rehypeCodeOptions: {
      themes: { light: 'github-light-default', dark: 'github-dark-default' },
      colorReplacements: { 'github-light-default': { '#6e7781': '#656d76' } },
    },
  },
});
