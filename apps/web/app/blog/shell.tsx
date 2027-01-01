// Chrome shared by /blog and /blog/<slug>: the site's header and footer (app/_site/site-chrome.tsx) around the blog's
// column, on the landing's tokens. A component, not app/blog/layout.tsx: with no post /blog renders the site 404,
// which brings its own header, and a layout would wrap that in a second one.
import '../_landing/landing.css';
import '../_landing/grid.css';
import './blog.css';
import { SiteShell } from '../_site/site-chrome';
import { blogCover } from '@/lib/blog-covers';
import { SandboxMotion } from '@/components/sandbox-motion/scenes';
import type { BlogFrontmatter } from '@/lib/blog-schema';
import type { ReactNode } from 'react';

/** Both blog pages sit on the landing's cell grid, with the footer in its last cell. */
export function BlogShell({ children }: { children: ReactNode }) {
  return (
    <SiteShell current="blog" className="pt-blog" grid>
      {children}
    </SiteShell>
  );
}

/**
 * A post's cover: its own `image` when it has one, else the sandbox scene the post is about (lib/blog-covers.ts),
 * drawn inline on a drafting grid with the post's topic in the corner. `motion`: `play` loops the scene (the newest
 * post, the post page), `hover` holds its rest frame until the card under the pointer plays it.
 */
/* eslint-disable @next/next/no-img-element -- site pages use plain <img> (DESIGN_SYSTEM.md section 6) */
export function BlogCover({ post, priority = false, motion = 'play' }: {
  post: Pick<BlogFrontmatter, 'image' | 'imageAlt' | 'cover' | 'tags'> & { slug: string };
  priority?: boolean;
  motion?: 'play' | 'hover';
}) {
  const load = priority ? ({ fetchPriority: 'high' } as const) : ({ loading: 'lazy', decoding: 'async' } as const);
  if (post.image) return <img className="pt-blog-cover-img" src={post.image} alt={post.imageAlt ?? ''} {...load} />;
  const cover = blogCover(post);
  return (
    <div className="pt-bl-scene">
      <span className="pt-bl-topic"><i aria-hidden>{'//'}</i> {cover.label}</span>
      <SandboxMotion scene={cover.scene} mode={motion} />
    </div>
  );
}
