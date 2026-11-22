// /blog/<slug>: one post, rendered from apps/web/blog/<slug>.md at build. Every published post is a static page;
// any other slug (and every slug while no post is published) is a 404 (dynamicParams = false).
import { BlogShell } from '../shell';
import { CodeBlock } from '../code-block';
import { getPost, posts } from '@/lib/blog-source';
import { blogParams, blogPostJsonLd, blogPostMetadata, formatDate, jsonLdScript, readingMinutes, shownUpdate } from '@/lib/blog';
import { BLOG_PATH, blogMarkdownPath } from '@/lib/blog-routes';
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

/* eslint-disable @next/next/no-img-element -- site pages use plain <img> (DESIGN_SYSTEM.md section 6) */
const components = {
  pre: CodeBlock,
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
  return (
    <BlogShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(blogPostJsonLd(post, SITE_ORIGIN)) }} />
      <div className={sections.length >= 2 ? 'pt-blog-post' : 'pt-blog-post no-toc'}>
        {sections.length >= 2 ? (
          <nav className="pt-blog-toc" aria-label="On this page">
            <span className="pt-label">On this page</span>
            {sections.map((t) => <a key={t.url} href={t.url} data-depth={t.depth}>{t.title}</a>)}
          </nav>
        ) : null}
        <article className="pt-blog-article">
          <div className="pt-band pt-blog-band"><a className="pt-label" href={BLOG_PATH}>Blog</a></div>
          <h1 className="pt-blog-h1 pt-metal">{post.title}</h1>
          <p className="pt-blog-meta tabular-nums">
            <span><time dateTime={post.date}>{formatDate(post.date)}</time></span>
            {shownUpdate(post) ? <span><time dateTime={post.updated}>Updated {formatDate(post.updated!)}</time></span> : null}
            <span>{post.author}</span>
            <span>{minutes} min read</span>
          </p>
          <p className="pt-blog-desc">{post.description}</p>
          {post.tags.length ? (
            <ul className="pt-blog-tags" aria-label="Tags">
              {post.tags.map((t) => <li key={t}>{t}</li>)}
            </ul>
          ) : null}
          {post.image ? (
            <figure className="pt-blog-cover">
              <img src={post.image} alt={post.imageAlt ?? ''} fetchPriority="high" />
            </figure>
          ) : null}
          <div className="pt-blog-prose">
            <Body components={components} />
          </div>
          <footer className="pt-blog-end">
            <p>Platinum is the sandbox cloud for AI agents: microVM sandboxes that boot in under a second and stop and resume on demand.</p>
            <div className="pt-blog-end-ctas">
              <a className="pt-btn-primary" href="/dashboard?ref=blog">Start building</a>
              <a className="pt-btn-secondary" href="/docs">Read the docs</a>
            </div>
            <div className="pt-blog-back">
              <a className="pt-cta-quiet" href={BLOG_PATH}>← All posts</a>
              <a className="pt-cta-quiet" href={blogMarkdownPath(post.slug)}>View as Markdown</a>
            </div>
          </footer>
        </article>
      </div>
    </BlogShell>
  );
}
