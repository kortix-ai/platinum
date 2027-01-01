// /blog/<slug>: one post, rendered from apps/web/blog/<slug>.md at build. Every published post is a static page;
// any other slug (and every slug while no post is published) is a 404 (dynamicParams = false).
//
// Reading order: back to the blog, the cover, the title, the byline (date, author, minutes), the lead, then the
// prose in a 68-character column. Long posts add an "On this page" list beside it. Every h2/h3 carries a # link to
// itself. It sits on the landing's cell grid: the article in one cell on the header's text line (tags and the
// Markdown link close it), then the newer and older posts as two cells, then one plain call to start.
import { BlogCover, BlogShell } from '../shell';
import { CodeBlock } from '../code-block';
import Row from '../../_landing/row';
import { getPost, listedPosts, posts } from '@/lib/blog-source';
import { blogParams, blogPostJsonLd, blogPostMetadata, formatDate, jsonLdScript, readingMinutes, shownUpdate } from '@/lib/blog';
import { BLOG_PATH, blogMarkdownPath } from '@/lib/blog-routes';
import CtaRow from '../../_landing/cta-row';
import { SITE_ORIGIN } from '@/lib/site';
import { notFound } from 'next/navigation';
import type { ComponentProps } from 'react';
import type { Metadata } from 'next';

export const dynamicParams = false;

export function generateStaticParams() {
  return blogParams(posts);
}

export async function generateMetadata(props: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const post = getPost((await props.params).slug);
  if (!post) return { title: 'Page not found' };
  return blogPostMetadata(post, SITE_ORIGIN);
}

/** A section heading with a "#" link to itself, shown on hover and keyboard focus. */
function anchored(Tag: 'h2' | 'h3') {
  return function Heading({ id, children, ...rest }: ComponentProps<'h2'>) {
    return (
      <Tag id={id} {...rest}>
        {children}
        {id ? <a href={`#${id}`} className="pt-blog-anchor hit-area-2" aria-label="Link to this section">#</a> : null}
      </Tag>
    );
  };
}

/* eslint-disable @next/next/no-img-element -- site pages use plain <img> (DESIGN_SYSTEM.md section 6) */
const components = {
  pre: CodeBlock,
  h2: anchored('h2'),
  h3: anchored('h3'),
  table: (props: ComponentProps<'table'>) => (
    <div className="pt-blog-table" role="region" aria-label="Table" tabIndex={0}><table {...props} /></div>
  ),
  img: (props: ComponentProps<'img'>) => <img loading="lazy" decoding="async" {...props} alt={props.alt ?? ''} />,
};

/** Posts this long or longer get the side "On this page" list. */
const TOC_MIN_MINUTES = 6;

export default async function BlogPostPage(props: { params: Promise<{ slug: string }> }) {
  const post = getPost((await props.params).slug);
  if (!post) notFound();
  const [{ body: Body, toc }, raw] = await Promise.all([post.entry.load(), post.entry.getText('raw')]);
  const minutes = readingMinutes(raw);
  // A post that reads in a few minutes needs no "On this page": its long headings wrapped to three lines each
  // in the side column and cluttered every post (all ran 2-3 minutes on 2026-11-22).
  const sections = minutes >= TOC_MIN_MINUTES ? toc.filter((t) => t.depth === 2 || t.depth === 3) : [];
  // posts is newest first: the one before this is newer, the one after it older
  // (listed posts only: a post without `listed: true` links to none, and no listed post links to it)
  const at = listedPosts.findIndex((p) => p.slug === post.slug);
  const newer = at > 0 ? listedPosts[at - 1] : undefined;
  const older = at >= 0 && at < listedPosts.length - 1 ? listedPosts[at + 1] : undefined;
  return (
    <BlogShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(blogPostJsonLd(post, SITE_ORIGIN)) }} />
      <Row>
        <div className={sections.length >= 2 ? 'pt-blog-post pt-post-cell' : 'pt-blog-post pt-post-cell no-toc'}>
          {sections.length >= 2 ? (
            <nav className="pt-blog-toc" aria-label="On this page">
              <span className="pt-label">On this page</span>
              {sections.map((t) => <a key={t.url} href={t.url} data-depth={t.depth}>{t.title}</a>)}
            </nav>
          ) : null}
          <article className="pt-blog-article">
            <a className="pt-blog-up hit-area-y-3" href={BLOG_PATH}><span aria-hidden>←</span> Blog</a>
            <h1 className="pt-blog-h1 pt-metal">{post.title}</h1>
            <p className="pt-blog-meta tabular-nums">
              <span><time dateTime={post.date}>{formatDate(post.date)}</time></span>
              {shownUpdate(post) ? <span><time dateTime={post.updated}>Updated {formatDate(post.updated!)}</time></span> : null}
              <span>{post.author}</span>
              <span>{minutes} min read</span>
            </p>
            <p className="pt-blog-desc">{post.description}</p>
            <figure className="pt-blog-cover"><BlogCover post={post} priority /></figure>
            <div className="pt-blog-prose">
              <Body components={components} />
            </div>
            <footer className="pt-blog-end">
              {post.tags.length ? (
                <ul className="pt-blog-tags" aria-label="Tags">
                  {post.tags.map((t) => <li key={t}>{t}</li>)}
                </ul>
              ) : <span />}
              <a className="pt-blog-md" href={blogMarkdownPath(post.slug)}>View as Markdown</a>
            </footer>
          </article>
        </div>
      </Row>

      {newer || older ? (
        <Row bare>
          <nav className="pt-post-pager" aria-label="More posts">
            {newer ? (
              <a href={newer.url} className="pl-cell">
                <span className="pt-post-pager-k">Newer post</span>
                <span className="pt-post-pager-t">{newer.title}</span>
              </a>
            ) : <span className="pl-cell" aria-hidden />}
            {older ? (
              <a href={older.url} className="pl-cell pt-post-pager-older">
                <span className="pt-post-pager-k">Older post</span>
                <span className="pt-post-pager-t">{older.title}</span>
              </a>
            ) : <span className="pl-cell" aria-hidden />}
          </nav>
        </Row>
      ) : null}

      <CtaRow
        eyebrow="Platinum"
        title={<>Run your agents in <strong>their own sandbox.</strong></>}
        lead="MicroVM sandboxes that boot in under a second, and stop and resume on demand."
        primary={{ label: 'Start building', href: '/dashboard?ref=blog' }}
        secondary={{ label: 'Read the docs', href: '/docs' }}
      />
    </BlogShell>
  );
}
