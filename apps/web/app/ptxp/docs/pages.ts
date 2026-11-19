// The PTXP docs: ptxp/docs/*.md (the single source, also embedded in the
// binary for `ptxp docs`) and the agent handoff prompt ptxp/prompts/move-work.md
// (`ptxp docs move`). Read once at build, like ../migrate.md/route.ts.
// PRIVATE: proxy.ts answers 404 for every /ptxp path unless the caller's org
// has PTXP (lib/ptxp-access.ts); nothing public links here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(process.cwd(), '..', '..', 'ptxp');

export interface DocPage { slug: string; title: string; markdown: string }

/** In reading order; ptxp/crates/ptxp/src/docs.rs PAGES lists the same. `move` is the agent prompt. */
export const SLUGS = ['start', 'install', 'daily', 'moving-work', 'agents', 'troubleshooting', 'move'] as const;
export type Slug = (typeof SLUGS)[number];

function file(slug: Slug): string {
  return slug === 'move' ? join(ROOT, 'prompts', 'move-work.md') : join(ROOT, 'docs', `${slug}.md`);
}

export const PAGES: DocPage[] = SLUGS.map((slug) => {
  const markdown = readFileSync(file(slug), 'utf8');
  const title = /^# (.+)$/m.exec(markdown)?.[1].trim() ?? slug;
  return { slug, title, markdown };
});

export function page(slug: string): DocPage | undefined {
  return PAGES.find((p) => p.slug === slug);
}

/** For the web: `ptxp docs <slug>` in a page links to that page. */
export function linkTopics(markdown: string): string {
  return markdown.replace(/`ptxp docs ([a-z-]+)`/g, (m, s: string) => (page(s) ? `[${m}](/ptxp/docs/${s})` : m));
}

/** The raw Markdown of a page, as private and unindexed as everything under /ptxp. */
export function raw(slug: Slug): Response {
  return new Response(page(slug)!.markdown, {
    headers: {
      'content-type': 'text/markdown; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}
