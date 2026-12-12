// Chrome shared by /blog and /blog/<slug>: the site's header and footer (app/_site/site-chrome.tsx) around the blog's
// column, on the landing's tokens. A component, not app/blog/layout.tsx: with no post /blog renders the site 404,
// which brings its own header, and a layout would wrap that in a second one.
import '../_landing/landing.css';
import '../_landing/grid.css';
import './blog.css';
import { SiteShell } from '../_site/site-chrome';
import { blogCoverPath } from '@/lib/blog-routes';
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
 * A post's cover: its own `image` when it has one,  else the generated voxel cover as a dark and
 * a light PNG (lib/blog-covers.ts picks the piece), of which the theme shows one. The generated cover is decoration beside the title, so its alt is empty.
 */
/* eslint-disable @next/next/no-img-element -- site pages use plain <img> (DESIGN_SYSTEM.md section 6) */
export function BlogCover({ post, priority = false }: {
  post: Pick<BlogFrontmatter, 'image' | 'imageAlt' | 'cover' | 'tags'> & { slug: string };
  priority?: boolean;
}) {
  const load = priority ? ({ fetchPriority: 'high' } as const) : ({ loading: 'lazy', decoding: 'async' } as const);
  if (post.image) return <img className="pt-blog-cover-img" src={post.image} alt={post.imageAlt ?? ''} {...load} />;
  return (
    <>
      <img className="pt-blog-cover-img pt-vox-dark" src={blogCoverPath(post.slug, 'dark')} alt="" width={1200} height={630} {...load} />
      <img className="pt-blog-cover-img pt-vox-light" src={blogCoverPath(post.slug, 'light')} alt="" width={1200} height={630} loading="lazy" decoding="async" />
    </>
  );
}
